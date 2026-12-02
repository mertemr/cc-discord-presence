// @ts-check
/**
 * Discord IPC binary framing.
 *
 * Every packet is: opcode (uint32 LE) | payload length (uint32 LE) | UTF-8 JSON payload.
 */

export const OP = Object.freeze({
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
});

const HEADER_SIZE = 8;
/** Upper bound for a single payload; anything larger is treated as a corrupt stream. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

export class IpcProtocolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'IpcProtocolError';
  }
}

/**
 * @param {number} op
 * @param {unknown} payload
 * @returns {Buffer}
 */
export function encodePacket(op, payload) {
  if (!Object.values(OP).includes(op)) {
    throw new IpcProtocolError(`Unknown opcode ${op}`);
  }
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  if (body.length > MAX_PAYLOAD_BYTES) {
    throw new IpcProtocolError(`Payload too large (${body.length} bytes)`);
  }
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/**
 * Incremental decoder that tolerates arbitrary fragmentation and coalescing of packets.
 * Throws IpcProtocolError on an unknown opcode, oversized length, or invalid JSON; the
 * caller must treat that as a fatal stream error and drop the connection.
 */
export class PacketDecoder {
  constructor() {
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0);
  }

  /**
   * @param {Buffer} chunk
   * @returns {{ op: number, data: any }[]}
   */
  push(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    /** @type {{ op: number, data: any }[]} */
    const packets = [];
    while (this.buffer.length >= HEADER_SIZE) {
      const op = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (!Object.values(OP).includes(op)) {
        throw new IpcProtocolError(`Unknown opcode ${op}`);
      }
      if (length > MAX_PAYLOAD_BYTES) {
        throw new IpcProtocolError(`Payload length ${length} exceeds limit`);
      }
      if (this.buffer.length < HEADER_SIZE + length) break;
      const raw = this.buffer.subarray(HEADER_SIZE, HEADER_SIZE + length).toString('utf8');
      this.buffer = this.buffer.subarray(HEADER_SIZE + length);
      let data;
      try {
        data = length === 0 ? {} : JSON.parse(raw);
      } catch {
        throw new IpcProtocolError('Malformed JSON payload');
      }
      packets.push({ op, data });
    }
    return packets;
  }
}
