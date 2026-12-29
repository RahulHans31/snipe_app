const { app, BrowserWindow, ipcMain, session, shell, dialog, safeStorage, Menu, Tray, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const licenseManager = require('./auth/licenseManager');
const cloudSync = require('./auth/cloudSync');

// Keep Chromium's cache, cookies, service-worker DB, and app state in one
// dedicated profile. A separate cache path avoids collisions with stale
// profiles created by earlier Electron runs or another Chromium app.
const legacyUserData = app.getPath('userData');
const profileRoot = path.join(app.getPath('appData'), 'Snipe Desktop');
app.setPath('userData', profileRoot);
app.setPath('cache', path.join(profileRoot, 'Cache'));
fs.mkdirSync(profileRoot, { recursive: true });

let singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  // Chromium can leave the profile mutex inaccessible after an interrupted
  // shutdown or a permissions/security-software race. Retry with a separate
  // profile while preserving the original profile and its saved state.
  const recoveryRoot = path.join(path.dirname(profileRoot), 'Snipe Desktop Recovery');
  try {
    fs.mkdirSync(recoveryRoot, { recursive: true });
    const oldState = path.join(profileRoot, 'snipe-state.json');
    const recoveryState = path.join(recoveryRoot, 'snipe-state.json');
    if (fs.existsSync(oldState) && !fs.existsSync(recoveryState)) fs.copyFileSync(oldState, recoveryState);
    app.setPath('userData', recoveryRoot);
    app.setPath('cache', path.join(recoveryRoot, 'Cache'));
    singleInstance = app.requestSingleInstanceLock();
    if (singleInstance) console.warn('[Snipe/startup] normal profile lock unavailable; using recovery profile');
  } catch (err) {
    console.error('[Snipe/startup] recovery profile failed —', err.message);
  }
}
if (!singleInstance) app.quit();

let mainWindow;
let sessionWindow;
let tray = null;
let isQuitting = false;
const targetWindows = new Map();
const paymentWindows = new Map();
const upiWindows = new Map();
const checkoutContexts = new Map();
const laneStates = new Map(); // jobId -> { id, label, phase, detail, startedAt }
const activeLaneControllers = new Map(); // jobId -> AbortController
const AUTO_ENGAGE_FLAG = process.argv.includes('--auto-engage') || process.env.SNIPE_AUTO_ENGAGE === '1';
let autoEngageTriggered = false;
let runCheckout;
let engineReady;
let DC_POOL;
let trackingActive = false;
let trackingRunId = 0;
let serviceabilityDC = 2;
// Local DC pool for the tracker — mirrors engine/schema.js. Duplicated here
// because the checkout engine (and DC_POOL) loads lazily, but the tracker
// needs this on first poll before any checkout has fired.
// We only follow server-directed 406 "DC Change" hints now; proactive rotation
// on 529 was proven harmful (hopping to DC 3/4 trips Akamai cross-DC 403 wall).
const SERVICEABILITY_DC_POOL = [2, 1];
function rotateServiceabilityDC() {
  const idx = SERVICEABILITY_DC_POOL.indexOf(serviceabilityDC);
  const next = SERVICEABILITY_DC_POOL[(idx + 1) % SERVICEABILITY_DC_POOL.length];
  if (next !== serviceabilityDC) {
    console.warn(`[Snipe/poll] rotating serviceability DC: ${serviceabilityDC} → ${next}`);
    serviceabilityDC = next;
  }
  return serviceabilityDC;
}

// Escalating backoff ladder for 529/503 ("site overloaded"). Measured on the
// tracker: WAF counter decays within ~5s of silence; continued requests during
// the block extend recovery. Ladder resets on first 200 response.
const OVERLOAD_BACKOFF_MS = [5000, 10000, 15000, 30000];
let overloadStreak = 0;
let overloadBackoffUntil = 0;
// When the streak stays at max for OVERLOAD_AUTO_WARM_AFTER_MS the tracking loop
// automatically re-warms the Flipkart session to break a stale-cookie / IP-block
// cycle without requiring the user to stop and restart the tracker.
let overloadAutoWarmScheduledAt = 0;
const OVERLOAD_AUTO_WARM_AFTER_MS = 4 * 60_000; // 4 min at max streak → auto-rearm

function overloadRemainingMs() {
  return Math.max(0, overloadBackoffUntil - Date.now());
}

function parseRetryAfterMs(headerValue, floorMs) {
  if (!headerValue) return floorMs;
  const n = parseInt(String(headerValue).trim(), 10);
  if (Number.isFinite(n) && n > 0) return Math.max(floorMs, n * 1000);
  return floorMs;
}

function triggerOverloadBackoff(reason, retryAfter) {
  overloadStreak = Math.min(overloadStreak + 1, OVERLOAD_BACKOFF_MS.length);
  const ladderMs = OVERLOAD_BACKOFF_MS[overloadStreak - 1];
  const waitMs = parseRetryAfterMs(retryAfter, ladderMs);
  overloadBackoffUntil = Date.now() + waitMs;
  // First time we hit max streak: schedule an auto-rearm so a permanent 529
  // block (stale at-cookie / temporary IP flag) self-heals without user action.
  if (overloadStreak >= OVERLOAD_BACKOFF_MS.length && overloadAutoWarmScheduledAt === 0) {
    overloadAutoWarmScheduledAt = Date.now() + OVERLOAD_AUTO_WARM_AFTER_MS;
    console.warn(`[Snipe/poll] max overload streak reached; auto-rearm scheduled in ${OVERLOAD_AUTO_WARM_AFTER_MS / 1000}s`);
  }
  console.warn(`[Snipe/poll] overload backoff (${reason}, streak=${overloadStreak}); pausing ${waitMs}ms`);
}

function resetOverloadStreak() {
  overloadStreak = 0;
  overloadBackoffUntil = 0;
  overloadAutoWarmScheduledAt = 0;
}
// Burst-mode polling: while `burstUntil > now`, the tracker polls at
// BURST_POLL_MS instead of settings.pollInterval, letting us catch a stock
// flip that lands mid-drop-window instead of missing it by up to 3 seconds.
// Bounded to BURST_MAX_MS to keep a hung UI from leaving Flipkart under
// permanent 500ms fire from this client.
let burstUntil = 0;
const BURST_POLL_MS = 500;
const BURST_MAX_MS = 10 * 60_000;
// Auto-burst triggers when the tracker sees a hit. Shorter than the manual
// 10-min window because a hit means a drop is actively landing — 5 min covers
// restocks and sibling-target flips without keeping Flipkart under 500ms fire
// long after the drop settled. `extend` mode never shortens an existing manual
// burst; it only lengthens if the auto-burst window would run past the current
// deadline.
const AUTO_BURST_MS = 5 * 60_000;
function engageBurst(durationMs, reason = 'manual', { extendOnly = false } = {}) {
  if (!durationMs || durationMs <= 0) {
    burstUntil = 0;
    mainWindow?.webContents.send('snipe:metrics', { burstMsLeft: 0 });
    return burstUntil;
  }
  const clamped = Math.min(BURST_MAX_MS, Math.max(30_000, Number(durationMs)));
  const proposed = Date.now() + clamped;
  if (extendOnly && proposed <= burstUntil) return burstUntil;
  burstUntil = proposed;
  emit({ kind: 'action', text: `Burst-mode polling engaged · ${Math.round(clamped / 1000)}s · every ${BURST_POLL_MS}ms · ${reason}` });
  mainWindow?.webContents.send('snipe:metrics', { burstMsLeft: burstUntil - Date.now() });
  return burstUntil;
}
const checkoutInFlight = new Set();
const activePaymentWindows = new Map(); // productId -> Set<windowKey>
const productRestockCooldownUntil = new Map(); // productId -> epochMs
const HEADLESS_RESTOCK_COOLDOWN_MS = 10_000;

function registerProductWindow(productId, windowKey) {
  if (!productId || !windowKey) return;
  let set = activePaymentWindows.get(productId);
  if (!set) {
    set = new Set();
    activePaymentWindows.set(productId, set);
  }
  set.add(windowKey);
}

function unregisterProductWindow(productId, windowKey) {
  if (!productId) return;
  const set = activePaymentWindows.get(productId);
  if (!set) return;
  if (windowKey) set.delete(windowKey);
  if (!windowKey || set.size === 0) activePaymentWindows.delete(productId);
}

function isProductBlockedFromPoll(productId) {
  if (!productId) return false;
  if (checkoutInFlight.has(productId)) return true;
  if ((activePaymentWindows.get(productId)?.size || 0) > 0) return true;
  const until = productRestockCooldownUntil.get(productId) || 0;
  if (until > Date.now()) return true;
  if (until > 0) productRestockCooldownUntil.delete(productId);
  return false;
}

function clearProductLocks() {
  activePaymentWindows.clear();
  productRestockCooldownUntil.clear();
}
// Login flow state — one struct, one auto-timeout. When the timeout fires or
// verifyLoginOtp succeeds/fails, endLoginSession() restores the pre-login
// cookies so the browser session stays consistent even if the user walks away.
const LOGIN_TIMEOUT_MS = 5 * 60_000;
let loginSession = null; // { snapshot, requestId, phone, dc, timer }
const stateFile = () => path.join(app.getPath('userData'), 'snipe-state.json');

const defaults = {
  targets: [],
  settings: { pincode: '', paymentMode: 'off', quantity: 1, pollInterval: 3, parallelism: 2, bank: '', vpa: '', addressId: '', addressPincode: '', conditionalBuy: false, supercoins: false, gst: false, autoCoupon: false, telegramToken: '', telegramChatId: '', notifyPlaced: true, notifyFailed: true, sound: false, imapHost: 'imap.hostinger.com', imapPort: 993, imapUser: '', imapPassword: '', flipkartProxy: '' },
  accounts: [],
  cards: [],
  selectedCardId: null,
  events: [],
  orders: [],
  presets: []
};

function incrementTargetBought(target, qty = 1) {
  if (!target) return;
  const state = readState();
  const idx = (state.targets || []).findIndex(
    (t) => (target.id && t.id === target.id) || (target.productId && t.productId === target.productId)
  );
  if (idx < 0) return;
  const t = state.targets[idx];
  const step = Math.max(1, Number(qty) || 1);
  t.boughtQty = (Number(t.boughtQty) || 0) + step;
  const maxQ = Number(t.maxQty) || 0;
  let disarmed = false;
  if (maxQ > 0 && t.boughtQty >= maxQ && t.active !== false) {
    t.active = false;
    disarmed = true;
  }
  writeState(state);
  cloudSync.recordLocalStateSaved(state);
  mainWindow?.webContents.send('snipe:state-synced', state);
  if (disarmed) {
    const msg = `🎯 Max Qty reached (${t.boughtQty}/${maxQ}) for ${t.name} · auto-disarmed`;
    emit({ kind: 'ok', text: msg });
    telegramAlert(msg, 'placed');
  }
}

function recordOrder({ orderRef, target, accountName, grandTotal }) {
  const state = readState();
  const entry = { orderRef: orderRef || null, targetName: target?.name || '', productId: target?.productId || '', accountName: accountName || 'browser', at: Date.now(), grandTotal: grandTotal || null };
  state.orders = [entry, ...(state.orders || [])].slice(0, 500);
  writeState(state);
  mainWindow?.webContents.send('snipe:orders', state.orders);
}

// In-memory state cache. Populated by hydrateState() on app-ready and mutated
// through writeState(); the disk file is refreshed via a 200 ms debounced
// atomic flush (tempfile + rename) so a crash mid-write can't corrupt state.
let currentState = null;
let flushTimer = null;
let flushInFlight = false;

// Sensitive fields (Telegram token + account cookies) are stored on disk via
// Electron safeStorage (Windows DPAPI / macOS Keychain / Linux keyring) so
// they aren't recoverable from a copied state file. In-memory currentState
// always holds plaintext; the transform runs at the disk boundary only.
const ENC_MARK = '__snipeEnc';
function encryptionAvailable() {
  try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
}
function encryptSensitive(value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return value;
  if (!encryptionAvailable()) return value;
  try {
    const plain = typeof value === 'string' ? value : JSON.stringify(value);
    return { [ENC_MARK]: true, cipher: safeStorage.encryptString(plain).toString('base64') };
  } catch { return value; }
}
function decryptSensitive(field, kind) {
  if (!field || typeof field !== 'object' || Array.isArray(field) || !field[ENC_MARK]) return field;
  if (!encryptionAvailable()) return null;
  try {
    const plain = safeStorage.decryptString(Buffer.from(field.cipher, 'base64'));
    return kind === 'json' ? JSON.parse(plain) : plain;
  } catch { return null; }
}

function serializeStateForDisk(state) {
  const clone = structuredClone(state);
  if (clone.settings?.telegramToken) {
    clone.settings.telegramToken = encryptSensitive(clone.settings.telegramToken);
  }
  if (clone.settings?.imapPassword) {
    clone.settings.imapPassword = encryptSensitive(clone.settings.imapPassword);
  }
  if (Array.isArray(clone.accounts)) {
    for (const account of clone.accounts) {
      if (Array.isArray(account.cookies) && account.cookies.length) {
        account.cookies = encryptSensitive(account.cookies);
      }
    }
  }
  // Encrypt full PAN + CVV per card; keep nickname/lastFour/expiry/network in
  // plaintext so the UI can render the card list without a decrypt round-trip.
  if (Array.isArray(clone.cards)) {
    for (const card of clone.cards) {
      if (card.number && typeof card.number === 'string') card.number = encryptSensitive(card.number);
      if (card.cvv && typeof card.cvv === 'string') card.cvv = encryptSensitive(card.cvv);
    }
  }
  return clone;
}

function deserializeStateFromDisk(state) {
  const tokenField = state?.settings?.telegramToken;
  if (tokenField && typeof tokenField === 'object' && tokenField[ENC_MARK]) {
    const dec = decryptSensitive(tokenField, 'string');
    state.settings.telegramToken = dec == null ? '' : dec;
  }
  const imapPwField = state?.settings?.imapPassword;
  if (imapPwField && typeof imapPwField === 'object' && imapPwField[ENC_MARK]) {
    const dec = decryptSensitive(imapPwField, 'string');
    state.settings.imapPassword = dec == null ? '' : dec;
  }
  if (Array.isArray(state?.accounts)) {
    for (const account of state.accounts) {
      if (account.cookies && !Array.isArray(account.cookies) && account.cookies[ENC_MARK]) {
        const dec = decryptSensitive(account.cookies, 'json');
        account.cookies = Array.isArray(dec) ? dec : [];
      }
    }
  }
  if (Array.isArray(state?.cards)) {
    for (const card of state.cards) {
      if (card.number && typeof card.number === 'object' && card.number[ENC_MARK]) {
        card.number = decryptSensitive(card.number, 'string') || '';
      }
      if (card.cvv && typeof card.cvv === 'object' && card.cvv[ENC_MARK]) {
        card.cvv = decryptSensitive(card.cvv, 'string') || '';
      }
    }
  }
  return state;
}

function hydrateState() {
  const target = stateFile();
  try {
    if (!fs.existsSync(target)) {
      const legacy = path.join(legacyUserData, 'snipe-state.json');
      if (legacy !== target && fs.existsSync(legacy)) fs.copyFileSync(legacy, target);
    }
  } catch (err) {
    console.error(`[Snipe/state] legacy migration failed — ${err.message}`);
  }
  if (fs.existsSync(target)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      const state = deserializeStateFromDisk({ ...defaults, ...parsed });
      state.targets = (state.targets || []).map((t, i) => ({ ...t, id: t.id || `target_${t.productId || i}` }));
      if (state.settings?.pmode) state.settings.paymentMode = state.settings.paymentMode || state.settings.pmode;
      currentState = state;
      return;
    } catch (err) {
      // Preserve the bad file for forensics instead of silently defaulting.
      try {
        const backup = `${target}.corrupt-${Date.now()}`;
        fs.copyFileSync(target, backup);
        console.error(`[Snipe/state] corrupt state backed up to ${backup} — ${err.message}`);
      } catch (backupErr) {
        console.error(`[Snipe/state] failed to back up corrupt state — ${backupErr.message}`);
      }
    }
  }
  currentState = structuredClone(defaults);
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flushStateNow(); }, 200);
}

function flushStateNow() {
  if (!currentState || flushInFlight) return;
  flushInFlight = true;
  try {
    const target = stateFile();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeStateForDisk(currentState), null, 2));
    fs.renameSync(tmp, target);
  } catch (err) {
    console.error(`[Snipe/state] flush failed — ${err.message}`);
  } finally {
    flushInFlight = false;
  }
}

function readState() {
  if (!currentState) hydrateState();
  return currentState;
}

function writeState(state) {
  currentState = state;
  flushStateNow();
}

function writeStateDebounced(state) {
  currentState = state;
  scheduleFlush();
}

function emit(event) {
  const state = readState();
  const stamped = { at: Date.now(), ...event };
  state.events = [stamped, ...(state.events || [])].slice(0, 100);
  writeStateDebounced(state);
  mainWindow?.webContents.send('snipe:event', stamped);
}

// Per-endpoint request budgets. AbortSignal.timeout throws AbortError once
// exceeded, letting a caller retry or move on instead of wedging a lane on a
// single hung POST during a drop.
const FETCH_TIMEOUT = { telegram: 5000, serviceability: 10000, login: 10000, checkout: 20000 };

