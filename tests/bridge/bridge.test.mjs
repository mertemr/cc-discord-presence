// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PresenceManager, backoffDelay } from '../../src/discord/presence-manager.mjs';
import { sanitizeActivity } from '../../src/discord/control-server.mjs';
import { MockDiscord, tempDir, waitFor } from './mock-discord.mjs';

const CLIENT_ID = '123456789012345678';
const BRIDGE = fileURLToPath(new URL('../../src/discord/cc-discord-bridge.mjs', import.meta.url));
const FAST = { initialMs: 20, maxMs: 80, factor: 2 };

const setCommands = (/** @type {MockDiscord} */ mock) =>
  mock.commands().filter((c) => c.cmd === 'SET_ACTIVITY');

test('backoff grows exponentially and is capped', () => {
  const b = { initialMs: 1000, maxMs: 60_000, factor: 2 };
  assert.deepEqual([0, 1, 2, 3, 6, 7, 20].map((n) => backoffDelay(n, b)), [1000, 2000, 4000, 8000, 60_000, 60_000, 60_000]);
});

test('sanitizeActivity whitelists fields and enforces Discord string limits', () => {
  const out = sanitizeActivity({
    name: 'Claude',
    details: 'Working',
    state: 'x'.repeat(300),
    timestamps: { start: 1700000000000.7 },
    prompt: 'secret prompt',
    buttons: [{ label: 'a', url: 'http://evil' }],
  });
  assert.equal(out?.name, 'Claude');
  assert.equal(out?.details, 'Working');
  assert.equal(/** @type {string} */ (out?.state).length, 128);
  assert.deepEqual(out?.timestamps, { start: 1700000000000 });
  assert.equal('prompt' in (out ?? {}), false);
  assert.equal('buttons' in (out ?? {}), false);
  assert.equal(sanitizeActivity({ details: 'a' }), null);
  assert.equal(sanitizeActivity('nope'), null);
});

test('manager: Discord unavailable at startup, then appears; pending activity is applied', async () => {
  const dir = tempDir();
  const socketPath = path.join(dir, 'discord-ipc-0');
  const manager = new PresenceManager({ clientId: CLIENT_ID, endpoints: [socketPath], backoff: FAST });
  const retries = [];
  manager.on('retry', (r) => retries.push(r));
  manager.start();

  const early = await manager.setActivity({ details: 'Working' });
  assert.equal(early.applied, false);
  assert.equal(early.connected, false);
  await waitFor(() => retries.length >= 3);
  assert.deepEqual(retries.slice(0, 3).map((r) => r.delayMs), [20, 40, 80]);

  const mock = await new MockDiscord(socketPath).listen();
  await waitFor(() => setCommands(mock).length === 1);
  assert.deepEqual(setCommands(mock)[0].args.activity, { details: 'Working' });
  assert.equal(manager.status().applied, true);
  await manager.shutdown();
  await mock.close();
});

test('manager: identical updates are not re-sent; changes are', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc')).listen();
  const manager = new PresenceManager({ clientId: CLIENT_ID, endpoints: [mock.socketPath], backoff: FAST });
  const connected = new Promise((r) => manager.once('connected', r));
  manager.start();
  await connected;

  const first = await manager.setActivity({ details: 'Working' });
  const again = await manager.setActivity({ details: 'Working' });
  const changed = await manager.setActivity({ details: 'Idle' });
  assert.equal(first.applied, true);
  assert.equal(again.unchanged, true);
  assert.equal(changed.applied, true);
  assert.equal(setCommands(mock).length, 2);

  // Clearing when nothing is shown is a no-op; clearing a shown activity sends once.
  await manager.clearActivity();
  await manager.clearActivity();
  assert.equal(setCommands(mock).length, 3);
  assert.deepEqual(setCommands(mock)[2].args.activity, undefined);
  await manager.shutdown();
  await mock.close();
});

