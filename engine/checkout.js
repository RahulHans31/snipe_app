import { MSG, DC_POOL } from './schema.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const X_UA_DESKTOP = UA + ' FKUA/website/42/website/Desktop';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const X_UA_MOBILE = UA_MOBILE + ' FKUA/msite/0.0.3/msite/Mobile';

const _claimedCouponCache = new Map(); // `${accountId}:${code}` -> ts
const COUPON_CACHE_TTL_MS = 15 * 60_000;

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c =>
    (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
}

// Per-checkout session context. Owns the isolated cookie jar and the DC state
// so multiple parallel checkouts against different accounts can't step on
// each other. `id` is a unique tag sent on every outbound request via
// `X-Snipe-Ctx-Id`; background's webRequest listeners key Set-Cookie captures
// by this id so we can flush them back into the right per-account jar.
let _ctxCounter = 0;
// DC_POOL is imported from schema.js — starting each lane on a different DC
// turns N concurrent identical POSTs against DC=2 into ceil(N/5) per DC, and
// breaks the "same IP hitting same shard N times in one tick" bot signature
// that Flipkart Shield keys on during flash drops.
export function createCheckoutContext(account, opts = {}) {
  const dcNum = Number(opts.startDc);
  const dc = [1, 2].includes(dcNum) ? dcNum : 2;
  return {
    id: `ctx-${Date.now().toString(36)}-${++_ctxCounter}`,
    jar: account?.cookies ? [...account.cookies] : [],
    dc,
    name: account?.name || 'default',
    accountId: account?.id || null,
    signal: opts.signal || null,
  };
}

function checkAborted(ctx) {
  if (ctx?.signal?.aborted) {
    const err = new Error('Lane stopped by user');
    err.name = 'LaneAbortError';
    throw err;
  }
}

// Snapshot the browser's Flipkart cookies into a fresh jar — used when no
// account is selected, so the "use current browser session" flow keeps working
// while still going through the jar-explicit transport.
export async function snapshotBrowserJar() {
  if (!chrome.cookies?.getAll) return [];
  try { return await chrome.cookies.getAll({ domain: 'flipkart.com' }); }
  catch (e) { console.warn('[Snipe/co] browser jar snapshot failed', e.message); return []; }
}

function logToPopup(text, kind = 'info') {
  chrome.runtime.sendMessage({ type: MSG.LOG, text, kind }).catch(() => {});
}

// ─── HTTP transport ────────────────────────────────────────────

// All Flipkart fetches are routed through the service worker via FK_FETCH.
// Cookie is a forbidden Fetch request header, so JavaScript cannot attach a
// saved account's cookie string manually. The service worker temporarily
// installs the requested account into Chrome's managed cookie jar and uses
// credentials: 'include'. Account runs are serialized in offscreen.js.
async function fkFetch(ctx, url, init = {}) {
  checkAborted(ctx);
  const headers = { 'X-Snipe-Ctx-Id': ctx.id, ...(init.headers || {}) };
  const r = await chrome.runtime.sendMessage({
    type: 'FK_FETCH',
    ctxId: ctx.id,
    url,
    method: init.method || 'GET',
    headers,
    body: init.body,
  });
  checkAborted(ctx);
  if (!r?.ok) throw new Error(`FK_FETCH failed: ${r?.error || 'unknown'}`);
  const response = new Response(r.bodyText, { status: r.status, statusText: r.statusText });
  Object.defineProperty(response, 'finalUrl', { value: r.finalUrl || url });
  return response;
}

// Full "browser-realistic" header set derived from thefksuite reference —
// /api/5/checkout returns 401 with sparse headers even when cookies auth.
// Cart/viewcart don't check, so we couldn't spot the missing headers earlier.
const FK_DEFAULT_HEADERS = {
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Content-Type': 'application/json',
  'Origin': 'https://www.flipkart.com',
  'Referer': 'https://www.flipkart.com/',
  'DNT': '1',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-site',
  'sec-ch-ua': '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'User-Agent': UA,
  'X-User-Agent': X_UA_DESKTOP,
};

async function fkRomeFetch(ctx, path, init = {}, depth = 0) {
  const url = path.startsWith('http')
    ? path
    : `https://${ctx.dc}.rome.api.flipkart.com${path}`;
  const headers = { ...FK_DEFAULT_HEADERS, ...(init.headers || {}) };
  const res = await fkFetch(ctx, url, { ...init, headers });
  let data = null;
  try { data = await res.json(); } catch {}

  if (res.status === 429 && !path.startsWith('http') && depth === 0) {
    try {
      const fbUrl = `https://www.flipkart.com${path}`;
      const fbRes = await fkFetch(ctx, fbUrl, { ...init, headers });
      if (fbRes.ok) {
        let fbData = null;
        try { fbData = await fbRes.json(); } catch {}
        return { res: fbRes, data: fbData };
      }
    } catch {}
  }

  if (res.status === 406 && data?.ERROR_MESSAGE === 'DC Change' && depth < 3) {
    const rawDC = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    const newDC = Number(rawDC);
    if ([1, 2].includes(newDC) && newDC !== ctx.dc) {
      ctx.dc = newDC;
      console.log(`[Snipe/co:${ctx.name}] rome DC →`, ctx.dc);
      return fkRomeFetch(ctx, path, init, depth + 1);
    }
  }
  return { res, data };
}

