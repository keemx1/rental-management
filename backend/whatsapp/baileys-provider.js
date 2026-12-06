/**
 * @fileoverview Baileys WhatsApp provider implementation.
 * Uses @whiskeysockets/baileys for the WhatsApp Web multi-device API.
 * Provides full session persistence, auto-reconnect, and production-grade error handling.
 * @module whatsapp/baileys-provider
 */

'use strict';

const { WhatsAppProvider } = require('./provider');
const { toWhatsAppJid } = require('./phone');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  WAMessageStatus,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

/** @typedef {'disconnected'|'connecting'|'qr_required'|'authenticating'|'connected'} ConnectionState */

const SESSION_DIR = path.join(__dirname, 'sessions');
const RECONNECT_DELAY_MS = 5000;
// If a connect attempt produces neither a QR nor an open connection within this
// window, the stored session is stale (Baileys will neither resume it nor emit a
// QR while those creds are on disk). We then wipe the session once and start a
// fresh pairing so the operator always gets a scannable QR. Valid sessions
// resume well within this window and are never disturbed.
const PAIRING_TIMEOUT_MS = 20000;

// WhatsApp Web build version. The 405 "Connection Failure" (no QR ever issued) is
// `client_too_old` — WhatsApp rejects an OUTDATED web build (Baileys #2370; the
// maintainer confirms the fix is a CURRENT WA version, not the WEB→MACOS tweak).
// So always use the live current build from fetchLatestBaileysVersion(). A fixed/
// pinned build rots and becomes client_too_old. The env override is only for a
// deliberate temporary pin (e.g. WHATSAPP_WA_VERSION=2.3000.1234567890).
async function resolveWaVersion() {
  const env = process.env.WHATSAPP_WA_VERSION;
  if (env && /^\d+\.\d+\.\d+$/.test(env.trim())) return env.trim().split('.').map(Number);
  const { version } = await fetchLatestBaileysVersion();
  return version;
}

/**
 * Baileys-based WhatsApp provider.
 * Connects to WhatsApp via the multi-device web protocol, persists auth state,
 * converts QR codes to base64 PNG, and handles automatic reconnection.
 * @extends WhatsAppProvider
 */
