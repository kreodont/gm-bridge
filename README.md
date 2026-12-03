# gm-bridge — a warm game-master assistant for Foundry VTT

Instead of a cold `claude -p` per request, gm-bridge keeps **one warm session** that
pays no warm-up cost, can run fast mode, and remembers the game. Long-term memory
(RAG) survives session restarts: NPCs remember past conversations and events across
sessions. You drive it from Foundry chat; answers are whispered to the GM.

Two LLM backends, switchable per request from the UI:

- **Claude** — a warm Claude Code session hosts the bridge over the channel mechanism.
- **ChatGPT (codex)** — the bridge keeps one warm `codex app-server` process and runs
  every request as a turn on one thread (about 1.5–2 s per NPC line after the first).

## How it works

```
Foundry chat  (dialog macro)
      │ fetch
      ▼
HTTP :8799  POST /assist {prompt, npc?, scene?, sceneNotes?, engine?, directives?, stream?, image?}
      │
   gm-bridge
      │  1. matchDossier(npc)  — NPC biographies from Foundry (REST relay)
      │  2. recall(prompt)     — RAG memory (local embeddings + sqlite)
      │  3a. engine=claude  → push notifications/claude/channel {content, meta.req_id}
      │  3b. engine=codex   → call codex (warm thread) / `codex exec` for /do
      ▼
LLM answers in NPC voice → reply(req_id, text)
      ▼
bridge matches req_id → HTTP response → whisper to the GM in Foundry
      (stream:true → Server-Sent Events: meta, delta per token chunk, done / error)
      └─ async: remember(exchange) → memory
```

The channel mechanism uses Claude Code's `--dangerously-load-development-channels`.

## Requirements

- Node.js 22+ (uses the built-in `node:sqlite`).
- [Claude Code](https://claude.com/claude-code) on PATH (for the `claude` backend).
- `codex` CLI on PATH (only for the `codex` backend).
- A running Foundry VTT world with a REST relay that exposes `POST /execute-js`
  (used to read NPC dossiers and to perform `/do` actions).

## Install

```bash
npm install
cp .env.example .env                       # fill in FOUNDRY_RELAY_* (see below)
cp system-prompt.example.txt system-prompt.txt   # write your world/setting here
```

Set the relay credentials either as environment variables (`FOUNDRY_RELAY_URL`,
`FOUNDRY_RELAY_API_KEY`, `FOUNDRY_RELAY_CLIENT_ID`) or in a file pointed to by
`GM_RELAY_ENV` (default `./foundry-relay.env`) with the same keys.

### Run (claude backend)

The launcher hosts the warm session; run it inside a tmux session so it stays up:

```bash
tmux new -s gmasst
./start-gm-session.sh
```

On the **first start** Claude Code shows an interactive confirmation for
`--dangerously-load-development-channels` ("I am using this for local development").
Press Enter once, or the MCP bridge won't initialize and :8799 won't come up.
The bridge tools are pre-approved via `--allowedTools`, so individual replies don't
prompt. Enable fast mode any time with `/fast` inside the session.

To run the **codex backend** standalone instead (no warm claude session):

```bash
GM_BACKEND=codex-mcp npm start
```

The isolated `CODEX_HOME` the codex backend needs (`codex-home/` by default, override
with `GM_CODEX_HOME`) is set up automatically on first start: the bridge generates
`config.toml` (only the foundry MCP server — global servers from `~/.codex/config.toml`
would hang codex on init) and copies `auth.json` from your global `~/.codex/`. Both
files are yours after that: edit freely, they are never overwritten; delete
`config.toml` to regenerate it with fresh paths. `config.example.toml` stays as an
annotated reference. The one prerequisite: log in to codex once (`codex login`) so
`~/.codex/auth.json` exists, and have `node` on PATH.

### Run on Windows

Only the codex backend works natively on Windows (the claude backend needs a warm
tmux session). Double-click `start-gm-bridge.bat` — it starts the bridge on
`localhost:8799`; keep the window open while playing. If the bridge dies, the window
stays open with the error message.

If the folder is a git clone (and git is installed), the launcher also self-updates
on every start: `git pull` plus a dependency sync, so restarting the bat is all it
takes to get the latest version. A ZIP install skips this silently; local edits to
tracked files also skip the update (with a warning) rather than risk a half-merge.

To start it automatically on login, put a shortcut to the bat file into the Startup
folder: press `Win+R`, type `shell:startup`, Enter — and copy a shortcut to
`start-gm-bridge.bat` there. (Right-click the bat → Create shortcut → move the
shortcut into the opened folder.) On next login the bridge comes up by itself in a
console window.

Logs live in `%USERPROFILE%\.claude\gm-bridge.log`; view the tail with:

```powershell
Get-Content "$env:USERPROFILE\.claude\gm-bridge.log" -Tail 30
```

### Install the Foundry macro

Create a Script macro in your world with the contents of `foundry-gm-macro.js` and
run it once while logged in as the GM. It opens a dialog where you pick the model,
optionally set live directives, and type the request. The answer is whispered to you.

Type the NPC name right in the request — `Gunther: hello, travelers` — and the bridge
pulls that actor's biography as the dossier.

## Configuration

All configuration is via environment variables (see `.env.example`). Highlights:

| Var | Default | Purpose |
|-----|---------|---------|
| `FOUNDRY_RELAY_URL` / `_API_KEY` / `_CLIENT_ID` | — | Foundry REST relay credentials |
| `GM_RELAY_ENV` | `./foundry-relay.env` | env-file fallback for the relay keys |
| `GM_SERVER_NAME` | `gm-bridge` | MCP/channel name; prefix of lock/log files |
| `GM_BACKEND` | `claude-channel` | `claude-channel` or `codex-mcp` |
| `GM_CAMPAIGN` | `a tabletop RPG campaign (D&D 5e)` | descriptor for the codex action agent |
| `GM_SYSTEM_PROMPT` | `./system-prompt.txt` | system prompt file |
| `GM_MEMORY_DB` | `./data/gm-memory.db` | RAG memory database |
| `GM_PORT` | `8799` | HTTP port |
| `GM_CODEX_TIMEOUT_MS` | `300000` | hard cap on a single codex call (MCP and `codex exec`) |
| `GM_RECALL_HEADER` | English | header of the injected MEMORIES block |

The **live directives** field in the macro is an overlay with the highest priority:
it overrides the system prompt's tone/format rules on the fly, for both backends,
with no restart.

## Memory

- Every exchange is auto-saved (`kind=exchange`).
- The session records canon via the `remember_event` tool ("Marwen betrayed the party").
- `recall` ranks by semantic similarity (top-4, relative threshold) and boosts the
  NPC's own memories.
- Reset campaign memory: delete the file at `GM_MEMORY_DB`.

Embeddings run locally and offline via `@xenova/transformers`
(`Xenova/multilingual-e5-small`); the model is downloaded and cached on first run.

## Operations

- Bridge log: `~/.claude/<GM_SERVER_NAME>.log` (start, requests, shutdown reason).
- Single-instance lock: `~/.claude/<GM_SERVER_NAME>.pid` (a new instance takes the port).
- Health: `curl localhost:8799/` → `{ok, dossiers, engines, defaultEngine}`.
- The channel banner `server:<name> · no MCP server configured with that name` is
  cosmetic: the bridge only uses the channel message-injection protocol, not a full
  channel package. It does not affect operation.

## Live Transcript bridge (speech-to-text)

A separate, small service for the [Live Transcript](https://github.com/kreodont/live-transcript)
Foundry module: it receives the GM's microphone audio from the browser and returns
caption lines, using OpenAI's speech-to-text models (`gpt-live-transcribe` for streaming,
`gpt-transcribe` for segments). It does not need the GM assistant above and can run on
its own.

```bash
# .env: OPENAI_API_KEY=sk-...   (see .env.example for the LT_* options)
npm run transcribe              # listens on http://127.0.0.1:8798
```

In Foundry (module settings of Live Transcript): `Service URL` = `http://127.0.0.1:8798`
and one of the two engines below. The module's `Phrase hints` (campaign names and
terms, comma-separated) are passed to the model as prompt and keywords, and the
selected `Language` as a language hint.