// v5-style headers required by newer /fkpay endpoints. Omitting the
// x-device-details / x-payment-revamp / x-device-source trio returns
// INTERNAL_SERVER_ERROR from instrument/select (per Thefksuite reference).
const DEVICE_DETAILS_JSON = JSON.stringify({ channel: 'web', platform: 'web', appVersion: 0 });
function paymentsHeaders(token) {
  return {
    'Content-Type': 'application/json',
    'X-User-Agent': X_UA_DESKTOP,
    'device-details': DEVICE_DETAILS_JSON,
    'x-device-details': DEVICE_DETAILS_JSON,
    'user-language': 'en',
    'x-user-language': 'en',
    'x-device-source': 'web',
    'x-payment-revamp': 'm1',
    'x-client-trace-id': uuid(),
    'x-trace-id': uuid(),
    'x-session-id': uuid(),
    ...(token ? { token } : {}),
    'Referer': `https://www.flipkart.com/payments?isRevampedDesktopView=true${token ? `&token=${encodeURIComponent(token)}` : ''}`,
    'Origin': 'https://www.flipkart.com',
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
}

async function fkPaymentsFetch(ctx, path, init = {}, token = null, depth = 0) {
  const url = path.startsWith('http')
    ? path
    : `https://${ctx.dc}.payments.flipkart.com${path}`;
  const headers = { ...paymentsHeaders(token), ...(init.headers || {}) };
  const res = await fkFetch(ctx, url, { ...init, headers });
  let data = null;
  try { data = await res.json(); } catch {}

  if (res.status === 406 && data?.ERROR_MESSAGE === 'DC Change' && depth < 3) {
    const rawDC = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    const newDC = Number(rawDC);
    if ([1, 2].includes(newDC) && newDC !== ctx.dc) {
      ctx.dc = newDC;
      console.log(`[Snipe/co:${ctx.name}] payments DC →`, ctx.dc);
      return fkPaymentsFetch(ctx, path, init, token, depth + 1);
    }
  }
  return { res, data };
}

// ─── Cart / checkout ───────────────────────────────────────────

async function resolveListingId(ctx, productUrl) {
  const body = JSON.stringify({
    pageUri: productUrl,
    pageContext: { trackingContext: { context: { eVar61: 'direct_product' } } },
    locationContext: { pincode: null, changed: false },
  });
  const { data } = await fkRomeFetch(ctx, '/api/4/page/fetch?cacheFirst=false', {
    method: 'POST', body,
  });
  const lst = data?.RESPONSE?.pageData?.pageContext?.listingId;
  if (!lst) throw new Error('Failed to resolve listing id');
  return lst;
}

// Flipkart's saved-address API (the dedicated /addresses routes are gone).
// This is intentionally kept separate from checkout address selection below:
// adding an address creates a persistent contact, while selecting one changes
// only the active checkout session.
export async function addAddress(ctx, addressData) {
  const required = ['name', 'addressLine1', 'city', 'state', 'pincode', 'phone'];
  for (const key of required) {
    if (!String(addressData?.[key] ?? '').trim()) throw new Error(`Address field missing: ${key}`);
  }
  const body = JSON.stringify({
    name: String(addressData.name).trim(),
    addressLine1: String(addressData.addressLine1).trim(),
    addressLine2: String(addressData.addressLine2 || '').trim(),
    landmark: String(addressData.landmark || '').trim(),
    city: String(addressData.city).trim(),
    state: String(addressData.state).trim(),
    pincode: String(addressData.pincode).trim(),
    phone: String(addressData.phone).trim(),
    locationTypeTag: addressData.locationTypeTag === 'WORK' ? 'WORK' : 'HOME',
  });
  const { res, data } = await fkRomeFetch(ctx, '/api/3/user/contact', {
    method: 'POST', body,
    headers: { 'flipkart_secure': 'true' },
  });
  if (res.status < 200 || res.status >= 300 || data?.STATUS_CODE >= 400) {
    throw new Error(data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || `Address add failed (HTTP ${res.status})`);
  }
  // Extract the new contact's ID from the response so callers can track it.
  const contactId = data?.RESPONSE?.id || data?.RESPONSE?.contactId || data?.RESPONSE?.addressId
    || data?.id || data?.contactId || null;
  return { ...data, _contactId: contactId };
}

// productUrl is optional. When supplied, a buy-now checkout (cartRequest inline,
// does not persist to the Flipkart cart) is used to reliably get the full
// billingAddressInfos list. Without it, only accounts with prior checkout history
// return addresses via the empty-cart fallback.
export async function listAddresses(ctx, productUrl = null) {
  // Primary: real product checkout always returns billingAddressInfos.
  if (productUrl) {
    try {
      const lst = await resolveListingId(ctx, productUrl);
      const { data } = await fkRomeFetch(ctx, '/api/5/checkout?loginFlow=false&view=FLIPKART', {
        method: 'POST',
        body: JSON.stringify({
          cartRequest: { cartContext: { [lst]: { quantity: 1, payWithEMISelected: false } } },
          checkoutType: 'PHYSICAL',
        }),
      });
      const infos = data?.RESPONSE?.addressData?.billingAddressInfos;
      if (Array.isArray(infos)) return infos;
    } catch {}
  }
  // Fallback: empty-cart checkout works for accounts with prior checkout history.
  try {
    const { data } = await fkRomeFetch(ctx, '/api/5/checkout?loginFlow=false&view=FLIPKART', {
      method: 'POST',
      body: JSON.stringify({ cartRequest: { cartContext: {} }, checkoutType: 'PHYSICAL' }),
    });
    const infos = data?.RESPONSE?.addressData?.billingAddressInfos;
    if (Array.isArray(infos) && infos.length > 0) return infos;
  } catch {}
  return [];
}

export async function deleteAddress(ctx, contactId) {
  const { res, data } = await fkRomeFetch(ctx, `/api/3/user/contact/${contactId}`, {
    method: 'DELETE',
    headers: { 'flipkart_secure': 'true' },
  });
  if (res.status === 401) throw new Error('Not logged in to Flipkart');
  if (res.status >= 400) {
    throw new Error(data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || `Delete address failed (HTTP ${res.status})`);
  }
  return data;
}

export async function switchCheckoutAddress(ctx, cartItemRefID, addressId, pincode) {
  if (!cartItemRefID || !addressId) throw new Error('Checkout address switch needs cartItemRefID and addressId.');
  const pageUri = '/viewcheckout?view=FLIPKART&marketplace=FLIPKART';
  const body = JSON.stringify({
    pageUri,
    pageContext: {
      fetchAllPages: true, networkSpeed: 10000, pageNumber: 1,
      paginatedFetch: false, trackingContext: { context: { eVar61: '' } },
    },
    actionRequestContext: {
      actionContext: {},
      checkoutUpsertGroupRequest: {
        cartItemRefIds: [cartItemRefID],
        contactId: addressId,
        preferredMarketplace: 'FLIPKART',
      },
      expressCoFlow: false,
      isPartialPageLoadEnabled: false,
      pageNumber: 0,
      pageUri,
      type: 'CHECKOUT_CHANGE_SHIPPING_ADDRESS',
    },
    locationContext: { changed: false, pincode: Number(pincode) || 0 },
  });
  const { res, data } = await fkRomeFetch(ctx, '/api/1/action/view', {
    method: 'POST', body,
    headers: { 'flipkart_secure': 'true' },
  });
  if (res.status < 200 || res.status >= 300 || data?.STATUS_CODE >= 400) {
    throw new Error(data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || `Address switch failed (HTTP ${res.status})`);
  }
  return data;
}

function generateAffExtParam1() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = String(Math.floor(1000 + Math.random() * 9000));
  return `ENKR${date}A${time}${rand}`;
}

// Warmup cache — {accountId → lastWarmedAt(ms)}. A single warm per account
// per 5 min is enough to persist affiliate cookies; repeat GETs on the hot
// path burn 500-1000ms of drop window for zero benefit.
const _warmupCache = new Map();
const WARMUP_TTL_MS = 5 * 60_000;

async function affiliateWarmup(ctx, productUrl, affid, affExtParam2, { hotDrop = false } = {}) {
  const cacheKey = ctx.accountId || 'browser';
  const lastWarmedAt = _warmupCache.get(cacheKey);
  // On the hot path, always skip if we have any cached warmup for this account.
  // Off the hot path, respect the TTL.
  if (lastWarmedAt) {
    const ageSec = Math.round((Date.now() - lastWarmedAt) / 1000);
    if (hotDrop || Date.now() - lastWarmedAt < WARMUP_TTL_MS) {
      console.log(`[Snipe/co:${ctx.name}] warmup skipped — recent (${ageSec}s ago)${hotDrop ? ' · hot drop' : ''}`);
      return;
    }
  }
  let url;
  try {
    const u = new URL(productUrl);
    if (affid) {
      u.searchParams.set('affid', affid);
      u.searchParams.set('affExtParam1', generateAffExtParam1());
    }
    if (affExtParam2) u.searchParams.set('affExtParam2', affExtParam2);
    url = u.toString();
  } catch {
    console.warn(`[Snipe/co:${ctx.name}] warmup skipped: invalid product URL`);
    return;
  }

  const beforeCookies = new Map(ctx.jar.map((c) => [c.name, c.value]));
  let warmupOk = false;
  try {
    const res = await fkFetch(ctx, url, { method: 'GET', redirect: 'follow' });
    console.log(`[Snipe/co:${ctx.name}] product warmup: ${res.status} · affid=${affid || 'none'}`);
    warmupOk = true;
    _warmupCache.set(cacheKey, Date.now());
  } catch (e) {
    console.warn(`[Snipe/co:${ctx.name}] product warmup failed:`, e.message);
  }
  // fkFetch has already merged any Set-Cookie into ctx.jar. Log names only;
  // cookie values are credentials and must never enter the event log.
  const afterCookies = new Map(ctx.jar.map((c) => [c.name, c.value]));
  const added = [...afterCookies.keys()].filter((name) => !beforeCookies.has(name));
  const updated = [...afterCookies.keys()].filter((name) => beforeCookies.has(name) && beforeCookies.get(name) !== afterCookies.get(name));
  const removed = [...beforeCookies.keys()].filter((name) => !afterCookies.has(name));
  console.log(`[Snipe/aff:${ctx.name}] warmup Set-Cookie diff`, { ok: warmupOk, added, updated, removed });
}

// Extract the currently-selected shipping address ID from a checkout response.
// Defensive across a few known field-path shapes — Flipkart's response schema
// varies by account state. Returns null if we can't tell, in which case the
// caller falls back to the always-switch behavior.
function extractSelectedAddressId(data) {
  const rsp = data?.RESPONSE || {};
  return rsp?.addressData?.selectedContactId
    || rsp?.addressData?.selectedAddressId
    || rsp?.selectedShippingAddress?.id
    || rsp?.selectedShippingAddress?.contactId
    || rsp?.orderSummary?.checkoutSummary?.deliveryAddress?.id
    || rsp?.orderSummary?.checkoutSummary?.deliveryAddress?.contactId
    || rsp?.orderSummary?.requestedStores?.[0]?.deliveryAddress?.id
    || rsp?.orderSummary?.requestedStores?.[0]?.deliveryAddress?.contactId
    || null;
}

