# cc-discord-presence

Shows your Claude Code session as Discord Rich Presence.

```text
Claude
Claude Code · Working · 5h 23% · 7d 41%
Claude Opus 5.5 · Context 64k/1M (6%) · Effort Medium · $1.23
00:12:34 elapsed
```

- Line 1: environment, activity (Working, Idle, Waiting for input) and usage limits (5-hour, weekly)
- Line 2: model, context window usage, effort level and the session cost estimate from `/cost`
- Line 3: time since the session started

A value Claude Code hasn't reported yet is left out rather than guessed. Usage limits only exist on subscription accounts. Prompts, file paths and conversation content are never sent.

## Requirements

- Claude Code CLI
- Node.js 22 or newer on `PATH`
- Discord desktop app (the browser version can't be reached), with *Settings → Activity Privacy → Share your detected activities* turned on

## Install

```bash
claude plugin marketplace add mertemr/cc-discord-presence --scope user
claude plugin install cc-discord-presence@cc-discord-presence --scope user
```

Restart Claude Code, then run `/cc-presence-status` in a session to check the connection.

## Update

```bash
claude plugin marketplace update cc-discord-presence
claude plugin update cc-discord-presence@cc-discord-presence
```

## Options

Change options with `/plugin` in Claude Code, or from the shell:

```bash
echo '{"show_cost": false}' | claude plugin configure cc-discord-presence@cc-discord-presence --values-stdin
```

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Turns the plugin on or off |
| `discord_app_id` | `1577430904337465375` | Discord application ID. Empty turns publishing off |
| `activity_name` | `Claude` | Activity title. Empty uses the Discord application's name |
| `large_image` | application icon | Image shown beside the activity: an `https://` URL or an art asset key. Empty for none |
| `working_image` | animated spinner | Small image shown over the large one only while Claude is working. Empty for none |
| `show_model` | `true` | Show the model |
| `show_context` | `true` | Show context window usage |
| `show_effort` | `true` | Show the effort level |
| `show_rate_limit` | `true` | Show the 5-hour and weekly usage limits |
| `show_cost` | `true` | Show the session cost estimate |
| `show_duration` | `true` | Show elapsed time |
| `idle_behavior` | `show_idle` | `hide_presence` hides the activity while idle |
| `update_interval_sec` | `15` | How often metadata is refreshed (5 to 300). Unchanged presence isn't re-sent |
| `enable_cli` | `true` | Publish from CLI sessions |
| `enable_desktop` | `true` | Collect metadata in Claude Desktop |

### Your own Discord application

The default application (`1577430904337465375`) works without setup. To use your own, create one in the [Discord Developer Portal](https://discord.com/developers/applications) and set `discord_app_id` to its Application ID. Discord shows the application's name wherever it ignores `activity_name`.

Art assets uploaded in the Developer Portal are static PNG or JPG only. An animated GIF has to be given as a public `https://` URL.

## Claude Desktop

Claude Desktop can't start helper processes, so it doesn't publish to Discord. The plugin still loads there and `/cc-presence-status` works.

## How it works

The plugin starts a small Node.js helper, `cc-discord-bridge`, for each CLI session. The helper connects to the Discord app over its local IPC socket and keeps the presence in sync. It only uses Node.js built-in modules. When the session ends, the helper exits and Discord clears the activity. If Discord isn't running, the helper retries in the background and Claude Code isn't affected.

The plugin talks to the helper over a private Unix socket that requires a per-session token. The plugin itself makes no network requests. Discord fetches the image URL, the plugin doesn't.

For troubleshooting, set `CC_DISCORD_BRIDGE_LOG=/path/to/file` before starting Claude Code to log the helper's events.

## Development

```bash
git clone https://github.com/mertemr/cc-discord-presence
cd cc-discord-presence
claude --plugin-dir .                       # run Claude Code with the local copy
node --test 'tests/bridge/*.test.mjs'       # helper tests, uses a mock Discord server
claude plugin test .                        # plugin tests
claude plugin validate .
```

## License

MIT
