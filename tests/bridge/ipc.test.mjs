// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { OP, PacketDecoder, encodePacket, IpcProtocolError, MAX_PAYLOAD_BYTES } from '../../src/discord/ipc-codec.mjs';
import { discoverEndpoints } from '../../src/discord/ipc-endpoints.mjs';
import { DiscordIpcClient } from '../../src/discord/ipc-client.mjs';
import { MockDiscord, tempDir, waitFor } from './mock-discord.mjs';

const CLIENT_ID = '123456789012345678';

test('encodePacket writes little-endian opcode, length and JSON payload', () => {
  const buf = encodePacket(OP.HANDSHAKE, { v: 1, client_id: 'x' });
  assert.equal(buf.readUInt32LE(0), 0);
  const len = buf.readUInt32LE(4);
  assert.equal(len, buf.length - 8);
  assert.deepEqual(JSON.parse(buf.subarray(8).toString()), { v: 1, client_id: 'x' });
  assert.throws(() => encodePacket(99, {}), IpcProtocolError);
});

test('decoder reassembles fragmented packets and splits coalesced ones', () => {
  const a = encodePacket(OP.FRAME, { n: 1, text: 'héllo' });
  const b = encodePacket(OP.PING, { n: 2 });
  const stream = Buffer.concat([a, b]);
  const decoder = new PacketDecoder();
  const out = [];
  for (const byte of stream) out.push(...decoder.push(Buffer.from([byte])));
  assert.deepEqual(out, [
    { op: OP.FRAME, data: { n: 1, text: 'héllo' } },
    { op: OP.PING, data: { n: 2 } },
  ]);

  const whole = new PacketDecoder().push(Buffer.concat([a, b, a]));
  assert.equal(whole.length, 3);
});

test('decoder rejects unknown opcodes, oversized lengths and malformed JSON', () => {
  const badOp = Buffer.alloc(8);
  badOp.writeUInt32LE(42, 0);
  assert.throws(() => new PacketDecoder().push(badOp), /Unknown opcode/);

  const huge = Buffer.alloc(8);
  huge.writeUInt32LE(OP.FRAME, 0);
  huge.writeUInt32LE(MAX_PAYLOAD_BYTES + 1, 4);
  assert.throws(() => new PacketDecoder().push(huge), /exceeds limit/);

  const body = Buffer.from('{not json');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(OP.FRAME, 0);
  header.writeUInt32LE(body.length, 4);
  assert.throws(() => new PacketDecoder().push(Buffer.concat([header, body])), /Malformed JSON/);
});

test('endpoint discovery covers XDG_RUNTIME_DIR and /tmp for indices 0..9', () => {
  const eps = discoverEndpoints({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux');
  assert.equal(eps[0], '/run/user/1000/discord-ipc-0');
  assert.ok(eps.includes('/tmp/discord-ipc-0'));
  assert.ok(eps.includes('/run/user/1000/discord-ipc-9'));
  assert.ok(eps.includes('/run/user/1000/app/com.discordapp.Discord/discord-ipc-0'));
  assert.equal(discoverEndpoints({}, 'win32')[0], '\\\\?\\pipe\\discord-ipc-0');
  // Directories too long for a Unix socket path are skipped instead of truncated.
  const long = discoverEndpoints({ XDG_RUNTIME_DIR: `/run/${'x'.repeat(120)}` }, 'linux');
  assert.ok(long.every((p) => !p.includes('xxxx')));
  assert.ok(long.includes('/tmp/discord-ipc-0'));
});

test('handshake sends v1 + client_id and resolves on READY; skips missing endpoints', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'discord-ipc-1')).listen();
  const client = new DiscordIpcClient({
    clientId: CLIENT_ID,
    endpoints: [path.join(dir, 'discord-ipc-0'), mock.socketPath],
  });
  const { endpoint, user } = await client.connect();
  assert.equal(endpoint, mock.socketPath);
  assert.equal(user?.username, 'mock');
  assert.deepEqual(mock.received[0], { op: OP.HANDSHAKE, data: { v: 1, client_id: CLIENT_ID } });
  await client.close();
  await mock.close();
});