async function telegramSend(text) {
  const settings = readState().settings || {};
  if (!settings.telegramToken || !settings.telegramChatId) {
    return { ok: false, error: 'Telegram token or chat id missing' };
  }
  try {
    const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(settings.telegramToken)}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: settings.telegramChatId, text }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT.telegram),
    });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
}

async function telegramAlert(text, kind) {
  const settings = readState().settings || {};
  const enabled = kind === 'placed' ? settings.notifyPlaced !== false : settings.notifyFailed !== false;
  if (!enabled || !settings.telegramToken || !settings.telegramChatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${encodeURIComponent(settings.telegramToken)}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: settings.telegramChatId, text }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT.telegram),
    });
  } catch (error) { emit({ kind: 'warn', text: `Telegram alert failed · ${error.message}` }); }
}

function cookieHeader(cookies) {
  return (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
}

function mergeSetCookies(context, setCookies, responseUrl) {
  if (!context || !setCookies?.length) return;
  const host = new URL(responseUrl).hostname;
  for (const raw of setCookies) {
    const pair = String(raw).split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    const existing = context.cookies.find((cookie) => cookie.name === name);
    if (existing) existing.value = value;
    else context.cookies.push({ name, value, domain: `.${host}`, path: '/' });
  }
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// ==========================================
// PROXY & CLOUDFLARE WARP SOCKS5 DISPATCHER
// ==========================================
function getOrCreateProxyAgent(proxyUrl) {
  if (!proxyUrl) return null;
  const trimmed = proxyUrl.trim();
  if (trimmed.startsWith('socks5://') || trimmed.startsWith('socks5h://') || trimmed.startsWith('socks://')) {
    const { Agent } = require('undici');
    const { SocksClient } = require('socks');
    const tls = require('tls');
    const parsed = new URL(trimmed);
    const proxyHost = parsed.hostname;
    const proxyPort = Number(parsed.port) || 1080;
    const auth = parsed.username ? { userId: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password || '') } : {};

    return new Agent({
      connect: (opts, callback) => {
        const port = Number(opts.port) || (opts.protocol === 'http:' ? 80 : 443);
        SocksClient.createConnection({
          proxy: { host: proxyHost, port: proxyPort, type: 5, ...auth },
          command: 'connect',
          destination: { host: opts.hostname || opts.host, port }
        }, (err, info) => {
          if (err) return callback(err);
          if (opts.protocol === 'https:') {
            const socket = tls.connect({
              socket: info.socket,
              servername: opts.servername || opts.hostname || opts.host
            });
            socket.once('secureConnect', () => callback(null, socket));
            socket.once('error', callback);
          } else {
            callback(null, info.socket);
          }
        });
      }
    });
  } else {
    const { ProxyAgent } = require('undici');
    return new ProxyAgent(trimmed);
  }
}

function rotateWarpService() {
  const { execSync } = require('child_process');
  try {
    console.log('[WARP] Rotating Cloudflare WARP proxy...');
    let rotated = false;
    try {
      execSync('warp-cli disconnect', { stdio: 'ignore' });
      execSync('warp-cli connect', { stdio: 'ignore' });
      rotated = true;
    } catch (cliErr) {
      console.warn('[WARP] warp-cli failed, trying service restart:', cliErr.message);
      try {
        execSync('net stop CloudflareWARP', { stdio: 'ignore' });
        execSync('net start CloudflareWARP', { stdio: 'ignore' });
        rotated = true;
      } catch {}
    }
    return { ok: true, rotated };
  } catch (err) {
    console.error('[WARP] Rotation failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Proxy-aware fetch for checkout/payment calls (FK_FETCH bridge path).
let _proxyUrl = '';
let _proxyAgent = null;
async function flipkartFetch(url, init = {}) {
  const proxy = (readState()?.settings?.flipkartProxy || '').trim();
  if (!proxy) return fetch(url, init);
  try {
    const { fetch: proxiedFetch } = require('undici');
    if (_proxyUrl !== proxy || !_proxyAgent) {
      _proxyAgent = getOrCreateProxyAgent(proxy);
      _proxyUrl = proxy;
    }
    return proxiedFetch(url, { ...init, dispatcher: _proxyAgent });
  } catch (e) {
    console.warn('[Snipe/proxy] dispatcher error, falling back to direct:', e.message);
    return fetch(url, init);
  }
}

// Separate proxy agent for serviceability POLLING only.
let _pollProxyUrl = '';
let _pollProxyAgent = null;
async function flipkartPollFetch(url, init = {}) {
  const proxy = (readState()?.settings?.pollProxy || '').trim();
  if (!proxy) return fetch(url, init);
  try {
    const { fetch: proxiedFetch } = require('undici');
    if (_pollProxyUrl !== proxy || !_pollProxyAgent) {
      _pollProxyAgent = getOrCreateProxyAgent(proxy);
      _pollProxyUrl = proxy;
    }
    return proxiedFetch(url, { ...init, dispatcher: _pollProxyAgent });
  } catch (e) {
    console.warn('[Snipe/poll-proxy] dispatcher error, falling back to direct:', e.message);
    return fetch(url, init);
  }
}

// Warm the Flipkart session by hitting the homepage so the rome API gets the
// K-ACTION/SN/T cookies it needs. Mirrors the Python tracker's _get_session().
// Warmup goes through the proxy when one is configured — if the proxy IP is
// flagged the warmup will also 403, which surfaces cleanly in the caller.
// Uses a desktop UA (same as Python's _WARM_UA) to match a real browser.
const WARM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// Flipkart's own custom UA for desktop web clients. Mixed msite/Mobile vs
// website/Desktop between warmup and poll is a bot signal — keep them aligned.
const FK_DESKTOP_UA = WARM_UA + ' FKUA/website/42/website/Desktop';
async function warmFlipkartSession() {
  try {
    const fetchFn = (readState()?.settings?.pollProxy || '').trim() ? flipkartPollFetch : flipkartFetch;
    const response = await fetchFn('https://www.flipkart.com', {
      method: 'GET',
      headers: { 'User-Agent': WARM_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    await persistLoginResponseCookies(response);
    const names = (await browserCookies()).map((c) => c.name);
    console.log(`[Snipe/warmup] Flipkart session warmed (HTTP ${response.status}) · cookies: ${names.join(', ')}`);
  } catch (e) {
    console.warn('[Snipe/warmup] Flipkart session warmup failed:', e.message);
  }
}

// Ring buffer of last N poll RTTs (ms) — powers the header sparkline. Not
// persisted; ephemeral to the running session.
const POLL_RTT_MAX = 60;
const pollRttBuffer = [];
function recordPollRtt(ms) {
  pollRttBuffer.push(ms);
  while (pollRttBuffer.length > POLL_RTT_MAX) pollRttBuffer.shift();
  mainWindow?.webContents.send('snipe:metrics', { pollRtt: pollRttBuffer.slice() });
}

async function pollServiceability(targets, pincode, depth = 0) {
  // Honor overload backoff before issuing a request — continued requests during
  // a 529 block extend recovery (empirically ~5s silence → clean 200).
  const cooldownMs = overloadRemainingMs();
  if (cooldownMs > 0) {
    throw new Error(`serviceability overload cooldown ${Math.ceil(cooldownMs / 1000)}s remaining`);
  }
  const body = JSON.stringify({
    requestContext: { products: targets.map((target) => ({ productId: target.productId })), marketplace: 'FLIPKART' },
    locationContext: { pincode: String(pincode) },
  });
  const started = Date.now();
  const response = await flipkartPollFetch(`https://${serviceabilityDC}.rome.api.flipkart.com/api/3/product/serviceability`, {
    method: 'POST',
    headers: {
      // Browser-realistic header set. Without these, undici defaults to its
      // own User-Agent (a bot signature) and omits Origin/Referer/Sec-Fetch-*,
      // which Flipkart Shield fingerprints as non-browser. The desktop UA
      // matches warmFlipkartSession() so Shield sees a consistent client
      // across cookie-bearing requests instead of a UA flip between warmup
      // and poll — another bot tell.
      'User-Agent': WARM_UA,
      'X-User-Agent': FK_DESKTOP_UA,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      Origin: 'https://www.flipkart.com',
      Referer: 'https://www.flipkart.com/',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-site',
      DNT: '1',
      Cookie: cookieHeader(await browserCookies()),
    },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT.serviceability),
  });
  recordPollRtt(Date.now() - started);
  let data = await response.json().catch(() => null);
  if ((!response || response.status === 429) && depth < 2) {
    try {
      const fbResp = await flipkartPollFetch('https://www.flipkart.com/api/3/product/serviceability', {
        method: 'POST',
        headers: {
          'User-Agent': WARM_UA,
          'X-User-Agent': FK_DESKTOP_UA,
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Content-Type': 'application/json',
          Origin: 'https://www.flipkart.com',
          Referer: 'https://www.flipkart.com/',
          'Sec-Fetch-Dest': 'empty',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Site': 'same-site',
          DNT: '1',
          Cookie: cookieHeader(await browserCookies()),
        },
        body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT.serviceability),
      });
      if (fbResp.ok) {
        response = fbResp;
        data = await response.json().catch(() => null);
      }
    } catch {}
  }
  if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change') {
    const next = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    if (next) serviceabilityDC = next;
    return [];
  }
  if (response.status === 403 && depth < 1) {
    console.warn('[Snipe/poll] 403 from serviceability - re-warming session and retrying');
    const currentPollProxy = (readState()?.settings?.pollProxy || '').trim();
    if (currentPollProxy.includes('40000') || currentPollProxy.includes('warp') || currentPollProxy.includes('127.0.0.1')) {
      console.log('[Snipe/poll] WARP proxy detected on 403; triggering auto IP rotation...');
      rotateWarpService();
      await delay(3000);
      _pollProxyUrl = '';
      _pollProxyAgent = null;
    }
    await warmFlipkartSession();
    return pollServiceability(targets, pincode, 1);
  }
  // 529 = Flipkart telling us to back off. Our tracker research proved:
  //   - rotating DC on 529 is HARMFUL (DC 3/4 trip Akamai cross-DC 403 wall)
  //   - continued requests during the block EXTEND recovery
  //   - 5s of silence reliably clears the WAF counter
  // So we stay on the current DC, escalate the ladder, and the entry guard
  // above skips subsequent polls until the backoff clears.
  if (response.status === 529) {
    triggerOverloadBackoff(`HTTP 529 on DC=${serviceabilityDC}`, response.headers.get('Retry-After'));
    throw new Error(`serviceability HTTP 529 on DC=${serviceabilityDC} · ${OVERLOAD_BACKOFF_MS[overloadStreak - 1]}ms backoff`);
  }
  if (!response.ok) throw new Error(`serviceability HTTP ${response.status} on DC=${serviceabilityDC}`);
  resetOverloadStreak();
  const responseObj = data?.RESPONSE || data?.response || {};
  const out = [];
  for (const target of targets) {
    const listing = responseObj[target.productId]?.listingSummary;
    if (!listing) continue;
    const serviceable = listing.serviceable === true
      || !!listing.deliveryInfo?.primaryOption?.text
      || (Array.isArray(listing.deliveryInfo?.fasterOptions) && listing.deliveryInfo.fasterOptions.length > 0);
    if (listing.available === true && serviceable) {
      // Check price guard BEFORE triggering checkout.
      // Often a different third-party seller is in stock at a price way higher than maxPrice.
      const currentPrice = Number(listing.pricing?.finalPrice?.value
        ?? listing.pricing?.finalPrice?.decimalValue
        ?? listing.pricing?.prices?.find((p) => p.priceType === 'FSP')?.value
        ?? 0);
      const effectiveMaxPrice = Number(target.maxPrice) || Number(readState().settings?.maxPrice) || 0;
      const globalAutoCoupon = readState().settings?.autoCoupon === true;
      const couponEnabled = target.autoCoupon === true || Boolean(target.couponCode) || (target.autoCoupon !== false && globalAutoCoupon);
      if (effectiveMaxPrice > 0 && currentPrice > 0 && currentPrice > effectiveMaxPrice) {
        if (!couponEnabled) {
          console.log(`[Snipe/poll] skipping ${target.name} · price ₹${currentPrice} exceeds max ₹${effectiveMaxPrice}`);
          continue;
        }
        console.log(`[Snipe/poll] ${target.name} pre-coupon ₹${currentPrice} > max ₹${effectiveMaxPrice} · allowing into checkout for coupon evaluation`);
      }

      // Dig into every known LID field in the serviceability response so we
      // never have to make a separate /api/4/page/fetch round-trip per account.
      // That round-trip (resolveListingId) causes 40+ concurrent fetches on a
      // hot-drop fanout → ECONNRESET → 'fetch failed' errors in all lanes.
      const lid =
        listing.listingId
        || listing.lid
        || listing.buyBoxListingId
        || listing.buyBoxLid
        || listing.listingSummary?.listingId
        || responseObj[target.productId]?.buyBoxLid
        || responseObj[target.productId]?.lid
        || null;
      out.push({ ...target, pollLid: lid, detectedPrice: currentPrice });
    }
  }
  return out;
}

async function browserCookies() {
  const cookies = await session.defaultSession.cookies.get({ url: 'https://www.flipkart.com' });
  return cookies.filter((cookie) => cookie.domain === 'flipkart.com' || cookie.domain.endsWith('.flipkart.com'));
}

const LOGIN_HEADERS = {
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Content-Type': 'application/json',
  Origin: 'https://www.flipkart.com',
  Referer: 'https://www.flipkart.com/',
  'X-User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/145.0.0.0 Safari/537.36 FKUA/website/42/website/Desktop',
};

function normalizeLoginId(raw) {
  const value = String(raw || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return value.toLowerCase();
  const phone = value.replace(/[\s()-]/g, '');
  if (/^\d{10}$/.test(phone)) return `+91${phone}`;
  if (/^91\d{10}$/.test(phone)) return `+${phone}`;
  return value;
}

function responseSetCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') return response.headers.getSetCookie();
  const raw = response.headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[^;,=\s]+\s*=)/) : [];
}

async function persistLoginResponseCookies(response) {
  for (const header of responseSetCookies(response)) {
    const parts = header.split(';').map((part) => part.trim()).filter(Boolean);
    const first = parts.shift();
    const separator = first?.indexOf('=');
    if (!first || separator < 1) continue;
    const details = {
      url: 'https://www.flipkart.com',
      name: first.slice(0, separator),
      value: first.slice(separator + 1),
      domain: '.flipkart.com',
      path: '/',
      secure: false,
      httpOnly: false,
    };
    for (const attribute of parts) {
      const [rawName, ...rawValue] = attribute.split('=');
      const name = rawName.toLowerCase();
      const value = rawValue.join('=').trim();
      if (name === 'domain' && value) details.domain = value;
      else if (name === 'path' && value) details.path = value;
      else if (name === 'secure') details.secure = true;
      else if (name === 'httponly') details.httpOnly = true;
      else if (name === 'max-age' && /^\d+$/.test(value)) details.expirationDate = Math.floor(Date.now() / 1000) + Number(value);
      else if (name === 'expires') {
        const timestamp = Date.parse(value);
        if (Number.isFinite(timestamp)) details.expirationDate = timestamp / 1000;
      }
    }
    try { await session.defaultSession.cookies.set(details); } catch {}
  }
}

// ── Batch login ────────────────────────────────────────────────────────────
// Each pending batch login gets its own isolated cookie jar so accounts don't
// share browser session state. Map key is the client-generated item id.
const batchLoginCtxs = new Map();

async function loginFetchCtx(ctx, pathname, body, depth = 0) {
  const cookieStr = ctx.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const url = `https://${ctx.dc}.rome.api.flipkart.com${pathname}`;
  const response = await flipkartFetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: { ...LOGIN_HEADERS, Cookie: cookieStr },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT.login),
  });
  mergeSetCookies(ctx, responseSetCookies(response), url);
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change' && depth < 3) {
    const nextDC = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    if (nextDC && nextDC !== ctx.dc) { ctx.dc = nextDC; return loginFetchCtx(ctx, pathname, body, depth + 1); }
  }
  return { response, data };
}

async function loginFetch(pathname, body, depth = 0) {
  const cookieHeader = (await browserCookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const dc = loginSession?.dc ?? 1;
  const response = await flipkartFetch(`https://${dc}.rome.api.flipkart.com${pathname}`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'manual',
    headers: { ...LOGIN_HEADERS, Cookie: cookieHeader },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT.login),
  });
  await persistLoginResponseCookies(response);
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change' && depth < 3) {
    const nextDC = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    if (nextDC && loginSession && nextDC !== loginSession.dc) {
      loginSession.dc = nextDC;
      return loginFetch(pathname, body, depth + 1);
    }
  }
  return { response, data };
}

async function endLoginSession({ restore = true } = {}) {
  const s = loginSession;
  loginSession = null;
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  if (restore && s.snapshot) await restoreLoginCookies(s.snapshot);
}

function armLoginTimeout() {
  if (!loginSession) return;
  if (loginSession.timer) clearTimeout(loginSession.timer);
  loginSession.timer = setTimeout(() => {
    console.warn('[Snipe/login] session timed out — restoring pre-login cookies');
    endLoginSession({ restore: true }).catch((err) => console.warn('[Snipe/login] timeout restore failed —', err?.message));
  }, LOGIN_TIMEOUT_MS);
}

