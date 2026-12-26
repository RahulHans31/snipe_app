'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { getHwid } = require('./hwid');

let electronApp = null;
let electronSafeStorage = null;
try {
  const electron = require('electron');
  electronApp = electron.app || null;
  electronSafeStorage = electron.safeStorage || null;
} catch {
  // Running in standalone Node test environment
}

const API_BASE = process.env.SNIPE_SAAS_API_URL || 'https://api.rknl.in/v2';
const HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000; // 60 minutes

// Embedded ECDSA P-256 (ES256) Public Key from api.rknl.in/v2
const EMBEDDED_ES256_PUBLIC_KEY_PEM =
  '-----BEGIN PUBLIC KEY-----\n' +
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAETx3GHxN1haKYSf408AN8KQ9cHCTc\n' +
  '/fK/3+UdTgzpJc9JGlqGOMPvbNfKmxDsjTo72MMP3W7GdsgneDcfCH9SyQ==\n' +
  '-----END PUBLIC KEY-----\n';

function b64uDecode(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad) s += '='.repeat(4 - pad);
  return Buffer.from(s, 'base64');
}

function deriveSyncKey(password, syncSalt) {
  if (!password || !syncSalt) return '';
  const dk = crypto.pbkdf2Sync(
    Buffer.from(String(password), 'utf8'),
    Buffer.from(`thefksuite_e2ee_v2:${syncSalt}`, 'utf8'),
    200000,
    32,
    'sha256'
  );
  return dk.toString('base64url');
}

