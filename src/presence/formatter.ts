/**
 * Pure formatting and state helpers for Claude session metadata and Discord Rich Presence.
 * Kept free of Node.js APIs so it can be imported directly by Claude Code's mod runtime.
 */

export type ActivityStatus = 'working' | 'waiting' | 'idle';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | number;

export interface ContextSnapshot {
  tokens?: number;
  window: number;
  percent?: number;
}

/** One of the account's rate-limit windows, exactly as the engine reported it. */
export interface RateLimitSnapshot {
  /** `five_hour`, `seven_day`, a gateway's `spend_limit`, or another engine-defined kind. */
  kind: string;
  /** 0-100 (may exceed 100 on an exceeded spend limit), at most one decimal. */
  percentUsed: number;
  /** ISO 8601 reset time, when the engine reported one. */
  resetsAt?: string;
}

export interface TokenConsumptionTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

export interface SessionSnapshot {
  environment: string;
  model: string | null;
  effort: EffortLevel | null;
  context: ContextSnapshot | null;
  /** Rate-limit windows; empty off a subscription or before the first reading. */
  rateLimits: RateLimitSnapshot[];
  /** Session cost estimate in USD as /cost totals it; null where the host keeps no ledger. */
  costUsd: number | null;
  tokenConsumption: TokenConsumptionTotals;
  startedAt: number | null;
  activity: ActivityStatus;
  waitingFor?: string;
}

export interface PresenceConfig {
  enabled: boolean;
  enableCli: boolean;
  enableDesktop: boolean;
  discordAppId: string;
  /** Activity title shown by Discord; empty means the application's own name. */
  activityName: string;
  showModel: boolean;
  showContext: boolean;
  showEffort: boolean;
  showRateLimit: boolean;
  showCost: boolean;
  /** Discord art asset key or https URL for the large image; empty for none. */
  largeImage: string;
  /** Small image shown over the large one only while Claude is working; empty for none. */
  workingImage: string;
  showDuration: boolean;
  idleBehavior: 'show_idle' | 'hide_presence';
  updateIntervalSec: number;
}

export interface DiscordActivityPayload {
  /** Overrides the application name Discord shows as the activity title. */
  name?: string;
  details: string;
  state?: string;
  timestamps?: {
    /** Unix time in milliseconds, as Discord's activity timestamps require. */
    start: number;
  };
  assets?: {
    large_image: string;
    large_text?: string;
    small_image?: string;
    small_text?: string;
  };
}

/** The default Discord application's icon. */
export const DEFAULT_LARGE_IMAGE =
  'https://cdn.discordapp.com/app-icons/1577430904337465375/6685aa7a23e6b4a9f9efd6d17c01a0a0.png?size=512';
/** The animated spinner shipped in this repository, served by GitHub. */
export const DEFAULT_WORKING_IMAGE =
  'https://raw.githubusercontent.com/mertemr/cc-discord-presence/main/assets/cc-spinner.gif';

/**
 * Normalizes raw plugin options (from `register(on, options)`) into typed config.
 */
export function resolveConfig(options: Record<string, unknown> | undefined): PresenceConfig {
  const intervalRaw = typeof options?.update_interval_sec === 'number' ? options.update_interval_sec : 15;
  return {
    enabled: options?.enabled !== false,
    enableCli: options?.enable_cli !== false,
    enableDesktop: options?.enable_desktop !== false,
    discordAppId: typeof options?.discord_app_id === 'string' ? options.discord_app_id.trim() : '',
    activityName: typeof options?.activity_name === 'string' ? options.activity_name.trim() : 'Claude',
    showModel: options?.show_model !== false,
    showContext: options?.show_context !== false,
    showEffort: options?.show_effort !== false,
    showRateLimit: options?.show_rate_limit !== false,
    showCost: options?.show_cost !== false,
    largeImage: typeof options?.large_image === 'string' ? options.large_image.trim() : DEFAULT_LARGE_IMAGE,
    workingImage: typeof options?.working_image === 'string' ? options.working_image.trim() : DEFAULT_WORKING_IMAGE,
    showDuration: options?.show_duration !== false,
    idleBehavior: options?.idle_behavior === 'hide_presence' ? 'hide_presence' : 'show_idle',
    updateIntervalSec: Math.max(5, Math.min(300, Math.round(intervalRaw))),
  };
}

/**
 * Formats a token count compactly (e.g. 32000 -> "32k", 1000000 -> "1M").
 */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = Math.round(tokens / 1_000);
    return `${k}k`;
  }
  return String(tokens);
}

