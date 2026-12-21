'use strict';

const fs = require('fs');
const path = require('path');
const { safeStorage, app } = require('electron');
const { getHwid } = require('./hwid');

const API_BASE = 'https://api.rknl.in/api/auth';
const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

class LicenseManager {
  constructor() {
    this._isLicensed = false;
    this._user = null;
    this._token = null;
    this._heartbeatTimer = null;
    this._onRevoked = null;
    this._userDataPath = null;
  }

  get isLicensed() {
    return this._isLicensed;
  }

  get user() {
    return this._user;
  }

  get hwid() {
    return getHwid();
  }

  _getStoragePath() {
    if (!this._userDataPath) {
      this._userDataPath = app.getPath('userData');
    }
    return path.join(this._userDataPath, 'auth_session.enc');
  }

  _saveToken(token) {
    this._token = token;
    try {
      const storagePath = this._getStoragePath();
      if (safeStorage.isEncryptionAvailable()) {
        const encrypted = safeStorage.encryptString(token);
        fs.writeFileSync(storagePath, encrypted);
      } else {
        // Base64 fallback if keychain unavailable
        fs.writeFileSync(storagePath, Buffer.from(token).toString('base64'), 'utf8');
      }
    } catch (err) {
      console.warn('[License] Failed to persist session token:', err.message);
    }
  }

  _loadToken() {
    try {
      const storagePath = this._getStoragePath();
      if (!fs.existsSync(storagePath)) return null;

      const raw = fs.readFileSync(storagePath);
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(raw);
      } else {
        return Buffer.from(raw.toString('utf8'), 'base64').toString('utf8');
      }
    } catch (err) {
      console.warn('[License] Failed to decrypt session token:', err.message);
      return null;
    }
  }

  _clearToken() {
    this._token = null;
    this._user = null;
    this._isLicensed = false;
    try {
      const storagePath = this._getStoragePath();
      if (fs.existsSync(storagePath)) {
        fs.unlinkSync(storagePath);
      }
    } catch {}
  }

  async _postJson(endpoint, data, token = null) {
    const url = `${API_BASE}/${endpoint}`;
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': `SnipeDesktop/${app.getVersion()} (${process.platform})`
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
        signal: controller.signal
      });
      clearTimeout(timeout);

      const json = await resp.json().catch(() => ({}));
      return { status: resp.status, ok: resp.ok, data: json };
    } catch (err) {
      clearTimeout(timeout);
      return { status: 0, ok: false, error: err.name === 'AbortError' ? 'Server connection timed out.' : err.message };
    }
  }

  async init(onRevokedCallback) {
    this._onRevoked = onRevokedCallback;
    const storedToken = this._loadToken();
    if (!storedToken) {
      this._isLicensed = false;
      return { ok: false, reason: 'NO_SESSION' };
    }

    // Validate stored token against the server
    const hwid = this.hwid;
    const res = await this._postJson('validate.php', { token: storedToken, hwid });

    if (res.ok && res.data && res.data.valid) {
      this._isLicensed = true;
      this._token = storedToken;
      this._user = res.data.user;
      this._startHeartbeat();
      console.log(`[License] Session validated successfully for ${this._user.email}`);
      return { ok: true, user: this._user };
    }

    console.warn('[License] Stored session validation failed:', res.data?.error || res.error);
    this._clearToken();
    return { ok: false, reason: res.data?.error || 'SESSION_EXPIRED', code: res.data?.code };
  }

  async login(email, password) {
    const hwid = this.hwid;
    const platform = process.platform;
    const appVersion = app.getVersion();

    const res = await this._postJson('login.php', {
      email,
      password,
      hwid,
      platform,
      app_version: appVersion
    });

    if (res.ok && res.data && res.data.success) {
      this._saveToken(res.data.token);
      this._isLicensed = true;
      this._user = res.data.user;
      this._startHeartbeat();
      console.log(`[License] User logged in: ${this._user.email}`);
      return { ok: true, user: this._user };
    }

    const errorMsg = res.data?.error || res.error || 'Authentication failed. Please check your credentials.';
    return { ok: false, error: errorMsg, code: res.data?.code };
  }

  async register(email, password) {
    const hwid = this.hwid;
    const platform = process.platform;
    const appVersion = app.getVersion();

    const res = await this._postJson('register.php', {
      email,
      password,
      hwid,
      platform,
      app_version: appVersion
    });

    if (res.ok && res.data && res.data.success) {
      return { ok: true, message: res.data.message, email: res.data.email };
    }

    const errorMsg = res.data?.error || res.error || 'Registration failed. Please check your details.';
    return { ok: false, error: errorMsg };
  }

  async logout(unlinkDevice = false) {
    this._stopHeartbeat();
    const token = this._token;
    const hwid = this.hwid;

    if (unlinkDevice && token) {
      try {
        await this._postJson('deactivate.php', { token, hwid });
        console.log('[License] Device unlinked on server');
      } catch (err) {
        console.warn('[License] Deactivate request failed:', err.message);
      }
    }

    this._clearToken();
    return { ok: true };
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(async () => {
      if (!this._token) return;
      const res = await this._postJson('validate.php', { token: this._token, hwid: this.hwid });
      if (!res.ok || !res.data || !res.data.valid) {
        console.warn('[License] Heartbeat failed. Revoking active session:', res.data?.error);
        const reason = res.data?.error || 'Session validation failed.';
        this._clearToken();
        this._stopHeartbeat();
        if (typeof this._onRevoked === 'function') {
          this._onRevoked(reason);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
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
      hwid: this.hwid
    };
  }
}

const licenseManager = new LicenseManager();
module.exports = licenseManager;