- `Engine` = `Local Service (streaming)` — recommended. The microphone is streamed
  continuously; the bridge relays it to an OpenAI Realtime transcription session
  (`gpt-live-transcribe`), words appear while you speak and a final line is produced at
  each pause. The model does not detect phrase ends itself, so the bridge commits the
  audio on pauses it measures in the stream (`LT_VAD_*` in `.env.example`). The streaming
  model often gets the first words of a phrase wrong, so by default each committed phrase
  is re-transcribed with `gpt-transcribe` and the line is replaced a second or two later
  (`LT_REFINE`); a standing context sentence is also sent with every session
  (`LT_CONTEXT`).
- `Engine` = `Local Service`, `Service engine` = `openai` — segment mode. Each audio
  segment (3 s by default, see the module's `Segment length`) is sent to
  `POST /v1/audio/transcriptions` (`gpt-transcribe`) as soon as it is recorded; results
  are delivered in recording order. Captions lag by a
  few seconds and words can be cut at segment boundaries.

Log: `~/.claude/live-transcript-bridge.log`. Health: `curl localhost:8798/health`.

## License

MIT.

## Map image input

`POST /assist` accepts an optional `image`: a JPEG or PNG base64 data URL (at most 2 MiB). The codex chat backend sends it as image input on the warm thread, including streamed requests. Claude channel and `/do` requests reject images explicitly. The health response advertises `capabilities.imageInput: true`; clients should check this before sending images to avoid silent text-only fallback on older bridges. Request bodies are limited to 3 MiB. Image bytes are not written to the bridge memory database; Codex may retain them in its thread history.


### Codex CLI startup compatibility

The Codex backend uses a persistent `codex app-server` process. Older bridge
versions used `codex mcp-server`, which is unavailable in Codex CLI 0.173.0.
If startup reports `stdin is not a terminal` followed by MCP `Connection closed`,
update the bridge and restart it. The backend setting remains `codex-mcp` for
compatibility with existing launchers.

On Windows, the bridge resolves the npm CLI entry point behind `codex.cmd`
and runs it with Node, without requiring an interactive terminal.