test('handshake rejection with an invalid client ID is non-retryable', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc'), { handshake: 'reject' }).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath] });
  await assert.rejects(client.connect(), (err) => {
    assert.equal(/** @type {any} */ (err).retryable, false);
    assert.equal(/** @type {any} */ (err).code, 4000);
    return true;
  });
  await mock.close();
});

test('handshake times out when Discord never sends READY', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc'), { handshake: 'silent' }).listen();
  // A missing endpoint probed afterwards must not mask the real cause.
  const client = new DiscordIpcClient({
    clientId: CLIENT_ID,
    endpoints: [mock.socketPath, path.join(dir, 'missing')],
    connectTimeoutMs: 100,
  });
  await assert.rejects(client.connect(), /unavailable: Handshake timed out/);
  await mock.close();
});

test('connect fails cleanly when Discord is not running', async () => {
  const dir = tempDir();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [path.join(dir, 'none')] });
  await assert.rejects(client.connect(), (err) => {
    assert.equal(/** @type {any} */ (err).code, 'UNAVAILABLE');
    assert.equal(/** @type {any} */ (err).retryable, true);
    return true;
  });
});

test('SET_ACTIVITY and clear use pid + nonce and resolve only on Discord response (fragmented)', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc'), { fragment: true }).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath], pid: 4242 });
  await client.connect();

  const data = await client.setActivity({ details: 'Working' });
  assert.deepEqual(data, { details: 'Working' });
  await client.clearActivity();

  const [set, clear] = mock.commands();
  assert.equal(set.cmd, 'SET_ACTIVITY');
  assert.deepEqual(set.args, { pid: 4242, activity: { details: 'Working' } });
  assert.equal(typeof set.nonce, 'string');
  assert.equal(clear.cmd, 'SET_ACTIVITY');
  assert.deepEqual(clear.args, { pid: 4242 });
  assert.notEqual(set.nonce, clear.nonce);
  await client.close();
  await mock.close();
});

test('Discord ERROR responses and silence reject the request', async () => {
  const dir = tempDir();
  let mode = 'error';
  const mock = await new MockDiscord(path.join(dir, 'ipc'), {
    respond: (cmd) =>
      mode === 'error'
        ? { cmd: cmd.cmd, evt: 'ERROR', data: { code: 4002, message: 'bad activity' }, nonce: cmd.nonce }
        : undefined,
  }).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath], requestTimeoutMs: 100 });
  await client.connect();
  await assert.rejects(client.setActivity({ details: 'x' }), /bad activity/);
  mode = 'silent';
  await assert.rejects(client.setActivity({ details: 'x' }), /timed out/);
  await client.close();
  await mock.close();
});

test('PING is answered with PONG carrying the same payload', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc')).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath] });
  await client.connect();
  mock.sendRaw(encodePacket(OP.PING, { t: 7 }));
  await waitFor(() => mock.received.some((p) => p.op === OP.PONG));
  assert.deepEqual(mock.received.find((p) => p.op === OP.PONG)?.data, { t: 7 });
  await client.close();
  await mock.close();
});

test('connection loss rejects in-flight requests and emits disconnected once', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc'), { respond: () => undefined }).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath] });
  await client.connect();
  const reasons = [];
  client.on('disconnected', (r) => reasons.push(r));
  const inflight = client.setActivity({ details: 'x' });
  await waitFor(() => mock.commands().length === 1);
  mock.dropClients();
  await assert.rejects(inflight, /aborted/);
  await waitFor(() => reasons.length > 0);
  assert.equal(reasons.length, 1);
  await assert.rejects(client.setActivity({ details: 'x' }), /Not connected/);
  await mock.close();
});

test('a malformed packet from Discord tears the connection down', async () => {
  const dir = tempDir();
  const mock = await new MockDiscord(path.join(dir, 'ipc')).listen();
  const client = new DiscordIpcClient({ clientId: CLIENT_ID, endpoints: [mock.socketPath] });
  await client.connect();
  const reasons = [];
  client.on('disconnected', (r) => reasons.push(r));
  const bad = Buffer.alloc(8);
  bad.writeUInt32LE(77, 0);
  mock.sendRaw(bad);
  await waitFor(() => reasons.length === 1);
  assert.match(reasons[0], /protocol error/);
  await mock.close();
});