test('manager: connection loss during a session reconnects and re-applies the activity', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc')).listen();
  const manager = new PresenceManager({ clientId: CLIENT_ID, endpoints: [mock.socketPath], backoff: FAST });
  const events = [];
  manager.on('disconnected', () => events.push('disconnected'));
  manager.on('connected', () => events.push('connected'));
  manager.start();
  await waitFor(() => events.includes('connected'));
  await manager.setActivity({ details: 'Working' });

  mock.dropClients();
  await waitFor(() => events.filter((e) => e === 'connected').length === 2);
  await waitFor(() => setCommands(mock).length === 2);
  assert.deepEqual(events, ['connected', 'disconnected', 'connected']);
  assert.deepEqual(setCommands(mock)[1].args.activity, { details: 'Working' });
  assert.equal(mock.handshakes, 2);
  await manager.shutdown();
  await mock.close();
});

test('manager: invalid client ID stops retrying', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc'), { handshake: 'reject' }).listen();
  const manager = new PresenceManager({ clientId: CLIENT_ID, endpoints: [mock.socketPath], backoff: FAST });
  const fatal = new Promise((r) => manager.once('fatal', r));
  manager.start();
  await fatal;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(manager.status().state, 'failed');
  assert.equal(mock.handshakes, 1);
  await mock.close();
});

test('manager: shutdown clears a shown activity before closing', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc')).listen();
  const manager = new PresenceManager({ clientId: CLIENT_ID, endpoints: [mock.socketPath], backoff: FAST });
  const connected = new Promise((r) => manager.once('connected', r));
  manager.start();
  await connected;
  await manager.setActivity({ details: 'Working' });
  await manager.shutdown();
  const cmds = setCommands(mock);
  assert.equal(cmds.length, 2);
  assert.equal(cmds[1].args.activity, undefined);
  await waitFor(() => mock.sockets.size === 0);
  assert.equal(manager.status().state, 'stopped');
  await mock.close();
});

// ---------------------------------------------------------------------------
// End-to-end: the real bridge process, its JSON Lines stdout and HTTP-over-UDS API.
// ---------------------------------------------------------------------------

/**
 * @param {string[]} args
 */
function startBridge(args) {
  const child = spawn(process.execPath, [BRIDGE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  /** @type {any[]} */
  const events = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => {
    buf += text;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) events.push(JSON.parse(line));
    }
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, events, exited };
}

/**
 * @param {string} socketPath
 * @param {string} token
 * @param {string} method
 * @param {string} route
 * @param {unknown} [body]
 * @returns {Promise<{ status: number, body: any }>}
 */
function call(socketPath, token, method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, method, path: route, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('bridge process: listening event, set/clear over HTTP, auth, graceful shutdown', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'discord-ipc-0')).listen();
  const bridge = startBridge(['--client-id', CLIENT_ID, '--ipc-path', mock.socketPath, '--socket-dir', path.join(dir, 'run')]);
  await waitFor(() => bridge.events.some((e) => e.type === 'discord.connected'));
  const listening = bridge.events.find((e) => e.type === 'listening');
  assert.equal(listening.protocol, 1);
  const { socket, token } = listening;

  const denied = await call(socket, 'wrong', 'GET', '/v1/status');
  assert.equal(denied.status, 401);

  const set = await call(socket, token, 'POST', '/v1/presence', { op: 'set', activity: { details: 'Working', state: 'Ctx 10%' } });
  assert.equal(set.status, 200);
  assert.equal(set.body.applied, true);
  const same = await call(socket, token, 'POST', '/v1/presence', { op: 'set', activity: { details: 'Working', state: 'Ctx 10%' } });
  assert.equal(same.body.unchanged, true);
  assert.equal(setCommands(mock).length, 1);

  const bad = await call(socket, token, 'POST', '/v1/presence', { op: 'nope' });
  assert.equal(bad.status, 400);

  const clear = await call(socket, token, 'POST', '/v1/presence', { op: 'clear' });
  assert.equal(clear.body.applied, true);
  assert.equal(setCommands(mock).length, 2);

  await call(socket, token, 'POST', '/v1/presence', { op: 'set', activity: { details: 'Idle' } });
  const bye = await call(socket, token, 'POST', '/v1/shutdown');
  assert.equal(bye.body.ok, true);
  const { code } = await bridge.exited;
  assert.equal(code, 0);
  // Shutdown cleared the shown activity before disconnecting.
  assert.equal(setCommands(mock).at(-1).args.activity, undefined);
  assert.ok(bridge.events.some((e) => e.type === 'exit'));
  await mock.close();
});

