# Minecraft NVIDIA AI bot

A multi-server Minecraft chat bot for Termux, powered by NVIDIA NIM. It can auto-join servers from a discovery list, build a small command-block "core", ask for free-op/creative/unmute, keep persistent memory, write exploit reports, and expose a live web dashboard with the bot's map view and chat/command controls.

## Termux setup

```sh
cd ~/mc-ai-bot
npm install
cp .env.example .env   # if you do not already have .env
# put NVIDIA_API_KEY=nvapi-... in .env
npm start
```

The API key is read from `NVIDIA_API_KEY` (`.env` or the shell). Keep it out of `config.json` and out of source control.

You can add backup keys as `NVIDIA_API_KEY2`, `NVIDIA_API_KEY3`, and so on. If a key is rejected (401/402/403) or rate limited (429), the bot switches to the next key and skips the bad one for a while (1 minute for 403/429, 10 minutes for 401/402). A retired model (410) or a timeout moves on to the next fallback model instead.

## Configuration

`config.json` has these sections:

| Section | Purpose |
| --- | --- |
| `minecraft` | Static servers, reconnect behaviour, and retry limit |
| `discovery` | Auto-fetch servers from a remote list |
| `ai` | NVIDIA model, temperature, token limit, tool calling |
| `chat` | Trigger phrase, cooldowns, command permission list |
| `memory` | Persistent conversation/note file |
| `reports` | Exploit report output directory and rate limits |
| `core` | Command-block core size, block type, timings |
| `selfCare` | Free-op, creative, and unmute behaviour |
| `view` | Chunk-map radius and cache size |
| `web` | Dashboard host, port, and token |
| `sandbox` | Shell blocklist, package installs, and fetch limits |

### Discovery

With `discovery.enabled: true`, the bot fetches:

```json
{
  "enabled": true,
  "url": "https://api.optmstc.dev/server-list/v1/servers",
  "username": "v_ai",
  "auth": "offline",
  "maxServers": 10,
  "refreshIntervalMs": 300000,
  "includeDown": false,
  "includePremium": false
}
```

Down and premium servers are filtered out by default. Hostnames are normalized (trailing dots removed), duplicates are removed by `host:port`, and the protocol version is auto-detected. Set `version` explicitly in `discovery` if auto-detection fails. Discovered servers are merged with `minecraft.servers`; static entries win on a duplicate address.

### Command-block core

After joining, the bot builds a small `2x1x2` slab of repeating command blocks above itself and writes commands into them with `update_command_block`. It verifies the blocks with `query_block_nbt`, clears each command after `core.commandTtlMs`, and rebuilds when the core is damaged or the bot walks away. Commands use chat by default; the AI can choose `core` when it needs to avoid chat rate limits, and the web interface has a chat/core selector. If `core` is requested but the core is not ready, `core.fallbackToChat` sends the command through chat instead.

### Free-op self-care

On join the bot sends `/op @s[type=player]` through chat, then asks for creative (`gmc <username>`) and unmute (`unmute <username>`) through the core/chat. These are retried with backoff and stop after the configured number of tries.

This is intended for free-op servers where the owner explicitly allows it. Only run it on servers where you have permission to grant yourself operator. The `chat.commandPlayers` list controls which players may trigger Minecraft commands through the AI:

```json
"commandPlayers": ["*"]
```

`["*"]` allows everyone; use a list of player names instead to restrict it.

## Minecraft chat

- `hey ai <message>` asks the configured NVIDIA model.
- There are no player slash commands. Ask in normal language; the AI decides when to use memory, reports, the wiki, web, shell, or Minecraft commands.

Web search, page fetch, wiki access, Minecraft commands, and shell commands are AI-only tools: players cannot trigger them with slash commands. Ask the bot in normal language and it decides when a tool is needed.

Each player has a five-second cooldown and one in-flight request per server. The bot posts its welcome message on join and every 30 minutes; `chat.welcome` supports `{username}`, `{server}`, `{address}`, and `{servers}` placeholders. Long replies are split at sentence, clause, or word boundaries within the 256-character chat limit, so messages do not cut through words. Every outgoing chunk is paced by `chat.chunkDelayMs` (default 1000 ms) and sent without the chat-preview round trip, so separate lines cannot overtake each other or get dropped by the server's chat cooldown. After `minecraft.maxConnectAttempts` failed joins (default 3), the bot stops retrying and mutes that server until it is manually reconnected.

