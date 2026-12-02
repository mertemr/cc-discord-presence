// @ts-check
/**
 * A scriptable in-process Discord IPC server for protocol tests. No Discord account needed.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { OP, PacketDecoder, encodePacket } from '../../src/discord/ipc-codec.mjs';

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cc-dp-'));
}

/**
 * @typedef {object} MockBehavior
 * @property {'ready' | 'reject' | 'silent'} [handshake]
 * @property {(cmd: any) => any} [respond] Return a FRAME payload, or undefined to stay silent.
 * @property {boolean} [fragment] Write responses one byte at a time.
 */

export class MockDiscord {
  /** @param {string} socketPath @param {MockBehavior} [behavior] */
  constructor(socketPath, behavior = {}) {
    this.socketPath = socketPath;
    this.behavior = behavior;
    /** @type {{ op: number, data: any }[]} */
    this.received = [];
    /** @type {Set<net.Socket>} */
    this.sockets = new Set();
    this.handshakes = 0;
    this.server = net.createServer((socket) => this.#onConnection(socket));
  }

  /** @returns {Promise<this>} */
  listen() {
    fs.rmSync(this.socketPath, { force: true });
    return new Promise((resolve) => this.server.listen(this.socketPath, () => resolve(this)));
  }

  /** @param {net.Socket} socket */
  #onConnection(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const decoder = new PacketDecoder();
    socket.on('data', (chunk) => {
      for (const packet of decoder.push(chunk)) {
        this.received.push(packet);
        this.#handle(socket, packet);
      }
    });
  }

  /** @param {net.Socket} socket @param {Buffer} buf */
  #write(socket, buf) {
    if (!this.behavior.fragment) {
      socket.write(buf);
      return;
    }
    for (const byte of buf) socket.write(Buffer.from([byte]));
  }

  /** @param {net.Socket} socket @param {{ op: number, data: any }} packet */
  #handle(socket, packet) {
    if (packet.op === OP.HANDSHAKE) {
      this.handshakes += 1;
      const mode = this.behavior.handshake ?? 'ready';
      if (mode === 'reject') {
        this.#write(socket, encodePacket(OP.CLOSE, { code: 4000, message: 'Invalid Client ID' }));
        socket.end();
      } else if (mode === 'ready') {
        this.#write(
          socket,
          encodePacket(OP.FRAME, {
            cmd: 'DISPATCH',
            evt: 'READY',
            data: { v: 1, user: { id: '1', username: 'mock' } },
          }),
        );
      }
      return;
    }
    if (packet.op === OP.FRAME) {
      const respond = this.behavior.respond ?? ((cmd) => ({ cmd: cmd.cmd, evt: null, data: cmd.args?.activity ?? null, nonce: cmd.nonce }));
      const reply = respond(packet.data);
      if (reply) this.#write(socket, encodePacket(OP.FRAME, reply));
    }
  }

  /** Commands (op FRAME) received so far. */
  commands() {
    return this.received.filter((p) => p.op === OP.FRAME).map((p) => p.data);
  }

  /** Drops every client connection, as a Discord restart would. */
  dropClients() {
    for (const socket of this.sockets) socket.destroy();
  }

  /** @param {Buffer} buf */
  sendRaw(buf) {
    for (const socket of this.sockets) socket.write(buf);
  }

  async close() {
    this.dropClients();
    await new Promise((resolve) => this.server.close(() => resolve(undefined)));
    fs.rmSync(this.socketPath, { force: true });
  }
}

/**
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 */
export async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
