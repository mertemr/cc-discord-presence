// @ts-check
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { OP, PacketDecoder, encodePacket } from './ipc-codec.mjs';

export class DiscordIpcError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string | number, retryable?: boolean }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'DiscordIpcError';
    this.code = info.code;
    /** False when retrying with the same configuration cannot succeed (e.g. invalid client ID). */
    this.retryable = info.retryable ?? true;
  }
}

/**
 * Error codes Discord sends in a CLOSE packet when the handshake is rejected for a reason
 * a retry will not fix. 4000 = invalid client ID, 4001 = invalid origin, 4006 = not authenticated.
 */
const NON_RETRYABLE_CLOSE_CODES = new Set([4000, 4001, 4006]);

/**
 * @typedef {object} IpcClientOptions
 * @property {string} clientId Discord Application ID.
 * @property {string[]} endpoints Socket paths to probe in order.
 * @property {number} [connectTimeoutMs] Per-endpoint connect + handshake budget.
 * @property {number} [requestTimeoutMs] How long to wait for Discord to answer a command.
 * @property {number} [pid] PID Discord associates the activity with.
 */

/**
 * A single Discord IPC connection. Emits `disconnected` (with a reason string) exactly once
 * when an established connection ends for any reason other than `close()`.
 */
export class DiscordIpcClient extends EventEmitter {
  /** @param {IpcClientOptions} options */
  constructor(options) {
    super();
    this.clientId = options.clientId;
    this.endpoints = options.endpoints;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.pid = options.pid ?? process.pid;
    /** @type {net.Socket | null} */
    this.socket = null;
    /** @type {string | null} */
    this.endpoint = null;
    /** @type {Map<string, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
    this.ready = false;
    this.closedByUs = false;
  }

  /**
   * Probes endpoints until one completes the handshake with a READY dispatch.
   * @returns {Promise<{ endpoint: string, user: { id?: string, username?: string } | null }>}
   */
  async connect() {
    /** The first failure on a socket that exists is more telling than later ENOENTs. */
    /** @type {Error | null} */
    let firstRealError = null;
    for (const endpoint of this.endpoints) {
      try {
        return await this.#connectTo(endpoint);
      } catch (error) {
        if (error instanceof DiscordIpcError && !error.retryable) throw error;
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (!firstRealError && code !== 'ENOENT' && code !== 'ENOTDIR') {
          firstRealError = /** @type {Error} */ (error);
        }
      }
    }
    throw new DiscordIpcError(
      firstRealError
        ? `Discord IPC unavailable: ${firstRealError.message}`
        : 'Discord IPC unavailable: no socket found (is the Discord desktop client running?)',
      { code: 'UNAVAILABLE' },
    );
  }

  /**
   * @param {string} endpoint
   * @returns {Promise<{ endpoint: string, user: any }>}
   */
  #connectTo(endpoint) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      const decoder = new PacketDecoder();
      let settled = false;

      /** @param {Error} error */
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.destroy();
        reject(error);
      };

      const timer = setTimeout(
        () => fail(new DiscordIpcError(`Handshake timed out on ${endpoint}`, { code: 'TIMEOUT' })),
        this.connectTimeoutMs,
      );