async function clearLoginCookies() {
  const cookies = await browserCookies();
  let removed = 0;
  for (const cookie of cookies) {
    if (cookie.name === 'T' || cookie.name === 'Network-Type') continue;
    const domain = (cookie.domain || 'flipkart.com').replace(/^\./, '');
    try {
      await session.defaultSession.cookies.remove(`https://${domain}${cookie.path || '/'}`, cookie.name);
      removed++;
    } catch {}
  }
  return removed;
}

async function restoreLoginCookies(cookies) {
  await clearLoginCookies();
  for (const cookie of cookies || []) {
    try {
      const details = {
        url: `https://${(cookie.domain || 'flipkart.com').replace(/^\./, '')}${cookie.path || '/'}`,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
      };
      if (cookie.expirationDate) details.expirationDate = cookie.expirationDate;
      if (cookie.sameSite) details.sameSite = cookie.sameSite;
      await session.defaultSession.cookies.set(details);
    } catch {}
  }
}

async function prepareLoginSession() {
  if (!loginSession) {
    loginSession = { snapshot: await browserCookies(), requestId: null, phone: null, dc: 1, timer: null };
  } else {
    loginSession.dc = 1;
  }
  armLoginTimeout();
  await clearLoginCookies();
  const deviceId = Array.from({ length: 25 }, () => crypto.randomInt(0, 10)).join('');
  await session.defaultSession.cookies.set({ url: 'https://www.flipkart.com', name: 'T', value: deviceId, domain: '.flipkart.com', path: '/', secure: true });
  await session.defaultSession.cookies.set({ url: 'https://www.flipkart.com', name: 'Network-Type', value: '4g', domain: '.flipkart.com', path: '/', secure: true });
}

async function sendLoginOtp(rawPhone) {
  const phone = normalizeLoginId(rawPhone);
  if (!phone) throw new Error('Enter a mobile number or email address.');
  await prepareLoginSession();
  const status = await loginFetch('/api/6/user/signup/status', { loginId: [phone], supportAllStates: true });
  const accountStatus = status.data?.RESPONSE?.userDetails?.[phone];
  if (status.response.status === 200 && ['NOT_FOUND', 'NOT_REGISTERED'].includes(accountStatus)) {
    throw new Error(`Flipkart has no account for "${phone}".`);
  }
  const result = await loginFetch('/api/7/user/otp/generate', { loginId: phone });
  if (result.response.status !== 200) {
    const code = result.data?.errorCode || result.data?.RESPONSE?.errorCode;
    if (code === 'LOGIN_1004') throw new Error('Too many OTP requests — wait before trying again.');
    throw new Error(`Send OTP failed (${result.response.status}) ${result.data?.ERROR_MESSAGE || result.data?.RESPONSE?.errorMessage || ''}`.trim());
  }
  const requestId = result.data?.RESPONSE?.requestId || result.data?.requestId || result.data?.['REQUEST-ID'];
  if (!requestId) throw new Error('OTP sent but Flipkart returned no request ID.');
  loginSession.requestId = String(requestId);
  loginSession.phone = phone;
  armLoginTimeout();
  return { requestId: loginSession.requestId, emailMask: result.data?.RESPONSE?.emailMask, smsServers: result.data?.RESPONSE?.smsServers };
}

async function verifyLoginOtp(rawPhone, rawOtp, requestId) {
  const phone = normalizeLoginId(rawPhone);
  const otp = String(rawOtp || '').trim();
  if (!otp) throw new Error('Enter the OTP.');
  if (!requestId || requestId !== loginSession?.requestId || phone !== loginSession?.phone) throw new Error('This OTP request has expired. Send a new OTP.');
  const result = await loginFetch('/api/1/user/login/otp', { userId: phone, requestId, otp });
  if (![200, 302].includes(result.response.status)) throw new Error(`Verify OTP failed (${result.response.status}) ${result.data?.ERROR_MESSAGE || ''}`.trim());
  const errorMessage = result.data?.RESPONSE?.errorMessage || result.data?.RESPONSE?.error;
  if (errorMessage) throw new Error(String(errorMessage));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const cookies = await browserCookies();
  if (!cookies.some((cookie) => cookie.name === 'at' && cookie.value?.length >= 10)) throw new Error('OTP verified but no Flipkart session token was created.');
  return cookies;
}

function parseCookieHeader(raw) {
  return String(raw || '')
    .split(/;\s*/)
    .filter(Boolean)
    .map((part) => {
      const separator = part.indexOf('=');
      if (separator < 1) return null;
      const name = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (!name) return null;
      return {
        name,
        value,
        domain: '.flipkart.com',
        path: '/',
        secure: true,
        httpOnly: false,
        expirationDate: Math.floor(Date.now() / 1000) + 86400,
      };
    })
    .filter(Boolean);
}

function installElectronChromeBridge() {
  global.chrome = {
    cookies: { getAll: browserCookies },
    runtime: {
      sendMessage: async (message) => {
        if (!message) return { ok: false, error: 'Empty runtime message' };
        if (message.type === 'LOG') {
          emit({ kind: message.kind || 'info', text: message.text || '' });
          return { ok: true };
        }
        if (message.type === 'UPI_QR_READY') {
          emit({ kind: 'action', text: `[${message.accountName || 'browser'}] UPI QR ready · scan in the payment window` });
          mainWindow?.webContents.send('snipe:upi', message);
          return { ok: true };
        }
        if (message.type === 'ACCOUNT_SESSION_START') {
          checkoutContexts.set(message.ctxId, { cookies: message.cookies || [], accountId: message.accountId || null });
          return { ok: true };
        }
        if (message.type === 'ACCOUNT_SESSION_END') {
          const ctx = checkoutContexts.get(message.ctxId);
          const cookies = ctx?.cookies ? [...ctx.cookies] : [];
          checkoutContexts.delete(message.ctxId);
          return { ok: true, cookies };
        }
        if (message.type === 'FK_FETCH') {
          const ctx = checkoutContexts.get(message.ctxId);
          const cookies = ctx?.cookies?.length ? ctx.cookies : await browserCookies();
          const headers = { ...(message.headers || {}), Cookie: cookieHeader(cookies) };
          // Retry transient network failures up to 3 times. During a hot-drop
          // fanout with 40+ concurrent lanes, Flipkart load-balancers occasionally
          // reset connections (ECONNRESET) or time out. A single retry clears most
          // of these without burning the whole lane on a recoverable blip.
          const FK_MAX_ATTEMPTS = 3;
          let lastFetchErr;
          for (let fkAttempt = 0; fkAttempt < FK_MAX_ATTEMPTS; fkAttempt++) {
            if (fkAttempt > 0) {
              const backoffMs = 400 * fkAttempt;
              console.warn(`[Snipe/fetch] FK_FETCH retry ${fkAttempt}/${FK_MAX_ATTEMPTS - 1} · ${lastFetchErr?.message} · ${backoffMs}ms`);
              await delay(backoffMs);
            }
            try {
              // Use a shared undici Agent with keep-alive for checkout calls so TCP
              // connections are reused across the pipeline steps (initiateCheckout
              // → getPaymentToken → confirmOrder). Each new connection adds ~80ms
              // for TLS handshake; keep-alive eliminates that on steps 2 and 3.
              // Falls back to flipkartFetch (which handles checkout proxy) if undici
              // is unavailable or a checkout proxy is configured.
              let response;
              const checkoutProxy = (readState()?.settings?.flipkartProxy || '').trim();
              if (!checkoutProxy) {
                try {
                  const { fetch: undicicFetch, Agent } = require('undici');
                  if (!global._checkoutAgent) {
                    global._checkoutAgent = new Agent({
                      keepAliveTimeout: 30_000,
                      keepAliveMaxTimeout: 60_000,
                      connections: 250,
                      connect: { timeout: 15_000 },
                    });
                  }
                  response = await undicicFetch(message.url, {
                    method: message.method || 'GET',
                    headers,
                    body: message.body,
                    redirect: 'follow',
                    signal: AbortSignal.timeout(FETCH_TIMEOUT.checkout),
                    dispatcher: global._checkoutAgent,
                  });
                } catch (undiciErr) {
                  console.warn('[Snipe/fetch] undici Agent unavailable, falling back to direct fetch:', undiciErr.message);
                  response = await flipkartFetch(message.url, {
                    method: message.method || 'GET',
                    headers,
                    body: message.body,
                    redirect: 'follow',
                    signal: AbortSignal.timeout(FETCH_TIMEOUT.checkout),
                  });
                }
              } else {
                response = await flipkartFetch(message.url, {
                  method: message.method || 'GET',
                  headers,
                  body: message.body,
                  redirect: 'follow',
                  signal: AbortSignal.timeout(FETCH_TIMEOUT.checkout),
                });
              }
              const setCookies = typeof response.headers.getSetCookie === 'function'
                ? response.headers.getSetCookie()
                : [];
              if (ctx) mergeSetCookies(ctx, setCookies, message.url);
              return {
                ok: true,
                status: response.status,
                statusText: response.statusText,
                finalUrl: response.url,
                bodyText: await response.text(),
              };
            } catch (err) {
              lastFetchErr = err;
              const causeText = err.cause ? ` (${err.cause.message || err.cause.code || err.cause})` : '';
              console.warn(`[Snipe/fetch] attempt ${fkAttempt + 1} failed: ${err.message}${causeText}`);
              const retryable = err.name === 'AbortError'
                || /ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed|network|socket/i.test(err.message)
                || /ECONNRESET|ENOTFOUND|ETIMEDOUT|other side closed|client network socket disconnected/i.test(err.cause?.message || '');
              if (!retryable) break;
            }
          }
          const detail = lastFetchErr?.cause?.message
            ? `${lastFetchErr.message}: ${lastFetchErr.cause.message}`
            : (lastFetchErr?.message || 'FK_FETCH failed');
          return { ok: false, error: detail };
        }
        return { ok: true };
      },
    },
  };
}

async function loadCheckoutEngine() {
  if (!engineReady) {
    installElectronChromeBridge();
    engineReady = (async () => {
      const schema = await import('./engine/schema.js');
      DC_POOL = schema.DC_POOL;
      const co = await import('./engine/checkout.js');
      runCheckout = co.runCheckout;
      return co;
    })();
  }
  return engineReady;
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Target…', accelerator: 'CmdOrCtrl+N', click: () => mainWindow?.webContents.executeJavaScript(`document.getElementById('url')?.focus()`) },
        { label: 'Import Data…', click: async () => { const win = mainWindow; if (!win) return; const result = await ipcMain._invokeHandlerForTest?.('data:import-extension') || null; if (!result) win.webContents.send('snipe:menu', { action: 'import' }); } },
        { label: 'Export Data…', click: () => mainWindow?.webContents.send('snipe:menu', { action: 'export' }) },
        { type: 'separator' },
        { label: 'Engage / Stop', accelerator: 'CmdOrCtrl+E', click: () => mainWindow?.webContents.send('snipe:menu', { action: 'engage-toggle' }) },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      role: 'window',
      submenu: [{ role: 'minimize' }, ...(isMac ? [{ role: 'zoom' }] : []), { role: 'close' }],
    },
    {
      role: 'help',
      submenu: [
        { label: 'About Snipe Desktop', click: () => dialog.showMessageBox(mainWindow, { type: 'info', title: 'Snipe Desktop', message: `Snipe Desktop ${app.getVersion()}`, detail: 'Parallel Flipkart flash-checkout control surface.\n\nAll state is stored locally and sensitive fields (Telegram token, account cookies) are encrypted with the OS keychain via Electron safeStorage.' }) },
        { label: 'Architecture Notes', click: () => shell.openPath(path.join(__dirname, 'README.md')) },
        { label: 'Open State Folder', click: () => shell.openPath(app.getPath('userData')) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  mainWindow = new BrowserWindow({ width: 1260, height: 860, minWidth: 960, minHeight: 680,
    backgroundColor: '#07090e', icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
    } });
  if (app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toLowerCase();
      if (key === 'f12' || ((input.control || input.meta) && input.shift && (key === 'i' || key === 'j' || key === 'c'))) {
        event.preventDefault();
      }
    });
  }
  mainWindow.loadFile('index.html');
  // Hide-to-tray on close: keep the poller alive in the background.
  mainWindow.on('close', (event) => {
    if (isQuitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
  });
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createMainWindow(); return; }
  if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide();
  else { mainWindow.show(); mainWindow.focus(); }
}

function createTray() {
  if (tray) return;
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    tray = new Tray(img.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, 'icon.ico')) : img);
    tray.setToolTip('Snipe Desktop');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show / Hide', click: toggleWindow },
      { type: 'separator' },
      { label: 'Engage / Stop', click: () => mainWindow?.webContents.send('snipe:menu', { action: 'engage-toggle' }) },
      { label: 'Stop All Lanes', click: () => mainWindow?.webContents.send('snipe:menu', { action: 'stop-all' }) },
      { type: 'separator' },
      { label: 'Quit', click: () => { isQuitting = true; app.quit(); } },
    ]));
    tray.on('click', toggleWindow);
  } catch (err) {
    console.warn('[Snipe/tray] failed to create tray icon —', err.message);
    tray = null;
  }
}

function isPaymentUrl(url) {
  try {
    const parsed = new URL(url);
    return /(^|\.)flipkart\.com$/.test(parsed.hostname) && /\/payments?(\/|\?|$)/i.test(parsed.pathname + parsed.search);
  } catch { return false; }
}

function openPaymentWindow(target, url, upiPending = null) {
  const existing = paymentWindows.get(target.id);
  if (existing && !existing.isDestroyed()) {
    existing.loadURL(url);
    existing.focus();
    return existing;
  }
  const partition = `persist:snipe-payment-${String(target.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const paymentSession = session.fromPartition(partition);
  const win = new BrowserWindow({
    width: 1150,
    height: 820,
    title: `Snipe · Payment · ${target.name}`,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, partition }
  });
  paymentWindows.set(target.id, win);
  registerProductWindow(target.productId, `pay:${target.id}`);
  win.on('closed', () => {
    paymentWindows.delete(target.id);
    unregisterProductWindow(target.productId, `pay:${target.id}`);
  });
  win.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    if (isPaymentUrl(popupUrl)) { openPaymentWindow(target, popupUrl); return { action: 'deny' }; }
    shell.openExternal(popupUrl);
    return { action: 'deny' };
  });
  win.webContents.on('did-finish-load', () => {
    if (!upiPending) return;
    // Let Flipkart render its own QR. Bail as soon as the page navigates away
    // from /payments, only match real buttons (not arbitrary divs/spans), and
    // cap attempts so the clicker can't run indefinitely.
    win.webContents.executeJavaScript(`(() => {
      if (window.__snipeUqiAutomation) return;
      window.__snipeUqiAutomation = true;
      let attempts = 0;
      const timer = setInterval(() => {
        attempts++;
        if (!/\\/payments?(\\/|\\?|$)/i.test(location.pathname + location.search)) { clearInterval(timer); return; }
        const elements = [...document.querySelectorAll('button,[role="button"]')];
        const showQr = elements.find((el) => /^\\s*(show|view|generate)\\s+(upi\\s+)?qr\\s*$/i.test(el.innerText || el.textContent || ''));
        if (showQr) { showQr.click(); clearInterval(timer); return; }
        const upi = elements.find((el) => /^\\s*upi\\s*$/i.test(el.innerText || el.textContent || ''));
        if (upi && attempts % 4 === 0) upi.click();
        if (attempts > 30) clearInterval(timer);
      }, 500);
    })()`);
  });
  const cookies = target.accountCookies || [];
  Promise.all(cookies.map((cookie) => {
    const domain = (cookie.domain || 'flipkart.com').replace(/^\./, '');
    return paymentSession.cookies.set({
      url: `${cookie.secure === false ? 'http' : 'https'}://${domain}${cookie.path || '/'}`,
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || '/',
      secure: cookie.secure !== false,
      httpOnly: !!cookie.httpOnly,
    }).catch(() => {});
  })).finally(() => win.loadURL(url));
  emit({ kind: 'hit', text: `Payment page opened separately for ${target.name}` });
  return win;
}

