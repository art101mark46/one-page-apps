/**
 * LanPub browser/Node client — a small PubNub-shaped SDK for your LAN server.
 *
 *   import { LanPub } from './lanpub.js';
 *   const pb = new LanPub({ serverUrl: 'http://192.168.43.1:8787', userId: 'alice', name: 'Alice' });
 *   pb.addListener({ status, message, presence, error });
 *   pb.subscribe({ channels: ['game-ABC12'], state: { game: 'Safe Cracker' } });
 *   pb.publish({ channel: 'game-ABC12', message: { kind: 'hello' } }, (status) => { ... });
 *
 * No dependencies. Works in modern browsers and Node 22+ (which has WebSocket).
 */

export const VERSION = '1.0.0';

function randomId(prefix = 'u') {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return `${prefix}-${c.randomUUID()}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function normalizeServerUrl(raw) {
  let value = String(raw ?? '').trim();
  if (!value) {
    const loc = globalThis.location;
    value = loc && /^https?:$/.test(loc.protocol) ? loc.origin : 'http://localhost:8787';
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`"${raw}" is not a valid server address. Use something like http://192.168.43.1:8787`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The server address must start with http:// or https://.');
  }
  return url.origin;
}

function toError(payload, fallbackCode = 'LANPUB_ERROR') {
  const err = new Error(payload?.message || 'LANPub request failed.');
  err.code = payload?.code || fallbackCode;
  return err;
}

export class LanPub {
  constructor(options = {}) {
    this.serverUrl = normalizeServerUrl(options.serverUrl ?? options.server);
    this.userId = String(options.userId ?? options.uuid ?? randomId());
    this.name = String(options.name ?? '').slice(0, 32);
    this.app = String(options.app ?? '').slice(0, 40);
    this.device = String(options.device ?? '').slice(0, 40);
    this.autoReconnect = options.autoReconnect !== false;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 7000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
    this._WebSocket = options.WebSocket ?? globalThis.WebSocket;
    this._fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    this._wsUrl = `${this.serverUrl.replace(/^http/i, 'ws')}/ws`;

    this._listeners = new Set();
    this._channels = new Map();
    this._ws = null;
    this._destroyed = false;
    this._welcomeReceived = false;
    this._connected = false;
    this._awaitingReadyAck = false;
    this._everConnected = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._requestSeq = 0;
    this._pending = new Map();
    this._readyWaiters = [];
  }

  /* ----------------------------- listeners ----------------------------- */

  addListener(listener) {
    if (listener && typeof listener === 'object') this._listeners.add(listener);
    return () => this.removeListener(listener);
  }

  removeListener(listener) {
    this._listeners.delete(listener);
  }

  _emit(type, payload) {
    for (const listener of [...this._listeners]) {
      const fn = listener[type];
      if (typeof fn !== 'function') continue;
      try {
        fn.call(listener, payload);
      } catch (err) {
        // A broken listener must not take down the socket loop.
        if (type !== 'error') console.error(`[lanpub] ${type} listener threw:`, err);
      }
    }
  }

  _emitStatus(category, extra = {}) {
    this._emit('status', {
      category,
      error: extra.error === true,
      ...(extra.errorData ? { errorData: extra.errorData } : {}),
      ...extra
    });
  }

  /* ------------------------------ public API --------------------------- */

  get connected() {
    return this._connected;
  }

  get uuid() {
    return this.userId;
  }