async function removeGST(ctx, businessDetails) {
  const body = JSON.stringify({
    actionRequestContext: {
      businessIntent: { actionType: 'UPDATE', businessDetails, selected: false },
      expressCoFlow: false,
      pageNumber: 1,
      pageUri: '/viewcheckout?loginFlow=false&checkoutInitiated=true',
      type: 'CHECKOUT_UPDATE_GST',
    },
  });
  await fkRomeFetch(ctx, '/api/1/action/view', { method: 'POST', body });
}

async function applySupercoins(ctx, cartRefID) {
  const body = JSON.stringify({
    serviceType: 'USE_COINS',
    checkoutUpdateData: [{ cartItemRefId: cartRefID, coinSelected: true }],
  });
  await fkRomeFetch(ctx, '/api/5/checkout', { method: 'PUT', body });
}

// ─── Coupon Discovery, Claim & Apply ───────────────────────────

function extractCouponHints(root) {
  const codes = new Set();
  const actions = [];
  const seenActionKeys = new Set();

  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 14) return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el, depth + 1);
      return;
    }

    // Direct couponCode field (skip already-applied or empty values)
    if (typeof node.couponCode === 'string') {
      const c = node.couponCode.trim();
      if (c.length >= 3 && c.length <= 40 && /^[A-Z0-9_-]+$/i.test(c) && node.applied !== true && node.claimed !== true) {
        codes.add(c);
      }
    }

    // Flipkart actionRequestContext for claiming/applying coupons on product or checkout page
    const arc = node.actionRequestContext;
    if (arc && typeof arc === 'object' && typeof arc.type === 'string') {
      const t = arc.type.toUpperCase();
      if (t.includes('COUPON') || t === 'CLAIM_OFFER') {
        if (typeof arc.couponCode === 'string' && arc.couponCode.trim()) {
          codes.add(arc.couponCode.trim());
        }
        const key = JSON.stringify(arc);
        if (!seenActionKeys.has(key)) {
          seenActionKeys.add(key);
          actions.push(arc);
        }
      }
    }

    // Check widget action.params.actionRequestContext pattern
    if (node.params && typeof node.params === 'object') {
      if (typeof node.params.couponCode === 'string' && node.params.couponCode.trim()) {
        const c = node.params.couponCode.trim();
        if (c.length >= 3 && c.length <= 40 && /^[A-Z0-9_-]+$/i.test(c)) codes.add(c);
      }
    }

    for (const v of Object.values(node)) {
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };

  walk(root, 0);
  return { codes: [...codes], actions };
}

export async function claimCouponCode(ctx, couponCode) {
  const code = String(couponCode || '').trim();
  if (!code) return { ok: false, code, message: 'Empty coupon code' };

  const cacheKey = `${ctx.accountId || 'browser'}:${code.toUpperCase()}`;
  const cachedAt = _claimedCouponCache.get(cacheKey);
  if (cachedAt && (Date.now() - cachedAt) < COUPON_CACHE_TTL_MS) {
    return { ok: true, code, cached: true, message: 'Already claimed' };
  }

  const body = JSON.stringify({
    actionRequestContext: {
      type: 'CLAIM_COUPON',
      couponCode: code,
    },
  });

  try {
    const { res, data } = await fkRomeFetch(ctx, '/api/1/action/view', {
      method: 'POST',
      body,
      headers: {
        'flipkart_secure': 'true',
        'User-Agent': UA_MOBILE,
        'X-User-Agent': X_UA_MOBILE,
      },
    });
    const rsp = data?.RESPONSE || data || {};
    const errMsg = rsp?.error || rsp?.errorMessage || data?.ERROR_MESSAGE || '';
    if (res.status === 200 && !errMsg) {
      _claimedCouponCache.set(cacheKey, Date.now());
      return { ok: true, code, message: 'Coupon claimed' };
    }
    // "Already claimed / applied" is still a success for checkout
    if (/already\s+(claimed|applied|availed|redeemed)/i.test(String(errMsg))) {
      _claimedCouponCache.set(cacheKey, Date.now());
      return { ok: true, code, alreadyClaimed: true, message: String(errMsg) };
    }
    return { ok: false, code, message: String(errMsg || `HTTP ${res.status}`) };
  } catch (e) {
    return { ok: false, code, message: e.message };
  }
}

async function runRawCouponAction(ctx, actionRequestContext) {
  try {
    const { res, data } = await fkRomeFetch(ctx, '/api/1/action/view', {
      method: 'POST',
      body: JSON.stringify({ actionRequestContext }),
      headers: {
        'flipkart_secure': 'true',
        'User-Agent': UA_MOBILE,
        'X-User-Agent': X_UA_MOBILE,
      },
    });
    const rsp = data?.RESPONSE || data || {};
    const errMsg = rsp?.error || rsp?.errorMessage || data?.ERROR_MESSAGE || '';
    return { ok: res.status === 200 && !errMsg, message: String(errMsg || 'OK') };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

export function extractNepCouponOffers(pdpData) {
  const results = [];
  const slots = pdpData?.RESPONSE?.slots || [];
  for (const slot of slots) {
    const wd = slot?.widget?.data;
    if (!wd || typeof wd !== 'object' || typeof wd.nepContext !== 'string' || !wd.nepContext) continue;
    const nepContext = wd.nepContext;
    const seen = new Set();

    const walk = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 14) return;
      if (Array.isArray(node)) {
        for (const el of node) walk(el, depth + 1);
        return;
      }
      if (node.offerType === 'USER_COUPON_SELECTION') {
        const alreadyApplied = node.applied === true || node.selected === true;
        const label = node.discountedPriceText || node.offerTitle || 'Product Coupon';
        const findAction = (x, d = 0) => {
          if (!x || typeof x !== 'object' || d > 10) return null;
          if (x.type === 'NEP_OFFER' && x.params && x.params.userSelectionContext) return x.params;
          for (const v of Object.values(x)) {
            if (v && typeof v === 'object') {
              const found = findAction(v, d + 1);
              if (found) return found;
            }
          }
          return null;
        };
        const params = findAction(node, 0);
        if (params && !seen.has(params.userSelectionContext)) {
          seen.add(params.userSelectionContext);
          results.push({ nepContext, params, alreadyApplied, label });
        }
      }
      for (const v of Object.values(node)) {
        if (v && typeof v === 'object') walk(v, depth + 1);
      }
    };
    walk(wd, 0);
  }
  return results;
}

export async function applyNepOfferCoupon(ctx, nepOffer) {
  const { nepContext, params, label } = nepOffer;
  const cacheKey = `${ctx.accountId || 'browser'}:NEP:${params.listingId}:${params.userSelectionContext}`;
  const cachedAt = _claimedCouponCache.get(cacheKey);
  if (cachedAt && (Date.now() - cachedAt) < COUPON_CACHE_TTL_MS) {
    return { ok: true, label, cached: true };
  }
  const body = JSON.stringify({
    pageUri: params.productPageUrl || '',
    actionRequestContext: {
      type: 'NEP_OFFER',
      productPageUrl: params.productPageUrl || '',
      productId: params.productId || '',
      listingId: params.listingId || '',
      marketPlace: params.marketPlace || 'FLIPKART',
      userSelectionContext: params.userSelectionContext,
      nepContext,
    },
  });
  try {
    const { res, data } = await fkRomeFetch(ctx, '/api/1/action/view', {
      method: 'POST',
      body,
      headers: { 'flipkart_secure': 'true' },
    });
    const ok = res.status === 200 && data?.RESPONSE?.actionSuccess === true;
    if (ok) {
      _claimedCouponCache.set(cacheKey, Date.now());
      return { ok: true, label, message: 'Applied' };
    }
    return { ok: false, label, message: data?.RESPONSE?.errorMessage || data?.ERROR_MESSAGE || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, label, message: e.message };
  }
}

