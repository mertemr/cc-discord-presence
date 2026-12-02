import { expect, mock, test } from 'claude-code/testing';
import type { On } from 'claude-code';
import {
  DEFAULT_LARGE_IMAGE,
  DEFAULT_WORKING_IMAGE,
  buildDiscordActivity,
  formatElapsed,
  formatModelName,
  formatStatusSummary,
  formatTokens,
  normalizeRateLimits,
  resolveConfig,
} from '../src/presence/formatter.js';
import { JsonLineBuffer, toBridgeCommand } from '../src/presence/bridge-protocol.js';

const APP_ID = '123456789012345678';
const PLUGIN_ROOT = '/plugins/cc-discord-presence';

const cmdInput = {
  command: 'cc-presence-status',
  args: '',
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 80 },
};

const mainTurnComplete = {
  reason: 'answer' as const,
  answer: 'done',
  durationMs: 500,
  isAborted: false,
  turnId: 'turn-1',
  usage: {
    model: 'claude-sonnet-4-6',
    input_tokens: 150,
    output_tokens: 75,
    cache_read_input_tokens: 500,
    cache_creation_input_tokens: 200,
  },
};

/** Session-level engine answers shared by the lifecycle tests. */
function stubSession(on: On, surfaces: string[] = ['terminal']) {
  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }));
  on('turn.start', (_$, e) => ({ turnId: e.turnId }));
  on('turn.complete', (_$, e) => ({ text: e.answer }));
  on('session.measure', (_$, e) => ({ changed: e.changed }));
  on('command.register', (_$, e) => ({ value: { command: e.name } }));
  on('session.surfaces', () => ({ value: surfaces as never }));
  on('session.model', () => ({ value: 'claude-sonnet-4-6' }));
  on('session.usage', () => ({
    value: {
      startedAt: 1000000,
      context: { tokens: 32000, window: 200000, percent: 16 },
      rateLimits: [],
    },
  }));
  on('env.get', () => ({ value: undefined }));
  on('settings.read', () => ({ value: { effortLevel: 'high' } }));
}

interface FakeBridge {
  spawns: (readonly string[])[];
  posts: { url: string; body: unknown; socketPath?: string; auth?: string }[];
  /** Ends the currently running fake child with this result. */
  exit: (result: { code: number | null; signal: string | null }) => void;
}

/**
 * Stands in for the cc-discord-bridge child: each spawn announces a socket over JSON Lines
 * (split across two pieces to exercise line reassembly) and runs until `exit` is called.
 */
function fakeBridge(on: On, opts: { fetchFails?: boolean; exitImmediately?: { code: number | null; signal: string | null } } = {}): FakeBridge {
  const state: FakeBridge = { spawns: [], posts: [], exit: () => {} };
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT } }));
  on('process.spawn', async function* (_$, e) {
    state.spawns.push(e.argv);
    if (opts.exitImmediately) return { value: opts.exitImmediately };
    const n = state.spawns.length;
    const line = JSON.stringify({ type: 'listening', protocol: 1, socket: `/run/cc/bridge-${n}.sock`, token: `tok${n}`, pid: n });
    yield { stream: 'stdout' as const, text: line.slice(0, 10) };
    yield { stream: 'stdout' as const, text: `${line.slice(10)}\n{"type":"discord.connected","endpoint":"/run/discord-ipc-0"}\n` };
    const ended = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      state.exit = resolve;
    });
    return { value: ended };
  });
  on('http.fetch', (_$, e) => {
    if (opts.fetchFails) throw new Error('ECONNREFUSED');
    state.posts.push({
      url: e.url,
      body: typeof e.init?.body === 'string' ? JSON.parse(e.init.body) : undefined,
      socketPath: e.init?.socketPath,
      auth: e.init?.headers?.authorization,
    });
    // Like the real bridge, exit once shutdown has been answered.
    if (e.url.endsWith('/v1/shutdown')) void Promise.resolve().then(() => state.exit({ code: 0, signal: null }));
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true,"applied":true,"connected":true}' } };
  });
  return state;
}