function openTarget(target) {
  const win = new BrowserWindow({ width: 1100, height: 780, title: `Snipe · ${target.name}`, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  targetWindows.set(target.id, win);
  win.on('closed', () => targetWindows.delete(target.id));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isPaymentUrl(url)) return;
    event.preventDefault();
    openPaymentWindow(target, url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isPaymentUrl(url)) { openPaymentWindow(target, url); return { action: 'deny' }; }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadURL(target.url);
  emit({ kind: 'action', text: `Opened ${target.name} in lane ${target.lane}` });
}

function effectiveTargetConfig(target = null, config = {}) {
  const t = target || {};
  const paymentMode = (typeof t.paymentMode === 'string' && t.paymentMode.trim()) ? t.paymentMode.trim() : (config.paymentMode || 'off');
  const quantity = (Number(t.quantity) > 0) ? Math.max(1, Math.min(10, Number(t.quantity))) : Math.max(1, Number(config.quantity) || 1);
  const pincode = (typeof t.pincode === 'string' && /^\d{6}$/.test(t.pincode.trim())) ? t.pincode.trim() : (config.pincode || '');
  const bank = (typeof t.bank === 'string' && t.bank.trim()) ? t.bank.trim() : (config.bank || '');
  const vpa = (typeof t.vpa === 'string' && t.vpa.trim()) ? t.vpa.trim() : (config.vpa || '');
  const addressId = (typeof t.addressId === 'string' && t.addressId.trim()) ? t.addressId.trim() : (config.addressId || '');
  const maxPrice = Number(t.maxPrice) || Number(config.maxPrice) || 0;
  const supercoins = typeof t.supercoins === 'boolean' ? t.supercoins : !!config.supercoins;
  const gst = typeof t.gst === 'boolean' ? t.gst : !!config.gst;
  const autoCoupon = typeof t.autoCoupon === 'boolean' ? t.autoCoupon : !!config.autoCoupon;
  const couponCode = String(t.couponCode || '').trim();
  const cardId = (typeof t.cardId === 'string' && t.cardId.trim()) ? t.cardId.trim() : null;
  return {
    ...config,
    paymentMode,
    quantity,
    pincode,
    bank,
    vpa,
    addressId,
    maxPrice,
    supercoins,
    gst,
    autoCoupon,
    couponCode,
    cardId,
  };
}

function checkoutConfig(config = {}, target = null) {
  const eff = effectiveTargetConfig(target, config);
  const out = {
    pmode: eff.paymentMode || 'off',
    pincode: eff.pincode || '',
    qty: Math.max(1, Number(eff.quantity) || 1),
    poll_interval: Number(eff.pollInterval) || 3,
    bank: eff.bank || '',
    vpa: eff.vpa || '',
    addressId: eff.addressId || '',
    addressPincode: eff.addressPincode || eff.pincode || '',
    conditional_buy: !!eff.conditionalBuy,
    supercoins_apply: !!eff.supercoins,
    GST_apply: !!eff.gst,
    autoCoupon: !!eff.autoCoupon,
    couponCode: eff.couponCode || '',
    affid: eff.affiliateId || 'growthte',
    affExtParam2: eff.affiliateExtParam || '1215048',
    deferUpi: eff.paymentMode === 'upi',
    maxPrice: Number(eff.maxPrice) || 0,
  };
  if (out.pmode === 'creditcard') {
    const state = readState();
    const wantCardId = eff.cardId || state.selectedCardId;
    const card = (state.cards || []).find((c) => c.id === wantCardId);
    if (card && card.number && card.expiry && card.cvv) {
      out.card = { number: card.number, expiry: card.expiry, cvv: card.cvv };
    }
  }
  return out;
}

function openUpiWindow(target, pending) {
  const existing = upiWindows.get(target.id);
  if (existing && !existing.isDestroyed()) { existing.focus(); return existing; }
  const win = new BrowserWindow({ width: 430, height: 650, title: `Snipe · UPI QR · ${target.name}`, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  upiWindows.set(target.id, win);
  registerProductWindow(target.productId, `upi:${target.id}`);
  win.on('closed', () => {
    upiWindows.delete(target.id);
    unregisterProductWindow(target.productId, `upi:${target.id}`);
  });
  win.loadFile('upi.html');
  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript(`window.renderUpi(${JSON.stringify({
      accountName: target.name,
      qrCode: pending.qr_code || '',
      upiIntent: pending.upi_intent || '',
      pollingText: pending.polling_text || 'Scan to pay',
      expiry: pending.expiry_time || '',
    })})`);
  });
  return win;
}

function pushUpiStatus(paymentTarget, payload) {
  const win = upiWindows.get(paymentTarget.id);
  if (win && !win.isDestroyed()) {
    win.webContents.executeJavaScript(`window.snipeUpiUpdate(${JSON.stringify(payload)})`).catch(() => {});
  }
  mainWindow?.webContents.send('snipe:upi-status', { targetId: paymentTarget.id, ...payload });
}

async function pollUpiCompletion(paymentTarget, pending, account) {
  const engine = await loadCheckoutEngine();
  try {
    const result = await engine.completeUpiPayment(pending, account);
    if (result?.ok && result.headless) {
      pushUpiStatus(paymentTarget, { kind: 'success', orderRef: result.orderRef || null });
      const win = upiWindows.get(paymentTarget.id);
      if (win && !win.isDestroyed()) setTimeout(() => { if (!win.isDestroyed()) win.close(); }, 3000);
      const msg = `UPI order placed · ${paymentTarget.name}${result.orderRef ? ` · ${result.orderRef}` : ''}`;
      emit({ kind: 'ok', text: msg });
      telegramAlert(`UPI order placed\n${paymentTarget.name}${result.orderRef ? `\nOrder: ${result.orderRef}` : ''}`, 'placed');
      recordOrder({ orderRef: result.orderRef, target: paymentTarget, accountName: account?.name || 'browser', grandTotal: null });
      incrementTargetBought(paymentTarget, paymentTarget._orderQty || 1);
      unregisterProductWindow(paymentTarget.productId, `upi:${paymentTarget.id}`);
      unregisterProductWindow(paymentTarget.productId, `pay:${paymentTarget.id}`);
      productRestockCooldownUntil.set(paymentTarget.productId, Date.now() + HEADLESS_RESTOCK_COOLDOWN_MS);
    } else {
      const reason = result?.reason || 'UPI payment did not complete';
      pushUpiStatus(paymentTarget, { kind: 'failed', reason });
      emit({ kind: 'err', text: `UPI payment failed · ${paymentTarget.name} · ${reason}` });
      telegramAlert(`UPI payment failed\n${paymentTarget.name}\n${reason}`, 'failed');
      unregisterProductWindow(paymentTarget.productId, `upi:${paymentTarget.id}`);
    }
  } catch (err) {
    pushUpiStatus(paymentTarget, { kind: 'failed', reason: err.message });
    emit({ kind: 'err', text: `UPI polling error · ${paymentTarget.name} · ${err.message}` });
    unregisterProductWindow(paymentTarget.productId, `upi:${paymentTarget.id}`);
  }
}

function broadcastLanes() {
  mainWindow?.webContents.send('snipe:lanes', [...laneStates.values()]);
}
function updateLane(id, patch) {
  const previous = laneStates.get(id) || { id, phase: 'queued', startedAt: Date.now() };
  laneStates.set(id, { ...previous, ...patch, id });
  broadcastLanes();
}
function clearLanes() { laneStates.clear(); broadcastLanes(); }

// Classify a checkout error string into a short tag for the lane UI.
// Tags are shown as colored badges so users can tell at a glance whether
// a failure was a network blip, stock miss, auth expiry, or rate limit.
function classifyCheckoutError(msg = '') {
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network|socket/i.test(msg)) return 'NETWORK';
  if (/not available|not serviceable|out of stock|no listing/i.test(msg)) return 'STOCK';
  if (/not logged in|401|session expired|auth/i.test(msg)) return 'AUTH';
  if (/429|rate.?limit/i.test(msg)) return 'RATE';
  if (/price guard/i.test(msg)) return 'PRICE';
  return 'ERR';
}

// Spread lanes across Flipkart DCs so N concurrent identical POSTs during a
// drop aren't all hitting the same shard (which returns 500 under load and
// signals a bot pattern). Random per-fanout offset so consecutive drops
// don't hit the same rotation. DC_POOL is loaded from engine/schema.js.
async function runParallelCheckout(targets, config) {
  await loadCheckoutEngine();
  const state = readState();
  // Deduplicate accounts by normalized name (keep newest capturedAt/updatedAt, preserve lastAddressId)
  // so duplicate login + batch-otp entries for the same Flipkart account NEVER fire twice on a drop!
  const rawAccounts = state.accounts || [];
  const acctByKey = new Map();
  for (const a of rawAccounts) {
    const nk = String(a?.name || a?.phone || a?.email || a?.id || '').trim().toLowerCase();
    if (!nk) continue;
    const prev = acctByKey.get(nk);
    if (!prev) {
      acctByKey.set(nk, a);
    } else {
      const prevTs = Number(prev.updatedAt || prev.capturedAt || 0);
      const curTs = Number(a.updatedAt || a.capturedAt || 0);
      if (curTs >= prevTs) {
        acctByKey.set(nk, (!a.lastAddressId && prev.lastAddressId) ? { ...a, lastAddressId: prev.lastAddressId } : a);
      } else if (!prev.lastAddressId && a.lastAddressId) {
        acctByKey.set(nk, { ...prev, lastAddressId: a.lastAddressId });
      }
    }
  }
  const accounts = Array.from(acctByKey.values()).sort((a, b) => {
    const rank = (x) => (x.health === 'live' ? 0 : x.health === 'expired' ? 2 : 1);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return Number(b.lastWarmedAt || b.capturedAt || 0) - Number(a.lastWarmedAt || a.capturedAt || 0);
  });
  if (accounts.length < rawAccounts.length) {
    emit({ kind: 'info', text: `Deduplicated ${rawAccounts.length - accounts.length} duplicate account entry${rawAccounts.length - accounts.length === 1 ? '' : 's'} before checkout` });
  }
  // Snapshot the active Electron session once. Passing a private cookie jar to
  // every job prevents parallel targets from observing a session mutation made
  // by another checkout attempt.
  const sessionCookies = accounts.length ? null : await browserCookies();
  // Per-target maxQty budget tracker (prevents over-buying across parallel accounts)
  const targetBudgets = new Map();
  const seenTargetPids = new Set();
  const eligibleTargets = targets.filter((t) => {
    const pidKey = String(t.productId || t.id || '').trim().toUpperCase();
    if (pidKey && seenTargetPids.has(pidKey)) return false;
    if (pidKey) seenTargetPids.add(pidKey);
    const maxQ = Number(t.maxQty) || 0;
    const bought = Number(t.boughtQty) || 0;
    if (maxQ > 0 && bought >= maxQ) {
      emit({ kind: 'info', text: `Skipped ${t.name} · maxQty already reached (${bought}/${maxQ})` });
      return false;
    }
    if (maxQ > 0) {
      targetBudgets.set(t.productId || t.id, { remaining: maxQ - bought, reserved: 0, maxQty: maxQ });
    }
    return true;
  });

  const jobs = accounts.length
    ? eligibleTargets.flatMap((target) => accounts.map((account) => ({ target, account })))
    : eligibleTargets.map((target) => ({
        target,
        account: { id: `browser-${target.id}`, name: 'current session', cookies: [...sessionCookies] },
      }));
  const seenJobs = new Set();
  const uniqueJobs = jobs.filter((job) => {
    const key = `${job.target.productId || job.target.id}:${job.account?.id || 'browser'}`;
    if (seenJobs.has(key)) return false;
    seenJobs.add(key);
    return true;
  });
  if (uniqueJobs.length !== jobs.length) {
    emit({ kind: 'info', text: `Skipped ${jobs.length - uniqueJobs.length} duplicate checkout lane${jobs.length - uniqueJobs.length === 1 ? '' : 's'}` });
  }
  jobs.splice(0, jobs.length, ...uniqueJobs);
  const dcOffset = Math.floor(Math.random() * DC_POOL.length);
  jobs.forEach((job, i) => {
    job.startDc = DC_POOL[(i + dcOffset) % DC_POOL.length];
    job.jobId = `${job.target.productId || job.target.id}:${job.account?.id || 'browser'}`;
    const label = job.account ? `${job.target.name} · ${job.account.name}` : job.target.name;
    updateLane(job.jobId, { label, phase: 'queued', detail: `DC=${job.startDc}`, startedAt: Date.now() });
  });
  // On tracker-detected hot drops we uncap parallelism: 20+ accounts queued
  // behind parallelism=2 means the last account fires 20+ seconds after the
  // first, long after stock is gone. Shield safety is preserved by the DC
  // spread across accounts (`job.startDc` above) plus the per-lane jitter
  // (40-120ms) added when a worker picks up its job — so N accounts hit N
  // different DCs offset by tens of ms rather than N identical POSTs at t=0.
  // Cold/manual runs still respect the configured `parallelism`.
  const configuredCap = Math.max(1, Number(config.parallelism) || 1);
  const limit = config.hotDrop
    ? Math.max(1, Math.min(jobs.length, 10))
    : Math.max(1, Math.min(configuredCap, jobs.length || 1));
  if (config.hotDrop && jobs.length > limit) {
    emit({ kind: 'action', text: `Hot drop · queueing ${jobs.length} lanes across ${limit} concurrent pipelines` });
  }
  let cursor = 0;
  const worker = async (lane) => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const label = job.account ? `${job.target.name} · ${job.account.name}` : job.target.name;
      const coCfg = checkoutConfig(config, job.target);
      const tKey = job.target.productId || job.target.id;
      const budget = targetBudgets.get(tKey);
      let reservedUnits = 0;
      if (budget) {
        if (budget.remaining - budget.reserved <= 0) {
          updateLane(job.jobId, { phase: 'done', detail: `maxQty cap (${budget.maxQty})` });
          continue;
        }
        reservedUnits = Math.min(coCfg.qty, budget.remaining - budget.reserved);
        coCfg.qty = Math.max(1, reservedUnits);
        budget.reserved += reservedUnits;
      }
      const laneJitterMs = 40 + Math.floor(Math.random() * 81);
      await delay(laneJitterMs);
      const couponTag = (coCfg.autoCoupon || coCfg.couponCode) ? ' · 🎟coupon' : '';
      updateLane(job.jobId, { phase: 'running', detail: `lane ${lane} · ${coCfg.pmode}×${coCfg.qty}${couponTag}` });
      emit({ kind: 'action', text: `Lane ${lane} starting ${label} · ${coCfg.pmode} qty=${coCfg.qty}${couponTag} · DC=${job.startDc}` });
      let orderConfirmedOrPending = false;
      const laneCtrl = new AbortController();
      activeLaneControllers.set(job.jobId, laneCtrl);
      try {
        emit({ kind: 'action', text: `Checkout flow started · ${label}` });
        const result = await runCheckout(job.target, coCfg, job.account, { startDc: job.startDc, hotDrop: !!config.hotDrop, signal: laneCtrl.signal });
        if (result?.openTab?.target) {
          orderConfirmedOrPending = true;
          const paymentTarget = { ...job.target, id: `${job.target.productId}:${job.account?.id || 'browser'}`, name: label, accountCookies: job.account?.cookies || [], _orderQty: coCfg.qty };
          openPaymentWindow(paymentTarget, result.openTab.target);
          updateLane(job.jobId, { phase: 'payment', detail: 'manual page opened' });
        } else if (result?.upiPending) {
          orderConfirmedOrPending = true;
          const paymentTarget = { ...job.target, id: `${job.target.productId}:${job.account?.id || 'browser'}`, name: label, accountCookies: job.account?.cookies || [], _orderQty: coCfg.qty };
          const paymentUrl = `https://www.flipkart.com/payments?isRevampedDesktopView=true&token=${encodeURIComponent(result.upiPending.token || '')}`;
          openPaymentWindow(paymentTarget, paymentUrl, result.upiPending);
          openUpiWindow(paymentTarget, result.upiPending);
          emit({ kind: 'action', text: `Flipkart payment page and dedicated UPI QR opened for ${label}` });
          updateLane(job.jobId, { phase: 'upi', detail: 'QR delivered' });
          pollUpiCompletion(paymentTarget, result.upiPending, job.account)
            .then(() => updateLane(job.jobId, { phase: 'done', detail: 'UPI paid' }))
            .catch((err) => updateLane(job.jobId, { phase: 'error', detail: err.message }));
        }
        if (result?.headless) {
          orderConfirmedOrPending = true;
          if (budget) {
            budget.remaining = Math.max(0, budget.remaining - reservedUnits);
            budget.reserved = Math.max(0, budget.reserved - reservedUnits);
          }
          incrementTargetBought(job.target, coCfg.qty);
          // Short restock cooldown instead of permanent lock so wave-2 restocks / maxQty > 1 continue cleanly
          productRestockCooldownUntil.set(job.target.productId, Date.now() + HEADLESS_RESTOCK_COOLDOWN_MS);
          const couponLine = result.appliedCoupons?.length ? `\nCoupons: ${result.appliedCoupons.join(', ')}` : '';
          const text = result.orderRef
            ? `Order confirmed\n${label}\nOrder: ${result.orderRef}${couponLine}`
            : `Order submitted and confirmed\n${label}\nOrder ID unavailable in response; verify in Flipkart Orders`;
          emit({ kind: 'ok', text: text.replace(/\n/g, ' · ') });
          const tgText = result.orderRef
            ? `✅ ORDER PLACED\nAccount: ${job.account?.name || 'current session'}\nProduct: ${job.target.name} (×${coCfg.qty})\nOrder: ${result.orderRef}\nAmount: ₹${result.grandTotal ?? '?'}${couponLine}`
            : `✅ ORDER SUBMITTED\nAccount: ${job.account?.name || 'current session'}\nProduct: ${job.target.name} (×${coCfg.qty})\n(Order ID unavailable — check Flipkart Orders)`;
          telegramAlert(tgText, 'placed');
          updateLane(job.jobId, { phase: 'done', detail: result.orderRef || 'placed' });
          recordOrder({ orderRef: result.orderRef, target: job.target, accountName: job.account?.name, grandTotal: result.grandTotal });
        }
        else if (!result?.openTab && !result?.upiPending) {
          emit({ kind: 'hit', text: `Checkout ready: ${label}` });
          updateLane(job.jobId, { phase: 'done', detail: 'ready' });
        }
      } catch (error) {
        if (budget && !orderConfirmedOrPending) {
          budget.reserved = Math.max(0, budget.reserved - reservedUnits);
        }
        const reason = error?.message || String(error);
        if (error?.name === 'LaneAbortError' || laneCtrl.signal.aborted) {
          emit({ kind: 'warn', text: `Stopped lane: ${label}` });
          updateLane(job.jobId, { phase: 'error', detail: 'stopped by user', errorKind: 'STOPPED' });
        } else {
          const errorKind = classifyCheckoutError(reason);
          emit({ kind: 'err', text: `Failed: ${label} · [${errorKind}] ${reason}` });
          telegramAlert(`❌ Checkout failed\nAccount: ${job.account?.name || 'current session'}\nProduct: ${job.target.name}\n[${errorKind}] ${reason}`, 'failed');
          updateLane(job.jobId, { phase: 'error', detail: reason, errorKind });
        }
      } finally {
        activeLaneControllers.delete(job.jobId);
        // Persist refreshed session cookies (at/fk_ts etc.) back onto the saved
        // account so logins survive Flipkart's periodic token rotation.
        const accountId = job.account?.id;
        if (accountId && !String(accountId).startsWith('browser-')
            && Array.isArray(job.account.cookies) && job.account.cookies.length) {
          const current = readState();
          const idx = (current.accounts || []).findIndex((a) => a.id === accountId);
          if (idx >= 0) {
            current.accounts[idx] = { ...current.accounts[idx], cookies: job.account.cookies };
            writeState(current);
          }
        }
      }
    }
  };
  const workers = Array.from({ length: limit }, async (_, index) => {
    await delay(index * 60);
    return worker(index + 1);
  });
  await Promise.all(workers);
  emit({ kind: 'ok', text: `Parallel checkout run complete · ${jobs.length} job${jobs.length === 1 ? '' : 's'}` });
}