  /** Resolve once the socket is open, subscribed and ready to relay. */
  connect(timeoutMs = 15000) {
    if (this._destroyed) return Promise.reject(new Error('This LanPub client has been destroyed.'));
    this._ensureConnected();
    if (this._connected) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve(this);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        const index = this._readyWaiters.indexOf(waiter);
        if (index >= 0) this._readyWaiters.splice(index, 1);
        reject(new Error(`Timed out waiting for LANPub at ${this.serverUrl}.`));
      }, timeoutMs);
      this._readyWaiters.push(waiter);
    });
  }

  subscribe({ channels, state } = {}) {
    if (this._destroyed) throw new Error('This LanPub client has been destroyed.');
    const list = Array.isArray(channels) ? channels : channels ? [channels] : [];
    const added = [];
    for (const channel of list) {
      if (typeof channel !== 'string' || !channel) continue;
      if (!this._channels.has(channel)) added.push(channel);
      this._channels.set(channel, state === undefined ? (this._channels.get(channel)?.state ?? null) : state);
    }
    this._ensureConnected();
    if (this._welcomeReceived && added.length > 0) {
      try {
        this._sendSubscribe(added);
      } catch {
        /* the close handler will reconnect and resubscribe everything */
      }
    }
    return this;
  }

  unsubscribe({ channels } = {}) {
    const list = Array.isArray(channels) ? channels : channels ? [channels] : [];
    const removed = [];
    for (const channel of list) {
      if (this._channels.delete(channel)) removed.push(channel);
    }
    if (removed.length && this._welcomeReceived) {
      try {
        this._sendRaw({ type: 'unsubscribe', channels: removed });
      } catch {
        /* reconnect will resubscribe to the remaining channels */
      }
    }
    return this;
  }

  unsubscribeAll() {
    const removed = [...this._channels.keys()];
    this._channels.clear();
    if (removed.length && this._welcomeReceived) {
      try {
        this._sendRaw({ type: 'unsubscribe', channels: removed });
      } catch {
        /* ignore */
      }
    }
    return this;
  }

  /**
   * Publish to a channel. Always resolves with a PubNub-like status object:
   * { error: false, timetoken } or { error: true, errorData: { code, message } }.
   * The optional callback receives the same object.
   */
  publish(params, callback) {
    const promise = this._publish(params || {});
    if (typeof callback === 'function') promise.then(callback);
    return promise;
  }

  async _publish({ channel, message, storeInHistory = true, meta }) {
    try {
      if (this._destroyed) throw toError({ code: 'DESTROYED', message: 'This LanPub client has been destroyed.' });
      await this.connect();
      const ack = await this._request({
        type: 'publish',
        channel,
        message,
        storeInHistory: storeInHistory !== false,
        ...(meta !== undefined ? { meta } : {})
      });
      return { error: false, timetoken: ack.timetoken, channel: ack.channel };
    } catch (err) {
      return { error: true, errorData: { code: err.code || 'PUBLISH_FAILED', message: err.message || String(err) } };
    }
  }

  /** Replace your presence state on a channel you have joined. */
  async setState({ channel, state } = {}) {
    try {
      if (!this._channels.has(channel)) throw toError({ code: 'NOT_SUBSCRIBED', message: `Join "${channel}" before setting presence state.` });
      this._channels.set(channel, state);
      await this.connect();
      const ack = await this._request({ type: 'state', channel, state });
      return { error: false, occupant: ack.occupant };
    } catch (err) {
      return { error: true, errorData: { code: err.code || 'STATE_FAILED', message: err.message || String(err) } };
    }
  }

  async hereNow({ channel } = {}) {
    return this._rest(`/api/v1/presence/${encodeURIComponent(channel)}`);
  }

  async history({ channel, limit, start, end } = {}) {
    return this._rest(`/api/v1/history/${encodeURIComponent(channel)}`, { limit, start, end });
  }

  async getDirectory({ includeIdle = false } = {}) {
    return this._rest('/api/v1/directory', includeIdle ? { all: '1' } : {});
  }

  async getStatus() {
    return this._rest('/api/v1/status');
  }

  /** Probe a server without opening a WebSocket. Handy for settings screens. */
  static async probe(serverUrl, { timeoutMs = 2500, fetch: fetchImpl } = {}) {
    const base = normalizeServerUrl(serverUrl);
    const doFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis);
    if (!doFetch) throw new Error('fetch is not available in this environment.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(`${base}/api/v1/status`, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`Server answered with HTTP ${res.status}.`);
      return await res.json();
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`No answer from ${base} within ${Math.round(timeoutMs / 100) / 10}s.`);
      throw new Error(`Could not reach LANPub at ${base}. Check the address and that both devices are on the same Wi-Fi.`);
    } finally {
      clearTimeout(timer);
    }
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._connectTimer);
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._rejectPending(toError({ code: 'DESTROYED', message: 'The client was destroyed.' }));
    this._rejectReadyWaiters(toError({ code: 'DESTROYED', message: 'The client was destroyed.' }));
    const ws = this._ws;
    this._ws = null;
    this._connected = false;
    this._welcomeReceived = false;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, 'client destroyed');
      } catch {
        /* already closed */
      }
    }
  }

  /* ------------------------------ transport ---------------------------- */

  _ensureConnected() {
    if (this._destroyed) return;
    if (this._ws || this._reconnectTimer) return;
    this._open();
  }

  _open() {
    if (this._destroyed || this._ws) return;
    if (typeof this._WebSocket !== 'function') {
      this._emitStatus('PNNetworkIssuesCategory', {
        error: true,
        errorData: { code: 'NO_WEBSOCKET', message: 'WebSocket is not available in this environment.' }
      });
      return;
    }
    let ws;
    try {
      ws = new this._WebSocket(this._wsUrl);
    } catch (err) {
      this._handleConnectFailure(err);
      return;
    }
    this._ws = ws;
    this._welcomeReceived = false;
    this._awaitingReadyAck = false;

    clearTimeout(this._connectTimer);
    this._connectTimer = setTimeout(() => {
      if (this._ws === ws && !this._welcomeReceived) {
        this._handleConnectFailure(new Error(`Timed out reaching LANPub at ${this.serverUrl}.`));
      }
    }, this.connectTimeoutMs);

    ws.onopen = () => {
      if (this._ws !== ws) return;
      try {
        this._sendRaw({
          type: 'hello',
          uuid: this.userId,
          name: this.name,
          app: this.app,
          device: this.device
        });
      } catch (err) {
        this._handleConnectFailure(err);
      }
    };

    ws.onmessage = (event) => {
      if (this._ws !== ws) return;
      let frame;
      try {
        frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (frame && typeof frame === 'object') this._onFrame(frame);
    };

    ws.onclose = () => this._handleClose(ws);
    ws.onerror = () => {
      // Browsers do not expose a reason here; onclose always follows.
    };
  }

  _handleConnectFailure(err) {
    if (this._destroyed) return;
    const error = err instanceof Error ? err : new Error('Could not open a WebSocket.');
    const ws = this._ws;
    this._ws = null;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
    this._welcomeReceived = false;
    this._awaitingReadyAck = false;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this._rejectReadyWaiters(error);
    this._emitStatus('PNNetworkIssuesCategory', {
      error: true,
      errorData: { code: 'CONNECTION_FAILED', message: error.message || `Could not reach LANPub at ${this.serverUrl}.` }
    });
    this._scheduleReconnect();
  }

  _handleClose(ws) {
    if (this._ws !== ws) return;
    this._ws = null;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
    const wasConnected = this._connected || this._welcomeReceived;
    this._connected = false;
    this._welcomeReceived = false;
    this._awaitingReadyAck = false;
    const closedErr = toError({ code: 'CONNECTION_LOST', message: `Lost the connection to LANPub at ${this.serverUrl}.` });
    this._rejectPending(closedErr);
    this._rejectReadyWaiters(closedErr);
    if (this._destroyed) return;

    if (wasConnected) {
      this._emitStatus('PNNetworkDownCategory', { error: false, errorData: closedErr });
    } else {
      this._emitStatus('PNNetworkIssuesCategory', { error: true, errorData: closedErr });
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this._destroyed || !this.autoReconnect || this._reconnectTimer) return;
    const delay = Math.min(8000, 500 * 2 ** this._reconnectAttempt) + Math.floor(Math.random() * 250);
    this._reconnectAttempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._destroyed) this._open();
    }, delay);
  }

  _sendRaw(frame) {
    const ws = this._ws;
    if (!ws || ws.readyState !== 1) throw toError({ code: 'NOT_CONNECTED', message: 'The connection is not open.' });
    ws.send(JSON.stringify(frame));
  }

  _sendSubscribe(channels) {
    const states = {};
    for (const channel of channels) {
      const state = this._channels.get(channel);
      if (state !== null && state !== undefined) states[channel] = state;
    }
    const frame = {
      type: 'subscribe',
      requestId: `sub-${++this._requestSeq}`,
      channels,
      ...(Object.keys(states).length ? { states } : {})
    };
    if (channels.every((channel) => this._channels.get(channel) === null || this._channels.get(channel) === undefined)) {
      delete frame.states;
    }
    this._sendRaw(frame);
  }

  _request(frame, timeoutMs = this.requestTimeoutMs) {
    const requestId = `req-${++this._requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        reject(toError({ code: 'TIMEOUT', message: 'The server did not answer in time.' }));
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer });
      try {
        this._sendRaw({ ...frame, requestId });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(err);
      }
    });
  }

  _settle(requestId, ok, payload) {
    const pending = this._pending.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this._pending.delete(requestId);
    if (ok) pending.resolve(payload);
    else pending.reject(payload);
    return true;
  }

  _rejectPending(err) {
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
  }

  _rejectReadyWaiters(err) {
    const waiters = this._readyWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  _markReady() {
    const first = !this._everConnected;
    this._everConnected = true;
    this._connected = true;
    this._reconnectAttempt = 0;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
    for (const waiter of this._readyWaiters.splice(0)) waiter.resolve();
    this._emitStatus(first ? 'PNConnectedCategory' : 'PNReconnectedCategory', { error: false });
  }

  _onFrame(frame) {
    switch (frame.type) {
      case 'welcome': {
        if (frame.uuid) this.userId = frame.uuid;
        this._welcomeReceived = true;
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        if (this._channels.size > 0) {
          this._awaitingReadyAck = true;
          try {
            this._sendSubscribe([...this._channels.keys()]);
          } catch (err) {
            this._emitStatus('PNNetworkIssuesCategory', {
              error: true,
              errorData: { code: err.code || 'SUBSCRIBE_FAILED', message: err.message }
            });
          }
        } else {
          this._markReady();
        }
        return;
      }
      case 'subscribeAck': {
        if (Array.isArray(frame.failures)) {
          for (const failure of frame.failures) {
            this._channels.delete(failure.channel);
            this._emit('error', {
              code: failure.code || 'SUBSCRIBE_FAILED',
              message: failure.message || `Could not join "${failure.channel}".`,
              channel: failure.channel
            });
          }
        }
        if (this._awaitingReadyAck) {
          this._awaitingReadyAck = false;
          this._markReady();
        }
        return;
      }
      case 'message': {
        const envelope = {
          channel: frame.channel,
          message: frame.message,
          timetoken: frame.timetoken,
          publisher: frame.publisher,
          publisherName: frame.publisherName || '',
          timestamp: frame.timestamp
        };
        if (frame.meta !== undefined) envelope.meta = frame.meta;
        this._emit('message', envelope);
        return;
      }
      case 'presence': {
        this._emit('presence', {
          channel: frame.channel,
          action: frame.action,
          uuid: frame.uuid,
          occupancy: frame.occupancy,
          timestamp: frame.timestamp,
          state: frame.state,
          occupant: frame.occupant
        });
        return;
      }
      case 'ack':
        this._settle(frame.requestId, true, frame);
        return;
      case 'stateAck':
        this._settle(frame.requestId, true, frame);
        return;
      case 'hereNow':
      case 'history':
        this._settle(frame.requestId, true, frame);
        return;
      case 'unsubscribed':
        this._settle(frame.requestId, true, frame);
        return;
      case 'error': {
        const err = toError(frame, 'LANPUB_ERROR');
        if (frame.requestId && this._settle(frame.requestId, false, err)) return;
        this._emit('error', { code: err.code, message: err.message });
        return;
      }
      default:
        return;
    }
  }

  async _rest(path, params = {}) {
    if (typeof this._fetch !== 'function') throw new Error('fetch is not available in this environment.');
    const url = new URL(`${this.serverUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    let res;
    try {
      res = await this._fetch(url.toString(), { headers: { Accept: 'application/json' } });
    } catch {
      throw new Error(`Could not reach LANPub at ${this.serverUrl}. Check the address and Wi-Fi.`);
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) throw toError(body?.error || { message: `Server answered with HTTP ${res.status}.` }, 'HTTP_ERROR');
    return body;
  }
}

export default LanPub;
