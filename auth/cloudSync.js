'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {}

/**
 * Zero-Knowledge End-to-End Encrypted (E2EE) Cloud Sync Engine for Snipe Desktop (Windows & macOS).
 *
 * Syncs across all user devices via https://api.rknl.in/v2/sync:
 *   - Flipkart accounts & session cookies (per-account HMAC-hashed opaque IDs + deletion tombstones)
 *   - Watchlist targets
 *   - App settings (pincode, bank, VPA, Telegram, IMAP, proxies, toggles)
 *   - Saved cards (PAN + CVV encrypted end-to-end with AES-256-GCM)
 *   - Checkout presets
 *
 * The 256-bit E2EE sync key is derived locally via PBKDF2-HMAC-SHA256 from the user's password +
 * per-user server salt and NEVER leaves the device.
 */
class CloudSync {
  constructor() {
    this._syncInFlight = false;
    this._debounceTimer = null;
    this._periodicTimer = null;
    this._userDataPath = null;
    this._readState = null;
    this._writeState = null;
    this._onRemoteApplied = null;
    this._licenseManager = null;
  }

  configure({ licenseManager, readState, writeState, onRemoteApplied, userDataPath }) {
    this._licenseManager = licenseManager;
    this._readState = readState;
    this._writeState = writeState;
    this._onRemoteApplied = onRemoteApplied || null;
    if (userDataPath) this._userDataPath = userDataPath;
  }

  _metaPath() {
    const base = this._userDataPath || (electronApp ? electronApp.getPath('userData') : path.join(os.tmpdir(), 'snipe-desktop'));
    return path.join(base, 'cloud_sync_meta.json');
  }

  _loadMeta() {
    const defaults = {
      lastServerRev: 0,
      lastSyncAt: 0,
      lastPulled: 0,
      lastPushed: 0,
      lastError: '',
      hashes: {},
      tombstones: {},
      targetTombstones: {},
      knownTargetKeys: [],
      sectionUpdatedAt: {},
      knownAccountKeys: {}, // stableKey -> item_id
    };
    try {
      const p = this._metaPath();
      if (!fs.existsSync(p)) return defaults;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return { ...defaults, ...parsed };
    } catch {
      return defaults;
    }
  }

  _saveMeta(meta) {
    try {
      const p = this._metaPath();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
      fs.renameSync(tmp, p);
    } catch (err) {
      console.warn('[CloudSync] Failed to write sync meta:', err.message);
    }
  }