test('bridge process: Discord absent at startup keeps the bridge alive and retrying', async () => {
  const dir = tempDir();
  const ipc = path.join(dir, 'discord-ipc-0');
  const bridge = startBridge([
    '--client-id', CLIENT_ID, '--ipc-path', ipc, '--socket-dir', path.join(dir, 'run'),
    '--backoff-initial-ms', '20', '--backoff-max-ms', '50',
  ]);
  await waitFor(() => bridge.events.filter((e) => e.type === 'discord.retry').length >= 2);
  const { socket, token } = bridge.events.find((e) => e.type === 'listening');
  const pending = await call(socket, token, 'POST', '/v1/presence', { op: 'set', activity: { details: 'Working' } });
  assert.equal(pending.body.applied, false);
  assert.equal(pending.body.connected, false);

  const mock = await new MockDiscord(ipc).listen();
  await waitFor(() => setCommands(mock).length === 1);
  bridge.child.kill('SIGTERM');
  const { code } = await bridge.exited;
  assert.equal(code, 0);
  await mock.close();
});

test('bridge process: invalid client ID exits with a fatal event', async () => {
  const bridge = startBridge(['--client-id', 'not-a-number']);
  const { code } = await bridge.exited;
  assert.equal(code, 2);
  assert.equal(bridge.events[0]?.type, 'fatal');
});

test('bridge process: exits on its own when its parent dies without stopping it', async () => {
  const dir = tempDir();
  const pidFile = path.join(dir, 'pid');
  // An intermediate parent that starts the bridge and then dies abruptly.
  const parent = spawn(process.execPath, [
    '-e',
    `const { spawn } = require('node:child_process');
     const c = spawn(process.execPath, [${JSON.stringify(BRIDGE)}, '--client-id', '${CLIENT_ID}',
       '--ipc-path', ${JSON.stringify(path.join(dir, 'none'))}, '--socket-dir', ${JSON.stringify(path.join(dir, 'run'))},
       '--parent-check-ms', '50'], { stdio: 'ignore' });
     require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
     setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300);`,
  ]);
  await new Promise((r) => parent.on('exit', r));
  const { readFileSync } = await import('node:fs');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await waitFor(() => !alive(), 3000);
  assert.equal(alive(), false);
});

test('socket directory: overlong paths fall back to a short private per-user directory', async () => {
  const { resolveSocketDir, socketDirCandidates, fitsSocketPath } = await import('../../src/discord/socket-dir.mjs');
  const { statSync, symlinkSync, mkdirSync } = await import('node:fs');
  const longRuntime = `/tmp/${'x'.repeat(120)}`;
  const candidates = socketDirCandidates({ XDG_RUNTIME_DIR: longRuntime });
  assert.equal(fitsSocketPath(candidates[0]), false);
  const chosen = resolveSocketDir(undefined, { XDG_RUNTIME_DIR: longRuntime });
  assert.ok(fitsSocketPath(chosen));
  assert.match(chosen, /cc-discord-presence-\d+$/);
  assert.equal(statSync(chosen).mode & 0o777, 0o700);

  // A symlink planted where the private directory should be is refused.
  const dir = tempDir();
  mkdirSync(path.join(dir, 'real'));
  symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  assert.throws(() => resolveSocketDir(path.join(dir, 'link')), /not a directory/);
});