export async function discoverAndClaimProductCoupons(ctx, productUrl, pincode = '', explicitCodes = '') {
  const applied = [];
  const manualCodes = String(explicitCodes || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // 1. Claim any explicitly configured text coupon codes first
  for (const code of manualCodes) {
    const r = await claimCouponCode(ctx, code);
    console.log(`[Snipe/coupon:${ctx.name}] claim explicit ${code} ->`, r.ok, r.message);
    if (r.ok) {
      applied.push(code);
      if (!r.cached) logToPopup(`[${ctx.name}] 🎟 Coupon claimed: ${code}`, 'ok');
    } else {
      logToPopup(`[${ctx.name}] 🎟 Coupon ${code}: ${r.message}`, 'warn');
    }
  }

  // 2. Discover & apply Flipkart product-page ATLAS_NEP_V2 coupons (USER_COUPON_SELECTION -> NEP_OFFER + nepContext)
  if (productUrl) {
    try {
      const pageUri = (() => {
        try {
          const u = new URL(productUrl);
          return u.pathname + u.search;
        } catch {
          return productUrl;
        }
      })();
      const body = JSON.stringify({
        pageUri,
        pageContext: { trackingContext: { context: { eVar61: 'direct_product' } } },
        locationContext: { pincode: pincode || null, changed: false },
      });
      const { res, data } = await fkRomeFetch(ctx, '/api/4/page/fetch?cacheFirst=false', {
        method: 'POST',
        body,
      });
      if (res.status === 200 && data) {
        // 2a. Primary: Modern Flipkart ATLAS_NEP_V2 product coupons (e.g. "Save ₹2,000 extra")
        const nepCoupons = extractNepCouponOffers(data);
        for (const nep of nepCoupons) {
          if (nep.alreadyApplied) {
            applied.push(nep.label || 'Product Coupon');
            continue;
          }
          const r = await applyNepOfferCoupon(ctx, nep);
          console.log(`[Snipe/coupon:${ctx.name}] NEP_OFFER apply (${nep.label}) ->`, r.ok, r.message);
          if (r.ok) {
            applied.push(nep.label || 'Product Coupon');
            if (!r.cached) logToPopup(`[${ctx.name}] 🎟 Product coupon applied: ${nep.label}`, 'ok');
          } else {
            logToPopup(`[${ctx.name}] 🎟 Coupon (${nep.label}): ${r.message}`, 'warn');
          }
        }

        // 2b. Legacy/text coupon codes embedded on PDP
        const hints = extractCouponHints(data);
        for (const code of hints.codes.slice(0, 5)) {
          if (manualCodes.some((m) => m.toUpperCase() === code.toUpperCase())) continue;
          const r = await claimCouponCode(ctx, code);
          if (r.ok) {
            applied.push(code);
            if (!r.cached) logToPopup(`[${ctx.name}] 🎟 Auto-claimed coupon: ${code}`, 'ok');
          }
        }
      }
    } catch (e) {
      console.warn(`[Snipe/coupon:${ctx.name}] product coupon scan failed:`, e.message);
    }
  }

  // 3. Fallback: check account reward coupons (/api/3/coupon/list) if none found on PDP
  if (applied.length === 0) {
    try {
      const { res, data } = await fkRomeFetch(ctx, '/api/3/coupon/list?_format=json', { method: 'GET' });
      const list = data?.RESPONSE?.coupons || [];
      if (res.status === 200 && Array.isArray(list)) {
        for (const c of list.filter((x) => x?.applicable && x?.couponCode).slice(0, 3)) {
          const r = await claimCouponCode(ctx, c.couponCode);
          if (r.ok) {
            applied.push(c.couponCode);
            if (!r.cached) logToPopup(`[${ctx.name}] 🎟 Applied reward coupon: ${c.couponCode}`, 'ok');
          }
        }
      }
    } catch {}
  }

  return [...new Set(applied)];
}

async function initiateCheckout(ctx, lst, qty, cfg) {
  const body = JSON.stringify({
    cartRequest: { cartContext: { [lst]: { quantity: qty, payWithEMISelected: false } } },
    checkoutType: 'PHYSICAL',
  });

  const MAX_ATTEMPTS = 5;
  const RETRY_BACKOFF_MS = [500, 1500, 4500, 8000];
  // Stock flips are transient; the first two "not serviceable" retries should
  // fire fast (150ms) to catch a flip within a single-second drop window.
  // After that fall back to the normal backoff.
  const FAST_RETRY_MS = 150;
  const FAST_RETRY_LIMIT = 2;
  const MAX_NOT_SERVICEABLE = 5;
  let lastReason = 'unknown';
  let notServiceableCount = 0;

  const retryDelay = async (attempt, { fast = false } = {}) => {
    if (attempt >= MAX_ATTEMPTS) return;
    const baseMs = fast
      ? FAST_RETRY_MS
      : RETRY_BACKOFF_MS[attempt - 1] || RETRY_BACKOFF_MS.at(-1);
    const backoffMs = Math.round(baseMs * (0.8 + Math.random() * 0.4));
    console.log(`[Snipe/co:${ctx.name}] retry ${attempt + 1}/${MAX_ATTEMPTS} in ${backoffMs}ms${fast ? ' · fast' : ''}`);
    await delay(backoffMs);
  };

  let networkErrCount = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkAborted(ctx);
    let res, data;
    try {
      ({ res, data } = await fkRomeFetch(ctx, '/api/5/checkout?loginFlow=false&view=FLIPKART', {
        method: 'POST', body,
      }));
    } catch (fetchErr) {
      if (fetchErr?.name === 'LaneAbortError' || ctx?.signal?.aborted) throw fetchErr;
      networkErrCount++;
      const retryable = fetchErr.name === 'AbortError'
        || /fetch failed|network|ECONNRESET|ENOTFOUND|ETIMEDOUT/i.test(fetchErr.message);
      lastReason = `network: ${fetchErr.message}`;
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout network err (${networkErrCount}): ${fetchErr.message}`);
      if (!retryable || networkErrCount >= 3 || attempt >= MAX_ATTEMPTS) throw fetchErr;
      logToPopup(`[${ctx.name}] Network error · retrying checkout (${networkErrCount}/3)`, 'warn');
      await retryDelay(attempt);
      continue;
    }

    const statusCode = data?.STATUS_CODE ?? res?.status;
    if (statusCode === 401) {
      const errMsg = (data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || '').toLowerCase();
      if (errMsg.includes('digital') || errMsg.includes('membership') || errMsg.includes('restricted')) {
        throw new Error(`Item checkout restricted (${data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage})`);
      }
      throw new Error('Not logged in to Flipkart');
    }
    if (statusCode === 400 && data?.RESPONSE?.errorCode === 'CHECKOUT_SHIELD_RESTRICTED_ITEM') {
      throw new Error(`Restricted item: ${data.RESPONSE.errorMessage}`);
    }
    const responseText = JSON.stringify(data || '').toLowerCase();
    if (responseText.includes('item not available for purchase') || responseText.includes('not available for purchase')) {
      // On flash drops stock occasionally vanishes at checkout but returns within
      // a few hundred ms as wave-2 seller slots open. Retry twice before giving up.
      notServiceableCount++;
      if (notServiceableCount <= 2 && attempt < MAX_ATTEMPTS) {
        lastReason = `not available · retry ${notServiceableCount}/2`;
        console.warn(`[Snipe/co:${ctx.name}] item not available · retry ${notServiceableCount}/2 in 300ms`);
        logToPopup(`[${ctx.name}] Item not available · retry ${notServiceableCount}/2`, 'warn');
        await delay(300);
        continue;
      }
      throw new Error(`Item not available for purchase: ${data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || 'Flipkart rejected the item'}`);
    }
    if (statusCode === 403) {
      lastReason = 'access denied / forbidden (403)';
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout attempt ${attempt}: 403 Access Denied on DC=${ctx.dc}`);
      const nextDc = ctx.dc === 2 ? 1 : 2;
      ctx.dc = nextDc;
      logToPopup(`[${ctx.name}] 403 Access Denied · switched to DC ${ctx.dc}`, 'warn');
      await delay(250);
      continue;
    }
    if (statusCode === 429) {
      lastReason = 'rate limited (429)';
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout attempt ${attempt}: ${lastReason}`);
      await retryDelay(attempt);
      continue;
    }
    // 529 = Flipkart "site overloaded" during flash drops. All DCs are hammered
    // equally, so DC-hopping doesn't help. Use a short fixed delay to stay in
    // the stock window instead of the normal exponential backoff.
    if (statusCode === 529) {
      lastReason = 'server overloaded (529)';
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout attempt ${attempt}: ${lastReason}`);
      logToPopup(`[${ctx.name}] Flipkart overloaded (529) · retry ${attempt}/${MAX_ATTEMPTS}`, 'warn');
      await delay(150 + Math.floor(Math.random() * 100));
      continue;
    }
    if (statusCode !== 200) {
      lastReason = data?.ERROR_MESSAGE || data?.RESPONSE?.errorMessage || (statusCode ? `HTTP ${statusCode}` : 'no-status');
      const bodySnippet = JSON.stringify(data || '').slice(0, 400);
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout attempt ${attempt} on DC=${ctx.dc}: ${lastReason} · body=${bodySnippet}`);
      // 5xx or opaque failure → hop DC before next retry. Flipkart shards
      // checkout capacity and Shield state per DC, so a 500 on DC=2 may
      // succeed on DC=1 immediately. Cheap enough to always try.
      if (statusCode >= 500 || statusCode == null) {
        const nextDc = ctx.dc === 2 ? 1 : 2;
        if (nextDc !== ctx.dc) {
          console.log(`[Snipe/co:${ctx.name}] hopping DC ${ctx.dc} → ${nextDc} after ${statusCode || 'no-status'}`);
          ctx.dc = nextDc;
        }
        if (statusCode >= 500) {
          logToPopup(`[${ctx.name}] Checkout server error ${statusCode} · retrying on DC ${ctx.dc}`, 'warn');
        }
      }
      await retryDelay(attempt);
      continue;
    }

    try {
      const store = data?.RESPONSE?.orderSummary?.requestedStores?.[0];
      const item = store?.buyableStateItems?.[0];
      if (!item) {
        const nonBuyable = store?.nonBuyableStateItems?.[0];
        const msg = nonBuyable?.itemPromiseInfo?.serviceabilityText || nonBuyable?.listingStatus || 'no buyable items in orderSummary';
        notServiceableCount++;
        lastReason = `item unavailable · ${msg}`;
        console.warn(`[Snipe/co:${ctx.name}] no buyable item (attempt ${attempt}/${MAX_ATTEMPTS}): ${msg}`);
        if (attempt >= MAX_ATTEMPTS || notServiceableCount >= MAX_NOT_SERVICEABLE) {
          throw new Error(`Item not available for purchase: ${msg}`);
        }
        await retryDelay(attempt, { fast: true });
        continue;
      }
      const serviceable = item?.itemPromiseInfo?.serviceable;
      if (!serviceable) {
        notServiceableCount++;
        const svcText = item?.itemPromiseInfo?.serviceabilityText || 'no serviceability text';
        lastReason = `not serviceable · ${svcText}`;
        console.warn(`[Snipe/co:${ctx.name}] not serviceable (${notServiceableCount}/${MAX_NOT_SERVICEABLE}): ${svcText}`);
        if (notServiceableCount >= MAX_NOT_SERVICEABLE) {
          throw new Error(`checkout says not serviceable to your pincode — ${svcText}`);
        }
        // First 2 not-serviceable retries fire fast to catch a stock flip
        // that lands within the drop window; after that back off normally.
        await retryDelay(attempt, { fast: notServiceableCount <= FAST_RETRY_LIMIT });
        continue;
      }

      const cartRefID = item.cartItemRefId;
      const grandTotal = data.RESPONSE.orderSummary.checkoutSummary.grandTotal;
      const gstInfo = data.RESPONSE.orderSummary.checkoutSummary.gstInfo;
      const selectedAddressId = extractSelectedAddressId(data);

      if (!cfg.GST_apply && gstInfo?.applicable && gstInfo?.businessDetails) {
        try { await removeGST(ctx, gstInfo.businessDetails); }
        catch (e) { console.warn(`[Snipe/co:${ctx.name}] removeGST failed`, e); }
      }
      if (cfg.supercoins_apply && cartRefID) {
        try { await applySupercoins(ctx, cartRefID); }
        catch (e) { console.warn(`[Snipe/co:${ctx.name}] applySupercoins failed`, e); }
      }
      return { cartRefID, grandTotal, selectedAddressId, rawData: data };
    } catch (e) {
      if (e?.name === 'LaneAbortError' || ctx?.signal?.aborted) throw e;
      if (/not serviceable to your pincode|Restricted|logged in|Item not available/.test(e.message)) throw e;
      lastReason = 'parse error: ' + e.message;
      console.warn(`[Snipe/co:${ctx.name}] initiateCheckout attempt ${attempt}: parse error`, e.message);
      await retryDelay(attempt);
    }
  }
  throw new Error(`initiateCheckout exhausted retries — last: ${lastReason}`);
}

async function getPaymentToken(ctx) {
  for (let attempt = 0; attempt < 6; attempt++) {
    let data;
    try {
      ({ data } = await fkRomeFetch(ctx, '/api/3/checkout/paymentToken', { method: 'GET' }));
    } catch (err) {
      // Network error between initiateCheckout and payment token — item is already
      // reserved. Retry rather than abort so the reservation isn't wasted.
      console.warn(`[Snipe/co:${ctx.name}] getPaymentToken network error attempt ${attempt + 1}: ${err.message}`);
      if (attempt >= 5) throw new Error(`getPaymentToken exhausted retries (last: ${err.message})`);
      await delay(300 * (attempt + 1));
      continue;
    }
    const gpt = data?.RESPONSE?.getPaymentToken;
    const token = gpt?.token || data?.RESPONSE?.token || data?.token;
    if (token) return token;
    console.log(`[Snipe/co:${ctx.name}] getPaymentToken response (attempt ${attempt + 1}):`, JSON.stringify(data));
    const alertMsg = gpt?.alertMessage?.message || data?.RESPONSE?.errorMessage || data?.ERROR_MESSAGE;
    if (alertMsg) {
      console.log(`[Snipe/co:${ctx.name}] payment token alert:`, alertMsg);
      logToPopup(`[${ctx.name}] Payment token alert: ${alertMsg}`, 'warn');
    }
    await delay(300 * (attempt + 1));
  }
  throw new Error('getPaymentToken exhausted retries');
}

// ─── Payment instruments ───────────────────────────────────────

const DEVICE_INFO = {
  colorDepth: 24, javaEnabled: false, javaScriptEnabled: true,
  language: 'en-IN', screenHeight: 1080, screenWidth: 1920, timeDifference: -330,
};
const DEVICE_CAPS = {
  read_sms: false, phonepe_sdk: false, juspay_sdk: false, nda_enabled: false, upi_enabled: false,
};

// Extract order reference from primary_action.parameters (used by COD/GV).
function extractOrderRef(pa) {
  const p = pa?.parameters || {};
  return p.order_id || p.orderId || p.reference_id || p.referenceId || null;
}

function extractPaymentOrderRef(data) {
  return extractOrderRef(data?.primary_action)
    || data?.order_id || data?.orderId || data?.reference_id || data?.referenceId || null;
}

function paymentResponseSummary(data) {
  return {
    response_type: data?.response_type || null,
    response_status: data?.response_status || null,
    response_keys: data && typeof data === 'object' ? Object.keys(data) : [],
    primary_action_keys: data?.primary_action && typeof data.primary_action === 'object'
      ? Object.keys(data.primary_action) : [],
    parameter_keys: data?.primary_action?.parameters && typeof data.primary_action.parameters === 'object'
      ? Object.keys(data.primary_action.parameters) : [],
    message_codes: Array.isArray(data?.messages)
      ? data.messages.map((message) => message?.status_code || message?.code || 'unknown') : [],
  };
}

async function submitFinalOrder(ctx, action) {
  const target = action?.target || action?.url;
  if (!target) return { orderRef: null, status: null };
  const method = String(action?.http_method || action?.httpMethod || 'POST').toUpperCase();
  const parameters = action?.parameters || {};
  const formBody = typeof parameters === 'string'
    ? parameters
    : new URLSearchParams(parameters).toString();
  const init = {
    method,
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      ...(method === 'GET' ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      Referer: 'https://www.flipkart.com/payments?isRevampedDesktopView=true',
    },
    ...(method === 'GET' ? {} : { body: formBody }),
  };
  const res = await fkFetch(ctx, target, init);
  const text = await res.text();
  logToPopup(`[${ctx.name}] Verifying final order response · HTTP ${res.status}`, res.status >= 200 && res.status < 300 ? 'info' : 'warn');
  const match = `${res.finalUrl || ''}\n${text}`.match(/OD\d{16,18}/i);
  return {
    orderRef: match ? match[0].toUpperCase() : null,
    status: res.status,
    finalUrl: res.finalUrl || null,
    accepted: res.status >= 200 && res.status < 300,
  };
}

async function finalizePaymentSuccess(ctx, pa, data) {
  let finalOrder = null;
  if (pa?.target || pa?.url) {
    try {
      finalOrder = await submitFinalOrder(ctx, pa);
    } catch (error) {
      console.warn(`[Snipe/co:${ctx.name}] final order callback failed:`, error.message);
    }
  }
  const orderRef = finalOrder?.orderRef || extractPaymentOrderRef(data);
  return { orderRef, finalOrder };
}

async function payCOD(ctx, token) {
  const body = JSON.stringify({
    token,
    payment_instrument: 'COD',
    remove_captcha_page: true,
    device_information: DEVICE_INFO,
    device_capabilities: DEVICE_CAPS,
    is_diff_shown_to_user: false,
  });
  let lastReason = 'no response';
  for (let i = 0; i < 5; i++) {
    const { data } = await fkPaymentsFetch(ctx, '/fkpay/api/v3/payments/pay?instrument=COD', {
      method: 'POST', body,
    }, token);

    const rtype = data?.response_type;
    const rstatus = data?.response_status;

    if (rtype === 'PAYMENT_SUCCESS') {
      const action = data?.primary_action || data?.primaryAction;
      let finalOrder;
      try {
        finalOrder = await submitFinalOrder(ctx, action);
      } catch (error) {
        console.warn(`[Snipe/co:${ctx.name}] final COD order submission failed`, error.message);
        return { ok: false, reason: `COD payment succeeded but final order submission failed: ${error.message}` };
      }
      const orderRef = finalOrder?.orderRef || extractPaymentOrderRef(data);
      if (!orderRef && finalOrder?.accepted) {
        console.warn(`[Snipe/co:${ctx.name}] final COD order accepted without order reference`, {
          final_status: finalOrder.status,
          ...paymentResponseSummary(data),
        });
        return { ok: true, headless: true, orderRef: null, orderRefUnavailable: true };
      }
      if (!orderRef) {
        console.warn(`[Snipe/co:${ctx.name}] final COD submission returned no order reference`, {
          final_status: finalOrder?.status || null,
          ...paymentResponseSummary(data),
        });
        return { ok: false, reason: 'COD payment succeeded but Flipkart returned no confirmed order reference' };
      }
      return { ok: true, headless: true, orderRef };
    }

    // Captcha / challenge / any non-success needs manual handling.
    if (rtype === 'CAPTCHA' || rtype === 'CHALLENGE' || rtype === 'OTP') {
      const paymentUrl = `https://www.flipkart.com/payments?isRevampedDesktopView=true&token=${encodeURIComponent(token)}`;
      logToPopup(`[${ctx.name}] COD requires ${rtype} — opening payment page for manual completion`, 'warn');
      return {
        ok: true, headless: false,
        openTab: { target: paymentUrl, method: 'GET' },
        reason: `manual: ${rtype}`,
      };
    }

    const msg = (data?.messages && data.messages[0]?.status_code) || rtype || rstatus || 'no status';
    lastReason = msg;
    console.log(`[Snipe/co:${ctx.name}] COD not yet success:`, msg);
    await delay(200 * (i + 1));
  }
  return { ok: false, reason: `COD payment did not succeed — last: ${lastReason}` };
}