      socket.once('connect', () => {
        socket.write(encodePacket(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
      });
      socket.on('error', (error) => fail(error));
      socket.on('close', () => fail(new DiscordIpcError(`Connection closed during handshake on ${endpoint}`)));
      socket.on('data', (chunk) => {
        let packets;
        try {
          packets = decoder.push(chunk);
        } catch (error) {
          fail(/** @type {Error} */ (error));
          return;
        }
        for (const packet of packets) {
          if (packet.op === OP.PING) {
            socket.write(encodePacket(OP.PONG, packet.data));
            continue;
          }
          if (packet.op === OP.CLOSE) {
            const code = packet.data?.code;
            fail(
              new DiscordIpcError(`Discord rejected handshake: ${packet.data?.message ?? 'unknown reason'}`, {
                code,
                retryable: !NON_RETRYABLE_CLOSE_CODES.has(code),
              }),
            );
            return;
          }
          if (packet.op === OP.FRAME && packet.data?.cmd === 'DISPATCH' && packet.data?.evt === 'READY') {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeAllListeners();
            this.#adopt(socket, decoder, endpoint);
            resolve({ endpoint, user: packet.data?.data?.user ?? null });
            return;
          }
          if (packet.op === OP.FRAME && packet.data?.evt === 'ERROR') {
            fail(
              new DiscordIpcError(`Discord handshake error: ${packet.data?.data?.message ?? 'unknown'}`, {
                code: packet.data?.data?.code,
              }),
            );
            return;
          }
        }
      });
    });
  }

  /**
   * @param {net.Socket} socket
   * @param {PacketDecoder} decoder
   * @param {string} endpoint
   */
  #adopt(socket, decoder, endpoint) {
    this.socket = socket;
    this.endpoint = endpoint;
    this.ready = true;
    socket.on('data', (chunk) => {
      let packets;
      try {
        packets = decoder.push(chunk);
      } catch (error) {
        this.#teardown(`protocol error: ${/** @type {Error} */ (error).message}`);
        return;
      }
      for (const packet of packets) this.#handlePacket(packet);
    });
    socket.on('error', (error) => this.#teardown(`socket error: ${error.message}`));
    socket.on('close', () => this.#teardown('connection closed'));
  }

  /** @param {{ op: number, data: any }} packet */
  #handlePacket(packet) {
    if (packet.op === OP.PING) {
      this.socket?.write(encodePacket(OP.PONG, packet.data));
      return;
    }
    if (packet.op === OP.CLOSE) {
      this.#teardown(`closed by Discord: ${packet.data?.message ?? packet.data?.code ?? 'no reason'}`);
      return;
    }
    if (packet.op !== OP.FRAME) return;
    const nonce = packet.data?.nonce;
    if (typeof nonce !== 'string') return;
    const entry = this.pending.get(nonce);
    if (!entry) return;
    this.pending.delete(nonce);
    clearTimeout(entry.timer);
    if (packet.data.evt === 'ERROR') {
      entry.reject(
        new DiscordIpcError(`Discord rejected ${packet.data.cmd}: ${packet.data?.data?.message ?? 'unknown'}`, {
          code: packet.data?.data?.code,
          retryable: false,
        }),
      );
    } else {
      entry.resolve(packet.data.data ?? null);
    }
  }

  /** @param {string} reason */
  #teardown(reason) {
    if (!this.ready && !this.socket) return;
    const wasReady = this.ready;
    this.ready = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.destroy();
    }
    for (const [nonce, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new DiscordIpcError(`Request aborted: ${reason}`, { code: 'DISCONNECTED' }));
      this.pending.delete(nonce);
    }
    if (wasReady && !this.closedByUs) this.emit('disconnected', reason);
  }

  /**
   * Sends a command and resolves with Discord's response data. Rejects on an ERROR
   * response, timeout, or connection loss - a successful socket write is not success.
   * @param {string} cmd
   * @param {Record<string, unknown>} args
   * @param {number} [timeoutMs]
   */
  request(cmd, args, timeoutMs = this.requestTimeoutMs) {
    if (!this.ready || !this.socket) {
      return Promise.reject(new DiscordIpcError('Not connected to Discord', { code: 'DISCONNECTED' }));
    }
    const nonce = randomUUID();
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(nonce);
        reject(new DiscordIpcError(`${cmd} timed out`, { code: 'TIMEOUT' }));
      }, timeoutMs);
      this.pending.set(nonce, { resolve, reject, timer });
      socket.write(encodePacket(OP.FRAME, { cmd, args, nonce }), (error) => {
        if (!error) return;
        const entry = this.pending.get(nonce);
        if (!entry) return;
        this.pending.delete(nonce);
        clearTimeout(entry.timer);
        reject(new DiscordIpcError(`Write failed: ${error.message}`, { code: 'DISCONNECTED' }));
      });
    });
  }

  /** @param {Record<string, unknown>} activity */
  setActivity(activity) {
    return this.request('SET_ACTIVITY', { pid: this.pid, activity });
  }

  /**
   * Discord has no CLEAR_ACTIVITY command; SET_ACTIVITY without an activity clears it.
   * @param {number} [timeoutMs]
   */
  clearActivity(timeoutMs) {
    return this.request('SET_ACTIVITY', { pid: this.pid }, timeoutMs);
  }

  /** Closes the connection without emitting `disconnected`. */
  async close() {
    this.closedByUs = true;
    const socket = this.socket;
    if (!socket) return;
    await new Promise((resolve) => {
      const done = () => resolve(undefined);
      const timer = setTimeout(() => {
        socket.destroy();
        done();
      }, 500);
      socket.once('close', () => {
        clearTimeout(timer);
        done();
      });
      try {
        socket.end(encodePacket(OP.CLOSE, {}));
      } catch {
        socket.destroy();
      }
    });
    this.#teardown('closed by client');
  }
}