/**
 * Formats elapsed milliseconds as HH:MM:SS.
 */
export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':');
}

/**
 * Formats effort level for display without fabricating unsupported values.
 */
export function formatEffort(effort: EffortLevel | null): string | null {
  if (effort === null || effort === undefined) return null;
  if (typeof effort === 'number') return String(effort);
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Maps raw model IDs or aliases into readable display names, keeping the version when the
 * ID carries one (`claude-opus-5-5` -> `Claude Opus 5.5`). Unknown IDs are returned as-is.
 */
export function formatModelName(model: string | null): string | null {
  if (!model) return null;
  const lower = model.toLowerCase().replace(/\[[^\]]*\]$/, '');

  // Current scheme: claude-<family>-<major>[-<minor>][-<yyyymmdd>]
  const modern = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(lower);
  if (modern && MODEL_FAMILIES.includes(modern[1] as string)) {
    const version = modern[3] ? `${modern[2]}.${modern[3]}` : modern[2];
    return `Claude ${capitalize(modern[1] as string)} ${version}`;
  }
  // Legacy scheme: claude-<major>[-<minor>]-<family>[-<yyyymmdd>]
  const legacy = /^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-\d{8})?$/.exec(lower);
  if (legacy && MODEL_FAMILIES.includes(legacy[3] as string)) {
    const version = legacy[2] ? `${legacy[1]}.${legacy[2]}` : legacy[1];
    return `Claude ${capitalize(legacy[3] as string)} ${version}`;
  }
  const family = MODEL_FAMILIES.find((f) => lower.includes(f));
  if (family) return `Claude ${capitalize(family)}`;
  return model;
}

/**
 * Formats context usage only from values the engine reported; returns null when the
 * used-token count is not known rather than inventing a zero.
 */
export function formatContext(context: ContextSnapshot | null): string | null {
  if (!context || typeof context.tokens !== 'number') return null;
  const percent =
    typeof context.percent === 'number'
      ? context.percent
      : context.window > 0
        ? Math.round((context.tokens / context.window) * 100)
        : null;
  const base = `${formatTokens(context.tokens)}/${formatTokens(context.window)}`;
  return percent === null ? base : `${base} (${percent}%)`;
}

const RATE_LIMIT_LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: '7d',
  spend_limit: 'Spend',
};
const RATE_LIMIT_ORDER = ['five_hour', 'seven_day', 'spend_limit'];

/**
 * Normalizes the engine's rate-limit readings: drops unusable entries and orders the
 * known windows first (5-hour, weekly, spend).
 */
export function normalizeRateLimits(
  rateLimits: readonly { kind: string; percentUsed: number; resetsAt?: string }[] | undefined,
): RateLimitSnapshot[] {
  if (!Array.isArray(rateLimits)) return [];
  const rank = (kind: string) => {
    const i = RATE_LIMIT_ORDER.indexOf(kind);
    return i === -1 ? RATE_LIMIT_ORDER.length : i;
  };
  return rateLimits
    .filter((r) => typeof r?.kind === 'string' && typeof r.percentUsed === 'number' && Number.isFinite(r.percentUsed))
    .map((r) => (r.resetsAt ? { kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt } : { kind: r.kind, percentUsed: r.percentUsed }))
    .sort((x, y) => rank(x.kind) - rank(y.kind));
}

/** Short label for a rate-limit window (`5h`, `7d`, `Spend`, or the raw kind). */
export function rateLimitLabel(kind: string): string {
  return RATE_LIMIT_LABELS[kind] ?? kind.replace(/_/g, ' ');
}

/** Formats every reported window as "5h 23% · 7d 41%"; null when none was reported. */
export function formatRateLimits(limits: readonly RateLimitSnapshot[]): string | null {
  if (limits.length === 0) return null;
  return limits.map((l) => `${rateLimitLabel(l.kind)} ${Math.round(l.percentUsed)}%`).join(' · ');
}

/** Formats the session cost estimate as "$1.23"; null when unknown. */
export function formatCost(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd) || usd < 0) return null;
  return `$${usd.toFixed(2)}`;
}

/** Discord rejects activity strings shorter than 2 or longer than 128 characters. */
function discordText(value: string): string {
  return value.length > 128 ? `${value.slice(0, 127)}…` : value;
}