async function payCard(ctx, token, card) {
  if (!card || !card.number || !card.expiry || !card.cvv) {
    return { ok: false, reason: 'card details incomplete (need number, expiry MM/YY, cvv)' };
  }
  const parts = String(card.expiry).split('/').map((s) => s.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: 'card expiry must be MM/YY' };
  }
  const [expMonth, expYearRaw] = parts;
  const expYear = expYearRaw.length === 2 ? '20' + expYearRaw : expYearRaw;
  const body = JSON.stringify({
    payment_instrument: 'CREDIT',
    token,
    card_number: String(card.number).replace(/\s+/g, ''),
    expiry_month: expMonth,
    expiry_year: expYear,
    cvv: String(card.cvv),
    device_information: DEVICE_INFO,
    device_capabilities: DEVICE_CAPS,
    is_diff_shown_to_user: false,
  });
  let lastReason = 'no response';
  for (let i = 0; i < 3; i++) {
    const { data } = await fkPaymentsFetch(ctx, '/fkpay/api/v3/payments/paywithdetails?instrument=CREDIT', {
      method: 'POST', body,
    }, token);

    const rstatus = data?.response_status;
    const rtype = data?.response_type;
    const pa = data?.primary_action;

    // Non-3DS or auto-approved: finalize callback with Flipkart and extract orderRef.
    if (rtype === 'PAYMENT_SUCCESS') {
      const { orderRef } = await finalizePaymentSuccess(ctx, pa, data);
      return { ok: true, headless: true, orderRef };
    }

    // 3DS handoff: response_status SUCCESS + primary_action → bank ACS URL.
    if (rstatus === 'SUCCESS' && pa?.target) {
      return {
        ok: true, headless: false,
        openTab: {
          target: pa.target,
          method: (pa.http_method || 'POST').toUpperCase(),
          params: pa.parameters || {},
        },
      };
    }

    // PAYMENT_INITIATE_FAILURE with primary_action → let bank show error page (per FlashBuy).
    const msg = (data?.messages && data.messages[0]?.status_code) || null;
    if (msg && pa?.target) {
      logToPopup(`[${ctx.name}] Card init warning: ${msg} — opening bank page`, 'warn');
      return {
        ok: true, headless: false,
        openTab: {
          target: pa.target,
          method: (pa.http_method || 'POST').toUpperCase(),
          params: pa.parameters || {},
        },
      };
    }

    lastReason = msg || rtype || rstatus || 'no status';
    console.log(`[Snipe/co:${ctx.name}] card pay not ready:`, lastReason);
    await delay(200 * (i + 1));
  }
  return { ok: false, reason: `card payment did not return primary_action — last: ${lastReason}` };
}