function verifyEntitlementToken(token, expectedDeviceId = null) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  try {
    const dot = token.indexOf('.');
    const payloadB64 = token.slice(0, dot);
    const sigB64 = token.slice(dot + 1);
    const derSig = b64uDecode(sigB64);

    const valid = crypto.verify(
      'sha256',
      Buffer.from(payloadB64, 'ascii'),
      EMBEDDED_ES256_PUBLIC_KEY_PEM,
      derSig
    );
    if (!valid) return null;

    const payload = JSON.parse(b64uDecode(payloadB64).toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (payload.iss !== 'api.rknl.in') return null;
    if (expectedDeviceId && payload.device_id && payload.device_id !== expectedDeviceId) return null;
    const exp = Number(payload.exp || 0);
    if (exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function platformTag() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'windows';
}

class LicenseManager {
  constructor() {
    this._isLicensed = false;
    this._user = null;
    this._session = null; // { accessToken, refreshToken, entitlementToken, syncSalt, syncKey, lastSyncedAt }
    this._heartbeatTimer = null;
    this._onRevoked = null;
    this._userDataPath = null;
    this._deviceIdOverride = null;
    this._refreshInFlight = null;
  }

  configureForTest({ userDataPath, deviceId }) {
    if (userDataPath) this._userDataPath = userDataPath;
    if (deviceId) this._deviceIdOverride = deviceId;
  }

  get isLicensed() {
    return this._isLicensed;
  }

  get user() {
    return this._user;
  }

  get hwid() {
    return this._deviceIdOverride || getHwid();
  }

  get maxAccounts() {
    return Number(this._user?.max_accounts || 5);
  }

  get plan() {
    return String(this._user?.plan || 'free');
  }

  _getStoragePath() {
    if (!this._userDataPath) {
      this._userDataPath = electronApp ? electronApp.getPath('userData') : path.join(os.tmpdir(), 'snipe-desktop');
    }
    return path.join(this._userDataPath, 'auth_session_v2.enc');
  }

  _saveSession(sess) {
    this._session = sess;
    try {
      const storagePath = this._getStoragePath();
      fs.mkdirSync(path.dirname(storagePath), { recursive: true });
      const rawJson = JSON.stringify(sess);
      if (electronSafeStorage && electronSafeStorage.isEncryptionAvailable()) {
        const encrypted = electronSafeStorage.encryptString(rawJson);
        fs.writeFileSync(storagePath, encrypted);
      } else {
        fs.writeFileSync(storagePath, Buffer.from(rawJson, 'utf8').toString('base64'), 'utf8');
      }
    } catch (err) {
      console.warn('[License] Failed to persist encrypted session:', err.message);
    }
  }

  _loadSession() {
    if (this._session) return this._session;
    try {
      const storagePath = this._getStoragePath();
      if (!fs.existsSync(storagePath)) return null;
      const raw = fs.readFileSync(storagePath);
      let jsonStr = '';
      if (electronSafeStorage && electronSafeStorage.isEncryptionAvailable()) {
        jsonStr = electronSafeStorage.decryptString(raw);
      } else {
        jsonStr = Buffer.from(raw.toString('utf8'), 'base64').toString('utf8');
      }
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === 'object') {
        this._session = parsed;
        return parsed;
      }
      return null;
    } catch (err) {
      console.warn('[License] Failed to decrypt stored session:', err.message);
      return null;
    }
  }

  _clearSession() {
    this._session = null;
    this._user = null;
    this._isLicensed = false;
    try {
      const storagePath = this._getStoragePath();
      if (fs.existsSync(storagePath)) fs.unlinkSync(storagePath);
    } catch {}
  }

  _applyVerifiedEntitlement(ent) {
    const planExp = ent.plan_expires_at ? new Date(Number(ent.plan_expires_at) * 1000).toISOString() : null;
    this._user = {
      id: ent.sub,
      email: ent.email,
      name: ent.name || ent.email,
      plan: ent.plan || 'free',
      plan_label: ent.plan_label || (ent.plan || 'free').toUpperCase(),
      max_accounts: Number(ent.max_accounts || 5),
      max_devices: Number(ent.max_devices || 1),
      ads_enabled: Boolean(ent.ads_enabled),
      features: Array.isArray(ent.features) ? ent.features : [],
      expires_at: planExp,
      remote_config: ent.remote_config || {},
      hwid: this.hwid,
    };
    this._isLicensed = true;
    return this._user;
  }

  async _request(method, endpoint, body = null, accessToken = null) {
    const url = `${API_BASE}/${endpoint.replace(/^\/+/, '')}`;
    const ver = electronApp ? electronApp.getVersion() : '2.0.0';
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': `SnipeDesktop/${ver} (${process.platform})`,
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const data = await resp.json().catch(() => ({}));
      return { status: resp.status, ok: resp.ok, data };
    } catch (err) {
      clearTimeout(timeout);
      return {
        status: 0,
        ok: false,
        error: err.name === 'AbortError' ? 'Server connection timed out.' : err.message,
      };
    }
  }

  async refreshSession(force = false) {
    if (this._refreshInFlight) return this._refreshInFlight;
    this._refreshInFlight = this._doRefreshSession(force).finally(() => {
      this._refreshInFlight = null;
    });
    return this._refreshInFlight;
  }

  async _doRefreshSession(force = false) {
    const sess = this._loadSession();
    if (!sess || !sess.refreshToken) return { ok: false, reason: 'NO_SESSION' };

    const did = this.hwid;
    const currentEnt = verifyEntitlementToken(sess.entitlementToken, did);
    const nowSec = Math.floor(Date.now() / 1000);
    const needsRefresh = force || !currentEnt || (Number(currentEnt.exp || 0) - nowSec) < 24 * 3600;

    if (needsRefresh) {
      const res = await this._request('POST', 'auth/refresh', {
        refresh_token: sess.refreshToken,
        device_id: did,
        platform: platformTag(),
      });
      if (res.ok && res.data?.ok && res.data?.entitlement_token) {
        const freshEnt = verifyEntitlementToken(res.data.entitlement_token, did);
        if (freshEnt) {
          this._saveSession({
            ...sess,
            accessToken: res.data.access_token,
            refreshToken: res.data.refresh_token || sess.refreshToken,
            entitlementToken: res.data.entitlement_token,
            syncSalt: res.data.sync_salt || sess.syncSalt || '',
            lastSyncedAt: nowSec,
          });
          this._applyVerifiedEntitlement(freshEnt);
          return { ok: true, user: this._user };
        }
      } else if (res.status === 401 || res.status === 403) {
        this._clearSession();
        return { ok: false, reason: res.data?.error || 'SESSION_REVOKED', revoked: true };
      } else if (res.status === 0) {
        // Offline / waking from sleep — never wipe stored refreshToken on transient network drop!
        if (currentEnt) {
          this._applyVerifiedEntitlement(currentEnt);
          return { ok: true, user: this._user, offlineGrace: true };
        }
        return { ok: false, reason: 'NETWORK_OFFLINE', transient: true };
      }
    }

    if (currentEnt) {
      this._applyVerifiedEntitlement(currentEnt);
      return { ok: true, user: this._user, offlineGrace: true };
    }

    return { ok: false, reason: 'ENTITLEMENT_EXPIRED' };
  }

  async init(onRevokedCallback) {
    this._onRevoked = onRevokedCallback;
    const res = await this.refreshSession(false);
    if (res.ok) {
      this._startHeartbeat();
      return res;
    }
    return res;
  }

  async login(email, password, replaceDeviceId = '') {
    const did = this.hwid;
    const ver = electronApp ? electronApp.getVersion() : '2.0.0';
    const res = await this._request('POST', 'auth/login', {
      email: String(email || '').trim().toLowerCase(),
      password: String(password || ''),
      device_id: did,
      device_name: os.hostname() || `Snipe ${platformTag()}`,
      platform: platformTag(),
      app_version: ver,
      replace_device_id: String(replaceDeviceId || ''),
    });

    if (res.status === 409 && res.data?.code === 'DEVICE_LIMIT_REACHED') {
      return {
        ok: false,
        code: 'DEVICE_LIMIT_REACHED',
        error: res.data.error,
        max_devices: res.data.max_devices,
        devices: res.data.devices || [],
      };
    }

    if (!res.ok || !res.data?.ok || !res.data?.entitlement_token) {
      return { ok: false, error: res.data?.error || res.error || 'Authentication failed.', code: res.data?.code };
    }

    const ent = verifyEntitlementToken(res.data.entitlement_token, did);
    if (!ent) {
      return { ok: false, error: 'Cryptographic license verification failed.' };
    }

    const syncSalt = String(res.data.sync_salt || '');
    const syncKey = deriveSyncKey(password, syncSalt);
    this._saveSession({
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token,
      entitlementToken: res.data.entitlement_token,
      syncSalt,
      syncKey,
      lastSyncedAt: Math.floor(Date.now() / 1000),
    });

    this._applyVerifiedEntitlement(ent);
    this._startHeartbeat();
    return { ok: true, user: this._user };
  }

  async register(email, password, name = '') {
    const did = this.hwid;
    const ver = electronApp ? electronApp.getVersion() : '2.0.0';
    const res = await this._request('POST', 'auth/register', {
      email: String(email || '').trim().toLowerCase(),
      password: String(password || ''),
      name: String(name || '').trim(),
      device_id: did,
      device_name: os.hostname() || `Snipe ${platformTag()}`,
      platform: platformTag(),
      app_version: ver,
    });

    if (!res.ok || !res.data?.ok || !res.data?.entitlement_token) {
      return { ok: false, error: res.data?.error || res.error || 'Registration failed.' };
    }

    const ent = verifyEntitlementToken(res.data.entitlement_token, did);
    if (!ent) {
      return { ok: false, error: 'Cryptographic license verification failed.' };
    }

    const syncSalt = String(res.data.sync_salt || '');
    const syncKey = deriveSyncKey(password, syncSalt);
    this._saveSession({
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token,
      entitlementToken: res.data.entitlement_token,
      syncSalt,
      syncKey,
      lastSyncedAt: Math.floor(Date.now() / 1000),
    });

    this._applyVerifiedEntitlement(ent);
    this._startHeartbeat();
    return { ok: true, user: this._user, email: this._user.email, message: 'Account created & signed in.' };
  }

  async logout(unlinkDevice = true) {
    this._stopHeartbeat();
    const sess = this._loadSession();
    if (sess?.refreshToken) {
      try {
        await this._request('POST', 'auth/logout', {
          refresh_token: sess.refreshToken,
          device_id: this.hwid,
          unbind_device: Boolean(unlinkDevice),
        });
      } catch {}
    }
    this._clearSession();
    return { ok: true };
  }

  async listDevices() {
    const sess = this._loadSession();
    if (!sess?.accessToken) return { ok: false, devices: [] };
    let res = await this._request('GET', 'auth/devices', null, sess.accessToken);
    if (res.status === 401) {
      const ref = await this.refreshSession(true);
      if (!ref.ok) return { ok: false, devices: [] };
      res = await this._request('GET', 'auth/devices', null, this._session.accessToken);
    }
    return res.data || { ok: false, devices: [] };
  }

  async kickDevice(targetDeviceId) {
    const sess = this._loadSession();
    if (!sess?.accessToken) return { ok: false, error: 'Not signed in' };
    const res = await this._request('DELETE', `auth/devices/${encodeURIComponent(targetDeviceId)}`, null, sess.accessToken);
    if (targetDeviceId === this.hwid) {
      this._clearSession();
    }
    return res.data || { ok: res.ok };
  }

  async createRazorpayOrder(sku = 'fksuite_pro_monthly') {
    const ref = await this.refreshSession(false);
    if (!ref.ok || !this._session?.accessToken) return { ok: false, error: 'Please sign in first.' };
    const res = await this._request('POST', 'billing/razorpay/create-order', { sku }, this._session.accessToken);
    return res.data || { ok: false, error: res.error || 'Could not create order' };
  }

  async verifyRazorpayPayment(payload) {
    const ref = await this.refreshSession(false);
    if (!ref.ok || !this._session?.accessToken) return { ok: false, error: 'Please sign in first.' };
    const res = await this._request('POST', 'billing/razorpay/verify', payload, this._session.accessToken);
    if (res.ok && res.data?.ok && res.data?.entitlement_token) {
      const ent = verifyEntitlementToken(res.data.entitlement_token, this.hwid);
      if (ent) {
        this._saveSession({ ...this._session, entitlementToken: res.data.entitlement_token });
        this._applyVerifiedEntitlement(ent);
        return { ok: true, user: this._user };
      }
    }
    return { ok: false, error: res.data?.error || 'Payment verification failed' };
  }

  async getSyncCredentials(forceRefresh = false) {
    const sess = this._loadSession();
    if (!sess?.refreshToken || !sess?.syncKey) return null;
    if (forceRefresh || !this._isLicensed) {
      const ref = await this.refreshSession(forceRefresh);
      if (!ref.ok) return null;
    }
    if (!this._session?.accessToken || !this._session?.syncKey) return null;
    return {
      apiBase: API_BASE,
      accessToken: this._session.accessToken,
      syncKey: this._session.syncKey,
      deviceId: this.hwid,
      email: this._user?.email || '',
      plan: this.plan,
      maxAccounts: this.maxAccounts,
    };
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(async () => {
      if (!this._session?.refreshToken) return;
      const res = await this.refreshSession(true);
      if (!res.ok && res.revoked) {
        this._stopHeartbeat();
        if (typeof this._onRevoked === 'function') {
          this._onRevoked(res.reason || 'Session expired or revoked by server.');
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  getStatus() {
    return {
      isLicensed: this._isLicensed,
      user: this._user,
      hwid: this.hwid,
      plan: this.plan,
      maxAccounts: this.maxAccounts,
    };
  }
}

const licenseManager = new LicenseManager();
licenseManager.verifyEntitlementToken = verifyEntitlementToken;
licenseManager.deriveSyncKey = deriveSyncKey;
module.exports = licenseManager;