async function runTrackingLoop(targets, config, runId) {
  const initialState = readState();
  const initialConfig = { ...config, ...initialState.settings };
  const pincode = String(initialConfig.pincode || '').trim();
  if (!/^\d{6}$/.test(pincode)) {
    emit({ kind: 'err', text: 'Tracking paused · enter a valid 6-digit delivery pincode' });
    return;
  }
  emit({ kind: 'action', text: `API tracking active · ${targets.length} target${targets.length === 1 ? '' : 's'} · every ${initialConfig.pollInterval || 3}s · ${pincode}` });
  await warmFlipkartSession();
  let emptyPolls = 0;
  // Debounce the failure log — under a persistent block the same error fires
  // every tick and floods the event panel with 100+ identical lines. Emit on
  // the first failure of a streak, then once every 10 consecutive, then once
  // when the tracker recovers. Dedupe on the error class (HTTP status / network
  // category) rather than the full message, so DC rotation on 529 — which
  // changes the DC numbers in every tick's message — doesn't defeat the limiter.
  let failStreak = 0;
  let lastFailClass = '';
  const classifyFailure = (message) => {
    const m = message.match(/HTTP (\d+)/);
    if (m) return `http_${m[1]}`;
    if (/timeout|aborted/i.test(message)) return 'timeout';
    if (/fetch failed|network|ECONNRESET|ENOTFOUND/i.test(message)) return 'network';
    return 'other';
  };
  const emitPollFailure = (message) => {
    failStreak += 1;
    const classKey = classifyFailure(message);
    if (failStreak === 1 || classKey !== lastFailClass || failStreak % 10 === 0) {
      emit({ kind: 'warn', text: `API poll failed · ${message}${failStreak > 1 ? ` (×${failStreak})` : ''}` });
    }
    lastFailClass = classKey;
  };
  const clearPollFailure = () => {
    if (failStreak > 0) {
      emit({ kind: 'info', text: `API poll recovered after ${failStreak} consecutive failure${failStreak === 1 ? '' : 's'}` });
    }
    failStreak = 0;
    lastFailClass = '';
  };
  while (trackingActive && trackingRunId === runId) {
    // Auto-rearm: if we've been pinned at max-backoff for too long, re-warm the
    // Flipkart session to break a stale-cookie / IP-block 529 cycle. Fires at
    // most once per max-streak episode; resets after the first successful 200.
    if (overloadAutoWarmScheduledAt > 0 && Date.now() >= overloadAutoWarmScheduledAt) {
      overloadAutoWarmScheduledAt = 0;
      emit({ kind: 'info', text: 'Persistent 529 block detected · auto-rewarming Flipkart session…' });
      try {
        await warmFlipkartSession();
        resetOverloadStreak();
        emit({ kind: 'info', text: 'Session rewarmed · backoff cleared · resuming poll…' });
      } catch (warmErr) {
        emit({ kind: 'warn', text: `Auto-rewarm failed · ${warmErr.message}` });
      }
    }
    try {
      // Reload the watchlist every cycle so targets added while engaged are
      // included without stopping/restarting the tracker.
      const liveState = readState();
      const liveTargets = (liveState.targets || []).filter((t) => {
        if (t.active === false) return false;
        const maxQ = Number(t.maxQty) || 0;
        if (maxQ > 0 && (Number(t.boughtQty) || 0) >= maxQ) return false;
        return true;
      });
      const liveConfig = { ...config, ...liveState.settings };
      const targetKey = (items) => items.map((item) => item.productId || item.id).join('|');
      if (targetKey(liveTargets) !== targetKey(targets)) {
        targets = liveTargets;
        emit({ kind: 'info', text: `Watchlist updated · ${targets.length} active target${targets.length === 1 ? '' : 's'}` });
      }
      const livePincode = String(liveConfig.pincode || '').trim();
      const byPincode = new Map();
      for (const t of targets) {
        const pin = (typeof t.pincode === 'string' && /^\d{6}$/.test(t.pincode.trim())) ? t.pincode.trim() : livePincode;
        if (!/^\d{6}$/.test(pin)) continue;
        if (!byPincode.has(pin)) byPincode.set(pin, []);
        byPincode.get(pin).push(t);
      }
      if (!targets.length) {
        emit({ kind: 'warn', text: 'API poll idle · no active targets selected' });
        await delay(2000);
        continue;
      }
      if (!byPincode.size) {
        emit({ kind: 'warn', text: 'API poll skipped · enter a valid 6-digit delivery pincode' });
        await delay(1000);
        continue;
      }
      const cooldownMs = overloadRemainingMs();
      if (cooldownMs > 0) {
        emit({ kind: 'warn', text: `Serviceability backoff active · waiting ${Math.ceil(cooldownMs / 1000)}s for Akamai cooldown` });
        await delay(Math.min(cooldownMs, 5000));
        continue;
      }
      const available = [];
      for (const [pin, group] of byPincode.entries()) {
        const found = await pollServiceability(group, pin);
        if (Array.isArray(found) && found.length) available.push(...found);
      }
      clearPollFailure();
      const hits = available.filter((target) => !isProductBlockedFromPoll(target.productId));
      if (hits.length) {
        emptyPolls = 0;
        hits.forEach((target) => checkoutInFlight.add(target.productId));
        emit({ kind: 'hit', text: `${hits.length} target${hits.length === 1 ? '' : 's'} available · starting checkout` });
        // Auto-burst: a hit means a drop is landing right now. Tighten poll
        // cadence for the next 5 min so we catch sibling-target flips, quick
        // restocks, or a retry window if the checkout fails — without waiting
        // 3 seconds between polls. `extendOnly` so a longer manual burst that
        // was already engaged isn't shortened.
        engageBurst(AUTO_BURST_MS, `auto · ${hits.length} hit${hits.length === 1 ? '' : 's'}`, { extendOnly: true });
        // Tracker-detected availability = hot drop by definition. Passes through
        // to runCheckout so warmup is skipped and to runParallelCheckout so all
        // saved accounts fan out simultaneously instead of queueing behind
        // parallelism=2.
        runParallelCheckout(hits, { ...liveConfig, hotDrop: true })
          .catch((error) => emit({ kind: 'err', text: `Checkout engine stopped · ${error.message}` }))
          .finally(() => hits.forEach((target) => checkoutInFlight.delete(target.productId)));
      } else if (++emptyPolls % 10 === 0) {
        emit({ kind: 'info', text: `API poll healthy · no available/serviceable target yet · ${targets.length} watched` });
      }
    } catch (error) {
      emitPollFailure(error.message);
    }
    const now = Date.now();
    const burstActive = burstUntil > now;
    const configured = Number(readState().settings?.pollInterval || config.pollInterval || 3);
    const intervalMs = burstActive
      ? BURST_POLL_MS
      : Math.max(1000, configured * 1000);
    // Broadcast remaining burst time so the renderer's button reflects
    // main-side state (including auto-burst triggered by hits). Send once
    // per tick — cheap, always accurate. Also sends 0 when burst just
    // expired so the button clears itself.
    mainWindow?.webContents.send('snipe:metrics', { burstMsLeft: burstActive ? burstUntil - now : 0 });
    await delay(intervalMs);
  }
  emit({ kind: 'info', text: 'API tracking stopped' });
}

function assertLicensed() {
  if (!licenseManager.isLicensed) {
    throw new Error('Unauthorized: An active license session is required. Please log in.');
  }
}

ipcMain.handle('auth:status', () => licenseManager.getStatus());
ipcMain.handle('auth:login', async (_, credentials) => {
  const res = await licenseManager.login(credentials?.email, credentials?.password, credentials?.replaceDeviceId || '');
  if (res.ok) {
    try { res.sync = await cloudSync.syncNow(true); } catch {}
    cloudSync.startPeriodicSync();
    startAccountKeepaliveLoop();
    startFleetPulseLoop();
  }
  return res;
});
ipcMain.handle('auth:register', async (_, credentials) => {
  const res = await licenseManager.register(credentials?.email, credentials?.password, credentials?.name || '');
  if (res.ok) {
    try { res.sync = await cloudSync.syncNow(true); } catch {}
    cloudSync.startPeriodicSync();
    startAccountKeepaliveLoop();
    startFleetPulseLoop();
  }
  return res;
});
ipcMain.handle('auth:logout', async (_, { unlinkDevice } = {}) => {
  if (trackingActive) {
    stopAllTrackingAndLanes('Signed out');
  }
  stopFleetPulseLoop();
  if (_keepaliveTimer) { clearInterval(_keepaliveTimer); _keepaliveTimer = null; }
  cloudSync.stopPeriodicSync();
  cloudSync.resetCursor();
  return await licenseManager.logout(unlinkDevice !== false);
});
ipcMain.handle('auth:refresh', async () => await licenseManager.refreshSession(true));
ipcMain.handle('auth:devices', async () => await licenseManager.listDevices());
ipcMain.handle('auth:kick-device', async (_, deviceId) => await licenseManager.kickDevice(deviceId));
ipcMain.handle('auth:get-hwid', () => licenseManager.hwid);

ipcMain.handle('sync:status', () => cloudSync.getStatus());
ipcMain.handle('sync:now', async (_, { forceFull } = {}) => {
  assertLicensed();
  return await cloudSync.syncNow(Boolean(forceFull));
});
ipcMain.handle('sync:import-fksuite', async () => {
  assertLicensed();
  const res = await cloudSync.importFromTheFkSuite();
  if (res?.ok) {
    emit({
      kind: 'ok',
      text: `TheFkSuite Cloud sync · +${res.added} added · ${res.updated} refreshed · ${res.totalSnipeAccounts} total accounts`,
    });
  } else if (res?.error) {
    emit({ kind: 'err', text: `TheFkSuite import failed · ${res.error}` });
  }
  return res;
});

let _selfUpdateInFlight = false;
const RESUME_AFTER_UPDATE_FILE = path.join(profileRoot, '.resume-tracking-after-update');

function compareSemver(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function isTrustedUpdateUrl(url) {
  return typeof url === 'string' && /^https:\/\/rknl\.in\/snipe\/downloads\/[a-zA-Z0-9._-]+\.(exe|dmg)$/i.test(url.trim());
}

async function performSelfUpdate(opts = {}, { cmdId = 0 } = {}) {
  if (_selfUpdateInFlight) {
    return { ok: false, status: 'skipped', message: 'Self-update already in progress' };
  }
  if (!app.isPackaged && !opts.allowDev) {
    return { ok: false, status: 'skipped', message: 'Skipped self-update in dev/unpackaged mode' };
  }
  _selfUpdateInFlight = true;
  const currentVersion = app.getVersion();
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const isArm = process.arch === 'arm64';

  try {
    if (!isWin && !isMac) {
      return { ok: false, status: 'error', message: `Unsupported platform: ${process.platform}` };
    }

    // 1. Resolve target version, trusted download URL, and optional SHA-256
    let latestVersion = String(opts.version || '').trim();
    let downloadUrl = String(opts.url || '').trim();
    let expectedSha = String(opts.sha256 || '').trim().toLowerCase();
    const force = Boolean(opts.force);

    if (!downloadUrl) {
      const vResp = await fetch('https://rknl.in/snipe/version.json', {
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(12000),
      });
      if (!vResp.ok) throw new Error(`version.json HTTP ${vResp.status}`);
      const vData = await vResp.json();
      latestVersion = String(vData.latest_version || vData.version || '').trim();
      if (isMac) {
        downloadUrl = isArm ? (vData.mac_arm64_url || vData.mac_url || '') : (vData.mac_x64_url || vData.mac_url || '');
        expectedSha = String((isArm ? vData.mac_arm64_sha256 : vData.mac_x64_sha256) || '').trim().toLowerCase();
      } else {
        downloadUrl = vData.win_url || vData.windows_url || vData.download_url || '';
        expectedSha = String(vData.win_sha256 || '').trim().toLowerCase();
      }
    }

    if (latestVersion && !force && compareSemver(latestVersion, currentVersion) <= 0) {
      return { ok: true, status: 'ok', skipped: true, message: `Already on latest v${currentVersion}` };
    }
    if (!isTrustedUpdateUrl(downloadUrl)) {
      throw new Error(`Untrusted update URL rejected: ${downloadUrl || '(empty)'}`);
    }

    const verLabel = latestVersion || 'latest';
    emit({ kind: 'info', text: `[Remote Update] Downloading Snipe Desktop v${verLabel}…` });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('snipe:remote-toast', { message: `⬇ Downloading Snipe Desktop v${verLabel}…`, kind: 'info' });
    }

    // 2. Stream download to temp directory & compute SHA-256
    const ext = isMac ? '.dmg' : '.exe';
    const safeVer = verLabel.replace(/[^0-9A-Za-z._-]/g, '_');
    const installerPath = path.join(os.tmpdir(), `Snipe-Update-${safeVer}-${Date.now()}${ext}`);
    const dlResp = await fetch(downloadUrl, {
      headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(300000),
    });
    if (!dlResp.ok || !dlResp.body) {
      throw new Error(`Installer download failed (HTTP ${dlResp.status})`);
    }

    const hash = crypto.createHash('sha256');
    let downloadedBytes = 0;
    const outStream = fs.createWriteStream(installerPath);
    const reader = Readable.fromWeb(dlResp.body);
    reader.on('data', (chunk) => {
      hash.update(chunk);
      downloadedBytes += chunk.length;
    });
    await pipeline(reader, outStream);

    if (downloadedBytes < 20 * 1024 * 1024) {
      try { fs.unlinkSync(installerPath); } catch {}
      throw new Error(`Downloaded installer too small (${(downloadedBytes / 1048576).toFixed(2)} MB)`);
    }
    const actualSha = hash.digest('hex').toLowerCase();
    if (expectedSha && actualSha !== expectedSha) {
      try { fs.unlinkSync(installerPath); } catch {}
      throw new Error(`SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`);
    }

    // 3. Preserve tracking auto-resume flag across restart
    const wasTracking = Boolean(trackingActive);
    if (wasTracking) {
      try {
        fs.writeFileSync(RESUME_AFTER_UPDATE_FILE, JSON.stringify({ ts: Date.now(), from: currentVersion, to: verLabel }), 'utf8');
      } catch {}
    }

    // 4. ACK command BEFORE stopping & exiting so Live Fleet shows instant confirmation
    const ackMsg = `Downloaded v${verLabel} (${(downloadedBytes / 1048576).toFixed(1)} MB) — installing & restarting${wasTracking ? ' (will auto-resume tracker)' : ''}`;
    if (cmdId > 0) {
      await licenseManager.ackCommand(cmdId, 'ok', ackMsg).catch(() => {});
    }
    emit({ kind: 'ok', text: `[Remote Update] ${ackMsg}` });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('snipe:remote-toast', { message: `🚀 Installing v${verLabel} & restarting…`, kind: 'ok' });
    }

    // 5. Stop lanes cleanly & flush state
    stopAllTrackingAndLanes(`[Remote Update] Applying v${verLabel}…`);
    stopFleetPulseLoop();
    if (_keepaliveTimer) { clearInterval(_keepaliveTimer); _keepaliveTimer = null; }
    cloudSync.stopPeriodicSync();
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushStateNow();

    // 6. Spawn detached platform installer + auto-relaunch helper
    const exePath = process.execPath;
    if (isWin) {
      const isPerMachine = /^([a-z]:\\program files)/i.test(exePath);
      const nsisArgs = isPerMachine ? '/allusers /S' : '/S';
      const relaunchArgs = wasTracking ? '--auto-engage' : '';
      const escPs = (s) => String(s).replace(/'/g, "''");
      const psScriptPath = path.join(os.tmpdir(), `snipe-apply-update-${Date.now()}.ps1`);
      const psScript = [
        '$ErrorActionPreference = "Continue"',
        'Start-Sleep -Seconds 2',
        `$installer = '${escPs(installerPath)}'`,
        `$exePath = '${escPs(exePath)}'`,
        `$nsisArgs = '${nsisArgs}'`,
        `$relaunchArgs = '${relaunchArgs}'`,
        `$needElev = ${isPerMachine ? '$true' : '$false'}`,
        '$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
        'try {',
        '  if ($needElev -and -not $isAdmin) {',
        '    Start-Process -FilePath $installer -ArgumentList $nsisArgs -Verb RunAs -Wait',
        '  } else {',
        '    Start-Process -FilePath $installer -ArgumentList $nsisArgs -Wait',
        '  }',
        '  Start-Sleep -Seconds 1',
        '  if (Test-Path $exePath) {',
        '    if ($relaunchArgs) { Start-Process -FilePath $exePath -ArgumentList $relaunchArgs } else { Start-Process -FilePath $exePath }',
        '  }',
        '} finally {',
        '  Remove-Item -Path $installer -Force -ErrorAction SilentlyContinue',
        '  Remove-Item -Path $PSCommandPath -Force -ErrorAction SilentlyContinue',
        '}',
      ].join('\r\n');
      fs.writeFileSync(psScriptPath, psScript, 'utf8');
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psScriptPath],
        { detached: true, stdio: 'ignore', windowsHide: true },
      );
      child.unref();
    } else if (isMac) {
      const m = exePath.match(/^(.*\.app)\/Contents\/MacOS\//);
      const appBundle = m ? m[1] : '/Applications/Snipe Desktop.app';
      const shPath = path.join(os.tmpdir(), `snipe-apply-update-${Date.now()}.sh`);
      const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
      const shScript = [
        '#!/bin/sh',
        'sleep 2',
        `DMG=${q(installerPath)}`,
        `APP_BUNDLE=${q(appBundle)}`,
        `MNT="/tmp/snipe_upd_mnt_$$"`,
        'mkdir -p "$MNT"',
        'hdiutil attach "$DMG" -nobrowse -quiet -mountpoint "$MNT" || exit 1',
        'SRC_APP=$(find "$MNT" -maxdepth 2 -name "*.app" | head -n 1)',
        'if [ -n "$SRC_APP" ]; then',
        '  rm -rf "$APP_BUNDLE"',
        '  ditto "$SRC_APP" "$APP_BUNDLE"',
        '  xattr -dr com.apple.quarantine "$APP_BUNDLE" 2>/dev/null || true',
        'fi',
        'hdiutil detach "$MNT" -quiet 2>/dev/null || true',
        'rmdir "$MNT" 2>/dev/null || true',
        'rm -f "$DMG"',
        wasTracking ? 'open -a "$APP_BUNDLE" --args --auto-engage' : 'open -a "$APP_BUNDLE"',
        'rm -f "$0"',
      ].join('\n');
      fs.writeFileSync(shPath, shScript, { encoding: 'utf8', mode: 0o755 });
      const child = spawn('/bin/sh', [shPath], { detached: true, stdio: 'ignore' });
      child.unref();
    }

    isQuitting = true;
    setTimeout(() => app.exit(0), 500);
    return { ok: true, status: 'ok', exited: true, message: ackMsg };
  } catch (err) {
    _selfUpdateInFlight = false;
    return { ok: false, status: 'error', message: err?.message || String(err) };
  }
}