The AI's context includes the server the player is talking on, its address, the bot's position, gamemode, op level, command-core status, the other servers the bot is connected to, and recent chat. It is told to answer from that context rather than inventing server names.

The AI can call tools directly: `remember`, `write_report`, `web_search`, `web_fetch`, `run_minecraft_command` (when allowed), and `run_shell_command` (when `sandbox.shellEnabled` is true). The AI chooses these itself; players cannot invoke them directly. Enable or disable web tools with `sandbox.searchEnabled` and `sandbox.fetchEnabled`. Search tries Bing, DuckDuckGo Lite, and Wikipedia in order and returns the first backend that produces results.

## Persistent memory

Conversation history and notes are stored in `memory.file` (`./data/memory.json` by default) per server and per player. Saves are atomic, debounced, and a corrupt file is backed up instead of crashing the bot. Memory survives restarts.

## Exploit reports

The `write_report` AI tool writes Markdown files to `reports.directory`. Reports include severity, server, reporter, summary, details, reproduction steps, impact, suggested fix, and current context. Writes are rate-limited per player.

## Web dashboard

The dashboard starts with the bot (disable with `web.enabled: false`) and shows:

- Every configured/discovered server and its connection state
- Position, gamemode, op level, core state, and loaded chunks
- A top-down block map built from received chunks
- A live activity feed of chat, commands, logs, and errors
- Buttons to reconnect or disconnect a server
- Inputs to send chat messages and Minecraft commands as the bot

Default address: `http://127.0.0.1:3000`. When `web.host` is not a loopback address and no `web.token` is set, a random token is generated and printed at startup. Open the printed `/?token=...` URL, or set a fixed token:

```json
"web": { "enabled": true, "host": "0.0.0.0", "port": 3000, "token": "change-me" }
```

Anyone with the token can chat, run commands, and disconnect the bot, so treat it as an admin credential.

## Local AI test CLI

Test the model, memory, tools, and reports without joining a server:

```sh
npm run chat -- "hello, what can you do?"
npm run chat -- --player Alex --server chipboom "what do you remember about me?"
npm run chat -- --notes
npm run chat -- --reset --player Alex
npm run chat
```

With no message it starts an interactive session. Interactive commands: `/reset`, `/notes`, `/server <id>`, `/player <name>`, `/help`, `/exit`. Command execution is always disabled in the CLI; `remember`, `write_report`, `web_search`, and `web_fetch` still work.

## Checks and smoke tests

```sh
npm run check   # syntax-check every source and script file
npm run smoke   # discovery, memory, reports, core, self-care, view, and web tests
```

The smoke tests use temporary directories and a local loopback web server; they do not need an API key or a Minecraft server.

## Sandbox boundaries

The AI shell tool is enabled with `sandbox.shellEnabled`. It runs commands without a shell, so pipes, redirects, chaining, backticks, and newlines are rejected before anything executes, and every command is passed as a separate argument. Nearly all commands are allowed, including package managers such as `pkg`, `apt`, `npm`, `pnpm`, `pip`, `gem`, and `cargo`, so the bot can install packages when asked.

Safety comes from `sandbox.commandBlocklist` plus a built-in blocklist. Dangerous names such as `rm`, `dd`, `mkfs`, `shutdown`, `reboot`, `sudo`, `su`, `chown`, `mount`, `kill`, `iptables`, `pm`, `adb`, and language shells such as `sh` and `bash` are rejected. Package-manager removals (`uninstall`, `remove`, `purge`, and similar) are also rejected so the bot does not tear down its own environment. The shell receives a reduced environment that excludes API keys and other secrets, and long installs get `sandbox.shellTimeoutMs` (default 180000 ms) before they are killed.

This is a safety blocklist, not a security boundary. Only the AI calls the shell tool; players cannot reach it through chat. Keep the bot's OS account unprivileged.

Fetch is HTTPS-only, rejects IP-literal and private destinations, pins each request to the DNS address it validated, checks each redirect again, and limits response size. IPv6 destinations are intentionally not supported by this fetch sandbox.

Operator, creative, and unmute requests only work if the server grants them. The bot cannot bypass a server's permissions or moderation. The command-block core is a convenience mechanism for servers that allow free-op; do not use it to abuse servers you do not control or have permission to use.

## Data layout

```
data/memory.json   persistent chat history and notes
reports/*.md       exploit/bug reports
web/index.html     dashboard page
src/               bot source
scripts/chat.js    local AI test CLI
```