  resetCursor() {
    try {
      const p = this._metaPath();
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }

  _rawKey(syncKeyB64u) {
    const raw = Buffer.from(String(syncKeyB64u || ''), 'base64url');
    if (raw.length !== 32) throw new Error('Invalid E2EE sync key length');
    return raw;
  }

  _opaqueId(rawKey, prefix, stableStr) {
    const digest = crypto.createHmac('sha256', rawKey).update(`${prefix}:${stableStr}`).digest('hex').slice(0, 24);
    return `${prefix}:${digest}`;
  }

  _encryptItem(rawKey, itemId, payload) {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', rawKey, nonce);
    cipher.setAAD(Buffer.from(itemId, 'utf8'));
    const pt = Buffer.from(JSON.stringify(payload), 'utf8');
    const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, ct, tag]).toString('base64');
  }

  _decryptItem(rawKey, itemId, b64) {
    if (!b64) return null;
    try {
      const blob = Buffer.from(b64, 'base64');
      if (blob.length < 28) return null;
      const nonce = blob.subarray(0, 12);
      const tag = blob.subarray(blob.length - 16);
      const ct = blob.subarray(12, blob.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', rawKey, nonce);
      decipher.setAAD(Buffer.from(itemId, 'utf8'));
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(pt);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  _hashObj(obj) {
    return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
  }

  _accountStableKey(acct) {
    const raw = String(acct?.id || acct?.phone || acct?.email || acct?.name || '').trim().toLowerCase();
    return raw || '';
  }

  _hasMeaningfulSettings(s) {
    if (!s || typeof s !== 'object') return false;
    return Boolean(
      s.pincode || s.bank || s.vpa || s.addressId || s.telegramToken || s.telegramChatId ||
      s.imapUser || s.imapPassword || s.flipkartProxy || s.pollProxy
    );
  }

  _targetStableKey(t) {
    const pid = String(t?.productId || '').trim().toUpperCase();
    if (pid) return `pid:${pid}`;
    const lid = String(t?.listingId || '').trim().toUpperCase();
    if (lid) return `lid:${lid}`;
    const url = String(t?.url || '').trim();
    if (url) return `url:${url}`;
    return String(t?.id || '').trim();
  }

  _dedupeTargets(targets) {
    const map = new Map();
    for (const t of (Array.isArray(targets) ? targets : [])) {
      if (!t || typeof t !== 'object') continue;
      const k = this._targetStableKey(t);
      if (!k) continue;
      const prev = map.get(k);
      if (!prev) {
        map.set(k, t);
      } else {
        const prevTs = Number(prev.updatedAt || prev.addedAt || 0);
        const curTs = Number(t.updatedAt || t.addedAt || 0);
        const better = curTs > prevTs || (!prev.active && t.active) || (!prev.maxPrice && t.maxPrice);
        if (better) map.set(k, t);
      }
    }
    return Array.from(map.values());
  }

  /** Detect deleted accounts and targets compared to last synced snapshot and record tombstones. */
  recordLocalStateSaved(state) {
    if (!this._licenseManager?.isLicensed) return;
    const meta = this._loadMeta();
    const now = Math.floor(Date.now() / 1000);
    const currentKeys = new Set();
    for (const a of (state?.accounts || [])) {
      const k = this._accountStableKey(a);
      if (k) currentKeys.add(k);
    }
    let changed = false;
    for (const [k, itemId] of Object.entries(meta.knownAccountKeys || {})) {
      if (!currentKeys.has(k)) {
        meta.tombstones[itemId] = { kind: 'snipe_account', deletedAt: now };
        delete meta.hashes[itemId];
        delete meta.knownAccountKeys[k];
        changed = true;
      }
    }
    // Track per-target deletions so multi-device target merge never resurrects deleted targets
    const curTargetKeys = new Set();
    for (const t of (state?.targets || [])) {
      const tk = this._targetStableKey(t);
      if (tk) {
        curTargetKeys.add(tk);
        if (meta.targetTombstones?.[tk]) {
          delete meta.targetTombstones[tk];
          changed = true;
        }
      }
    }
    for (const prevTk of (meta.knownTargetKeys || [])) {
      if (!curTargetKeys.has(prevTk)) {
        meta.targetTombstones = meta.targetTombstones || {};
        meta.targetTombstones[prevTk] = now;
        changed = true;
      }
    }
    meta.knownTargetKeys = Array.from(curTargetKeys);
    if (changed) this._saveMeta(meta);
    this.scheduleDebouncedPush();
  }

  _collectLocalItems(rawKey, state, meta) {
    const items = [];
    const now = Math.floor(Date.now() / 1000);

    // 1. Per-account encrypted items
    for (const acct of (state.accounts || [])) {
      const sk = this._accountStableKey(acct);
      if (!sk) continue;
      const itemId = this._opaqueId(rawKey, 'snipe_acct', sk);
      meta.knownAccountKeys[sk] = itemId;
      const ts = Number(acct.updatedAt || acct.savedAt || now);
      const payload = { ...acct, _stableKey: sk, updatedAt: ts };
      const hash = this._hashObj({ ...payload, updatedAt: undefined });
      items.push({ itemId, kind: 'snipe_account', payload, updatedAt: ts, hash });
    }

    // 2. Settings (only push if user configured something)
    if (this._hasMeaningfulSettings(state.settings)) {
      const hash = this._hashObj(state.settings);
      const ts = meta.hashes['snipe:settings'] === hash
        ? Number(meta.sectionUpdatedAt['snipe:settings'] || now)
        : now;
      meta.sectionUpdatedAt['snipe:settings'] = ts;
      items.push({ itemId: 'snipe:settings', kind: 'snipe_setting', payload: { settings: state.settings, updatedAt: ts }, updatedAt: ts, hash });
    }

    // 3. Targets (deduped + includes per-target tombstones for safe multi-device merge)
    if (Array.isArray(state.targets) && (state.targets.length > 0 || Object.keys(meta.targetTombstones || {}).length > 0)) {
      const dedupedTargets = this._dedupeTargets(state.targets);
      const tTombs = meta.targetTombstones || {};
      const hash = this._hashObj({ targets: dedupedTargets, targetTombstones: tTombs });
      const ts = meta.hashes['snipe:targets'] === hash
        ? Number(meta.sectionUpdatedAt['snipe:targets'] || now)
        : now;
      meta.sectionUpdatedAt['snipe:targets'] = ts;
      meta.knownTargetKeys = dedupedTargets.map((t) => this._targetStableKey(t)).filter(Boolean);
      items.push({
        itemId: 'snipe:targets',
        kind: 'snipe_target',
        payload: { targets: dedupedTargets, targetTombstones: tTombs, updatedAt: ts },
        updatedAt: ts,
        hash,
      });
    }

    // 4. Cards (E2EE encrypted PAN + CVV!)
    if (Array.isArray(state.cards) && state.cards.length > 0) {
      const hash = this._hashObj({ cards: state.cards, selectedCardId: state.selectedCardId || null });
      const ts = meta.hashes['snipe:cards'] === hash
        ? Number(meta.sectionUpdatedAt['snipe:cards'] || now)
        : now;
      meta.sectionUpdatedAt['snipe:cards'] = ts;
      items.push({
        itemId: 'snipe:cards',
        kind: 'snipe_card',
        payload: { cards: state.cards, selectedCardId: state.selectedCardId || null, updatedAt: ts },
        updatedAt: ts,
        hash,
      });
    }

    // 5. Presets
    if (Array.isArray(state.presets) && state.presets.length > 0) {
      const hash = this._hashObj(state.presets);
      const ts = meta.hashes['snipe:presets'] === hash
        ? Number(meta.sectionUpdatedAt['snipe:presets'] || now)
        : now;
      meta.sectionUpdatedAt['snipe:presets'] = ts;
      items.push({ itemId: 'snipe:presets', kind: 'snipe_preset', payload: { presets: state.presets, updatedAt: ts }, updatedAt: ts, hash });
    }

    return items;
  }

  _applyRemoteItem(rawKey, state, meta, remote) {
    const itemId = String(remote.item_id || '');
    const kind = String(remote.kind || '');
    const deleted = Boolean(remote.deleted);
    const remoteTs = Number(remote.client_updated_at || 0);

    // Only touch Snipe kinds (ignore TheFkSuite records if user shares the same account)
    if (!kind.startsWith('snipe_')) return false;

    if (deleted) {
      if (kind === 'snipe_account') {
        const before = (state.accounts || []).length;
        state.accounts = (state.accounts || []).filter((a) => {
          const sk = this._accountStableKey(a);
          if (!sk) return true;
          const id = this._opaqueId(rawKey, 'snipe_acct', sk);
          if (id === itemId && Number(a.updatedAt || a.savedAt || 0) <= remoteTs) {
            delete meta.knownAccountKeys[sk];
            delete meta.hashes[itemId];
            return false;
          }
          return true;
        });
        return state.accounts.length !== before;
      }
      return false;
    }

    const payload = this._decryptItem(rawKey, itemId, String(remote.ciphertext || ''));
    if (!payload) return false;

    if (kind === 'snipe_account') {
      const sk = payload._stableKey || this._accountStableKey(payload);
      if (!sk) return false;
      const cleanAcct = { ...payload };
      delete cleanAcct._stableKey;
      state.accounts = state.accounts || [];
      let idx = state.accounts.findIndex((a) => this._accountStableKey(a) === sk);
      // Fallback match by normalized name to prevent duplicate entries when re-logged via batch-otp
      if (idx < 0 && cleanAcct.name) {
        const normName = String(cleanAcct.name).trim().toLowerCase();
        idx = state.accounts.findIndex((a) => String(a?.name || '').trim().toLowerCase() === normName);
      }
      const ts = Number(cleanAcct.updatedAt || remoteTs);
      if (idx >= 0) {
        const prev = state.accounts[idx];
        const localTs = Number(prev.updatedAt || prev.savedAt || 0);
        if (localTs > ts) return false;
        if (!cleanAcct.lastAddressId && prev.lastAddressId) {
          cleanAcct.lastAddressId = prev.lastAddressId;
        }
        state.accounts[idx] = cleanAcct;
      } else {
        state.accounts.push(cleanAcct);
      }
      meta.knownAccountKeys[sk] = itemId;
      meta.hashes[itemId] = this._hashObj({ ...payload, updatedAt: undefined });
      delete meta.tombstones[itemId];
      return true;
    }

    if (kind === 'snipe_setting' && payload.settings) {
      const localConfigured = this._hasMeaningfulSettings(state.settings);
      const localTs = Number(meta.sectionUpdatedAt['snipe:settings'] || 0);
      if (localConfigured && localTs > remoteTs) return false;
      state.settings = { ...(state.settings || {}), ...payload.settings };
      meta.sectionUpdatedAt['snipe:settings'] = remoteTs;
      meta.hashes['snipe:settings'] = this._hashObj(state.settings);
      return true;
    }

    if (kind === 'snipe_target' && Array.isArray(payload.targets)) {
      const localTs = Number(meta.sectionUpdatedAt['snipe:targets'] || 0);
      const remoteTargets = this._dedupeTargets(payload.targets);
      const remoteTombs = (payload.targetTombstones && typeof payload.targetTombstones === 'object') ? payload.targetTombstones : {};
      const localTombs = (meta.targetTombstones && typeof meta.targetTombstones === 'object') ? meta.targetTombstones : {};

      // Explicit remote wipe (e.g. account cleanup pushed targets: [] with newer timestamp)
      if (remoteTargets.length === 0 && remoteTs > localTs) {
        state.targets = [];
        meta.targetTombstones = { ...localTombs, ...remoteTombs };
        meta.knownTargetKeys = [];
        meta.sectionUpdatedAt['snipe:targets'] = remoteTs;
        meta.hashes['snipe:targets'] = this._hashObj({ targets: [], targetTombstones: meta.targetTombstones });
        return true;
      }

      // Merge local + remote targets by productId/listingId so concurrent multi-device edits don't clobber each other
      const mergedTombs = { ...localTombs };
      for (const [tk, delTs] of Object.entries(remoteTombs)) {
        mergedTombs[tk] = Math.max(Number(mergedTombs[tk] || 0), Number(delTs || 0));
      }

      const localTargets = this._dedupeTargets(state.targets || []);
      const lastSync = Number(meta.lastSyncAt || 0);
      const mergedMap = new Map();

      // Start with remote targets (skip if tombstoned more recently than remoteTs)
      for (const rt of remoteTargets) {
        const tk = this._targetStableKey(rt);
        if (!tk) continue;
        const delTs = Number(mergedTombs[tk] || 0);
        const rtTs = Number(rt.updatedAt || (rt.addedAt ? Math.floor(rt.addedAt / 1000) : 0) || remoteTs);
        if (delTs > rtTs && delTs > remoteTs) continue;
        mergedMap.set(tk, rt);
      }

      // Preserve local targets that were added/modified locally since lastSync (or when localTs >= remoteTs)
      for (const lt of localTargets) {
        const tk = this._targetStableKey(lt);
        if (!tk) continue;
        const delTs = Number(mergedTombs[tk] || 0);
        const ltTs = Number(lt.updatedAt || (lt.addedAt ? Math.floor(lt.addedAt / 1000) : 0) || localTs);
        if (delTs >= ltTs && delTs > 0) continue; // deleted remotely
        if (!mergedMap.has(tk)) {
          // Keep if brand new local addition after lastSync (or if local is newer than remote)
          if (ltTs > lastSync || localTs > remoteTs) {
            mergedMap.set(tk, lt);
          }
        } else if (localTs > remoteTs) {
          mergedMap.set(tk, lt);
        }
      }

      const mergedTargets = Array.from(mergedMap.values());
      state.targets = mergedTargets;
      meta.targetTombstones = mergedTombs;
      meta.knownTargetKeys = mergedTargets.map((t) => this._targetStableKey(t)).filter(Boolean);
      meta.sectionUpdatedAt['snipe:targets'] = Math.max(localTs, remoteTs);
      meta.hashes['snipe:targets'] = this._hashObj({ targets: mergedTargets, targetTombstones: mergedTombs });
      return true;
    }

    if (kind === 'snipe_card' && Array.isArray(payload.cards)) {
      const localTs = Number(meta.sectionUpdatedAt['snipe:cards'] || 0);
      if ((state.cards || []).length > 0 && localTs > remoteTs) return false;
      state.cards = payload.cards;
      state.selectedCardId = payload.selectedCardId ?? state.selectedCardId ?? null;
      meta.sectionUpdatedAt['snipe:cards'] = remoteTs;
      meta.hashes['snipe:cards'] = this._hashObj({ cards: state.cards, selectedCardId: state.selectedCardId || null });
      return true;
    }

    if (kind === 'snipe_preset' && Array.isArray(payload.presets)) {
      const localTs = Number(meta.sectionUpdatedAt['snipe:presets'] || 0);
      if ((state.presets || []).length > 0 && localTs > remoteTs) return false;
      state.presets = payload.presets;
      meta.sectionUpdatedAt['snipe:presets'] = remoteTs;
      meta.hashes['snipe:presets'] = this._hashObj(state.presets);
      return true;
    }

    return false;
  }

  async syncNow(forceFull = false) {
    if (this._syncInFlight) return { ok: true, skipped: true };
    if (!this._licenseManager || !this._readState || !this._writeState) {
      return { ok: false, error: 'CloudSync not configured' };
    }

    this._syncInFlight = true;
    const meta = this._loadMeta();
    try {
      let creds = await this._licenseManager.getSyncCredentials(false);
      if (!creds) {
        return { ok: false, enabled: false, error: 'Sign in to enable encrypted cloud sync.' };
      }

      const rawKey = this._rawKey(creds.syncKey);
      const sinceRev = forceFull ? 0 : Number(meta.lastServerRev || 0);
      let pulled = 0;
      let pushed = 0;
      let quotaBlocked = 0;

      const doFetch = async (url, opts) => {
        let resp = await fetch(url, {
          ...opts,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.accessToken}`, ...(opts?.headers || {}) },
          signal: AbortSignal.timeout(20000),
        });
        if (resp.status === 401) {
          creds = await this._licenseManager.getSyncCredentials(true);
          if (!creds) return resp;
          resp = await fetch(url, {
            ...opts,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.accessToken}`, ...(opts?.headers || {}) },
            signal: AbortSignal.timeout(20000),
          });
        }
        return resp;
      };

      // Phase A: PULL
      const rPull = await doFetch(`${creds.apiBase}/sync/pull?since_rev=${sinceRev}`, { method: 'GET' });
      if (!rPull.ok) {
        meta.lastError = `Sync pull failed (HTTP ${rPull.status})`;
        this._saveMeta(meta);
        return { ok: false, error: meta.lastError };
      }
      const pullData = await rPull.json();
      let latestRev = Number(pullData.latest_rev || sinceRev);

      const state = structuredClone(this._readState());
      let stateMutated = false;
      for (const remote of (pullData.items || [])) {
        if (this._applyRemoteItem(rawKey, state, meta, remote)) {
          pulled++;
          stateMutated = true;
        }
      }
      if (stateMutated) {
        this._writeState(state);
        if (typeof this._onRemoteApplied === 'function') this._onRemoteApplied(state);
      }

      // Phase B: PUSH local changes + tombstones
      const localItems = this._collectLocalItems(rawKey, state, meta);
      const outbound = [];
      const pendingHashUpdates = [];
      for (const it of localItems) {
        if (meta.hashes[it.itemId] === it.hash) continue;
        outbound.push({
          item_id: it.itemId,
          kind: it.kind,
          ciphertext: this._encryptItem(rawKey, it.itemId, it.payload),
          deleted: 0,
          client_updated_at: it.updatedAt,
        });
        pendingHashUpdates.push([it.itemId, it.hash]);
      }

      const tombstoneIds = Object.keys(meta.tombstones || {});
      for (const tid of tombstoneIds) {
        const tb = meta.tombstones[tid];
        outbound.push({
          item_id: tid,
          kind: tb.kind || 'snipe_account',
          ciphertext: '',
          deleted: 1,
          client_updated_at: Number(tb.deletedAt || Math.floor(Date.now() / 1000)),
        });
      }

      if (outbound.length > 0) {
        const rPush = await doFetch(`${creds.apiBase}/sync/push`, {
          method: 'POST',
          body: JSON.stringify({ items: outbound }),
        });
        if (!rPush.ok) {
          meta.lastError = `Sync push failed (HTTP ${rPush.status})`;
          this._saveMeta(meta);
          return { ok: false, error: meta.lastError, pulled };
        }
        const pushData = await rPush.json();
        pushed = Number(pushData.accepted || 0);
        quotaBlocked = Number(pushData.quota_blocked || 0);
        latestRev = Math.max(latestRev, Number(pushData.latest_rev || latestRev));

        let conflictMutated = false;
        for (const conf of (pushData.conflicts || [])) {
          if (this._applyRemoteItem(rawKey, state, meta, conf)) {
            pulled++;
            conflictMutated = true;
          }
        }
        if (conflictMutated) {
          this._writeState(state);
          if (typeof this._onRemoteApplied === 'function') this._onRemoteApplied(state);
        }

        for (const [iid, h] of pendingHashUpdates) {
          meta.hashes[iid] = h;
        }
        for (const tid of tombstoneIds) {
          delete meta.tombstones[tid];
        }
      }

      const now = Math.floor(Date.now() / 1000);
      meta.lastServerRev = latestRev;
      meta.lastSyncAt = now;
      meta.lastPulled = pulled;
      meta.lastPushed = pushed;
      meta.lastError = '';
      this._saveMeta(meta);

      return { ok: true, pulled, pushed, quotaBlocked, latestRev, lastSyncAt: now };
    } catch (err) {
      meta.lastError = String(err.message || err).slice(0, 200);
      this._saveMeta(meta);
      return { ok: false, error: meta.lastError };
    } finally {
      this._syncInFlight = false;
    }
  }

  _fkCookiesToSnipeArray(cookiesObj) {
    if (!cookiesObj) return [];
    const expTs = Math.floor(Date.now() / 1000) + 180 * 86400;
    const httpOnlySet = new Set(['at', 'rt', 'SN', 'S', 'ULSN', 'K-ACTION']);
    if (Array.isArray(cookiesObj)) {
      return cookiesObj
        .filter((c) => c && c.name && c.value != null && c.value !== '')
        .map((c) => ({
          name: String(c.name),
          value: String(c.value),
          domain: c.domain || '.flipkart.com',
          path: c.path || '/',
          secure: c.secure !== false,
          httpOnly: Boolean(c.httpOnly ?? httpOnlySet.has(String(c.name))),
          expirationDate: c.expirationDate || expTs,
        }));
    }
    if (typeof cookiesObj !== 'object') return [];
    const out = [];
    for (const [cname, cval] of Object.entries(cookiesObj)) {
      if (!cname || cval == null || cval === '') continue;
      out.push({
        name: String(cname),
        value: String(cval),
        domain: '.flipkart.com',
        path: '/',
        secure: true,
        httpOnly: httpOnlySet.has(String(cname)),
        expirationDate: expTs,
      });
    }
    return out;
  }

  _normPhone(v) {
    const d = String(v || '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : '';
  }

  _cookieVal(cookies, key) {
    if (!Array.isArray(cookies)) return '';
    const hit = cookies.find((c) => c?.name === key && c?.value);
    return hit ? String(hit.value).trim() : '';
  }

  /**
   * Pull all TheFkSuite Flipkart accounts (kind === 'account') from the user's shared
   * Zero-Knowledge E2EE Cloud Vault, decrypt locally with the same PBKDF2/AES-256-GCM key,
   * convert cookie dicts to Snipe format, smart-dedupe/refresh into state.accounts,
   * and push the merged Snipe accounts to cloud sync.
   */
  async importFromTheFkSuite() {
    if (!this._licenseManager || !this._readState || !this._writeState) {
      return { ok: false, error: 'CloudSync not configured' };
    }
    if (this._syncInFlight) {
      return { ok: false, error: 'Cloud sync is currently busy — try again in a few seconds.' };
    }
    this._syncInFlight = true;
    try {
      let creds = await this._licenseManager.getSyncCredentials(false);
      if (!creds) {
        return { ok: false, error: 'Sign in with your TheFkSuite / Snipe account first.' };
      }
      const rawKey = this._rawKey(creds.syncKey);
      const doPull = async () => {
        let resp = await fetch(`${creds.apiBase}/sync/pull?since_rev=0`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${creds.accessToken}` },
          signal: AbortSignal.timeout(25000),
        });
        if (resp.status === 401) {
          creds = await this._licenseManager.getSyncCredentials(true);
          if (!creds) return resp;
          resp = await fetch(`${creds.apiBase}/sync/pull?since_rev=0`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${creds.accessToken}` },
            signal: AbortSignal.timeout(25000),
          });
        }
        return resp;
      };

      const rPull = await doPull();
      if (!rPull.ok) {
        return { ok: false, error: `Cloud pull failed (HTTP ${rPull.status})` };
      }
      const pullData = await rPull.json();
      const fkItems = (pullData.items || []).filter((it) => !it.deleted && String(it.kind || '') === 'account');

      const state = structuredClone(this._readState());
      state.accounts = Array.isArray(state.accounts) ? state.accounts : [];
      const maxAccounts = Number(this._licenseManager.maxAccounts || 5);

      let foundInFkSuite = 0;
      let added = 0;
      let updated = 0;
      let unchanged = 0;
      let skippedNoCookies = 0;
      let quotaSkipped = 0;

      for (const remote of fkItems) {
        const itemId = String(remote.item_id || '');
        const payload = this._decryptItem(rawKey, itemId, String(remote.ciphertext || ''));
        if (!payload) continue;
        foundInFkSuite++;

        const cookieArr = this._fkCookiesToSnipeArray(payload.cookies);
        const hasAt = cookieArr.some((c) => c.name === 'at' && c.value.length >= 10);
        if (!cookieArr.length || !hasAt) {
          skippedNoCookies++;
          continue;
        }

        const phoneRaw = String(payload.phone || '').trim();
        const emailRaw = String(payload.email || '').trim().toLowerCase();
        const labelRaw = String(payload.label || '').trim();
        const displayName = labelRaw || phoneRaw || emailRaw || `FK-${itemId.slice(-6)}`;
        const normPhone = this._normPhone(phoneRaw || labelRaw);
        const normName = displayName.toLowerCase();
        const fkSn = this._cookieVal(cookieArr, 'SN');
        const fkUd = this._cookieVal(cookieArr, 'ud');
        const fkUpdatedAt = Number(payload.updated_at || remote.client_updated_at || Math.floor(Date.now() / 1000));

        // Match existing Snipe account by phone, email, normalized name, or Flipkart SN/ud user cookie
        const existingIdx = state.accounts.findIndex((a) => {
          if (!a) return false;
          if (normPhone && (this._normPhone(a.phone) === normPhone || this._normPhone(a.name) === normPhone)) return true;
          if (emailRaw && (String(a.email || '').trim().toLowerCase() === emailRaw || String(a.name || '').trim().toLowerCase() === emailRaw)) return true;
          if (normName && String(a.name || '').trim().toLowerCase() === normName) return true;
          if (fkSn && fkSn.length >= 12 && this._cookieVal(a.cookies, 'SN') === fkSn) return true;
          if (fkUd && fkUd.length >= 8 && this._cookieVal(a.cookies, 'ud') === fkUd) return true;
          return false;
        });

        if (existingIdx >= 0) {
          const prev = state.accounts[existingIdx];
          const prevAt = this._cookieVal(prev.cookies, 'at');
          const prevTs = Number(prev.updatedAt || Math.floor(Number(prev.capturedAt || 0) / 1000) || 0);
          const shouldRefreshCookies = !prevAt || prev.health === 'expired' || fkUpdatedAt > prevTs || cookieArr.length > (prev.cookies?.length || 0);
          if (shouldRefreshCookies) {
            state.accounts[existingIdx] = {
              ...prev,
              name: prev.name || displayName,
              phone: prev.phone || phoneRaw || undefined,
              email: prev.email || emailRaw || undefined,
              cookies: cookieArr,
              health: prev.health === 'expired' ? 'unknown' : prev.health,
              updatedAt: Math.max(fkUpdatedAt, Math.floor(Date.now() / 1000)),
            };
            updated++;
          } else {
            unchanged++;
          }
        } else {
          if (state.accounts.length >= maxAccounts) {
            quotaSkipped++;
            continue;
          }
          const cleanId = `fk_${itemId.replace(/[^a-zA-Z0-9]/g, '').slice(-16) || Date.now().toString(36)}`;
          state.accounts.push({
            id: cleanId,
            name: displayName,
            ...(phoneRaw ? { phone: phoneRaw } : {}),
            ...(emailRaw ? { email: emailRaw } : {}),
            source: 'thefksuite-cloud',
            cookies: cookieArr,
            capturedAt: Date.now(),
            updatedAt: Math.max(fkUpdatedAt, Math.floor(Date.now() / 1000)),
          });
          added++;
        }
      }

      if (added > 0 || updated > 0) {
        this._writeState(state);
        if (typeof this._onRemoteApplied === 'function') this._onRemoteApplied(state);
      }

      // Release lock before pushing merged Snipe accounts to cloud sync
      this._syncInFlight = false;
      if (added > 0 || updated > 0) {
        try { await this.syncNow(false); } catch {}
      }

      return {
        ok: true,
        foundInFkSuite,
        added,
        updated,
        unchanged,
        skippedNoCookies,
        quotaSkipped,
        totalSnipeAccounts: state.accounts.length,
      };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    } finally {
      this._syncInFlight = false;
    }
  }

  getStatus() {
    const meta = this._loadMeta();
    const licensed = Boolean(this._licenseManager?.isLicensed);
    return {
      ok: true,
      enabled: licensed,
      e2ee: true,
      email: this._licenseManager?.user?.email || null,
      plan: this._licenseManager?.plan || 'free',
      maxAccounts: this._licenseManager?.maxAccounts || 5,
      lastServerRev: meta.lastServerRev || 0,
      lastSyncAt: meta.lastSyncAt || 0,
      lastPulled: meta.lastPulled || 0,
      lastPushed: meta.lastPushed || 0,
      lastError: meta.lastError || '',
    };
  }

  scheduleDebouncedPush(delayMs = 2500) {
    if (!this._licenseManager?.isLicensed) return;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.syncNow(false).catch(() => {});
    }, delayMs);
    if (this._debounceTimer.unref) this._debounceTimer.unref();
  }

  startPeriodicSync(intervalMs = 3 * 60 * 1000) {
    this.stopPeriodicSync();
    this._periodicTimer = setInterval(() => {
      if (this._licenseManager?.isLicensed) {
        this.syncNow(false).catch(() => {});
      }
    }, intervalMs);
    if (this._periodicTimer.unref) this._periodicTimer.unref();
  }

  stopPeriodicSync() {
    if (this._periodicTimer) {
      clearInterval(this._periodicTimer);
      this._periodicTimer = null;
    }
  }
}

module.exports = new CloudSync();