async function payNetbank(ctx, token, bankcode) {
  const body = JSON.stringify({
    token,
    payment_instrument: 'NET_OPTIONS',
    bank_code: bankcode,
    device_information: DEVICE_INFO,
    device_capabilities: DEVICE_CAPS,
    is_diff_shown_to_user: false,
  });
  let lastReason = 'no response';
  for (let i = 0; i < 3; i++) {
    const { data } = await fkPaymentsFetch(ctx, '/fkpay/api/v3/payments/paywithdetails?instrument=NET_OPTIONS', {
      method: 'POST', body,
    }, token);

    const rstatus = data?.response_status;
    const pa = data?.primary_action;

    if (rstatus === 'SUCCESS' && pa?.target) {
      return {
        ok: true, headless: false,
        openTab: {
          target: pa.target,
          method: (pa.http_method || 'POST').toUpperCase(),
          params: pa.parameters || {},
        },
      };
    }

    // Some Flipkart NB responses carry a primary_action with a `messages` list
    // even though response_status isn't SUCCESS — surface the bank page so the
    // user can complete or see the failure.
    const msg = (data?.messages && data.messages[0]?.status_code) || null;
    if (msg && pa?.target) {
      logToPopup(`[${ctx.name}] Netbank init warning: ${msg} — opening bank page`, 'warn');
      return {
        ok: true, headless: false,
        openTab: {
          target: pa.target,
          method: (pa.http_method || 'POST').toUpperCase(),
          params: pa.parameters || {},
        },
      };
    }
    lastReason = msg || data?.response_type || rstatus || 'no status';
    console.log(`[Snipe/co:${ctx.name}] netbank not yet ready:`, lastReason);
    await delay(200 * (i + 1));
  }
  return { ok: false, reason: `netbank pay did not return primary_action — last: ${lastReason}` };
}