ipcMain.handle('app:install-update', async (_, opts = {}) => {
  return await performSelfUpdate(opts || {});
});

ipcMain.handle('app:check-update', async () => {
  const currentVersion = app.getVersion();
  const isMac = process.platform === 'darwin';
  const isArm = process.arch === 'arm64';
  try {
    const resp = await fetch('https://rknl.in/snipe/version.json', {
      headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return { ok: false, updateAvailable: false, currentVersion };
    const data = await resp.json();
    const latest = String(data.latest_version || currentVersion).trim();
    const cmp = (a, b) => {
      const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
      const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
      }
      return 0;
    };
    const updateAvailable = cmp(latest, currentVersion) > 0;
    const downloadUrl = isMac
      ? (isArm ? (data.mac_arm64_url || data.mac_url) : (data.mac_x64_url || data.mac_url))
      : (data.win_url || 'https://rknl.in/snipe/');
    return {
      ok: true,
      updateAvailable,
      currentVersion,
      latestVersion: latest,
      changelog: data.changelog || '',
      downloadUrl: downloadUrl || 'https://rknl.in/snipe/',
    };
  } catch {
    return { ok: false, updateAvailable: false, currentVersion };
  }
});

ipcMain.handle('app:open-external', (_, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    shell.openExternal(url);
    return true;
  }
  return false;
});

ipcMain.handle('billing:create-order', async (_, { sku } = {}) => {
  assertLicensed();
  return await licenseManager.createRazorpayOrder(sku || 'fksuite_pro_monthly');
});
ipcMain.handle('billing:verify', async (_, payload) => {
  assertLicensed();
  return await licenseManager.verifyRazorpayPayment(payload);
});

ipcMain.handle('state:get', () => {
  assertLicensed();
  return readState();
});
ipcMain.handle('state:save', (_, state) => {
  assertLicensed();
  const prevCount = (readState()?.accounts || []).length;
  const nextCount = (state?.accounts || []).length;
  const maxAccts = licenseManager.maxAccounts;
  if (nextCount > prevCount && nextCount > maxAccts) {
    throw new Error(`Free plan limit reached (${maxAccts} Flipkart accounts). Upgrade to Pro for unlimited accounts.`);
  }
  writeState(state);
  cloudSync.recordLocalStateSaved(state);
  return state;
});
// 24/7 Safe Account Keepalive & Health Check:
// Uses isolated per-account Cookie headers against /4/user/state (never touches
// session.defaultSession or active checkout contexts), so it safely runs both
// on-demand AND automatically every 4 hours even while tracking is active.
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 60 * 1000;
let _warmInFlight = false;
let _keepaliveTimer = null;

async function warmSingleAccountSession(account) {
  if (!Array.isArray(account?.cookies) || !account.cookies.length) {
    return { ok: false, health: 'expired', error: 'No cookies', cookies: account?.cookies || [] };
  }
  const clonedCookies = account.cookies.map((c) => ({ ...c }));
  let dc = 1;
  let lastStatus = 0;
  let data = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const cookieStr = clonedCookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const response = await flipkartFetch(`https://${dc}.rome.api.flipkart.com/4/user/state`, {
      method: 'POST',
      headers: {
        'User-Agent': WARM_UA,
        'X-User-Agent': FK_DESKTOP_UA,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://www.flipkart.com',
        Referer: 'https://www.flipkart.com/',
        Cookie: cookieStr,
      },
      body: '{}',
      signal: AbortSignal.timeout(12000),
    });
    lastStatus = response.status;
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eqIdx = pair.indexOf('=');
      if (eqIdx < 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!name) continue;
      const existing = clonedCookies.find((c) => c.name === name);
      if (existing) existing.value = value;
      else clonedCookies.push({ name, value, domain: '.flipkart.com', path: '/', secure: true });
    }
    data = await response.json().catch(() => null);
    if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change') {
      const nextDc = Number(data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id);
      if ([1, 2].includes(nextDc) && nextDc !== dc) {
        dc = nextDc;
        continue;
      }
    }
    break;
  }

  const isLoggedIn = Boolean(
    data?.RESPONSE?.meta?.loc ||
    data?.RESPONSE?.versionedData?.userService ||
    data?.RESPONSE?.versionedData?.lockinResponse
  );
  if (isLoggedIn) {
    return { ok: true, health: 'live', status: lastStatus, cookies: clonedCookies };
  }
  if (lastStatus === 401 || (lastStatus === 200 && data && !isLoggedIn)) {
    return { ok: false, health: 'expired', status: lastStatus, error: 'Session expired', cookies: clonedCookies };
  }
  return { ok: false, health: account.health || 'unknown', status: lastStatus, error: `HTTP ${lastStatus}`, cookies: clonedCookies };
}

async function warmAllAccountsSafe({ silent = false } = {}) {
  if (_warmInFlight) return { ok: false, error: 'Account warm already in progress.' };
  if (checkoutInFlight.size > 0) {
    return { ok: false, error: 'Skipped keepalive while checkout is in flight.' };
  }
  const initialAccounts = (readState()?.accounts || []).map((a) => ({
    id: a.id,
    name: a.name,
    prevHealth: a.health || 'unknown',
    cookies: Array.isArray(a.cookies) ? a.cookies : [],
  }));
  if (!initialAccounts.length) return { ok: false, error: 'No saved accounts to warm.' };

  _warmInFlight = true;
  const results = [];
  const newlyExpired = [];
  try {
    for (const snap of initialAccounts) {
      if (checkoutInFlight.size > 0) break;
      try {
        const res = await warmSingleAccountSession(snap);
        const now = Date.now();
        const latestState = readState();
        const idx = (latestState.accounts || []).findIndex((a) => a.id === snap.id);
        if (idx >= 0) {
          latestState.accounts[idx] = {
            ...latestState.accounts[idx],
            cookies: res.cookies?.length ? res.cookies : latestState.accounts[idx].cookies,
            health: res.health,
            healthCheckedAt: now,
            lastWarmedAt: res.ok ? now : latestState.accounts[idx].lastWarmedAt,
          };
          writeState(latestState);
        }
        if (res.health === 'expired' && snap.prevHealth !== 'expired') {
          newlyExpired.push(snap.name);
        }
        results.push({ id: snap.id, name: snap.name, ok: res.ok, health: res.health, status: res.status, error: res.error });
      } catch (err) {
        results.push({ id: snap.id, name: snap.name, ok: false, health: snap.prevHealth, error: err.message });
      }
      await delay(silent ? 600 : 300);
    }

    const finalState = readState();
    mainWindow?.webContents.send('snipe:state-synced', finalState);
    const liveCount = results.filter((r) => r.health === 'live').length;
    const expCount = results.filter((r) => r.health === 'expired').length;
    if (!silent || expCount > 0) {
      emit({
        kind: expCount > 0 ? 'warn' : 'info',
        text: `Session keepalive complete · ${liveCount} LIVE · ${expCount} EXPIRED (${results.length} checked)`,
      });
    }
    if (newlyExpired.length > 0) {
      const preview = newlyExpired.slice(0, 8).join(', ') + (newlyExpired.length > 8 ? ` +${newlyExpired.length - 8} more` : '');
      telegramAlert(`⚠️ Snipe Session Alert\n${newlyExpired.length} Flipkart account(s) expired:\n${preview}\nRe-login before the next drop.`, 'failed');
    }
    return { ok: true, results, liveCount, expiredCount: expCount };
  } finally {
    _warmInFlight = false;
  }
}

function startAccountKeepaliveLoop() {
  if (_keepaliveTimer) clearInterval(_keepaliveTimer);
  _keepaliveTimer = setInterval(() => {
    if (!licenseManager.isLicensed || checkoutInFlight.size > 0) return;
    warmAllAccountsSafe({ silent: true }).catch((e) => console.warn('[Snipe/keepalive]', e.message));
  }, KEEPALIVE_INTERVAL_MS);
  // Gentle initial check 90s after boot if any account hasn't been verified in >2h
  setTimeout(() => {
    if (!licenseManager.isLicensed || checkoutInFlight.size > 0) return;
    const accts = readState()?.accounts || [];
    const stale = accts.some((a) => !a.healthCheckedAt || (Date.now() - a.healthCheckedAt) > 2 * 60 * 60 * 1000);
    if (accts.length && stale) {
      warmAllAccountsSafe({ silent: true }).catch((e) => console.warn('[Snipe/keepalive]', e.message));
    }
  }, 90_000);
}