test('formatter formats tokens, model versions, elapsed duration, and the Discord payload', () => {
  expect(formatTokens(32000)).toBe('32k');
  expect(formatTokens(200000)).toBe('200k');
  expect(formatTokens(1000000)).toBe('1M');
  expect(formatElapsed(5075000)).toBe('01:24:35');
  expect(formatModelName('claude-opus-5-5')).toBe('Claude Opus 5.5');
  expect(formatModelName('claude-sonnet-4-6[1m]')).toBe('Claude Sonnet 4.6');
  expect(formatModelName('claude-haiku-4-5-20251001')).toBe('Claude Haiku 4.5');
  expect(formatModelName('claude-3-5-sonnet-20241022')).toBe('Claude Sonnet 3.5');
  expect(formatModelName('opus')).toBe('Claude Opus');
  expect(formatModelName('some-other-model')).toBe('some-other-model');

  const cfg = resolveConfig({ enabled: true, discord_app_id: APP_ID });
  const base = {
    environment: 'Claude Code',
    model: 'claude-sonnet-4-6',
    effort: 'high' as const,
    context: { tokens: 32000, window: 200000, percent: 16 },
    rateLimits: [],
    costUsd: null,
    tokenConsumption: { input: 100, output: 50, cacheRead: 0, cacheCreation: 0 },
    startedAt: 1700000000000,
    activity: 'working' as const,
  };

  const payload = buildDiscordActivity(base, cfg);
  expect(payload?.details).toBe('Claude Code · Working');
  expect(payload?.state).toBe('Claude Sonnet 4.6 · Context 32k/200k (16%) · Effort High');
  // Discord activity timestamps are Unix milliseconds.
  expect(payload?.timestamps?.start).toBe(1700000000000);

  // Unknown used-token count is omitted, never shown as 0.
  const unknownCtx = buildDiscordActivity({ ...base, context: { window: 200000 } }, cfg);
  expect(unknownCtx?.state).toBe('Claude Sonnet 4.6 · Effort High');

  // Rate limits come only from the engine's readings, known windows first.
  const limits = normalizeRateLimits([
    { kind: 'seven_day', percentUsed: 40.6 },
    { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-02T18:00:00Z' },
    { kind: 'broken', percentUsed: Number.NaN },
  ]);
  expect(limits).toEqual([
    { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-02T18:00:00Z' },
    { kind: 'seven_day', percentUsed: 40.6 },
  ]);
  expect(normalizeRateLimits(undefined)).toEqual([]);
  const rich = { ...base, rateLimits: limits, costUsd: 1.234 };
  const status = formatStatusSummary(rich, cfg, base.startedAt);
  expect(status).toContain('Rate limit 5h: 23.5% used');
  expect(status).not.toContain('resets');
  expect(status).toContain('Rate limit 7d: 40.6% used');
  expect(status).toContain('Cost (estimate): $1.23');
  expect(formatStatusSummary(base, cfg, base.startedAt)).toContain('Rate limits: Unknown');
  const richPayload = buildDiscordActivity(rich, cfg);
  expect(richPayload?.details).toBe('Claude Code · Working · 5h 24% · 7d 41%');
  expect(richPayload?.state).toBe('Claude Sonnet 4.6 · Context 32k/200k (16%) · Effort High · $1.23');
  const quiet = buildDiscordActivity(rich, resolveConfig({ show_rate_limit: false, show_cost: false }));
  expect(quiet?.details).toBe('Claude Code · Working');
  expect(quiet?.state).toBe('Claude Sonnet 4.6 · Context 32k/200k (16%) · Effort High');
  // The large image (asset key or https URL, e.g. an animated GIF) is only sent when configured.
  // The app icon is always the large image; the spinner is the small one, only while working.
  expect(payload?.assets).toEqual({
    large_image: DEFAULT_LARGE_IMAGE,
    large_text: 'Claude Code',
    small_image: DEFAULT_WORKING_IMAGE,
    small_text: 'Working',
  });
  expect(buildDiscordActivity({ ...base, activity: 'idle' }, cfg)?.assets).toEqual({
    large_image: DEFAULT_LARGE_IMAGE,
    large_text: 'Claude Code',
  });
  expect(buildDiscordActivity(base, resolveConfig({ working_image: '' }))?.assets?.small_image).toBe(undefined);
  expect('assets' in (buildDiscordActivity(base, resolveConfig({ large_image: '' })) ?? {})).toBe(false);
  expect(buildDiscordActivity(base, resolveConfig({ large_image: 'https://example.com/spin.gif', working_image: '' }))?.assets).toEqual({
    large_image: 'https://example.com/spin.gif',
    large_text: 'Claude Code',
  });

  // Toggles hide fields; hide_presence clears when idle.
  const minimal = resolveConfig({ show_model: false, show_context: false, show_effort: false, show_duration: false, large_image: '' });
  expect(buildDiscordActivity(base, minimal)).toEqual({ name: 'Claude', details: 'Claude Code · Working' });
  expect(buildDiscordActivity(base, resolveConfig({ activity_name: 'My Bot' }))?.name).toBe('My Bot');
  // Empty name falls back to the Discord application's own name.
  expect('name' in (buildDiscordActivity(base, resolveConfig({ activity_name: '' })) ?? {})).toBe(false);
  const hide = resolveConfig({ idle_behavior: 'hide_presence' });
  expect(buildDiscordActivity({ ...base, activity: 'idle' }, hide)).toBe(null);
  expect(toBridgeCommand(null)).toEqual({ op: 'clear' });

  // Payload does not depend on wall-clock time, so ticks with unchanged data are identical.
  expect(JSON.stringify(buildDiscordActivity(base, cfg))).toBe(JSON.stringify(payload));
});

test('JSON Lines buffer reassembles split lines and skips malformed ones', () => {
  const buf = new JsonLineBuffer();
  expect(buf.push('{"type":"lis')).toEqual([]);
  expect(buf.push('tening","socket":"/s"}\nnot json\n{"no":"type"}\n{"type":"exit","reason":"x"}\n')).toEqual([
    { type: 'listening', socket: '/s' } as never,
    { type: 'exit', reason: 'x' },
  ]);
});

test('session lifecycle tracks main turns, ignores subagents, and separates context from token consumption', async ($, on) => {
  stubSession(on);
  mock.clock(on, { now: 1065000 });
  fakeBridge(on);

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await $.turn.start({ text: 'hello', turnId: 'turn-1' });

  let status = await $.command.run(cmdInput);
  expect(status.text).toContain('Environment: Claude Code');
  expect(status.text).toContain('Activity: working');
  expect(status.text).toContain('Model: claude-sonnet-4-6');
  expect(status.text).toContain('Context: 32k/200k (16%)');
  expect(status.text).toContain('Effort: High');
  expect(status.text).toContain('Elapsed: 00:01:05');

  // Subagent turn complete must NOT mark main session idle or pollute token totals
  await $.turn.complete({
    ...mainTurnComplete,
    answer: 'subagent done',
    turnId: 'sub-1',
    agentId: 'agent-xyz',
    usage: { ...mainTurnComplete.usage, model: 'claude-haiku-4-5', input_tokens: 999, output_tokens: 999 },
  });

  status = await $.command.run(cmdInput);
  expect(status.text).toContain('Activity: working');
  expect(status.text).toContain('Tokens (session): in=0 out=0 cache_read=0 cache_write=0');

  await $.turn.complete(mainTurnComplete);

  status = await $.command.run(cmdInput);
  expect(status.text).toContain('Activity: idle');
  expect(status.text).toContain('Tokens (session): in=150 out=75 cache_read=500 cache_write=200');
});

test('CLI session spawns the bridge safely and pushes presence only when it changes', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on);
  const clock = mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on);

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await clock.settle();

  // argv form, no shell, App ID passed as its own argument.
  expect(fake.spawns).toEqual([['node', `${PLUGIN_ROOT}/src/discord/cc-discord-bridge.mjs`, '--client-id', APP_ID]]);
  expect(fake.posts.length).toBe(1);
  expect(fake.posts[0]?.url).toBe('http://cc-discord-bridge/v1/presence');
  expect(fake.posts[0]?.socketPath).toBe('/run/cc/bridge-1.sock');
  expect(fake.posts[0]?.auth).toBe('Bearer tok1');
  expect(fake.posts[0]?.body).toEqual({
    op: 'set',
    activity: {
      name: 'Claude',
      details: 'Claude Code · Idle',
      state: 'Claude Sonnet 4.6 · Context 32k/200k (16%) · Effort High',
      timestamps: { start: 1000000 },
      assets: { large_image: DEFAULT_LARGE_IMAGE, large_text: 'Claude Code' },
    },
  });

  await $.turn.start({ text: 'hi', turnId: 'turn-1' });
  await clock.settle();
  expect(fake.posts.length).toBe(2);
  expect((fake.posts[1]?.body as { activity: { details: string } }).activity.details).toBe('Claude Code · Working');
  // The spinner appears as the small image only while working.
  expect((fake.posts[1]?.body as { activity: { assets: { small_image?: string } } }).activity.assets.small_image).toBe(DEFAULT_WORKING_IMAGE);

  // Periodic refresh ticks with unchanged metadata send nothing.
  await clock.advance(15_000 * 3);
  expect(fake.posts.length).toBe(2);

  // A subagent turn does not change presence.
  await $.turn.start({ text: 'sub', turnId: 'sub-1', agentId: 'agent-1' } as never);
  await clock.settle();
  expect(fake.posts.length).toBe(2);

  await $.turn.complete(mainTurnComplete);
  await clock.settle();
  expect(fake.posts.length).toBe(3);

  const status = await $.command.run(cmdInput);
  expect(status.text).toContain('Discord publishing: bridge running, connected to Discord');
  expect(status.text).toContain('Rate limits: Unknown');

  // A rate-limit window moving is pushed by the engine and updates the presence.
  await $.session.measure({
    context: { tokens: 32000, window: 200000, percent: 16 },
    rateLimits: [
      { kind: 'seven_day', percentUsed: 12 },
      { kind: 'five_hour', percentUsed: 42, resetsAt: '2026-12-02T18:00:00Z' },
    ],
    changed: ['rateLimits'],
  } as never);
  await clock.settle();
  expect(fake.posts.length).toBe(4);
  expect((fake.posts[3]?.body as { activity: { details: string } }).activity.details).toBe('Claude Code · Idle · 5h 42% · 7d 12%');

  // /clear keeps the bridge and starts a fresh conversation (no session.start follows).
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never);
  await clock.settle();
  expect((await $.command.run(cmdInput)).text).toContain('Tokens (session): in=0 out=0');
  const afterClear = fake.posts.length;

  // A real exit asks the bridge to clear the presence and shut down, in one request.
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1' } as never);
  await clock.settle();
  expect(fake.posts.slice(afterClear).map((p) => [p.url, p.body])).toEqual([['http://cc-discord-bridge/v1/shutdown', undefined]]);
  expect((await $.command.run(cmdInput)).text).toContain('Discord publishing: stopped');
});

