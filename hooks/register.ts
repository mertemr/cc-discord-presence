import type { EngineInterface, On, PluginOptions, ProcessSpawnResult } from 'claude-code';
import {
  buildDiscordActivity,
  formatStatusSummary,
  normalizeRateLimits,
  resolveConfig,
  type PresenceConfig,
  type SessionSnapshot,
} from '../src/presence/formatter.js';
import {
  BRIDGE_EXIT_CONFIG_ERROR,
  BRIDGE_ORIGIN,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_SCRIPT,
  BRIDGE_STABLE_MS,
  JsonLineBuffer,
  MAX_BRIDGE_RESTARTS,
  bridgeRestartDelayMs,
  parseBridgeReply,
  toBridgeCommand,
  type BridgeEvent,
} from '../src/presence/bridge-protocol.js';

const STATUS_COMMAND = 'cc-presence-status';
const DESKTOP = 'Claude Desktop';

const EMPTY_TOKENS = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
};

function freshSnapshot(): SessionSnapshot {
  return {
    environment: 'Claude Code',
    model: null,
    effort: null,
    context: null,
    rateLimits: [],
    costUsd: null,
    tokenConsumption: { ...EMPTY_TOKENS },
    startedAt: null,
    activity: 'idle',
  };
}

type BridgeStatus =
  | 'off' // not started: disabled, no App ID, or not applicable
  | 'unsupported' // host cannot spawn processes (Desktop)
  | 'starting'
  | 'listening'
  | 'restarting'
  | 'failed'
  | 'stopped';

interface BridgeState {
  status: BridgeStatus;
  discord: 'unknown' | 'connected' | 'waiting' | 'rejected';
  detail: string | null;
  socket: string | null;
  token: string | null;
  stream: { return: (value: ProcessSpawnResult) => unknown } | null;
  /** The last command the bridge accepted; identical commands are not re-sent. */
  lastSentKey: string | null;
  restarts: number;
  startedAtMs: number;
  stopping: boolean;
  restartTimer: { cancel: () => void } | null;
}

function freshBridge(): BridgeState {
  return {
    status: 'off',
    discord: 'unknown',
    detail: null,
    socket: null,
    token: null,
    stream: null,
    lastSentKey: null,
    restarts: 0,
    startedAtMs: 0,
    stopping: false,
    restartTimer: null,
  };
}

let snapshot: SessionSnapshot = freshSnapshot();
let config: PresenceConfig = resolveConfig(undefined);
let bridge: BridgeState = freshBridge();
let refreshTimer: { cancel: () => void } | null = null;
let pushChain: Promise<void> = Promise.resolve();

function mapSurfaceToEnvironment(surfaces: readonly string[]): string {
  if (surfaces.includes('desktop')) return DESKTOP;
  if (surfaces.includes('vscode')) return 'Claude Code (VS Code)';
  return 'Claude Code';
}

function isEnvironmentEnabled(environment: string, cfg: PresenceConfig): boolean {
  if (!cfg.enabled) return false;
  if (environment === DESKTOP) return cfg.enableDesktop;
  return cfg.enableCli;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Copies the engine's context, rate-limit and cost readings; context stays separate from token totals. */
function applyUsage(usage: {
  context?: { tokens?: number; window: number; percent?: number };
  rateLimits?: readonly { kind: string; percentUsed: number; resetsAt?: string }[];
  cost?: { usd: number };
}): void {
  if (usage.context) {
    snapshot.context = {
      tokens: usage.context.tokens,
      window: usage.context.window,
      percent: usage.context.percent,
    };
  }
  if (Array.isArray(usage.rateLimits)) {
    snapshot.rateLimits = normalizeRateLimits(usage.rateLimits);
  }
  if (usage.cost && typeof usage.cost.usd === 'number') {
    snapshot.costUsd = usage.cost.usd;
  }
}

async function refreshSessionMetadata($: EngineInterface): Promise<void> {
  try {
    const surfaces = await $.session.surfaces();
    snapshot.environment = mapSurfaceToEnvironment(surfaces);
  } catch {
    // Keep existing environment value if surfaces() is unavailable
  }

  try {
    const model = await $.session.model();
    if (model) {
      snapshot.model = model;
    }
  } catch {
    // Model may be unavailable in some test or early-init contexts
  }

  try {
    const usage = await $.session.usage();
    if (typeof usage.startedAt === 'number' && usage.startedAt > 0) {
      snapshot.startedAt = usage.startedAt;
    }
    applyUsage(usage);
  } catch {
    // Usage may be unavailable before first turn or in minimal stubs
  }

  if (snapshot.startedAt === null) {
    try {
      snapshot.startedAt = await $.clock.now();
    } catch {
      // Ignore clock errors
    }
  }
}

function isEffort(value: unknown): value is 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max';
}