ipcMain.handle('accounts:warm', async () => {
  assertLicensed();
  return await warmAllAccountsSafe({ silent: false });
});
ipcMain.handle('proxy:test', async (_, proxyUrl) => {
  const url = (proxyUrl || readState()?.settings?.pollProxy || '').trim();
  if (!url) return { ok: false, error: 'No proxy configured. Enter a residential or WARP proxy URL first.' };
  const started = Date.now();
  try {
    const { fetch: proxiedFetch } = require('undici');
    const agent = getOrCreateProxyAgent(url);
    const res = await proxiedFetch('https://api.ipify.org?format=json', {
      dispatcher: agent,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const elapsed = Date.now() - started;
    return { ok: true, ip: data.ip, latencyMs: elapsed };
  } catch (err) {
    return { ok: false, error: err.message, latencyMs: Date.now() - started };
  }
});
ipcMain.handle('warp:rotate', async () => {
  const result = rotateWarpService();
  _pollProxyUrl = '';
  _pollProxyAgent = null;
  _proxyUrl = '';
  _proxyAgent = null;
  return result;
});
ipcMain.handle('address:align-all', async () => {
  const state = readState();
  const accounts = state.accounts || [];
  const targetAddressId = state.settings?.addressId?.trim();
  const pincode = state.settings?.addressPincode || state.settings?.pincode;
  if (!accounts.length) return { ok: false, error: 'No saved accounts.' };
  if (!targetAddressId) return { ok: false, error: 'Configure ADDRESS ID in Runtime settings first.' };
  const engine = await loadCheckoutEngine();
  const sampleUrl = (state.targets || []).find((t) => t.url)?.url || null;
  const results = [];
  for (const account of accounts) {
    const ctx = engine.createCheckoutContext(account);
    checkoutContexts.set(ctx.id, { cookies: [...(account.cookies || [])], accountId: account.id });
    try {
      const contacts = await engine.listAddresses(ctx, sampleUrl);
      const selected = contacts.find((c) => c.selected === true);
      const currentId = selected?.id || selected?.contactId || null;
      if (currentId === targetAddressId) {
        results.push({ accountName: account.name, ok: true, detail: 'already default' });
        emit({ kind: 'ok', text: `Address aligned · ${account.name} · already active (${targetAddressId})` });
        continue;
      }
      const lst = (state.targets || []).find((t) => t.listingId)?.listingId;
      if (lst) {
        const { cartRefID, selectedAddressId } = await engine.initiateCheckout(ctx, lst, 1, {});
        if (selectedAddressId !== targetAddressId) {
          await engine.switchCheckoutAddress(ctx, cartRefID, targetAddressId, pincode);
        }
        results.push({ accountName: account.name, ok: true, detail: 'switched default' });
        emit({ kind: 'ok', text: `Address aligned · ${account.name} · switched default to ${targetAddressId}` });
      } else {
        results.push({ accountName: account.name, ok: false, error: 'No listing ID in targets to initiate switch' });
      }
    } catch (err) {
      results.push({ accountName: account.name, ok: false, error: err.message });
      emit({ kind: 'err', text: `Address alignment failed · ${account.name} · ${err.message}` });
    } finally {
      checkoutContexts.delete(ctx.id);
    }
    await delay(300);
  }
  return { ok: true, results };
});
ipcMain.handle('account:capture-current', async () => {
  try {
    const cookies = await browserCookies();
    if (!cookies.length) return { ok: false, error: 'No Flipkart cookies found. Sign in through Open session first.' };
    return { ok: true, cookies };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('account:parse-cookies', (_, raw) => {
  const cookies = parseCookieHeader(raw);
  return cookies.length
    ? { ok: true, cookies }
    : { ok: false, error: 'Paste a valid Cookie header, for example: session_id=...; ...' };
});
ipcMain.handle('login:send-otp', async (_, rawPhone) => {
  try {
    return { ok: true, ...(await sendLoginOtp(rawPhone)) };
  } catch (error) {
    await endLoginSession({ restore: true });
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('login:verify-otp', async (_, payload) => {
  try {
    const cookies = await verifyLoginOtp(payload?.phone, payload?.otp, payload?.requestId);
    await endLoginSession({ restore: true });
    return { ok: true, cookies, cookieCount: cookies.length };
  } catch (error) {
    await endLoginSession({ restore: true });
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('login:cancel', async () => {
  await endLoginSession({ restore: true });
  return { ok: true };
});
ipcMain.handle('login:batch-send', async (_, items) => {
  // items: [{ id, identifier, nickname }]
  batchLoginCtxs.clear();
  const results = [];
  for (const item of items) {
    const phone = normalizeLoginId(item.identifier);
    if (!phone) { results.push({ id: item.id, ok: false, error: 'Invalid identifier' }); continue; }
    const deviceId = Array.from({ length: 25 }, () => crypto.randomInt(0, 10)).join('');
    const ctx = {
      cookies: [
        { name: 'T', value: deviceId, domain: '.flipkart.com', path: '/' },
        { name: 'Network-Type', value: '4g', domain: '.flipkart.com', path: '/' },
      ],
      dc: 1, identifier: phone, nickname: item.nickname,
    };
    try {
      const { response: statusRes, data: statusData } = await loginFetchCtx(ctx, '/api/6/user/signup/status', { loginId: [phone], supportAllStates: true });
      const accountStatus = statusData?.RESPONSE?.userDetails?.[phone];
      if (statusRes.status === 200 && ['NOT_FOUND', 'NOT_REGISTERED'].includes(accountStatus)) {
        results.push({ id: item.id, ok: false, skipped: true, error: 'No Flipkart account' });
        await delay(350);
        continue;
      }
      const { response, data } = await loginFetchCtx(ctx, '/api/7/user/otp/generate', { loginId: phone });
      if (response.status !== 200) {
        const code = data?.errorCode || data?.RESPONSE?.errorCode;
        if (code === 'LOGIN_1004') throw new Error('Too many OTP requests — wait before retrying.');
        throw new Error(`Send OTP failed (${response.status}) ${data?.ERROR_MESSAGE || ''}`.trim());
      }
      const requestId = data?.RESPONSE?.requestId || data?.requestId || data?.['REQUEST-ID'];
      if (!requestId) throw new Error('Flipkart returned no requestId');
      ctx.requestId = String(requestId);
      batchLoginCtxs.set(item.id, ctx);
      results.push({ id: item.id, ok: true, requestId: ctx.requestId, emailMask: data?.RESPONSE?.emailMask });
    } catch (err) {
      results.push({ id: item.id, ok: false, error: err.message });
    }
    await delay(350);
  }
  return results;
});
ipcMain.handle('login:batch-verify', async (_, verifications) => {
  // verifications: [{ id, otp }]
  const results = [];
  for (const item of verifications) {
    const ctx = batchLoginCtxs.get(item.id);
    if (!ctx) { results.push({ id: item.id, ok: false, error: 'Session expired — resend OTP' }); continue; }
    try {
      const { response, data } = await loginFetchCtx(ctx, '/api/1/user/login/otp', {
        userId: ctx.identifier, requestId: ctx.requestId, otp: item.otp,
      });
      if (![200, 302].includes(response.status)) throw new Error(`Verify OTP failed (${response.status}) ${data?.ERROR_MESSAGE || ''}`.trim());
      const errorMessage = data?.RESPONSE?.errorMessage || data?.RESPONSE?.error;
      if (errorMessage) throw new Error(String(errorMessage));
      await delay(250);
      const atCookie = ctx.cookies.find((c) => c.name === 'at' && c.value?.length >= 10);
      if (!atCookie) throw new Error('OTP verified but no session token was created');
      batchLoginCtxs.delete(item.id);
      results.push({ id: item.id, ok: true, cookies: ctx.cookies, cookieCount: ctx.cookies.length });
    } catch (err) {
      results.push({ id: item.id, ok: false, error: err.message });
    }
  }
  return results;
});
ipcMain.handle('data:import-extension', async () => {
  const picked = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'JSON export', extensions: ['json'] }] });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
  try {
    const raw = JSON.parse(fs.readFileSync(picked.filePaths[0], 'utf8'));
    const imported = {
      targets: raw.targets || raw.watchlist || [],
      accounts: raw.accounts || [],
      cards: raw.cards || raw.saved_cards || [],
      selectedCardId: raw.selectedCardId || raw.selected_card_id || null,
      events: raw.events || [],
      settings: { ...raw.settings, ...(raw.sync || {}) },
    };
    const state = readState();
    const targets = [...state.targets, ...imported.targets.map((t) => ({ ...t, id: t.id || `target_${t.productId || `${Date.now()}_${Math.random()}`}` }))]
      .filter((t, i, all) => all.findIndex((x) => (x.productId || x.id) === (t.productId || t.id)) === i);
    const seenAccountIds = new Set(state.accounts.map((a) => a.id).filter(Boolean));
    const newAccounts = imported.accounts.filter((a) => !seenAccountIds.has(a.id));
    const merged = { ...state, ...imported, targets, accounts: [...state.accounts, ...newAccounts] };
    writeState(merged);
    return { ok: true, state: merged };
  } catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('data:export-desktop', async () => {
  const picked = await dialog.showSaveDialog({ defaultPath: 'snipe-desktop-backup.json', filters: [{ name: 'Snipe data', extensions: ['json'] }] });
  if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
  try { fs.writeFileSync(picked.filePath, JSON.stringify(readState(), null, 2)); return { ok: true, path: picked.filePath }; }
  catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('session:open', () => {
  assertLicensed();
  if (sessionWindow && !sessionWindow.isDestroyed()) { sessionWindow.focus(); return true; }
  sessionWindow = new BrowserWindow({ width: 1200, height: 800, title: 'Flipkart session', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  sessionWindow.on('closed', () => { sessionWindow = null; });
  sessionWindow.webContents.on('will-navigate', (event, url) => {
    if (url === 'snipe://close') { event.preventDefault(); sessionWindow.close(); }
  });
  const injectSessionToolbar = () => {
    sessionWindow.webContents.insertCSS(`
      #snipe-session-toolbar{position:fixed;z-index:2147483647;top:10px;left:10px;display:flex;gap:6px;padding:6px;background:#14141aee;border:1px solid #f59e0b;color:#e5e7eb;font:12px ui-monospace,Consolas,monospace;border-radius:4px}
      #snipe-session-toolbar button{background:#0a0a0b;color:#f59e0b;border:1px solid #51401d;padding:6px 10px;cursor:pointer}
      #snipe-session-toolbar button:hover{background:#2a2110}
    `);
    sessionWindow.webContents.executeJavaScript(`(() => {
      document.getElementById('snipe-session-toolbar')?.remove();
      const bar=document.createElement('div'); bar.id='snipe-session-toolbar';
      bar.innerHTML='<button onclick="history.back()">← BACK</button><button onclick="history.forward()">FORWARD →</button><button onclick="location.href=\'snipe://close\'">CLOSE SESSION</button>';
      document.body.appendChild(bar);
    })()`);
  };
  sessionWindow.webContents.on('did-finish-load', injectSessionToolbar);
  sessionWindow.webContents.on('did-navigate-in-page', injectSessionToolbar);
  sessionWindow.loadURL('https://www.flipkart.com');
  return true;
});
// ── Owner Fleet Telemetry, Kill Switch & Instant Remote Control ──────────────
const FLEET_PULSE_INTERVAL_MS = 20_000;
const APP_BOOT_TIME_MS = Date.now();
let _fleetPulseTimer = null;
let _fleetPulseInFlight = false;

function compareSemver(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function checkRemoteRestrictions() {
  const rc = licenseManager.remoteConfig || {};
  const isOwner = licenseManager.isOwner;
  if (rc.global_kill_switch) {
    return { blocked: true, reason: 'Global Kill Switch is active — checkouts halted by owner.', banner: { killSwitch: true } };
  }
  if (rc.force_update_windows && !isOwner) {
    const minVer = String(rc.min_app_version_windows || '').trim();
    const curVer = app.getVersion();
    if (minVer && compareSemver(curVer, minVer) < 0) {
      return {
        blocked: true,
        reason: `Update required: Snipe Desktop v${minVer}+ is required (you have v${curVer}).`,
        banner: { forceUpdate: true, minVersion: minVer, downloadUrl: rc.download_url_windows || 'https://rknl.in/snipe/' },
      };
    }
  }
  if (rc.maintenance_mode && !isOwner) {
    return {
      blocked: true,
      reason: rc.maintenance_message || 'Snipe is currently in maintenance mode.',
      banner: { maintenance: true, maintenanceMessage: rc.maintenance_message || '' },
    };
  }
  return {
    blocked: false,
    reason: '',
    banner: rc.notice_banner ? { noticeBanner: String(rc.notice_banner) } : {},
  };
}

function pushRemoteBannerToUi() {
  const check = checkRemoteRestrictions();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('snipe:remote-banner', check.banner || {});
  }
  if (check.blocked && trackingActive) {
    stopAllTrackingAndLanes(check.reason);
  }
  return check;
}

function stopAllTrackingAndLanes(reasonText = 'All target and payment lanes stopped') {
  trackingActive = false;
  trackingRunId += 1;
  for (const ctrl of activeLaneControllers.values()) {
    try { ctrl.abort(); } catch {}
  }
  activeLaneControllers.clear();
  for (const win of targetWindows.values()) { try { win.close(); } catch {} }
  for (const win of paymentWindows.values()) { try { win.close(); } catch {} }
  for (const win of upiWindows.values()) { try { win.close(); } catch {} }
  targetWindows.clear();
  paymentWindows.clear();
  upiWindows.clear();
  clearProductLocks();
  checkoutInFlight.clear();
  clearLanes();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('snipe:menu', { action: 'remote-stop' });
  }
  emit({ kind: 'warn', text: reasonText });
}

async function executeRemoteCommand(cmdObj) {
  const id = Number(cmdObj?.id || 0);
  const cmd = String(cmdObj?.command || '').trim();
  const payload = (cmdObj?.payload && typeof cmdObj.payload === 'object') ? cmdObj.payload : {};
  let status = 'ok';
  let resultText = '';

  try {
    if (cmd === 'start_tracker') {
      const check = checkRemoteRestrictions();
      if (check.blocked) {
        status = 'error';
        resultText = check.reason;
      } else if (trackingActive) {
        resultText = 'Already tracking';
      } else if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('snipe:menu', { action: 'remote-start' });
        emit({ kind: 'ok', text: '[Owner Remote] Tracker started remotely' });
        resultText = 'Triggered remote tracker start';
      } else {
        const st = readState();
        const activeTargets = (st.targets || []).filter((t) => t.active !== false);
        if (!activeTargets.length) {
          status = 'error';
          resultText = 'No active targets configured';
        } else {
          const laneCount = Math.min(licenseManager.maxParallelism, Math.max(1, Number(st.settings?.parallelism) || 1));
          const mapped = activeTargets.map((t, i) => ({ ...t, lane: (i % laneCount) + 1 }));
          trackingActive = true;
          trackingRunId += 1;
          runTrackingLoop(mapped, st.settings || {}, trackingRunId).catch(() => {});
          resultText = `Started headless tracking for ${mapped.length} target(s)`;
        }
      }
    } else if (cmd === 'stop_tracker') {
      stopAllTrackingAndLanes('[Owner Remote] Tracker stopped remotely');
      resultText = 'Stopped all tracking & checkout lanes';
    } else if (cmd === 'force_sync') {
      const syncRes = await cloudSync.syncNow(true);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('snipe:menu', { action: 'remote-reload' });
      }
      resultText = syncRes?.ok ? `Synced Rev #${syncRes.latestRev || '?'}` : `Sync: ${syncRes?.error || 'done'}`;
    } else if (cmd === 'set_burst') {
      const mins = Number(payload.duration_minutes ?? 10);
      if (mins <= 0) {
        engageBurst(0);
        emit({ kind: 'info', text: '[Owner Remote] Burst mode disabled' });
        resultText = 'Burst disabled';
      } else {
        engageBurst(mins * 60 * 1000, 'manual');
        emit({ kind: 'ok', text: `[Owner Remote] Burst mode active for ${mins}m` });
        resultText = `Burst enabled for ${mins}m`;
      }
    } else if (cmd === 'warm_accounts') {
      const wRes = await warmAllAccountsSafe({ silent: false });
      resultText = wRes?.ok ? `Warmed ${wRes.live || 0}/${wRes.total || 0} live` : (wRes?.error || 'Warm triggered');
    } else if (cmd === 'show_toast') {
      const msg = String(payload.message || '').trim();
      const kind = String(payload.kind || 'info');
      if (msg) {
        emit({ kind: kind === 'err' ? 'err' : 'ok', text: `[Owner Notice] ${msg}` });
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('snipe:remote-toast', { message: msg, kind });
        }
        resultText = 'Displayed toast';
      } else {
        resultText = 'Empty toast ignored';
      }
    } else if (cmd === 'add_target') {
      const st = readState();
      st.targets = Array.isArray(st.targets) ? st.targets : [];
      const pid = String(payload.productId || '').trim().toUpperCase();
      const url = String(payload.url || (pid ? `https://www.flipkart.com/p/itm?pid=${pid}` : '')).trim();
      if (!url && !pid) {
        status = 'error';
        resultText = 'Missing url/productId';
      } else {
        const existingIdx = st.targets.findIndex((t) =>
          (pid && String(t.productId || '').trim().toUpperCase() === pid) ||
          (url && String(t.url || '').trim() === url)
        );
        const newTarget = {
          id: existingIdx >= 0 ? st.targets[existingIdx].id : `t_rem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: String(payload.name || pid || 'Remote Target').trim(),
          url,
          productId: pid || (existingIdx >= 0 ? st.targets[existingIdx].productId : ''),
          listingId: String(payload.listingId || (existingIdx >= 0 ? st.targets[existingIdx].listingId : '') || ''),
          maxPrice: Number(payload.maxPrice || 0),
          quantity: Math.max(1, Number(payload.quantity || 1)),
          maxQty: Math.max(0, Number(payload.maxQty || 0)),
          autoCoupon: payload.autoCoupon !== false,
          active: payload.active !== false,
          boughtQty: existingIdx >= 0 ? Number(st.targets[existingIdx].boughtQty || 0) : 0,
        };
        if (existingIdx >= 0) {
          st.targets[existingIdx] = { ...st.targets[existingIdx], ...newTarget };
        } else {
          st.targets.unshift(newTarget);
        }
        writeState(st);
        cloudSync.recordLocalStateSaved(st);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('snipe:state-synced', st);
          mainWindow.webContents.send('snipe:remote-toast', { message: `🎯 Owner pushed target: ${newTarget.name}`, kind: 'ok' });
        }
        emit({ kind: 'ok', text: `[Owner Remote] ${existingIdx >= 0 ? 'Updated' : 'Added'} target: ${newTarget.name} (max ₹${newTarget.maxPrice || 'any'})` });
        resultText = `${existingIdx >= 0 ? 'Updated' : 'Added'} ${newTarget.name}`;
      }
    } else if (cmd === 'remove_target') {
      const pid = String(payload.productId || '').trim().toUpperCase();
      const st = readState();
      const before = (st.targets || []).length;
      st.targets = (st.targets || []).filter((t) => String(t.productId || '').trim().toUpperCase() !== pid);
      writeState(st);
      cloudSync.recordLocalStateSaved(st);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('snipe:state-synced', st);
      }
      resultText = `Removed ${before - st.targets.length} target(s) matching ${pid}`;
    } else if (cmd === 'update_settings') {
      const patch = (payload.patch && typeof payload.patch === 'object') ? payload.patch : payload;
      const st = readState();
      st.settings = { ...(st.settings || {}), ...patch };
      writeState(st);
      cloudSync.recordLocalStateSaved(st);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('snipe:state-synced', st);
      }
      emit({ kind: 'ok', text: `[Owner Remote] Settings updated (${Object.keys(patch).join(', ')})` });
      resultText = `Patched ${Object.keys(patch).join(', ')}`;
    } else if (cmd === 'force_logout') {
      await licenseManager.ackCommand(id, 'ok', 'Signing out remotely');
      stopAllTrackingAndLanes('[Owner Remote] Signed out remotely');
      stopFleetPulseLoop();
      if (_keepaliveTimer) { clearInterval(_keepaliveTimer); _keepaliveTimer = null; }
      cloudSync.stopPeriodicSync();
      cloudSync.resetCursor();
      await licenseManager.logout(true);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth:revoked', { reason: 'Signed out remotely by Owner.' });
      }
      return;
    } else if (cmd === 'self_update') {
      const updRes = await performSelfUpdate(payload, { cmdId: id });
      if (updRes.exited) return; // already ACKed before exit
      status = updRes.status || (updRes.ok ? 'ok' : 'error');
      resultText = updRes.message || (updRes.ok ? 'Updated' : 'Self-update failed');
    } else if (cmd === 'kill_app') {
      await licenseManager.ackCommand(id, 'ok', 'Exiting app remotely');
      stopAllTrackingAndLanes('[Owner Remote] Shutting down app');
      stopFleetPulseLoop();
      flushStateNow();
      isQuitting = true;
      setTimeout(() => app.exit(0), 500);
      return;
    } else {
      status = 'skipped';
      resultText = `Unknown command: ${cmd}`;
    }
  } catch (err) {
    status = 'error';
    resultText = err?.message || String(err);
  }

  await licenseManager.ackCommand(id, status, resultText);
}

async function runFleetPulseOnce() {
  if (_fleetPulseInFlight || !licenseManager.isLicensed) return;
  _fleetPulseInFlight = true;
  try {
    const st = readState() || {};
    const targets = Array.isArray(st.targets) ? st.targets : [];
    const accounts = Array.isArray(st.accounts) ? st.accounts : [];
    const events = Array.isArray(st.events) ? st.events : [];
    const orders = Array.isArray(st.orders) ? st.orders : [];
    const cfg = st.settings || {};
    const lastEv = events.length ? events[events.length - 1] : null;
    const lastEventText = lastEv ? (typeof lastEv === 'string' ? lastEv : `[${lastEv.ts || ''}] ${lastEv.text || ''}`) : '';

    const data = await licenseManager.sendPulse({
      is_tracking: Boolean(trackingActive),
      active_targets: targets.filter((t) => t.active !== false).length,
      total_targets: targets.length,
      total_accounts: accounts.length,
      live_accounts: accounts.filter((a) => a.health === 'live').length,
      orders_count: orders.length,
      burst_active: Boolean(typeof burstUntil === 'number' && burstUntil > Date.now()),
      pincode: String(cfg.pincode || ''),
      payment_mode: String(cfg.paymentMode || 'off'),
      parallelism: Number(cfg.parallelism || 1),
      poll_interval: Number(cfg.pollInterval || 3),
      uptime_sec: Math.floor((Date.now() - APP_BOOT_TIME_MS) / 1000),
      last_event: lastEventText.slice(0, 280),
      recent_events: events.slice(-12).map((e) => (typeof e === 'string' ? e : { ts: e.ts || '', kind: e.kind || 'info', text: String(e.text || '').slice(0, 220) })),
      recent_orders: orders.slice(-8).map((o) => ({ orderId: o.orderId || o.id || '', productName: o.productName || o.name || '', price: o.price || '', account: o.account || '', ts: o.ts || '' })),
    });
    if (!data) return;

    pushRemoteBannerToUi();

    if (Array.isArray(data.commands) && data.commands.length) {
      for (const c of data.commands) {
        await executeRemoteCommand(c);
      }
    }
  } catch (err) {
    console.warn('[Snipe/fleet-pulse]', err?.message || err);
  } finally {
    _fleetPulseInFlight = false;
  }
}

function startFleetPulseLoop() {
  stopFleetPulseLoop();
  setTimeout(() => { runFleetPulseOnce().catch(() => {}); }, 3500);
  _fleetPulseTimer = setInterval(() => {
    runFleetPulseOnce().catch(() => {});
  }, FLEET_PULSE_INTERVAL_MS);
  if (_fleetPulseTimer.unref) _fleetPulseTimer.unref();
}

function stopFleetPulseLoop() {
  if (_fleetPulseTimer) {
    clearInterval(_fleetPulseTimer);
    _fleetPulseTimer = null;
  }
}

ipcMain.handle('targets:launch', async (_, payload) => {
  assertLicensed();
  const restrict = pushRemoteBannerToUi();
  if (restrict.blocked) {
    emit({ kind: 'err', text: restrict.reason });
    throw new Error(restrict.reason);
  }
  const { targets, config } = payload;
  const maxPar = licenseManager.maxParallelism;
  const safeConfig = { ...(config || {}) };
  if (Number(safeConfig.parallelism || 1) > maxPar) {
    safeConfig.parallelism = maxPar;
  }
  trackingActive = true;
  trackingRunId += 1;
  const runId = trackingRunId;
  emit({ kind: 'ok', text: `API tracking started for ${targets.length} target${targets.length === 1 ? '' : 's'} across parallel lanes` });
  runTrackingLoop(targets, safeConfig, runId).catch((error) => emit({ kind: 'err', text: `API tracking stopped · ${error.message}` }));
  return true;
});
ipcMain.handle('targets:close', () => {
  stopAllTrackingAndLanes('All target and payment lanes stopped');
  return true;
});
ipcMain.handle('address:push-all', async (_, addressData) => {
  const state = readState();
  const accounts = state.accounts || [];
  if (!accounts.length) return { ok: false, error: 'No saved accounts.' };
  const engine = await loadCheckoutEngine();
  const results = [];
  for (const account of accounts) {
    const ctx = engine.createCheckoutContext(account);
    checkoutContexts.set(ctx.id, { cookies: [...(account.cookies || [])], accountId: account.id });
    try {
      const addResult = await engine.addAddress(ctx, addressData);
      const updated = checkoutContexts.get(ctx.id)?.cookies;
      const liveState = readState();
      const idx = liveState.accounts.findIndex((a) => a.id === account.id);
      if (idx >= 0) {
        const patch = {};
        if (updated?.length) patch.cookies = [...updated];
        if (addResult?._contactId) patch.lastAddressId = addResult._contactId;
        liveState.accounts[idx] = { ...liveState.accounts[idx], ...patch };
        writeStateDebounced(liveState);
      }
      results.push({ accountName: account.name, ok: true });
      emit({ kind: 'ok', text: `Address added · ${account.name}${addResult?._contactId ? ` · id=${addResult._contactId}` : ''}` });
    } catch (err) {
      results.push({ accountName: account.name, ok: false, error: err.message });
      emit({ kind: 'err', text: `Address failed · ${account.name} · ${err.message}` });
    } finally {
      checkoutContexts.delete(ctx.id);
    }
  }
  return { ok: true, results };
});
ipcMain.handle('address:reset-all', async (_, addressData) => {
  const state = readState();
  const accounts = state.accounts || [];
  if (!accounts.length) return { ok: false, error: 'No saved accounts.' };
  const firstTargetUrl = (state.targets || []).find((t) => t.url)?.url || null;
  if (firstTargetUrl) emit({ kind: 'info', text: `Address reset · using ${(state.targets[0]?.name || 'first target')} to enumerate existing addresses` });
  const engine = await loadCheckoutEngine();
  const results = [];
  for (const account of accounts) {
    const ctx = engine.createCheckoutContext(account);
    checkoutContexts.set(ctx.id, { cookies: [...(account.cookies || [])], accountId: account.id });
    try {
      const contacts = await engine.listAddresses(ctx, firstTargetUrl);
      emit({ kind: 'info', text: `Address list · ${account.name} · ${contacts.length} found` });
      // Also include the stored contactId from the last PUSH TO ALL (fallback when
      // listAddresses can't enumerate fresh accounts' addresses via checkout).
      const storedId = account.lastAddressId || null;
      const contactIdsToDelete = new Set(
        contacts.map((c) => c.id || c.contactId || c.addressId || c.contact_id).filter(Boolean)
      );
      if (storedId) contactIdsToDelete.add(storedId);
      let deleted = 0;
      for (const contactId of contactIdsToDelete) {
        try {
          await engine.deleteAddress(ctx, contactId);
          deleted++;
        } catch (err) {
          emit({ kind: 'warn', text: `Address delete failed · ${account.name} · ${contactId} · ${err.message}` });
        }
      }
      const addResult = await engine.addAddress(ctx, addressData);
      const updated = checkoutContexts.get(ctx.id)?.cookies;
      const liveState = readState();
      const idx = liveState.accounts.findIndex((a) => a.id === account.id);
      if (idx >= 0) {
        const patch = {};
        if (updated?.length) patch.cookies = [...updated];
        if (addResult?._contactId) patch.lastAddressId = addResult._contactId;
        liveState.accounts[idx] = { ...liveState.accounts[idx], ...patch };
        writeStateDebounced(liveState);
      }
      results.push({ accountName: account.name, ok: true, deleted });
      emit({ kind: 'ok', text: `Address reset · ${account.name} · ${deleted} removed, 1 added` });
    } catch (err) {
      results.push({ accountName: account.name, ok: false, error: err.message });
      emit({ kind: 'err', text: `Address reset failed · ${account.name} · ${err.message}` });
    } finally {
      checkoutContexts.delete(ctx.id);
    }
  }
  return { ok: true, results };
});
ipcMain.handle('imap:test', async () => {
  const { ImapFlow } = require('imapflow');
  const s = readState().settings || {};
  if (!s.imapHost || !s.imapUser || !s.imapPassword)
    return { ok: false, error: 'Fill host, user, and password first.' };
  const client = new ImapFlow({
    host: s.imapHost, port: Number(s.imapPort) || 993, secure: true,
    auth: { user: s.imapUser, pass: s.imapPassword },
    logger: false, disableAutoIdle: true,
  });
  try { await client.connect(); await client.logout(); return { ok: true }; }
  catch (err) { try { await client.logout(); } catch {} return { ok: false, error: err.message }; }
});
ipcMain.handle('imap:fetch-otps', async (_, identifiers) => {
  const { ImapFlow } = require('imapflow');
  const s = readState().settings || {};
  if (!s.imapHost || !s.imapUser || !s.imapPassword)
    return { ok: false, error: 'IMAP not configured.' };
  const idSet = new Set(identifiers.map((id) => id.toLowerCase()));
  const client = new ImapFlow({
    host: s.imapHost, port: Number(s.imapPort) || 993, secure: true,
    auth: { user: s.imapUser, pass: s.imapPassword },
    logger: false, disableAutoIdle: true,
  });
  const otps = {};
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const since = new Date(Date.now() - 15 * 60 * 1000);
      const uids = await client.search({ since }, { uid: true });
      if (uids.length) {
        const range = uids.slice(-60);
        for await (const msg of client.fetch(range, { envelope: true, source: true }, { uid: true })) {
          const from = (msg.envelope?.from?.[0]?.address || '').toLowerCase();
          const subject = (msg.envelope?.subject || '').toLowerCase();
          if (!from.includes('flipkart') && !subject.includes('otp') && !subject.includes('one time')) continue;
          const toAddr = (msg.envelope?.to?.[0]?.address || '').toLowerCase();
          if (!idSet.has(toAddr) || otps[toAddr]) continue;
          const raw = Buffer.isBuffer(msg.source) ? msg.source.toString('utf-8') : String(msg.source || '');
          const match = raw.match(/\b([1-9][0-9]{5})\b/);
          if (match) otps[toAddr] = match[1];
        }
      }
    } finally { lock.release(); }
    await client.logout();
    return { ok: true, otps };
  } catch (err) {
    try { await client.logout(); } catch {}
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('telegram:test', async () => telegramSend('Snipe Desktop · Telegram test alert · ' + new Date().toLocaleString()));
ipcMain.handle('tracking:burst', (_, durationMs) => {
  // durationMs: 0 to cancel, otherwise clamp into [30s, BURST_MAX_MS].
  if (!durationMs || Number(durationMs) <= 0) {
    engageBurst(0);
    emit({ kind: 'info', text: 'Burst-mode polling disabled' });
    return { ok: true, burstUntil: 0 };
  }
  engageBurst(Number(durationMs), 'manual');
  return { ok: true, burstUntil };
});
// ── Plus ID / tier checker ────────────────────────────────────────────────────
// Calls /4/user/state for a quick INACTIVE vs UNKNOWN split, then for UNKNOWN
// accounts opens a hidden BrowserWindow in an isolated cookie partition to
// render the Plus page and read the tier text from the DOM.
ipcMain.handle('accounts:check-plus', async () => {
  const st = readState();
  const accounts = st.accounts || [];
  if (!accounts.length) return { ok: false, error: 'No saved accounts.' };

  const FK_HEADERS = {
    'User-Agent': WARM_UA,
    'X-User-Agent': FK_DESKTOP_UA,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Origin': 'https://www.flipkart.com',
    'Referer': 'https://www.flipkart.com/plus',
  };

  const results = [];

  for (const account of accounts) {
    // ── 1. Expired / no cookies ──
    if (!Array.isArray(account.cookies) || !account.cookies.length) {
      results.push({ name: account.name, tier: 'Expired' });
      emit({ kind: 'info', text: `Plus check · ${account.name} · Expired (no cookies)` });
      continue;
    }

    // ── 2. user/state → INACTIVE vs UNKNOWN ──
    let memberState = 'error';
    try {
      const cookieStr = account.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const res = await fetch('https://1.rome.api.flipkart.com/4/user/state', {
        method: 'POST',
        headers: { ...FK_HEADERS, Cookie: cookieStr },
        body: '{}',
        signal: AbortSignal.timeout(12000),
      });
      const data = await res.json();
      const lockin = data.RESPONSE?.versionedData?.lockinResponse;
      const isLoggedIn = !!(data.RESPONSE?.meta?.loc || data.RESPONSE?.versionedData?.userService);
      if (!isLoggedIn || !lockin) memberState = 'expired';
      else memberState = lockin.userMembershipState || 'expired';
    } catch { memberState = 'error'; }

    if (memberState === 'expired' || memberState === 'error') {
      results.push({ name: account.name, tier: 'Expired' });
      emit({ kind: 'info', text: `Plus check · ${account.name} · Expired` });
      await delay(300);
      continue;
    }
    if (memberState === 'INACTIVE') {
      results.push({ name: account.name, tier: 'Normal' });
      emit({ kind: 'info', text: `Plus check · ${account.name} · Normal` });
      await delay(300);
      continue;
    }

    // ── 3. UNKNOWN → open hidden window to render Plus page ──
    let tier = 'Plus';
    try {
      const partId = `plus-chk-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const ses = session.fromPartition(partId, { cache: false });

      for (const cookie of account.cookies) {
        await ses.cookies.set({
          url: `https://${(cookie.domain || '.flipkart.com').replace(/^\./, '')}/`,
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain || '.flipkart.com',
          path: cookie.path || '/',
          secure: !!cookie.secure,
          httpOnly: !!cookie.httpOnly,
          ...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}),
        }).catch(() => {});
      }

      const win = new BrowserWindow({
        show: false,
        width: 1024, height: 768,
        webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true },
      });

      tier = await Promise.race([
        new Promise((resolve) => setTimeout(() => resolve('Plus'), 25000)),
        new Promise((resolve) => {
          win.webContents.once('did-finish-load', async () => {
            try {
              await delay(2500);
              const text = await win.webContents.executeJavaScript('document.body.innerText || ""');
              if (/black\s+(?:quarterly\s+)?member|you'?re a\s+\S+\s+black/i.test(text)) resolve('Black');
              else if (/gold\s+member|you'?re a\s+\S+\s+gold/i.test(text)) resolve('Gold');
              else if (/plus\s+member|you'?re a\s+\S+\s+plus/i.test(text)) resolve('Plus');
              else resolve('Plus');
            } catch { resolve('Plus'); }
          });
          win.webContents.once('did-fail-load', () => resolve('Plus'));
          win.loadURL('https://www.flipkart.com/plus').catch(() => resolve('Plus'));
        }),
      ]);

      if (!win.isDestroyed()) win.destroy();
      try { await ses.clearStorageData(); } catch {}
    } catch { tier = 'Plus'; }

    results.push({ name: account.name, tier });
    emit({ kind: 'ok', text: `Plus check · ${account.name} · ${tier}` });
    await delay(500);
  }

  return { ok: true, results };
});

ipcMain.handle('lanes:stop', (_, jobId) => {
  if (!jobId) return { ok: false, error: 'lane id missing' };
  const entry = laneStates.get(jobId);
  const ctrl = activeLaneControllers.get(jobId);
  if (ctrl) {
    try { ctrl.abort(); } catch {}
    activeLaneControllers.delete(jobId);
  }
  if (!entry && !ctrl) return { ok: false, error: 'lane not found' };
  updateLane(jobId, { phase: 'error', detail: ctrl ? 'aborting lane…' : 'stopped' });
  return { ok: true, aborted: Boolean(ctrl) };
});

app.whenReady().then(async () => {
  if (!singleInstance) return;
  hydrateState();
  buildAppMenu();
  createMainWindow();
  createTray();

  cloudSync.configure({
    licenseManager,
    readState,
    writeState,
    onRemoteApplied: (st) => {
      mainWindow?.webContents.send('snipe:state-synced', st);
    },
  });

  try {
    const initRes = await licenseManager.init((reason) => {
      stopAllTrackingAndLanes(reason || 'Session revoked');
      stopFleetPulseLoop();
      if (_keepaliveTimer) { clearInterval(_keepaliveTimer); _keepaliveTimer = null; }
      cloudSync.stopPeriodicSync();
      mainWindow?.webContents.send('auth:revoked', { reason });
    });
    if (initRes?.ok) {
      cloudSync.startPeriodicSync();
      startAccountKeepaliveLoop();
      startFleetPulseLoop();
      setTimeout(async () => {
        try { await cloudSync.syncNow(false); } catch {}
        pushRemoteBannerToUi();
        let shouldResumeAfterUpdate = false;
        try {
          if (fs.existsSync(RESUME_AFTER_UPDATE_FILE)) {
            const rawMarker = JSON.parse(fs.readFileSync(RESUME_AFTER_UPDATE_FILE, 'utf8') || '{}');
            fs.unlinkSync(RESUME_AFTER_UPDATE_FILE);
            if (Date.now() - Number(rawMarker.ts || 0) < 10 * 60 * 1000) {
              shouldResumeAfterUpdate = true;
            }
          }
        } catch {}
        if ((AUTO_ENGAGE_FLAG || shouldResumeAfterUpdate) && !autoEngageTriggered && !trackingActive && mainWindow && !mainWindow.isDestroyed()) {
          autoEngageTriggered = true;
          emit({
            kind: 'ok',
            text: shouldResumeAfterUpdate
              ? `[Auto-Update] Updated to v${app.getVersion()} · Resuming tracker automatically…`
              : 'Auto-engage (--auto-engage) triggering tracker start…',
          });
          mainWindow.webContents.send('snipe:menu', { action: 'auto-engage' });
        }
      }, 2500);
    }
  } catch (err) {
    console.warn('[License] Initialization error:', err.message);
  }

  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createMainWindow(); });
});
app.on('before-quit', () => {
  isQuitting = true;
  stopFleetPulseLoop();
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  flushStateNow();
});
app.on('window-all-closed', () => {
  // With a tray icon we keep running so the tracker survives window close.
  if (!tray && process.platform !== 'darwin') app.quit();
});