test('a crashed bridge is restarted with backoff and gets the current presence again', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on);
  const clock = mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on);

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await clock.settle();
  expect(fake.posts.length).toBe(1);

  fake.exit({ code: null, signal: 'SIGKILL' });
  await clock.settle();
  let status = await $.command.run(cmdInput);
  expect(status.text).toContain('bridge restarting - bridge killed by SIGKILL; restart 1/5 in 1s');

  // Claude Code keeps working while the bridge is down.
  await $.turn.start({ text: 'hi', turnId: 'turn-1' });
  await clock.settle();
  expect(fake.posts.length).toBe(1);

  await clock.advance(1000);
  expect(fake.spawns.length).toBe(2);
  expect(fake.posts.length).toBe(2);
  expect(fake.posts[1]?.socketPath).toBe('/run/cc/bridge-2.sock');
  expect((fake.posts[1]?.body as { activity: { details: string } }).activity.details).toBe('Claude Code · Working');

  status = await $.command.run(cmdInput);
  expect(status.text).toContain('bridge running');
});

test('a bridge that keeps failing to start is given up on without disturbing the session', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on);
  const clock = mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on, { exitImmediately: { code: 1, signal: null } });

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await clock.settle();
  for (const delay of [1000, 2000, 4000, 8000, 16000]) await clock.advance(delay);
  await clock.advance(60_000);
  expect(fake.spawns.length).toBe(6);

  const status = await $.command.run(cmdInput);
  expect(status.text).toContain('Discord publishing: failed - bridge exited with code 1; gave up after 5 restarts');
  await $.turn.start({ text: 'still works', turnId: 'turn-1' });
  expect((await $.command.run(cmdInput)).text).toContain('Activity: working');
});

