/**
 * Mod-side half of the cc-discord-bridge protocol. Pure (no Node.js or Mods APIs) so it is
 * shared by hooks/register.ts and tests. The bridge half lives in src/discord/.
 *
 * Bridge -> mod: JSON Lines on the child's stdout (one event object per line).
 * Mod -> bridge: HTTP/1.1 over the Unix socket announced in the `listening` event, with
 *                `authorization: Bearer <token>` and JSON bodies.
 */

import type { DiscordActivityPayload } from './formatter.js';

export const BRIDGE_PROTOCOL_VERSION = 1;
/** Host part of bridge URLs; the request travels over `socketPath`, never TCP. */
export const BRIDGE_ORIGIN = 'http://cc-discord-bridge';
export const BRIDGE_SCRIPT = 'src/discord/cc-discord-bridge.mjs';
/** Exit code the bridge uses for a configuration error a restart cannot fix. */
export const BRIDGE_EXIT_CONFIG_ERROR = 2;
export const MAX_BRIDGE_RESTARTS = 5;
/** A bridge that stayed up this long resets the restart budget. */
export const BRIDGE_STABLE_MS = 60_000;

export type BridgeEvent =
  | { type: 'listening'; protocol: number; socket: string; token: string; pid: number }
  | { type: 'discord.connected'; endpoint: string }
  | { type: 'discord.disconnected'; reason: string }
  | { type: 'discord.retry'; attempt: number; delayMs: number; error: string }
  | { type: 'discord.fatal'; error: string; code: string | number | null }
  | { type: 'activity.applied'; cleared: boolean }
  | { type: 'activity.failed'; error: string }
  | { type: 'fatal'; error: string; message: string }
  | { type: 'exit'; reason: string };

export type BridgeCommand =
  | { op: 'set'; activity: DiscordActivityPayload }
  | { op: 'clear' };

/** What the bridge answers to POST /v1/presence. */
export interface BridgePresenceReply {
  ok: boolean;
  applied?: boolean;
  connected?: boolean;
  unchanged?: boolean;
  error?: string;
}

/**
 * Splits streamed stdout text into JSON objects. Text arrives in arbitrary pieces, so a
 * line may span pieces; malformed or non-object lines are skipped, never thrown.
 */
export class JsonLineBuffer {
  private pending = '';

  push(text: string): BridgeEvent[] {
    this.pending += text;
    const events: BridgeEvent[] = [];
    let newline = this.pending.indexOf('\n');
    while (newline >= 0) {
      const line = this.pending.slice(0, newline).trim();
      this.pending = this.pending.slice(newline + 1);
      if (line) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
            events.push(parsed as BridgeEvent);
          }
        } catch {
          // Not a protocol line; ignore.
        }
      }
      newline = this.pending.indexOf('\n');
    }
    // A bridge never writes lines this long; drop garbage instead of growing forever.
    if (this.pending.length > 65_536) this.pending = '';
    return events;
  }
}

export function toBridgeCommand(payload: DiscordActivityPayload | null): BridgeCommand {
  return payload ? { op: 'set', activity: payload } : { op: 'clear' };
}

/** Delay before restarting a crashed bridge: 1s, 2s, 4s, ... capped at 30s. */
export function bridgeRestartDelayMs(restarts: number): number {
  return Math.min(30_000, 1000 * 2 ** restarts);
}

export function parseBridgeReply(text: string): BridgePresenceReply | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as BridgePresenceReply) : null;
  } catch {
    return null;
  }
}
