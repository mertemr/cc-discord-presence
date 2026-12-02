# CLAUDE.md

Development instructions for **cc-discord-presence**, a Claude Code Mod that tracks active Claude session metadata and publishes Discord Rich Presence.

## Architecture & Conventions

- Built on Anthropic's official **Claude Code Mods** infrastructure (`.claude-plugin/plugin.json` + `hooks/hooks.json` + `hooks/register.ts`).
- `hooks/register.ts` runs inside Claude Code's mod runtime (ES module, no Node.js APIs, no dynamic `import()`).
- Pure formatting and state helpers live in `src/presence/formatter.ts` so they can be shared between `hooks/register.ts` and tests.
- `src/presence/bridge-protocol.ts` holds the pure mod-side half of the bridge protocol (JSON Lines parsing, commands, restart policy).
- `src/discord/` is `cc-discord-bridge`, a standalone Node.js (>=22) helper: plain ESM `.mjs`, built-in modules only, no npm runtime dependencies. It is spawned per CLI session via `$.process.spawn` (argv form, never a shell string).
- Mod ↔ bridge protocol: bridge → mod events as JSON Lines on stdout; mod → bridge commands as HTTP over the private Unix socket the bridge announces (`$.http.fetch` + `socketPath`). Stdin can't be used: `$.process.spawn` closes it after the initial `input`. Bump `BRIDGE_PROTOCOL_VERSION` / `PROTOCOL_VERSION` together on breaking changes and keep `docs/protocol.md` in sync.
- `$.process` is CLI-only; Desktop sessions must keep collecting metadata without spawning the bridge.
- Claude Code may kill the bridge before `session.end` runs; never rely on `session.end` for correctness (Discord drops the activity when the IPC socket closes).
- Naming: project-owned identifiers use the `cc-` prefix (`cc-discord-presence`, `cc-discord-bridge`, `/cc-presence-status`, `CC_*` env vars). Don't rename Anthropic/Discord API identifiers, events, env vars or required manifest fields.
- Every Mods API call in `hooks/register.ts` must be written in full (`$.session.usage()`, `$.clock.now()`, etc.) without destructuring `$` or its namespaces, and event names in `on(...)` must be string literals so `claude plugin validate` static analysis succeeds.

## Data Integrity Rules

- Never fabricate, estimate, or hardcode session metrics.
- Keep **context usage** (`$.session.usage().context`) strictly separate from **token consumption** (`turn.step` / `turn.complete` `usage`).
- Filter out subagent/teammate turns (`e.agentId !== undefined`) so presence reflects the main conversation.
- Never send conversation content, prompts, file paths, or secrets to Discord.

## Validation & Testing

Run from the repository root:

```bash
claude plugin validate .
claude plugin validate --strict .   # currently warns only about the missing icon and this file
claude plugin test .                # mod tests (claude-code/testing)
node --test 'tests/bridge/*.test.mjs'   # bridge tests (mock Discord IPC server, no account needed)
```

Mod tests mock `process.spawn`, `process.hookEnv` and `http.fetch` with test hooks; a streaming hook's generator returns `{ value: result }`. Mod test code runs in the mod runtime (no `setTimeout`; use `mock.clock`).

Load locally in a session:

```bash
claude --plugin-dir .
```
