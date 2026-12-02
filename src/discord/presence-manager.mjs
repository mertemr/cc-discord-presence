// @ts-check
import { EventEmitter } from 'node:events';
import { DiscordIpcClient } from './ipc-client.mjs';

/**
 * @typedef {object} BackoffOptions
 * @property {number} [initialMs]
 * @property {number} [maxMs]
 * @property {number} [factor]
 */

/**
 * @typedef {object} PresenceManagerOptions
 * @property {string} clientId
 * @property {string[]} endpoints
 * @property {BackoffOptions} [backoff]
 * @property {number} [connectTimeoutMs]
 * @property {number} [requestTimeoutMs]
 * @property {(opts: import('./ipc-client.mjs').IpcClientOptions) => DiscordIpcClient} [createClient]
 */

/**
 * @typedef {object} SyncResult
 * @property {boolean} applied True only once Discord acknowledged the current desired state.
 * @property {boolean} connected
 * @property {boolean} [unchanged] Nothing was sent because Discord already shows this state.
 * @property {string} [error]
 */

/** Shutdown runs inside the session's short exit budget; do not wait long for Discord. */
const SHUTDOWN_CLEAR_TIMEOUT_MS = 1500;

/** @param {number} attempt @param {Required<BackoffOptions>} b */
export function backoffDelay(attempt, b) {
  return Math.min(b.maxMs, Math.round(b.initialMs * b.factor ** attempt));
}

/**
 * Owns the Discord connection lifecycle and the desired presence. The desired state is
 * kept across disconnects and re-applied after every reconnect; identical states are
 * never re-sent while the connection stays up.
 *
 * Events: `connected` ({endpoint}), `disconnected` (reason), `retry` ({attempt, delayMs, error}),
 * `fatal` (Error), `applied` (activity|null), `apply-failed` (Error).
 */
export class PresenceManager extends EventEmitter {
  /** @param {PresenceManagerOptions} options */
  constructor(options) {
    super();
    this.options = options;
    /** @type {Required<BackoffOptions>} */
    this.backoff = { initialMs: 1000, maxMs: 60_000, factor: 2, ...options.backoff };
    this.createClient = options.createClient ?? ((opts) => new DiscordIpcClient(opts));
    /** @type {'idle' | 'connecting' | 'connected' | 'waiting' | 'failed' | 'stopped'} */
    this.state = 'idle';
    /** @type {DiscordIpcClient | null} */
    this.client = null;
    /** @type {Record<string, unknown> | null} */
    this.desired = null;
    /** JSON of the state Discord currently shows for this client; null when unknown. */
    /** @type {string | null} */
    this.appliedKey = null;
    this.attempt = 0;
    /** @type {NodeJS.Timeout | null} */
    this.retryTimer = null;
    /** @type {Promise<unknown>} */
    this.chain = Promise.resolve();
    /** @type {string | null} */
    this.lastError = null;
  }

  start() {
    if (this.state !== 'idle') return;
    void this.#connect();
  }

  async #connect() {
    if (this.state === 'stopped') return;
    this.state = 'connecting';
    const client = this.createClient({
      clientId: this.options.clientId,
      endpoints: this.options.endpoints,
      connectTimeoutMs: this.options.connectTimeoutMs,
      requestTimeoutMs: this.options.requestTimeoutMs,
    });
    try {
      const { endpoint } = await client.connect();
      if (/** @type {string} */ (this.state) === 'stopped') {
        await client.close();
        return;
      }
      this.client = client;
      this.state = 'connected';
      this.attempt = 0;
      this.lastError = null;
      // A fresh connection starts with no activity for this client.
      this.appliedKey = 'null';
      client.once('disconnected', (reason) => {
        if (this.client !== client) return;
        this.client = null;
        this.appliedKey = null;
        this.lastError = reason;
        this.emit('disconnected', reason);
        this.#scheduleReconnect(reason);
      });
      this.emit('connected', { endpoint });
      await this.sync();
    } catch (error) {
      const err = /** @type {Error & { retryable?: boolean }} */ (error);
      this.lastError = err.message;
      if (err.retryable === false) {
        this.state = 'failed';
        this.emit('fatal', err);
        return;
      }
      this.#scheduleReconnect(err.message);
    }
  }

  /** @param {string} reason */
  #scheduleReconnect(reason) {
    if (this.state === 'stopped' || this.state === 'failed') return;
    this.state = 'waiting';
    const delayMs = backoffDelay(this.attempt, this.backoff);
    this.attempt += 1;
    this.emit('retry', { attempt: this.attempt, delayMs, error: reason });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.#connect();
    }, delayMs);
  }

  /**
   * @param {Record<string, unknown> | null} activity
   * @returns {Promise<SyncResult>}
   */
  setActivity(activity) {
    this.desired = activity;
    return this.sync();
  }

  /** @returns {Promise<SyncResult>} */
  clearActivity() {
    return this.setActivity(null);
  }

  /**
   * Pushes the desired state to Discord if it differs from what Discord shows.
   * Calls are serialized so responses cannot race each other.
   * @returns {Promise<SyncResult>}
   */
  sync() {
    const run = this.chain.then(() => this.#syncNow());
    this.chain = run.catch(() => {});
    return run;
  }

  /** @returns {Promise<SyncResult>} */
  async #syncNow() {
    const client = this.client;
    if (this.state !== 'connected' || !client) {
      return { applied: false, connected: false, error: this.lastError ?? undefined };
    }
    const desired = this.desired;
    const key = JSON.stringify(desired);
    if (key === this.appliedKey) return { applied: true, connected: true, unchanged: true };
    try {
      if (desired) await client.setActivity(desired);
      else await client.clearActivity();
      if (this.client === client) this.appliedKey = key;
      this.emit('applied', desired);
      return { applied: true, connected: true };
    } catch (error) {
      const err = /** @type {Error} */ (error);
      this.emit('apply-failed', err);
      return { applied: false, connected: this.state === 'connected', error: err.message };
    }
  }

  status() {
    return {
      state: this.state,
      endpoint: this.client?.endpoint ?? null,
      hasActivity: this.desired !== null,
      applied: this.appliedKey !== null && this.appliedKey === JSON.stringify(this.desired),
      lastError: this.lastError,
    };
  }

  /** Clears the activity (best effort, bounded by the request timeout) and disconnects. */
  async shutdown() {
    if (this.state === 'stopped') return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const client = this.client;
    if (client && this.state === 'connected') {
      await this.chain;
      if (this.appliedKey !== 'null') {
        try {
          await client.clearActivity(SHUTDOWN_CLEAR_TIMEOUT_MS);
        } catch {
          // Discord clears the activity when the socket closes anyway.
        }
      }
    }
    this.state = 'stopped';
    this.client = null;
    if (client) await client.close();
  }
}