async function readInitialEffort($: EngineInterface): Promise<void> {
  try {
    const envEffort = await $.env.get('CLAUDE_CODE_EFFORT_LEVEL');
    if (isEffort(envEffort)) {
      snapshot.effort = envEffort;
      return;
    }
  } catch {
    // Ignore env read errors
  }

  try {
    const settingEffort = await $.settings.read({ key: 'effortLevel' });
    if (isEffort(settingEffort)) {
      snapshot.effort = settingEffort;
    }
  } catch {
    // Ignore settings read errors
  }
}

// ---------------------------------------------------------------------------
// Discord transport: the cc-discord-bridge child process (CLI only).
// Metadata collection above never depends on anything below.
// ---------------------------------------------------------------------------

function describePublishing(): string {
  const discord =
    bridge.discord === 'connected'
      ? 'connected to Discord'
      : bridge.discord === 'waiting'
        ? 'waiting for Discord'
        : bridge.discord === 'rejected'
          ? 'rejected by Discord'
          : 'Discord not contacted yet';
  const detail = bridge.detail ? ` - ${bridge.detail}` : '';
  switch (bridge.status) {
    case 'listening':
      return `bridge running, ${discord}${detail}`;
    case 'starting':
      return 'bridge starting';
    case 'restarting':
      return `bridge restarting${detail}`;
    case 'unsupported':
    case 'failed':
    case 'off':
    case 'stopped':
      return `${bridge.status}${detail}`;
  }
}

/** Sends the current presence to the bridge unless it already holds the same state. */
async function pushPresence($: EngineInterface): Promise<void> {
  const socket = bridge.socket;
  const token = bridge.token;
  if (bridge.status !== 'listening' || !socket || !token || bridge.stopping) return;

  const body = JSON.stringify(toBridgeCommand(buildDiscordActivity(snapshot, config)));
  if (body === bridge.lastSentKey) return;

  try {
    const response = await $.http.fetch(`${BRIDGE_ORIGIN}/v1/presence`, {
      method: 'POST',
      socketPath: socket,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    });
    const reply = parseBridgeReply(response.text);
    if (!response.ok || !reply?.ok) {
      bridge.detail = `bridge refused update (HTTP ${response.status}${reply?.error ? `: ${reply.error}` : ''})`;
      return;
    }
    // The bridge now owns this state and re-applies it to Discord after reconnects.
    if (bridge.socket === socket) bridge.lastSentKey = body;
    if (reply.connected === true) bridge.discord = 'connected';
    bridge.detail = reply.applied === false && reply.error ? `pending: ${reply.error}` : null;
  } catch (error) {
    bridge.detail = `bridge unreachable: ${errorMessage(error)}`;
  }
}

/** Serializes pushes so replies cannot race; never rejects. */
function schedulePush($: EngineInterface): Promise<void> {
  pushChain = pushChain.then(() => pushPresence($)).catch(() => undefined);
  return pushChain;
}

function handleBridgeEvent($: EngineInterface, event: BridgeEvent): void {
  switch (event.type) {
    case 'listening':
      if (event.protocol !== BRIDGE_PROTOCOL_VERSION) {
        bridge.detail = `unsupported bridge protocol ${event.protocol}`;
        return;
      }
      bridge.status = 'listening';
      bridge.socket = event.socket;
      bridge.token = event.token;
      bridge.lastSentKey = null;
      bridge.detail = null;
      void schedulePush($);
      return;
    case 'discord.connected':
      bridge.discord = 'connected';
      bridge.detail = null;
      return;
    case 'discord.disconnected':
      bridge.discord = 'waiting';
      bridge.detail = event.reason;
      return;
    case 'discord.retry':
      bridge.discord = 'waiting';
      bridge.detail = `${event.error}; retry ${event.attempt} in ${Math.round(event.delayMs / 1000)}s`;
      return;
    case 'discord.fatal':
      bridge.discord = 'rejected';
      bridge.detail = `${event.error} (check discord_app_id)`;
      return;
    case 'activity.failed':
      bridge.detail = `Discord rejected the activity: ${event.error}`;
      return;
    case 'fatal':
      bridge.detail = event.message;
      return;
    case 'activity.applied':
    case 'exit':
      return;
  }
}