class BaileysWhatsAppProvider extends WhatsAppProvider {
  constructor() {
    super();

    /** @type {Object|null} Baileys socket instance */
    this.sock = null;

    /** @type {Object|null} Auth state credentials from useMultiFileAuthState */
    this.authState = null;

    /** @type {Function|null} Callback to persist credential updates */
    this.saveCreds = null;

    /** @type {ConnectionState} Current connection state */
    this.state = 'disconnected';

    /** @type {string|null} Current QR code as base64 data URL */
    this.qrCode = null;

    /** @type {NodeJS.Timeout|null} Reconnect timer handle */
    this._reconnectTimer = null;

    /** @type {boolean} True if disconnect() or logout() was called intentionally */
    this._intentionalClose = false;

    /** @type {boolean} True while a fresh-pairing refresh is in flight */
    this._refreshing = false;

    /** @type {number} How many times credentials were wiped for fresh pairing */
    this._pairingRefreshCount = 0;

    /** @type {NodeJS.Timeout|null} Pairing-stall watchdog handle */
    this._pairingWatchdog = null;

    /** @type {boolean} True once the stale-session reset has fired for this attempt */
    this._staleResetDone = false;

    /** @type {boolean} True once this socket has opened — a paired session must never be wiped */
    this._everConnected = false;

    /** @type {Object|null} Last connection-close details (status/reason/message) for diagnostics */
    this._lastDisconnect = null;

    /** @type {Object|null} Latest Baileys version info */
    this._version = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Initialize the provider: load auth state, fetch Baileys version, and connect.
   * @returns {Promise<void>}
   */
  async initialize() {
    this._intentionalClose = false;
    this._ensureSessionDir();

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    this.authState = state;
    this.saveCreds = saveCreds;

    // Pinned WhatsApp Web build (see resolveWaVersion) — the latest build returned
    // by fetchLatestBaileysVersion() is rejected by WhatsApp during pairing (405).
    this._version = await resolveWaVersion();

    this._setState('connecting');
    this._createSocket();
    this._armPairingWatchdog();
  }

  /**
   * Disconnect from WhatsApp gracefully.
   * Does NOT clear auth state (session can be resumed).
   * @returns {Promise<void>}
   */
  async disconnect() {
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._clearPairingWatchdog();

    if (this.sock) {
      try {
        await this.sock.end();
      } catch (_) { /* ignore */ }
      this.sock = null;
    }

    this.authState = null;
    this.saveCreds = null;
    this.qrCode = null;
    this._setState('disconnected');
    this.emit('disconnected');
  }

  /**
   * Logout and destroy the session permanently.
   * Calls sock.logout() then removes stored auth files.
   * @returns {Promise<void>}
   */
  async logout() {
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._clearPairingWatchdog();

    if (this.sock) {
      try {
        await this.sock.logout();
      } catch (_) { /* ignore – session may already be invalid */ }
      try {
        await this.sock.end();
      } catch (_) { /* ignore */ }
      this.sock = null;
    }

    this.authState = null;
    this.saveCreds = null;
    this.qrCode = null;

    this._clearSessionFiles();
    this._setState('disconnected');
    this.emit('disconnected');
  }

  /**
   * Destroy the socket and release resources (alias for cleanup).
   * Safe to call even if already disconnected.
   * @returns {Promise<void>}
   */
  async destroy() {
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._clearPairingWatchdog();

    if (this.sock) {
      try {
        await this.sock.end();
      } catch (_) { /* ignore */ }
      this.sock = null;
    }

    this.authState = null;
    this.saveCreds = null;
    this.qrCode = null;
    this._setState('disconnected');
  }

  // ─── Status ────────────────────────────────────────────────────────────────

  /**
   * Get the current connection status.
   * @returns {{state: ConnectionState, info: Object|null}}
   */
  getStatus() {
    let info = null;
    if (this.state === 'connected' && this.sock?.user) {
      info = {
        phone: this.sock.user.id?.replace(/:.*$/, '').replace('@s.whatsapp.net', ''),
        name: this.sock.user.name,
        platform: this.sock.user.platform,
      };
    }
    return { state: this.state, info };
  }

  /**
   * Get the current QR code as a base64 data URL, or null.
   * @returns {string|null}
   */
  getQRCode() {
    return this.qrCode;
  }

  /**
   * Connection diagnostics for troubleshooting pairing failures (read-only).
   * Surfaces whether the session thinks it is paired, the last disconnect
   * reason, and the watchdog/reset state so a silent "no QR" is never a mystery.
   */
  getDiagnostics() {
    return {
      state: this.state,
      sessionRegistered: !!(this.authState && this.authState.creds && this.authState.creds.registered),
      qrPresent: !!this.qrCode,
      everConnected: this._everConnected,
      staleResetDone: this._staleResetDone,
      lastDisconnect: this._lastDisconnect,
      baileysVersion: Array.isArray(this._version) ? this._version.join('.') : this._version,
    };
  }

  /**
   * Get session information if connected.
   * @returns {{phone: string, name: string, platform: string}|null}
   */
  getSessionInfo() {
    if (this.state !== 'connected' || !this.sock?.user) return null;
    const u = this.sock.user;
    return {
      phone: u.id?.replace(/:.*$/, '').replace('@s.whatsapp.net', ''),
      name: u.name || '',
      platform: u.platform || '',
    };
  }

  // ─── Messaging ─────────────────────────────────────────────────────────────

  /**
   * Send a text message.
   * @param {string} phone - Recipient phone number (international format without +)
   * @param {string} text - Message text
   * @returns {Promise<{success: boolean, id: string}>}
   */
  async sendText(phone, text) {
    const jid = this._resolveJid(phone);
    const result = await this.sock.sendMessage(jid, { text });
    return { success: true, id: result.key.id };
  }

  /**
   * Send a media message (image, audio, video).
   * @param {string} phone - Recipient phone number
   * @param {Buffer} buffer - Media buffer
   * @param {string} mimetype - MIME type (e.g. 'image/png')
   * @param {string} [filename] - Optional filename
   * @returns {Promise<{success: boolean, id: string}>}
   */
  async sendMedia(phone, buffer, mimetype, filename) {
    const jid = this._resolveJid(phone);
    const result = await this.sock.sendMessage(jid, {
      image: buffer,
      mimetype,
      fileName: filename || 'file',
    });
    return { success: true, id: result.key.id };
  }

  /**
   * Send a document/file.
   * @param {string} phone - Recipient phone number
   * @param {Buffer} buffer - Document buffer
   * @param {string} mimetype - MIME type (e.g. 'application/pdf')
   * @param {string} filename - Filename
   * @returns {Promise<{success: boolean, id: string}>}
   */
  async sendDocument(phone, buffer, mimetype, filename) {
    const jid = this._resolveJid(phone);
    const result = await this.sock.sendMessage(jid, {
      document: buffer,
      mimetype,
      fileName: filename,
    });
    return { success: true, id: result.key.id };
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  /**
   * Create the Baileys socket and attach all event handlers.
   * @private
   */
  _createSocket() {
    // Close any previous socket BEFORE creating a new one. Without this every
    // reconnect / fresh-pairing re-init stacks a live socket that fights the new
    // one for the single WhatsApp session (440 connectionReplaced) and stalls the
    // event loop — the exact failure behind the earlier production outage. The old
    // socket's handlers are detached first so its close event cannot interfere.
    if (this.sock) {
      const old = this.sock;
      this.sock = null;
      try {
        if (old.ev && typeof old.ev.removeAllListeners === 'function') {
          old.ev.removeAllListeners();
        }
      } catch (_) { /* ignore */ }
      try { if (typeof old.end === 'function') old.end(); } catch (_) { /* ignore */ }
    }

    this.sock = makeWASocket({
      auth: this.authState,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      // WhatsApp's [platform, browser, version]. Use the machine's natural
      // platform (Browsers.appropriate) — the Baileys maintainer warns that
      // forcing MACOS can look suspicious to WhatsApp. The 405 was a stale WA
      // version (client_too_old), not the platform.
      browser: Browsers.appropriate('Chrome'),
      generateHighQualityLinkPreview: false,
      version: this._version,
    });

    this._attachHandlers();
  }

  /**
   * Attach Baileys event handlers to the socket.
   * @private
   */
  _attachHandlers() {
    const sock = this.sock;

    // ── Connection / QR ──────────────────────────────────────────────────
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this._handleQr(qr);
      }

      if (connection === 'open') {
        this._setState('connected');
        this.qrCode = null;
        this._clearReconnectTimer();
        this._clearPairingWatchdog();
        this._pairingRefreshCount = 0;
        this._staleResetDone = false;
        this._everConnected = true;
        console.log('[BaileysWhatsApp] connection OPEN');
        this.emit('connected');
        return;
      }

      if (connection === 'connecting') {
        this._setState('connecting');
        return;
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;
        const errMessage =
          lastDisconnect?.error?.message || lastDisconnect?.error?.output?.payload?.message || '';
        this._lastDisconnect = {
          statusCode: statusCode ?? null,
          reason: (statusCode != null ? DisconnectReason[statusCode] : null) || 'unknown',
          message: String(errMessage).substring(0, 300),
          at: new Date().toISOString(),
        };
        console.log(
          `[BaileysWhatsApp] connection close: statusCode=${statusCode} (${DisconnectReason[statusCode] || 'unknown'}) intentional=${this._intentionalClose} msg=${String(errMessage).substring(0, 200)}`
        );

        // Logged-out or forbidden – stored credentials are permanently invalid.
        // WhatsApp will never emit a QR while these are on disk, so wipe them
        // and restart with a fresh auth state to trigger a new pairing QR.
        if (
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.forbidden
        ) {
          this._intentionalClose = true;
          this._clearReconnectTimer();

          if (!this._refreshing && this._pairingRefreshCount < 2) {
            this._refreshing = true;
            this._pairingRefreshCount += 1;
            console.log(
              `[BaileysWhatsApp] Stored session rejected (statusCode=${statusCode}) — clearing credentials and starting fresh pairing (attempt ${this._pairingRefreshCount}/2)`
            );
            this.qrCode = null;
            this.authState = null;
            this.saveCreds = null;
            this._clearSessionFiles();
            // Stay CONNECTING (no 'disconnected' emit) so the UI keeps
            // polling and picks up the fresh QR as soon as it arrives.
            this.initialize()
              .then(() => { this._refreshing = false; })
              .catch((err) => {
                this._refreshing = false;
                console.error('[BaileysWhatsApp] Fresh pairing init failed:', err.message);
                this._setState('disconnected');
                this.emit('disconnected');
              });
            return;
          }

          this._setState('disconnected');
          this.emit('disconnected');
          return;
        }

        // Intentional disconnect – do not reconnect
        if (this._intentionalClose) {
          this._setState('disconnected');
          this.emit('disconnected');
          return;
        }

        // Unexpected close – schedule reconnect
        this._setState('disconnected');
        this.emit('disconnected');
        this._scheduleReconnect();
      }
    });

