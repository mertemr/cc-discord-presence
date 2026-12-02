# Bridge protocol (version 1)

`hooks/register.ts` spawns `src/discord/cc-discord-bridge.mjs` once per CLI session with `--client-id <APP_ID>` as a separate argument (no shell). `$.process.spawn` closes standard input after its initial value, so the two sides use two channels.

## Bridge to plugin: JSON Lines on stdout

| `type` | Fields | Meaning |
| --- | --- | --- |
| `listening` | `protocol`, `socket`, `token`, `pid` | Control socket is ready |
| `discord.connected` | `endpoint` | Handshake completed (READY received) |
| `discord.disconnected` | `reason` | Connection lost; the bridge reconnects on its own |
| `discord.retry` | `attempt`, `delayMs`, `error` | Next connection attempt is scheduled |
| `discord.fatal` | `error`, `code` | Handshake rejected for good, for example an invalid application ID |
| `activity.applied` / `activity.failed` | `cleared` / `error` | Discord's answer to an update |
| `fatal` | `error`, `message` | Configuration error (exit code 2, not retried) |
| `exit` | `reason` | Graceful exit |

## Plugin to bridge: HTTP over a Unix socket

Requests go through `$.http.fetch` with `socketPath` and the header `authorization: Bearer <token>`.

| Request | Body | Reply |
| --- | --- | --- |
| `POST /v1/presence` | `{"op":"set","activity":{…}}` or `{"op":"clear"}` | `{"ok":true,"applied":bool,"connected":bool,"unchanged"?:true,"error"?:string}` |
| `GET /v1/status` | none | Connection state |
| `POST /v1/shutdown` | none | Clears the activity, disconnects, then exits |

`applied` is `true` only after Discord answers `SET_ACTIVITY`; a successful socket write doesn't count. While Discord is unreachable the bridge keeps the desired activity and applies it after the next handshake, and again after every reconnect. It forwards only `name`, `details`, `state`, `timestamps` and `assets`, each string capped at 128 characters.

The socket lives in `$XDG_RUNTIME_DIR/cc-discord-presence/`, or `/tmp/cc-discord-presence-<uid>/` when that path is too long for a Unix socket. The directory is mode `0700`, must be owned by the user and can't be a symlink. The socket is `0600`.

## Discord IPC

- Endpoints: `discord-ipc-0` to `discord-ipc-9` under `$XDG_RUNTIME_DIR`, `$TMPDIR`, `$TMP`, `$TEMP` and `/tmp`, plus the Flatpak and Snap subdirectories. Named pipes on Windows.
- Framing: `uint32 LE opcode | uint32 LE length | UTF-8 JSON`. Opcodes: HANDSHAKE 0, FRAME 1, CLOSE 2, PING 3, PONG 4.
- Handshake `{v:1, client_id}`, then wait for `DISPATCH`/`READY`. A `CLOSE` with code 4000, 4001 or 4006 is fatal.
- Commands carry a `nonce`. An `ERROR` event, a 5-second timeout or a disconnect rejects them. Clearing sends `SET_ACTIVITY` without `activity`.
- Reconnect backoff: 1 s doubling up to 60 s.

## Lifecycle

| Event | Action |
| --- | --- |
| `session.start` (CLI) | Collect metadata, spawn the bridge, push presence after `listening` |
| `turn.start` / `turn.step` / `turn.complete` (main agent) | Update and push if the payload changed; subagent turns are ignored |
| `session.measure` | Context, cost or a rate-limit window moved; update and push if changed |
| Periodic refresh | Re-read metadata; nothing is sent if unchanged |
| `session.end` (`clear`, `resume`) | Keep the bridge, start a fresh snapshot |
| `session.end` (exit) | `POST /v1/shutdown`. Claude Code may already have stopped the bridge; Discord drops the activity when the IPC socket closes |
| Bridge crash | Restart after 1, 2, 4, 8, 16 s; give up after 5. 60 s of uptime resets the count |