async function onBridgeExit($: EngineInterface, result: ProcessSpawnResult | null, error: unknown): Promise<void> {
  bridge.stream = null;
  bridge.socket = null;
  bridge.token = null;
  bridge.lastSentKey = null;
  bridge.discord = 'unknown';
  if (bridge.stopping) {
    bridge.status = 'stopped';
    return;
  }

  const how = error
    ? `could not run: ${errorMessage(error)}`
    : result?.signal
      ? `killed by ${result.signal}`
      : `exited with code ${result?.code ?? 'unknown'}`;

  if (result?.code === BRIDGE_EXIT_CONFIG_ERROR) {
    bridge.status = 'failed';
    bridge.detail = `bridge ${how} (configuration error${bridge.detail ? `: ${bridge.detail}` : ''})`;
    return;
  }

  try {
    const now = await $.clock.now();
    if (bridge.startedAtMs > 0 && now - bridge.startedAtMs >= BRIDGE_STABLE_MS) bridge.restarts = 0;
  } catch {
    // Without a clock, keep counting.
  }
  if (bridge.stopping) {
    // The session ended while we were looking at the clock.
    bridge.status = 'stopped';
    return;
  }

  if (bridge.restarts >= MAX_BRIDGE_RESTARTS) {
    bridge.status = 'failed';
    bridge.detail = `bridge ${how}; gave up after ${MAX_BRIDGE_RESTARTS} restarts`;
    return;
  }

  const delay = bridgeRestartDelayMs(bridge.restarts);
  bridge.restarts += 1;
  bridge.status = 'restarting';
  bridge.detail = `bridge ${how}; restart ${bridge.restarts}/${MAX_BRIDGE_RESTARTS} in ${Math.round(delay / 1000)}s`;
  try {
    bridge.restartTimer = $.clock.after(delay, () => {
      bridge.restartTimer = null;
      void startBridge($);
    });
  } catch (timerError) {
    bridge.status = 'failed';
    bridge.detail = `cannot schedule bridge restart: ${errorMessage(timerError)}`;
  }
}

async function startBridge($: EngineInterface): Promise<void> {
  if (bridge.stream || bridge.stopping) return;

  let pluginRoot: string | undefined;
  try {
    const hookEnv = await $.process.hookEnv();
    pluginRoot = hookEnv.CLAUDE_PLUGIN_ROOT;
  } catch (error) {
    bridge.status = 'unsupported';
    bridge.detail = `process API unavailable: ${errorMessage(error)}`;
    return;
  }
  if (!pluginRoot) {
    bridge.status = 'failed';
    bridge.detail = 'CLAUDE_PLUGIN_ROOT is not set';
    return;
  }

  try {
    bridge.startedAtMs = await $.clock.now();
  } catch {
    bridge.startedAtMs = 0;
  }
  bridge.status = 'starting';

  // argv form: no shell, so the App ID and path are never interpreted.
  const argv = ['node', `${pluginRoot}/${BRIDGE_SCRIPT}`, '--client-id', config.discordAppId];
  let stream: ReturnType<EngineInterface['process']['spawn']>;
  try {
    stream = $.process.spawn({ argv });
  } catch (error) {
    await onBridgeExit($, null, error);
    return;
  }
  bridge.stream = stream;

  // The loop is the child's life; it runs detached so Claude Code never waits on it.
  void (async () => {
    const lines = new JsonLineBuffer();
    let result: ProcessSpawnResult | null = null;
    let failure: unknown = null;
    try {
      for (;;) {
        const step = await stream.next();
        if (step.done) {
          result = step.value;
          break;
        }
        if (step.value.stream !== 'stdout') continue;
        for (const event of lines.push(step.value.text)) handleBridgeEvent($, event);
      }
    } catch (error) {
      failure = error;
    }
    if (bridge.stream === stream) await onBridgeExit($, result, failure);
  })().catch(() => undefined);
}

async function postBridge($: EngineInterface, route: string, body: string | undefined): Promise<void> {
  const socket = bridge.socket;
  const token = bridge.token;
  if (bridge.status !== 'listening' || !socket || !token) return;
  try {
    await $.http.fetch(`${BRIDGE_ORIGIN}${route}`, {
      method: 'POST',
      socketPath: socket,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    });
  } catch {
    // The bridge may already be gone; ending its stream below still stops it.
  }
}

/**
 * Asks the bridge to clear the presence and exit (one round trip: session.end shares a
 * short wall-clock budget), then ends the child's stream.
 *
 * Claude Code may already have terminated the child by the time session.end runs (observed
 * on CLI 2.1.333 for /exit and -p). Discord then drops the activity itself when the IPC
 * socket closes, and the bridge's next start sweeps the socket file it left behind.
 */
async function stopBridge($: EngineInterface): Promise<void> {
  bridge.stopping = true;
  if (bridge.restartTimer) {
    bridge.restartTimer.cancel();
    bridge.restartTimer = null;
  }
  await pushChain;
  await postBridge($, '/v1/shutdown', undefined);
  const stream = bridge.stream;
  bridge.status = 'stopped';
  if (stream) {
    try {
      void Promise.resolve(stream.return({ code: null, signal: null })).catch(() => undefined);
    } catch {
      // Already finished.
    }
  }
}