// ─── UPI (DYNAMIC_QR) ──────────────────────────────────────────

async function payUpiInit(ctx, token, vpa) {
  const body = JSON.stringify({
    token,
    payment_instrument: 'DYNAMIC_QR',
    provider: 'FLIPKART',
    user_selected_adjustment_ids: [],
    device_information: DEVICE_INFO,
    device_capabilities: { ...DEVICE_CAPS, upi_enabled: true },
    is_diff_shown_to_user: false,
    ...(vpa ? { vpa } : {}),
  });
  const { data } = await fkPaymentsFetch(ctx, '/fkpay/api/v3/payments/paywithdetails?instrument=DYNAMIC_QR', {
    method: 'POST', body,
  }, token);
  if (data?.response_status !== 'SUCCESS') {
    const msg = (data?.messages && data.messages[0]?.status_code) || data?.response_type || 'init failed';
    throw new Error(`UPI init: ${msg}`);
  }
  const idet = data?.instrument_details || {};
  return {
    txn_id: data?.txn_id,
    qr_code: idet.qr_code || null,
    upi_intent: idet.upi_intent || null,
    polling_interval_ms: (idet.polling_interval || 3) * 1000,
    expiry_time: idet.expiry_time || null,
    polling_text: idet.polling_text || 'Waiting for UPI payment…',
  };
}

async function payUpiPoll(ctx, token, txn_id) {
  const body = JSON.stringify({ transactionId: txn_id, token });
  const { data } = await fkPaymentsFetch(ctx, '/fkpay/api/v3/payments/upi/poll', {
    method: 'POST', body,
  }, token);
  return data || {};
}

async function payUpi(ctx, token, vpa, deferPolling = false) {
  const init = await payUpiInit(ctx, token, vpa);
  logToPopup(`[${ctx.name}] UPI QR ready · scan to pay (expires ${init.expiry_time || 'soon'})`, 'action');
  const qrPayload = {
    accountId: ctx.accountId,
    accountName: ctx.name,
    qr_code: init.qr_code,
    upi_intent: init.upi_intent,
    expiry_time: init.expiry_time,
    polling_text: init.polling_text,
    at: Date.now(),
  };
  // Background persists this into chrome.storage.session on receipt — offscreen
  // storage writes aren't reliable, so persistence must go through the SW.
  chrome.runtime.sendMessage({ type: MSG.UPI_QR_READY, ...qrPayload }).catch(() => {});

  if (deferPolling) {
    return {
      ok: true,
      pending: { ...init, token },
    };
  }

  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    await delay(init.polling_interval_ms);
    let poll;
    try { poll = await payUpiPoll(ctx, token, init.txn_id); }
    catch (e) { console.warn(`[Snipe/co:${ctx.name}] upi poll error`, e.message); continue; }

    const rtype = poll?.response_type;
    if (rtype === 'PAYMENT_SUCCESS') {
      const pa = poll?.primary_action || poll?.primaryAction;
      const { orderRef } = await finalizePaymentSuccess(ctx, pa, poll);
      return { ok: true, headless: true, orderRef };
    }
    if (rtype === 'PAYMENT_FAILURE') {
      return { ok: false, reason: poll?.response_message || 'UPI payment failed' };
    }
    // PAYMENT_PENDING → keep polling.
  }
  return { ok: false, reason: 'UPI payment timed out (5 min)' };
}

async function pollUpiUntilDone(ctx, pending) {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    await delay(pending.polling_interval_ms || 3000);
    let poll;
    try { poll = await payUpiPoll(ctx, pending.token, pending.txn_id); }
    catch (e) { console.warn(`[Snipe/co:${ctx.name}] upi poll error`, e.message); continue; }

    const rtype = poll?.response_type;
    if (rtype === 'PAYMENT_SUCCESS') {
      const pa = poll?.primary_action || poll?.primaryAction;
      const { orderRef } = await finalizePaymentSuccess(ctx, pa, poll);
      return { ok: true, headless: true, orderRef };
    }
    if (rtype === 'PAYMENT_FAILURE') {
      return { ok: false, reason: poll?.response_message || 'UPI payment failed' };
    }
  }
  return { ok: false, reason: 'UPI payment timed out (5 min)' };
}

export async function completeUpiPayment(pending, account = null) {
  const ctx = createCheckoutContext(account);
  ctx.name = account?.name || 'browser';
  if (account) {
    const switched = await chrome.runtime.sendMessage({
      type: 'ACCOUNT_SESSION_START',
      ctxId: ctx.id,
      accountId: account.id,
      cookies: account.cookies || [],
    });
    if (!switched?.ok) throw new Error(switched?.error || 'Could not activate saved account session');
  }
  try {
    return await pollUpiUntilDone(ctx, pending);
  } finally {
    if (account) {
      await chrome.runtime.sendMessage({
        type: 'ACCOUNT_SESSION_END',
        ctxId: ctx.id,
        accountId: account.id,
      }).catch((e) => console.warn(`[Snipe/co:${ctx.name}] account session restore failed:`, e?.message));
    }
  }
}