test('a bridge configuration error is not retried', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on);
  const clock = mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on, { exitImmediately: { code: 2, signal: null } });

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await clock.advance(60_000);
  expect(fake.spawns.length).toBe(1);
  expect((await $.command.run(cmdInput)).text).toContain('Discord publishing: failed - bridge exited with code 2 (configuration error)');
});

test('an unreachable bridge socket does not break turns and is retried on the next change', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on);
  const clock = mock.clock(on, { now: 1065000 });
  fakeBridge(on, { fetchFails: true });

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  await $.turn.start({ text: 'hi', turnId: 'turn-1' });
  await clock.settle();
  const status = await $.command.run(cmdInput);
  expect(status.text).toContain('Activity: working');
  expect(status.text).toContain('Discord publishing: bridge running, connected to Discord - bridge unreachable:');
});

test('Desktop sessions keep collecting metadata but never spawn the bridge', { options: { discord_app_id: APP_ID } }, async ($, on) => {
  stubSession(on, ['desktop']);
  const clock = mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on);

  await $.session.start({ cwd: '/tmp', surface: 'desktop', isInteractive: true });
  await $.turn.start({ text: 'hi', turnId: 'turn-1' });
  await clock.settle();
  expect(fake.spawns.length).toBe(0);

  const status = await $.command.run(cmdInput);
  expect(status.text).toContain('Environment: Claude Desktop');
  expect(status.text).toContain('Activity: working');
  expect(status.text).toContain('Context: 32k/200k (16%)');
  expect(status.text).toContain('Discord publishing: unsupported - Claude Desktop cannot spawn the bridge');
});

test('no App ID means no bridge', { options: { discord_app_id: '' } }, async ($, on) => {
  stubSession(on);
  mock.clock(on, { now: 1065000 });
  const fake = fakeBridge(on);
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true });
  expect(fake.spawns.length).toBe(0);
  expect((await $.command.run(cmdInput)).text).toContain('Discord publishing: off - discord_app_id is not set');
});