/** `/clear` and resume end a conversation but not the process: start a fresh one. */
async function resetConversation($: EngineInterface): Promise<void> {
  const environment = snapshot.environment;
  snapshot = freshSnapshot();
  snapshot.environment = environment;
  await refreshSessionMetadata($);
  await readInitialEffort($);
  void schedulePush($);
}

export function register(on: On, options?: PluginOptions): void {
  config = resolveConfig(options);
  snapshot = freshSnapshot();
  bridge = freshBridge();
  pushChain = Promise.resolve();

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: STATUS_COMMAND,
        description: 'Show collected Claude session metadata and Discord Rich Presence status',
      });
    } catch {
      // Do not interrupt session startup if command registration fails
    }

    await refreshSessionMetadata($);
    await readInitialEffort($);

    if (refreshTimer) {
      refreshTimer.cancel();
      refreshTimer = null;
    }

    if (isEnvironmentEnabled(snapshot.environment, config)) {
      const intervalMs = config.updateIntervalSec * 1000;
      try {
        refreshTimer = $.clock.every(intervalMs, async () => {
          await refreshSessionMetadata($);
          await schedulePush($);
        });
      } catch {
        // Presence still updates on turn events without the periodic refresh
      }

      if (snapshot.environment === DESKTOP) {
        bridge.status = 'unsupported';
        bridge.detail = 'Claude Desktop cannot spawn the bridge ($.process is CLI-only); metadata is still collected';
      } else if (!config.discordAppId) {
        bridge.detail = 'discord_app_id is not set';
      } else {
        await startBridge($);
      }
    } else {
      bridge.detail = config.enabled ? `disabled for ${snapshot.environment}` : 'presence disabled';
    }

    return next(e);
  });

  on('turn.start', async ($, e, next) => {
    // Only track main conversation turns; ignore subagent/teammate turns
    if (e.agentId === undefined) {
      snapshot.activity = 'working';
      snapshot.waitingFor = undefined;
      void schedulePush($);
    }
    return next(e);
  });

  on('turn.step', async function* ($, e, next) {
    // Capture actual effort and model for main conversation requests
    if (e.agentId === undefined) {
      if (e.model) {
        snapshot.model = e.model;
      }
      if (e.effort !== undefined) {
        snapshot.effort = e.effort;
      }
    }

    const result = yield* next(e);

    if (e.agentId === undefined && result.usage) {
      if (result.usage.model) {
        snapshot.model = result.usage.model;
      }
      try {
        applyUsage(await $.session.usage());
      } catch {
        // Keep existing context snapshot
      }
      void schedulePush($);
    }

    return result;
  });

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      snapshot.activity = 'idle';
      snapshot.waitingFor = undefined;

      if (e.usage) {
        if (e.usage.model) {
          snapshot.model = e.usage.model;
        }
        snapshot.tokenConsumption.input += e.usage.input_tokens;
        snapshot.tokenConsumption.output += e.usage.output_tokens;
        snapshot.tokenConsumption.cacheRead += e.usage.cache_read_input_tokens;
        snapshot.tokenConsumption.cacheCreation += e.usage.cache_creation_input_tokens;
      }

      await refreshSessionMetadata($);
      void schedulePush($);
    }

    return next(e);
  });

  // Pushed when the context fill, the cost or a rate-limit window (a whole point) moves,
  // so the limits stay current between turns without polling.
  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits') || e.changed.includes('context') || e.changed.includes('cost')) {
      applyUsage(e);
      void schedulePush($);
    }
    return next(e);
  });

  on('command.run', { command: STATUS_COMMAND }, async ($) => {
    await refreshSessionMetadata($);
    let nowMs = snapshot.startedAt ?? 0;
    try {
      nowMs = await $.clock.now();
    } catch {
      // Fallback to startedAt if clock.now() is unavailable
    }
    return {
      text: formatStatusSummary(snapshot, config, nowMs, describePublishing()),
      isTextDisplayOnly: true,
    };
  }).catch(() => ({ text: 'cc-presence-status: status unavailable', isTextDisplayOnly: true }));

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      // The process goes on (no new session.start follows a /clear): keep the bridge.
      const ended = await next(e);
      try {
        await resetConversation($);
      } catch {
        // Metadata refresh is best effort
      }
      return ended;
    }
    if (refreshTimer) {
      refreshTimer.cancel();
      refreshTimer = null;
    }
    try {
      await stopBridge($);
    } catch {
      // Never block session shutdown on the bridge
    }
    return next(e);
  });
}