    // ── Credential persistence ───────────────────────────────────────────
    sock.ev.on('creds.update', () => {
      if (this.saveCreds) {
        this.saveCreds().catch((err) => {
          console.error('[BaileysWhatsApp] Failed to save credentials:', err.message);
        });
      }
    });

    // ── Incoming messages ────────────────────────────────────────────────
    sock.ev.on('messages.upsert', (event) => {
      if (event.type !== 'notify') return;

      for (const msg of event.messages) {
        // Skip messages sent by the bot itself
        if (msg.key.fromMe) continue;

        const { remoteJid, id } = msg.key;
        const message = msg.message || {};
        const text =
          message.conversation ||
          message.extendedTextMessage?.text ||
          '';

        this.emit('message', {
          from: remoteJid,
          text,
          id,
          timestamp: msg.messageTimestamp,
        });
      }
    });

    // ── Delivery receipts for our own messages ───────────────────────────
    sock.ev.on('messages.update', (updates) => {
      for (const update of updates || []) {
        if (!update?.key?.fromMe || !update.update || update.update.status == null) continue;
        const status = update.update.status;
        let mapped = null;
        if (status === WAMessageStatus.DELIVERY_ACK) mapped = 'delivered';
        else if (status === WAMessageStatus.READ || status === WAMessageStatus.PLAYED) mapped = 'read';
        else if (status === WAMessageStatus.ERROR) mapped = 'failed';
        else continue; // PENDING / SERVER_ACK carry no delivery information

        console.log(`[BaileysWhatsApp] receipt: ${mapped} id=${update.key.id}`);
        this.emit('receipt', { id: update.key.id, status: mapped });
      }
    });
  }

  /**
   * Convert a raw QR string to a base64 PNG data URL and emit/store it.
   * @private
   * @param {string} qr - Raw QR string from Baileys
   */
  async _handleQr(qr) {
    // A QR is arriving: we're pairing, not stalled — disarm the watchdog first
    // so it can never fire while the QR image is being generated.
    this._clearPairingWatchdog();
    try {
      const dataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
      this.qrCode = dataUrl;
      this._setState('qr_required');
      console.log('[BaileysWhatsApp] QR code generated');
      this.emit('qr', dataUrl);
    } catch (err) {
      console.error('[BaileysWhatsApp] QR code conversion failed:', err.message);
    }
  }

  /**
   * Schedule a reconnection attempt after RECONNECT_DELAY_MS.
   * @private
   */
  _scheduleReconnect() {
    this._clearReconnectTimer();
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this._intentionalClose) return;

      try {
        this._setState('connecting');
        this.emit('state_change', this.state);

        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
        this.authState = state;
        this.saveCreds = saveCreds;

        this._version = await resolveWaVersion();

        this._createSocket();
      } catch (err) {
        console.error('[BaileysWhatsApp] Reconnect failed:', err.message);
        this._scheduleReconnect();
      }
    }, RECONNECT_DELAY_MS);
  }

  /**
   * Clear the reconnect timer if active.
   * @private
   */
  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  /**
   * Arm the pairing watchdog. If a connect attempt yields neither a QR nor an
   * open connection within PAIRING_TIMEOUT_MS the stored session is stale —
   * Baileys will neither resume it nor emit a QR while those creds are on disk,
   * so it would silently reconnect-loop forever. We wipe the session once and
   * restart so the operator always gets a fresh scannable QR. Valid sessions
   * resume well within the window and are never touched.
   * @private
   */
  _armPairingWatchdog() {
    this._clearPairingWatchdog();
    this._pairingWatchdog = setTimeout(() => {
      this._pairingWatchdog = null;
      this._onPairingStall();
    }, PAIRING_TIMEOUT_MS);
  }

  /**
   * Clear the pairing watchdog if active.
   * @private
   */
  _clearPairingWatchdog() {
    if (this._pairingWatchdog) {
      clearTimeout(this._pairingWatchdog);
      this._pairingWatchdog = null;
    }
  }

  /**
   * The connect attempt stalled (no QR, no open) — treat the stored session as
   * stale, wipe it, and restart once to force a fresh pairing QR.
   * @private
   */
  async _onPairingStall() {
    if (this._intentionalClose) return;
    // A session that has ever opened is valid: let it reconnect, never wipe it.
    // Also stop if a QR is already showing or we already recovered once for this
    // attempt — never loop.
    if (this._everConnected || this.state === 'connected' || this.qrCode) return;
    if (this._staleResetDone) return;

    this._staleResetDone = true;
    this._clearReconnectTimer();
    console.log(
      `[BaileysWhatsApp] No QR or connection within ${PAIRING_TIMEOUT_MS / 1000}s — ` +
      'stale session detected. Clearing it and starting fresh pairing.'
    );
    this.qrCode = null;
    this.authState = null;
    this.saveCreds = null;
    this._clearSessionFiles();
    // Stay CONNECTING (no 'disconnected' emit) so the UI keeps polling and picks
    // up the fresh QR as soon as it arrives.
    try {
      await this.initialize();
    } catch (err) {
      console.error('[BaileysWhatsApp] Fresh pairing after stall failed:', err.message);
      this._setState('disconnected');
      this.emit('disconnected');
    }
  }

  /**
   * Normalize a phone number to a WhatsApp JID.
   * Throws if the number is invalid.
   * @private
   * @param {string} phone
   * @returns {string} WhatsApp JID
   */
  _resolveJid(phone) {
    const jid = toWhatsAppJid(phone);
    if (!jid) {
      throw new Error(`Invalid phone number: ${phone}`);
    }
    return jid;
  }

  /**
   * Set internal state and emit a state_change event.
   * @private
   * @param {ConnectionState} newState
   */
  _setState(newState) {
    if (this.state === newState) return;
    this.state = newState;
    this.emit('state_change', newState);
  }

  /**
   * Ensure the sessions directory exists.
   * @private
   */
  _ensureSessionDir() {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }
  }

  /**
   * Remove all files inside the session directory.
   * @private
   */
  _clearSessionFiles() {
    if (!fs.existsSync(SESSION_DIR)) return;

    const entries = fs.readdirSync(SESSION_DIR, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(SESSION_DIR, entry.name);
      try {
        if (entry.isDirectory()) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(fullPath);
        }
      } catch (_) { /* best effort */ }
    }
  }
}

module.exports = { BaileysWhatsAppProvider };