// Poll one UPI transaction without waiting. The offscreen scheduler uses this
// to round-robin many accounts while keeping each individual cookie swap
// isolated.
export async function pollUpiOnce(pending, account = null) {
  const ctx = createCheckoutContext(account);
  ctx.name = account?.name || 'browser';
  if (account) {
    const switched = await chrome.runtime.sendMessage({
      type: 'ACCOUNT_SESSION_START',
      ctxId: ctx.id,
      accountId: account.id,
      cookies: account.cookies || [],
    });
    if (!switched?.ok) throw new Error(switched?.error || 'Could not activate saved account session');
  }
  try {
    const poll = await payUpiPoll(ctx, pending.token, pending.txn_id);
    if (poll?.response_type === 'PAYMENT_SUCCESS') {
      const pa = poll?.primary_action || poll?.primaryAction;
      const { orderRef } = await finalizePaymentSuccess(ctx, pa, poll);
      return { done: true, ok: true, orderRef };
    }
    if (poll?.response_type === 'PAYMENT_FAILURE') {
      return { done: true, ok: false, reason: poll.response_message || 'UPI payment failed' };
    }
    return { done: false };
  } finally {
    if (account) {
      const ended = await chrome.runtime.sendMessage({
        type: 'ACCOUNT_SESSION_END',
        ctxId: ctx.id,
        accountId: account.id,
        persist: false,
      }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
      if (ended?.cookies?.length) account.cookies = ended.cookies;
      if (!ended?.ok) console.warn(`[Snipe/co:${ctx.name}] account session restore failed:`, ended?.error);
    }
  }
}

// ─── Public entry ──────────────────────────────────────────────

// `account` is optional. When supplied, the service worker temporarily
// installs that account's cookies into Chrome's managed jar. When null, the
// current browser session is used directly.
export async function runCheckout(target, config, account = null, opts = {}) {
  const ctx = createCheckoutContext(account, opts);
  if (!account) {
    ctx.name = 'browser';
  }
  console.log(`[Snipe/co:${ctx.name}] runCheckout ▶`, target.productId, 'pmode=' + config.pmode,
    account ? `account=${account.id}` : 'browser-session', `startDc=${ctx.dc}`);

  if (account) {
    const switched = await chrome.runtime.sendMessage({
      type: 'ACCOUNT_SESSION_START',
      ctxId: ctx.id,
      accountId: account.id,
      cookies: account.cookies || [],
    });
    if (!switched?.ok) throw new Error(switched?.error || 'Could not activate saved account session');
  }

  try {
    if (config.pmode === 'creditcard' && !config.card) {
      throw new Error('Card mode selected but no card saved / picked.');
    }
    if (config.pmode === 'creditcard' && !config.card?.cvv) {
      throw new Error('Card CVV missing. Enter CVV in the popup and try again — CVV is never stored.');
    }
    if (config.pmode === 'netbank' && !config.bank) {
      throw new Error('Netbank selected but no bank code configured.');
    }

    const pincode = config.pincode || '';
    const qty = Math.max(1, config.qty || 1);

    // Use the LID captured at poll time (target.pollLid) — the exact listing
    // the serviceability response said was available. Falls back to the ?lid=
    // param from the product URL if manually configured.
    // resolveListingId (/api/4/page/fetch) is intentionally NOT called here:
    // on a 40-account fanout it fires 40 concurrent fetches and causes
    // ECONNRESET ‘fetch failed’ errors in every lane before checkout even starts.
    const lst = target.pollLid || target.listingId;
    if (!lst) {
      throw new Error(
        'No listing ID available. Use a Flipkart URL containing ?lid= or let the tracker detect availability first (poll captures the LID automatically).'
      );
    }
    console.log(`[Snipe/co:${ctx.name}] LID:`, lst);

    // Affiliate HTML warmup intentionally removed: eliminates 500-1200ms hot-drop delay.

    // Auto-claim / apply product coupons BEFORE initiateCheckout so the
    // discounted price is reflected inside /api/5/checkout & maxPrice guard!
    let appliedCoupons = [];
    if (config.autoCoupon || config.couponCode) {
      try {
        appliedCoupons = await discoverAndClaimProductCoupons(
          ctx,
          config.autoCoupon ? target.url : '',
          pincode,
          config.couponCode || ''
        );
      } catch (e) {
        console.warn(`[Snipe/coupon:${ctx.name}] pre-checkout coupon error:`, e.message);
      }
    }

    // /api/5/checkout accepts cartContext inline and mints its own
    // cartItemRefId — no /api/5/cart round trip needed. Verified end-to-end
    // 2026-08-25 (see research/probe_buynow.js).
    let { cartRefID, grandTotal, selectedAddressId, rawData: coRawData } = await initiateCheckout(ctx, lst, qty, {
      GST_apply: !!config.GST_apply,
      supercoins_apply: !!config.supercoins_apply,
    });

    // Checkout-stage coupon hook: if checkout itself surfaces an unapplied coupon action
    // (e.g. cart-level coupon checkbox/action), apply it and re-fetch grandTotal.
    if ((config.autoCoupon || config.couponCode) && coRawData) {
      try {
        const coHints = extractCouponHints(coRawData);
        let appliedCheckoutCoupon = false;
        for (const arc of coHints.actions.slice(0, 2)) {
          const r = await runRawCouponAction(ctx, arc);
          if (r.ok) {
            appliedCheckoutCoupon = true;
            if (arc.couponCode) appliedCoupons.push(arc.couponCode);
          }
        }
        for (const code of coHints.codes.slice(0, 2)) {
          if (appliedCoupons.some((x) => x.toUpperCase() === code.toUpperCase())) continue;
          const r = await claimCouponCode(ctx, code);
          if (r.ok) {
            appliedCheckoutCoupon = true;
            appliedCoupons.push(code);
          }
        }
        if (appliedCheckoutCoupon) {
          ({ cartRefID, grandTotal, selectedAddressId } = await initiateCheckout(ctx, lst, qty, {
            GST_apply: !!config.GST_apply,
            supercoins_apply: !!config.supercoins_apply,
          }));
          logToPopup(`[${ctx.name}] 🎟 Checkout coupon applied · new total ₹${grandTotal}`, 'ok');
        }
      } catch (e) {
        console.warn(`[Snipe/coupon:${ctx.name}] checkout-stage coupon apply failed:`, e.message);
      }
    }
    // Only trigger the switch + re-initiate round-trip if the currently-selected
    // shipping address differs from the configured one. When the account's
    // default already matches (common case), we save ~500ms on the hot path.
    // If we couldn't determine the selected address (extractor returned null),
    // fall back to the safe always-switch behavior.
    if (config.addressId && selectedAddressId !== config.addressId) {
      const skipReason = selectedAddressId === null ? 'unknown current' : `current=${selectedAddressId}`;
      console.log(`[Snipe/co:${ctx.name}] switching shipping address · ${skipReason} → ${config.addressId}`);
      await switchCheckoutAddress(ctx, cartRefID, config.addressId, config.addressPincode || pincode);
      // Flipkart rotates cartItemRefId and recalculates serviceability after a
      // shipping-address change. Re-initiate before minting the payment token.
      ({ cartRefID, grandTotal, selectedAddressId } = await initiateCheckout(ctx, lst, qty, {
        GST_apply: !!config.GST_apply,
        supercoins_apply: !!config.supercoins_apply,
      }));
    } else if (config.addressId) {
      console.log(`[Snipe/co:${ctx.name}] address switch skipped · already ${config.addressId}`);
    }
    console.log(`[Snipe/co:${ctx.name}] checkout initiated · ₹${grandTotal} · cartRef=${cartRefID}`);

    // Price guard: abort before payment if the checkout total exceeds the
    // target's specific maxPrice (or global maxPrice fallback). The cart session
    // expires on its own — no order placed.
    const maxPrice = Number(target.maxPrice) || Number(config.maxPrice) || 0;
    if (maxPrice > 0 && grandTotal > maxPrice) {
      throw new Error(`Price guard: ₹${grandTotal} exceeds max ₹${maxPrice} · aborting checkout`);
    }

    checkAborted(ctx);
    const token = await getPaymentToken(ctx);
    checkAborted(ctx);
    console.log(`[Snipe/co:${ctx.name}] payment token acquired`);

    if (config.pmode === 'cod') {
      const r = await payCOD(ctx, token);
      if (r.ok && r.headless) return { headless: true, orderRef: r.orderRef, grandTotal, accountName: ctx.name, appliedCoupons };
      if (r.ok && !r.headless) return { headless: false, openTab: r.openTab, grandTotal, accountName: ctx.name, appliedCoupons };
      throw new Error(r.reason);
    }

    if (config.pmode === 'netbank') {
      const r = await payNetbank(ctx, token, config.bank);
      if (r.ok) return { headless: false, openTab: r.openTab, grandTotal, accountName: ctx.name, appliedCoupons };
      throw new Error(r.reason);
    }

    if (config.pmode === 'creditcard') {
      const r = await payCard(ctx, token, config.card);
      if (r.ok && r.headless) return { headless: true, orderRef: r.orderRef, grandTotal, accountName: ctx.name, appliedCoupons };
      if (r.ok && !r.headless) return { headless: false, openTab: r.openTab, grandTotal, accountName: ctx.name, appliedCoupons };
      throw new Error(r.reason);
    }

    if (config.pmode === 'upi') {
      const r = await payUpi(ctx, token, config.vpa, !!config.deferUpi);
      if (r.ok && r.pending) {
        return { headless: false, upiPending: r.pending, grandTotal, accountName: ctx.name, appliedCoupons };
      }
      if (r.ok) return { headless: true, orderRef: r.orderRef, grandTotal, accountName: ctx.name, appliedCoupons };
      throw new Error(r.reason);
    }

    const paymentUrl = config.pmode === 'emi'
      ? `https://www.flipkart.com/payments/emi/banks/plans?isRevampedDesktopView=true&token=${encodeURIComponent(token)}`
      : `https://www.flipkart.com/payments?isRevampedDesktopView=true&token=${encodeURIComponent(token)}`;

    return {
      headless: false,
      openTab: { target: paymentUrl, method: 'GET' },
      grandTotal,
      accountName: ctx.name,
      appliedCoupons,
    };
  } finally {
    if (account) {
      const ended = await chrome.runtime.sendMessage({
        type: 'ACCOUNT_SESSION_END',
        ctxId: ctx.id,
        accountId: account.id,
      }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
      if (ended?.cookies?.length) account.cookies = ended.cookies;
      if (!ended?.ok) console.warn(`[Snipe/co:${ctx.name}] account session restore failed:`, ended?.error);
    }
  }
}