/**
 * Builds a Discord Rich Presence activity payload from verified session metadata,
 * or returns null when presence should be cleared/hidden.
 *
 * Layout (Discord shows `name`, or the application's name, above these lines):
 *   details: "<environment> · <activity> · <limits>"  e.g. "Claude Code · Working · 5h 23% · 7d 41%"
 *   state:   "<model> · Context <used>/<window> (<pct>%) · Effort <level> · <cost>"
 *   large image: config.largeImage (asset key or https URL)
 *   small image: config.workingImage, only while working (may be an animated GIF)
 *   elapsed: timestamps.start (Unix ms), counted by Discord itself
 *
 * The payload depends only on session metadata, never on the current time, so an
 * unchanged session produces an identical payload and no Discord update.
 */
export function buildDiscordActivity(
  snapshot: SessionSnapshot,
  config: PresenceConfig,
): DiscordActivityPayload | null {
  if (!config.enabled) return null;
  if (snapshot.activity === 'idle' && config.idleBehavior === 'hide_presence') {
    return null;
  }

  const activityLabel =
    snapshot.activity === 'working'
      ? 'Working'
      : snapshot.activity === 'waiting'
        ? 'Waiting for input'
        : 'Idle';

  const parts: string[] = [];
  const modelLabel = config.showModel ? formatModelName(snapshot.model) : null;
  if (modelLabel) parts.push(modelLabel);

  if (config.showContext) {
    const context = formatContext(snapshot.context);
    if (context) parts.push(`Context ${context}`);
  }

  if (config.showEffort) {
    const effortLabel = formatEffort(snapshot.effort);
    if (effortLabel) parts.push(`Effort ${effortLabel}`);
  }

  if (config.showCost) {
    const cost = formatCost(snapshot.costUsd);
    if (cost) parts.push(cost);
  }

  const detailParts = [snapshot.environment, activityLabel];
  if (config.showRateLimit) {
    const limits = formatRateLimits(snapshot.rateLimits);
    if (limits) detailParts.push(limits);
  }

  const payload: DiscordActivityPayload = {
    details: discordText(detailParts.join(' · ')),
  };
  if (config.largeImage.length >= 2) {
    payload.assets = { large_image: config.largeImage, large_text: 'Claude Code' };
    if (snapshot.activity === 'working' && config.workingImage.length >= 2) {
      payload.assets.small_image = config.workingImage;
      payload.assets.small_text = 'Working';
    }
  }
  if (config.activityName.length >= 2) {
    payload.name = discordText(config.activityName);
  }

  if (parts.length > 0) {
    payload.state = discordText(parts.join(' · '));
  }

  if (config.showDuration && snapshot.startedAt !== null) {
    payload.timestamps = { start: Math.floor(snapshot.startedAt) };
  }

  return payload;
}

/**
 * Formats a human-readable status summary for the `/cc-presence-status` command.
 */
export function formatStatusSummary(
  snapshot: SessionSnapshot,
  config: PresenceConfig,
  nowMs: number,
  publishing?: string,
): string {
  const lines: string[] = [];
  lines.push(`Environment: ${snapshot.environment}`);
  lines.push(`Activity: ${snapshot.activity}${snapshot.waitingFor ? ` (${snapshot.waitingFor})` : ''}`);
  lines.push(`Model: ${snapshot.model ?? 'Unknown'}`);

  lines.push(`Context: ${formatContext(snapshot.context) ?? 'Unknown'}`);

  const effortLabel = formatEffort(snapshot.effort);
  lines.push(`Effort: ${effortLabel ?? 'Unknown'}`);

  if (snapshot.rateLimits.length === 0) {
    lines.push('Rate limits: Unknown (none reported yet, or not a subscription account)');
  } else {
    for (const l of snapshot.rateLimits) {
      lines.push(`Rate limit ${rateLimitLabel(l.kind)}: ${l.percentUsed}% used`);
    }
  }
  lines.push(`Cost (estimate): ${formatCost(snapshot.costUsd) ?? 'Unknown'}`);

  if (snapshot.startedAt !== null) {
    lines.push(`Elapsed: ${formatElapsed(nowMs - snapshot.startedAt)}`);
  } else {
    lines.push('Elapsed: Unknown');
  }

  const tc = snapshot.tokenConsumption;
  lines.push(
    `Tokens (session): in=${tc.input} out=${tc.output} cache_read=${tc.cacheRead} cache_write=${tc.cacheCreation}`,
  );
  lines.push(
    `Discord App ID: ${config.discordAppId ? config.discordAppId : 'Not set'}${config.enabled ? '' : ' (presence disabled)'}`,
  );
  if (publishing) lines.push(`Discord publishing: ${publishing}`);

  return lines.join('\n');
}
