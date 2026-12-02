// @ts-check
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT = 128;

/** @param {unknown} value */
function text(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length < 2) return undefined; // Discord rejects strings shorter than 2 chars.
  return trimmed.length > MAX_TEXT ? `${trimmed.slice(0, MAX_TEXT - 1)}…` : trimmed;
}

/** @param {unknown} value */
function timestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * Whitelists the activity fields the bridge forwards to Discord. Anything else is dropped,
 * so the bridge cannot be used to relay arbitrary data.
 * @param {unknown} input
 * @returns {Record<string, unknown> | null} null when nothing displayable remains
 */
export function sanitizeActivity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const src = /** @type {Record<string, any>} */ (input);
  /** @type {Record<string, any>} */
  const out = {};
  const name = text(src.name);
  if (name) out.name = name;
  const details = text(src.details);
  const state = text(src.state);
  if (details) out.details = details;
  if (state) out.state = state;
  if (src.timestamps && typeof src.timestamps === 'object') {
    const start = timestamp(src.timestamps.start);
    const end = timestamp(src.timestamps.end);
    if (start || end) out.timestamps = { ...(start && { start }), ...(end && { end }) };
  }
  if (src.assets && typeof src.assets === 'object') {
    /** @type {Record<string, string>} */
    const assets = {};
    for (const key of ['large_image', 'large_text', 'small_image', 'small_text']) {
      const v = text(src.assets[key]);
      if (v) assets[key] = v;
    }
    if (Object.keys(assets).length > 0) out.assets = assets;
  }
  if (!out.details && !out.state) return null;
  out.instance = false;
  return out;
}

/**
 * @param {string} expected
 * @param {string | undefined} header
 */
function authorized(expected, header) {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * HTTP control API served on a private Unix socket. See docs/protocol.md.
 *
 * @param {{ manager: import('./presence-manager.mjs').PresenceManager, token: string, onShutdown: () => void }} deps
 */
export function createControlServer({ manager, token, onShutdown }) {
  return http.createServer(async (req, res) => {
    /** @param {number} status @param {unknown} body */
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!authorized(token, req.headers.authorization)) {
      send(401, { ok: false, error: 'unauthorized' });
      return;
    }
    try {
      if (req.method === 'GET' && req.url === '/v1/status') {
        send(200, { ok: true, ...manager.status() });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/presence') {
        const body = await readJson(req);
        let result;
        if (body?.op === 'set') {
          result = await manager.setActivity(sanitizeActivity(body.activity));
        } else if (body?.op === 'clear') {
          result = await manager.clearActivity();
        } else {
          send(400, { ok: false, error: 'op must be "set" or "clear"' });
          return;
        }
        send(200, { ok: true, ...result });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/shutdown') {
        await manager.shutdown();
        send(200, { ok: true });
        onShutdown();
        return;
      }
      send(404, { ok: false, error: 'not found' });
    } catch (error) {
      const err = /** @type {Error & { status?: number }} */ (error);
      send(err.status ?? 500, { ok: false, error: err.message });
    }
  });
}
