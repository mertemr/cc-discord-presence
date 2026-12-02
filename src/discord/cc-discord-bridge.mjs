#!/usr/bin/env node
// @ts-check
/**
 * cc-discord-bridge: a per-session helper that owns the Discord IPC connection.
 *
 *   node cc-discord-bridge.mjs --client-id <Discord Application ID>
 *
 * Commands arrive over HTTP on a private Unix socket; lifecycle events leave as JSON Lines
 * on stdout. Diagnostics go to stderr. Zero dependencies: Node.js built-ins only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { discoverEndpoints } from './ipc-endpoints.mjs';
import { PresenceManager } from './presence-manager.mjs';
import { createControlServer } from './control-server.mjs';
import { resolveSocketDir } from './socket-dir.mjs';

export const PROTOCOL_VERSION = 1;

const { values } = parseArgs({
  options: {
    'client-id': { type: 'string' },
    'ipc-path': { type: 'string', multiple: true },
    'socket-dir': { type: 'string' },
    'backoff-initial-ms': { type: 'string' },
    'backoff-max-ms': { type: 'string' },
    'parent-check-ms': { type: 'string' },
  },
  strict: true,
});

// Optional diagnostics: CC_DISCORD_BRIDGE_LOG=/path/file appends every event (token redacted).
const logFile = process.env.CC_DISCORD_BRIDGE_LOG;

/** @param {Record<string, unknown>} event */
function emit(event) {
  const line = `${JSON.stringify(event)}\n`;
  try {
    process.stdout.write(line);
  } catch {
    // stdout closed: the parent is gone; the parent watchdog will end us.
  }
  if (logFile) {
    try {
      const safe = 'token' in event ? { ...event, token: '<redacted>' } : event;
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${process.pid} ${JSON.stringify(safe)}\n`);
    } catch {
      // Diagnostics only.
    }
  }
}

/** Removes sockets left by bridges that were killed without cleaning up. */
/** @param {string} dir */
function sweepStaleSockets(dir) {
  for (const name of fs.readdirSync(dir)) {
    const match = /^bridge-(\d+)\.sock$/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') {
        fs.rmSync(path.join(dir, name), { force: true });
      }
    }
  }
}

/** @param {string | undefined} raw @param {number} fallback */
function intArg(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const clientId = values['client-id']?.trim() ?? '';
if (!/^\d{17,21}$/.test(clientId)) {
  emit({ type: 'fatal', error: 'invalid_client_id', message: 'A numeric Discord Application ID is required' });
  process.exit(2);
}

/** @type {string} */
let socketDir;
try {
  socketDir = resolveSocketDir(values['socket-dir']);
} catch (error) {
  emit({ type: 'fatal', error: 'socket_dir', message: /** @type {Error} */ (error).message });
  process.exit(2);
}
try {
  sweepStaleSockets(socketDir);
} catch {
  // Not fatal.
}
const socketPath = path.join(socketDir, `bridge-${process.pid}.sock`);
fs.rmSync(socketPath, { force: true });

const token = randomBytes(24).toString('hex');
const manager = new PresenceManager({
  clientId,
  endpoints: values['ipc-path'] ?? discoverEndpoints(),
  backoff: {
    initialMs: intArg(values['backoff-initial-ms'], 1000),
    maxMs: intArg(values['backoff-max-ms'], 60_000),
  },
});

manager.on('connected', ({ endpoint }) => emit({ type: 'discord.connected', endpoint }));
manager.on('disconnected', (reason) => emit({ type: 'discord.disconnected', reason }));
manager.on('retry', ({ attempt, delayMs, error }) => emit({ type: 'discord.retry', attempt, delayMs, error }));
manager.on('fatal', (error) => emit({ type: 'discord.fatal', error: error.message, code: error.code ?? null }));
manager.on('applied', (activity) => emit({ type: 'activity.applied', cleared: activity === null }));
manager.on('apply-failed', (error) => emit({ type: 'activity.failed', error: error.message }));

let shuttingDown = false;
/** @param {string} reason @param {number} [code] */
async function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const force = setTimeout(() => process.exit(code), 3000);
  force.unref();
  try {
    await manager.shutdown();
  } catch {
    // Best effort.
  }
  server.close();
  fs.rmSync(socketPath, { force: true });
  emit({ type: 'exit', reason });
  process.exitCode = code;
  // Let stdout drain, then leave even if a keep-alive connection lingers.
  setImmediate(() => process.exit(code));
}

const server = createControlServer({ manager, token, onShutdown: () => void shutdown('requested') });
if (logFile) {
  server.on('request', (req) => {
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${process.pid} request ${req.method} ${req.url}\n`);
    } catch {
      // Diagnostics only.
    }
  });
}
server.on('error', (error) => {
  emit({ type: 'fatal', error: 'control_server', message: error.message });
  void shutdown('control server error', 1);
});
server.listen(socketPath, () => {
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // The directory is already private.
  }
  emit({ type: 'listening', protocol: PROTOCOL_VERSION, socket: socketPath, token, pid: process.pid });
  manager.start();
});

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) {
  process.on(signal, () => void shutdown(signal));
}
process.on('uncaughtException', (error) => {
  process.stderr.write(`cc-discord-bridge: ${error.stack ?? error.message}\n`);
  void shutdown('uncaught exception', 1);
});

// The engine kills us when the session ends; if it dies without doing so we are re-parented.
const parentPid = process.ppid;
setInterval(() => {
  if (process.ppid !== parentPid) void shutdown('parent exited');
}, intArg(values['parent-check-ms'], 2000)).unref();
