<div align="center">
  <img src="public/logo.png" width="96" height="96" alt="Kai" />

  <p>Minimal, private AI-native terminal</p>

  <p>
    <a href="https://github.com/Omodaka9375/kai/releases/latest"><img src="https://img.shields.io/github/v/release/Omodaka9375/kai?style=flat-square&label=download" alt="download" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="license" /></a>
    <a href="#build-from-source"><img src="https://img.shields.io/badge/platform-Windows%20·%20macOS%20·%20Linux-333?style=flat-square" alt="platform" /></a>
  </p>
</div>

---

Kai is a fast, cross-platform terminal built on **Tauri 2 + Rust** and **React 19**. Terminal, code editor, file explorer, web preview, and AI agent — in one app, lightweight, zero telemetry.

<p align="center">
  <picture>
    <source srcset="docs/terminal.webp" type="image/webp" />
    <img src="docs/terminal.png" width="48%" alt="Kai terminal" />
  </picture>
  <picture>
    <source srcset="docs/ai-workflow.webp" type="image/webp" />
    <img src="docs/ai-workflow.png" width="48%" alt="Kai AI agent editing code" />
  </picture>
</p>

## Contents

- [Features](#features) · [Agent Personas](#agent-personas) · [Install](#install) · [Quick Start](#quick-start) · [Keyboard Shortcuts](#keyboard-shortcuts) · [Configuration Guides](#configuration-guides) · [Build from Source](#build-from-source) · [Tech Stack](#tech-stack)

> New: [Personal Assistant over Telegram](#5-personal-assistant-on-telegram) — chat with KAI from your phone.

## Features

### Terminal

- xterm.js + WebGL rendering, multi-tab with split panes
- Shell integration for bash, zsh, PowerShell, and cmd
- Inline search, smart error detection, autocomplete
- Escape-key streaming interrupt, and a toroidal Conway's Game of Life thinking spinner

### Editor

- CodeMirror 6 with 74 languages and find & replace
- Side-by-side AI edit diffs with per-hunk approve/reject
- 9 editor themes, Vim mode (`:w` / `:q` Ex commands, visual/insert/normal)
- Image & PDF preview, plus **Open in Live Preview** — right-click an HTML file to serve and preview it in-app

### Multi-Project

- **Run several projects side by side** in the same window — each with its own terminal tabs, file tree, sessions, and chats, all kept alive in the background
- A permanent project rail on the left: status dots (including "needs input" pulses from your agents), one-click switch, and add/close — **New Project** creates the folder and opens it in one action
- Per-project sessions, model preferences, and sandbox settings — nothing bleeds across projects
- A second launch of KAI forwards its project dirs to the running window instead of opening a dead one

### Agent Group Chats

- **Cross-project group chats** — put agents from different projects in one conversation and have them coordinate: review each other's work, split a task, or discuss a design
- One agent's reply lands in the shared transcript; the others see it on their next turn
- Entry from the status bar, with clear per-agent status and a single merged activity dot
- **Personas join too** — built-in and custom agents join with the core working tools (files, edits, shell, search, web), fenced to a per-group scratch workspace; app-level surfaces (settings, screen capture, reminders, MCP registration) stay off, and approvals surface as unified cards

### AI Agent

- **Bring your own key** — 11 keyed chat providers: OpenAI, Anthropic, Google, Groq, xAI, Cerebras, DeepSeek, Mistral, OpenRouter, and direct Z.ai (GLM), plus any OpenAI-compatible endpoint — or run on a **subscription CLI** (Claude Code, Codex, Antigravity CLI) with no API key
- **Local Reflex** — an optional on-device classifier (kai-reflex, a 1.7B LFM3 fine-tune, 1.1 GB one-time download from Settings → Local Reflexes) answers short desktop commands — theme switches, radio, reminders, voice, personas — locally with zero cloud tokens, even with no API key configured. Everything else goes to your configured provider as usual
- Paste screenshots straight into chat with `Ctrl+V`; attach PDF/DOCX via the + button (text extracted, works on every model)
- `/compact` — reset the context in place in the same chat when a session runs long; no new chat needed
- Automatic context recovery — long runs re-elide tool output mid-run and self-compact past the model's window, so the run continues instead of dying on a provider error
- **Durable memory** — folds overflowing history into a verifiable 22 KB integer capsule with a SHA-256 receipt chain, keeping long sessions fast and cheap. See [docs/memochain-advantages.md](docs/memochain-advantages.md) for the full breakdown
- **Long-term reminders** — `reminder_create` persists restart-safe reminders from minutes to months ("remind me to pay bills by Monday"), delivered as an OS notification, an in-session agent wake, and a Telegram ping
- Screen access — `look_at_screen` shows your displays to the agent (multi-monitor aware, every capture needs your approval)
- Universal file extraction — zip, audio, image, and video read locally as text
- Interactive todo toggling with auto-closing completion lists
- Per-model thinking control — a toggle on each reasoning model cycles effort off/low/medium/high
- Resizable model picker — drag its left edge to set the width (persisted); descriptions hide automatically at narrower widths
- **Click through from chat** — file paths in replies are live links: `docs/report.md` or `src/app.tsx:42` opens in the editor at that line; web links go to your browser
- **Ask, and it configures KAI itself** — the agent can read and change app settings on request: theme, color palette, editor and terminal options, and more, through the same approval flow as its other work
- Multi-step goals with automation, plan mode (queue edits for review as one diff), and sub-agents (explore / code-review / security / research)
- Conversation forking and merging — branch any message into a parallel thread, then merge it back or into another thread
- **Gmail + X (Twitter), read-only** — give the agent your Gmail app password and/or X developer token (Settings → General) and it can check your mail or scan X for what people are saying about a topic. Sending, posting, liking, and following are not implemented — it cannot do them. Credentials live in your OS keychain.
- Watch monitoring — the agent polls any shell command on an interval and reports back when it matches (`watch_create`), with optional Telegram pings when you're away

### Image & Video Generation

- Generate directly from chat, with inline rendering, lightbox, and download
- **Image:** OpenAI GPT Image 2.6 Flare · Google Nano Banana 3 (up to 8K, transparent PNG, layer decomposition, object segmentation, layered SVG, mask edits, upscaling) · xAI Grok Imagine Image 2.0
- **Video:** Google Gemini Omni Flash · xAI Grok Imagine Video 1.5 Lite (Kling, Seedance & others available via their official MCP servers)

### Git

- Stage, commit, push, and review diffs from the source-control panel
- Manage branches (list, switch, create, delete) without leaving the panel — new branches publish with one click (`push -u` sets up tracking)
- Open the GitHub/GitLab/Bitbucket pull-request page for the current branch, straight from the panel
- Resolve merge conflicts with conflict counts and per-file line locations, plus one-click "Ask KAI to resolve"
- Optional GPG commit signing (auto-sign or approval modes)

### Extensibility & Tooling

- **MCP** — connect external tool servers and install from the official registry, or hand the agent a setup URL: `mcp_add_server` registers it so it shows up live in the MCP Servers UI
- File explorer and built-in web preview (with one-tap Stop)
- REST API tester and 12 UI themes
- Voice — spoken input via OpenAI whisper-1 (or the no-key browser fallback) and spoken replies via local Piper (offline), OpenAI TTS, or AssemblyAI; the agent can switch voices itself with `voice_settings`
- PDF/DOCX reading, image OCR (tesseract), ZIP/JAR listing, and audio metadata
- Direct PDF export (`convert_to_pdf`) from Markdown/Word
- `KAI.md` project memory, context summarization, and auto-approve modes — plus persistent memory tools the agent can use mid-session
- Skills (agent-learnable, #handle in any project)
- Per-project **sandbox** (read-only or workspace-only) and a **detached-copy** workflow — work in an isolated copy, then merge or discard

### Personal Assistant

- **Telegram bridge** — chat with KAI from your phone via your own bot (Settings → External): text and voice notes, answered by the same models, tools, and MCP servers you use on the desktop
- Voice notes are transcribed and answered with spoken replies (your configured STT/TTS engines; ffmpeg bridges Telegram's audio format)
- **Owner-locked** — the first `/start` binds your Telegram account; every other account is silently ignored
- Multiple named chats from Telegram — `/new`, `/sessions`, `/use`, `/del`
- Send photos the model can see, or files it can work on (saved to a scratch folder)
- Generated images and videos are delivered straight to your chat
- `watch_create` with `notify_telegram` pings your phone when a long-running job finishes
- **Project monitoring** — `/tell` messages a project's agent from your phone; replies mirror back into the project, and approval requests arrive with inline approve/deny buttons
- **Fenced by design** — file and shell tools are limited to a scratch folder (`~/.kai/assistant`), never your projects or home directory; read-only tools are enabled by default, with write/execute/MCP access controlled in Settings → External
- Optional dedicated assistant model or OpenAI-compatible endpoint, independent of the desktop chat model; the desktop app must be running (tray is fine) for the bot to answer

### Tray & Notifications

- **Closes to the tray** — closing the window keeps KAI alive: running agents, watches, and the Telegram assistant keep working in the background; tray "Show KAI" reopens, "Quit KAI" is the only true exit
- **Launch at login, hidden** — turn it on in Settings → General and KAI starts quietly in the tray at sign-in, with agents and the assistant already reachable; a manual launch opens the window as usual
- OS notifications arrive only while the window is hidden — approval needed, a run completely finished, or a settled error; bursts from parallel projects coalesce into one toast

## Agent Personas

KAI ships highly specialized built-in agent personas for different kinds of work. Switch between them in the chat pane, customize their prompts, and reset to factory defaults at any time.

- **Coder** 💻 — general-purpose development: resolves, refactors, and runs tests
- **Architect** 📐 — tradeoffs, scalability, and multi-option blueprints
- **Code Reviewer** 🔍 — logic, edge cases, race conditions, and performance cliffs
- **Security** 🛡️ — threat modeling, input validation, and secure crypto defaults
- **Designer** 🎨 — UI/UX critique, density, typography, spacing, and modern motion
- **Researcher** 🛰️ — web search, page browsing, and structured citations
- **Assistant** ✍️ — brainstorming, copyediting, summaries, and text tasks

## Install

Grab the latest installer from [**Releases**](https://github.com/Omodaka9375/kai/releases/latest) — available for Windows (.exe), macOS (.dmg), and Linux (.deb / .rpm / .AppImage).

Auto-update is built in.

## Quick Start

1. Open **Settings → Models**
2. Add an API key for any provider — or point to a local model
3. Press `Ctrl+I` to open the AI agent

Keys never leave your machine: macOS Keychain or Windows Credential Manager, and a user-only (`0600`) file on Linux. No account required.

## Keyboard Shortcuts

Shortcuts use **⌘** on macOS and **Ctrl** on Windows/Linux.

| Action | Shortcut |
| --- | --- |
| Toggle AI agent | `⌘ I` |
| Ask AI about selection | `⌘ L` |
| Toggle voice input | `⌘ M` |
| New tab · private terminal | `⌘ T` · `⌘ R` |
| New editor · preview tab | `⌘ E` · `⌘ P` |
| Close tab / pane | `⌘ W` |
| Split pane right · down | `⌘ D` · `⌘ ⇧ D` |
| Next · previous pane | `⌘ ]` · `⌘ [` |
| Search files | `⌘ ⇧ F` |
| Find · find & replace | `⌘ F` · `⌘ H` |
| Toggle file explorer | `⌘ B` |
| Toggle source panel | `⌘ G` |
| Show shortcuts · settings | `⌘ K` · `⌘ ,` |
| Zoom in · out · reset | `⌘ =` · `⌘ -` · `⌘ 0` |

## Configuration Guides

### 1. Offline Setup with LM Studio

KAI has full support for local, offline-only development. To use a local GGUF model:

1. Open **LM Studio** and go to the **Developer** tab.
2. Start the local HTTP server and note the base URL (usually `http://localhost:1234/v1`).
3. In KAI, open **Settings → Models** and enter the base URL and active **Model ID** (e.g. `qwen3.3-coder-instruct`). Click **Save**.
4. Select **LM Studio (Local)** in chat for fully private intelligence.

### 2. One-Click MCP installations

Extend your AI agent's capabilities with custom tools via the Model Context Protocol:

1. Open the left sidebar and switch to the **Extensions** (puzzle icon) tab.
2. Browse or search for official MCP servers (e.g. `Filesystem`, `PostgreSQL`, or `GitHub`).
3. Click **Install** — KAI downloads and connects the server in the background, making its tools immediately available to the active agent.

### 3. Project Memory with KAI.md

Define custom guidelines, development standards, architectural context, and preferred workflows on a per-project basis. Create a file named `KAI.md` at the project root and KAI automatically injects its contents (up to 32KB) into the agent's instruction prompt on every message.

- **Filename** — use uppercase `KAI.md` everywhere; the exact case is required on case-sensitive filesystems such as Linux.
- **Create or refresh with `/init`** — the agent writes/updates the map through the normal write-approval flow. Outside `/init`, project memory is read-only.
- **What to include** — tech stack, formatting guidelines, database schemas, directory mappings, or preferred test commands.

### 4. Anthropic models on a Claude subscription (in the terminal)

KAI's built-in AI agent is BYOK — Anthropic models selected in **Settings → Models** use your Anthropic **API key** and bill at standard API rates. If you have a **Claude Pro/Max subscription** and want to use it instead, run Anthropic's official **Claude Code** CLI in a KAI terminal pane. KAI is a full terminal, so the CLI behaves exactly as it would anywhere else and authenticates against your subscription.

1. Install Claude Code — `npm install -g @anthropic-ai/claude-code` (or the native installer) — then verify with `claude --version`.
2. `cd` into your project, run `claude`, and log in with your **Claude account (Pro/Max)** — not an API key. Switch later with `/login`, and confirm with `/status`.
3. Make sure `ANTHROPIC_API_KEY` is **not** set in the shell — if it is, Claude Code may bill the API instead of your subscription. Check with `echo $ANTHROPIC_API_KEY`.
4. Give Claude Code its own terminal tab. KAI keeps background PTYs alive across tab switches, so the session keeps running while you work in the editor.

> **Why the terminal**: per Anthropic's terms, Claude subscription auth is only for its official clients (Claude Code, claude.ai). Running the official CLI in a terminal is the supported way to use your subscription; KAI's own AI agent remains API-key based and unaffected.

### 5. Personal Assistant on Telegram

KAI can run a personal-assistant bot on your Telegram account — the same agent, tools, and MCP servers, reachable from your phone.

1. In Telegram, message **@BotFather** → `/newbot` → follow the prompts and copy the token.
2. In KAI, open **Settings → External**, paste the token, press **Test** (it shows your bot's `@username`), then toggle **Telegram** on.
3. From Telegram, send `/start` to your bot. The **first account** to do so is bound as its owner — the bot ignores everyone else, permanently.
4. Chat by text or voice notes. `/new [name]` starts a fresh conversation, `/sessions` lists them, `/use <id>` switches, `/del <id>` deletes. `/help` lists all commands.

Notes:

- **Safety**: file and shell tools are fenced to a scratch folder (`~/.kai/assistant`) — your projects and home directory are off-limits. Read-only tools are enabled by default; write/execute tools and individual MCP servers require explicit grants in Settings → External.
- **Voice**: voice notes are transcribed with your configured STT engine and answered with TTS (Settings → Voice). [ffmpeg](https://ffmpeg.org) must be on PATH for Telegram's audio format.
- **Media**: send photos and the model sees them; ask it to generate images or videos and they arrive in the chat.
- **Watches**: `watch_create` with `notify_telegram: true` pings your phone when the watch fires.
- The desktop app must be running (tray is fine) for the bot to answer.

### 6. Drive KAI from outside (control socket)

KAI exposes a loopback-only control socket (127.0.0.1) — one JSON line per request, token-authed. It rides the same pipeline as the in-app `kai_control` agent tool.

1. Find the port and token in the app-local data directory — `kai-control-port` and `kai-control-token` (`%LOCALAPPDATA%\app.kai.terminal` on Windows, `~/.local/share/app.kai.terminal` on Linux, `~/Library/Application Support/app.kai.terminal` on macOS).
2. Send `{"action":"catalog","args":{},"token":"<token>"}` first — it returns the live action lists for this build.
3. Or use the reference client: `python docs/control-client.py catalog`.

Full wire protocol, action list, and recipes: [docs/control-socket.md](docs/control-socket.md).

### 7. Local Reflexes (on-device commands)

An optional small local model that classifies short desktop commands before any provider call. It runs on CPU through llama.cpp, needs about 1.1 GB of disk once, and needs no API key.

1. Open **Settings → Local Reflexes** and click **Install kai-reflex** — downloads the llama.cpp engine and the model (SHA-256 verified) into the app data folder.
2. Send a short command in chat: `switch to dark mode`, `play groove salad`, `remind me to stretch in 15 minutes`, `what time is it`, `turn on vim mode`, `new chat`.
3. A confident match runs locally and the reply ends with `*(local)*`. Anything longer, code-shaped, or low-confidence goes to your configured model as usual.
4. The toggle turns the fast path off (`off` sends every prompt to your configured model), and **Remove** deletes the downloaded files.

What it can do locally: appearance settings (palette, light/dark, editor theme, vim, wrap, hidden files, WebGL, font size, scrollback, zoom), SomaFM radio, voice settings, reminders (timer, scheduled, list, cancel), persona switch, localhost preview, time/date, stop the current run, new session, and listing skills / personas / sessions. Every call is checked against an allowlist and a prompt-grounding filter before it runs.

## Build from Source

```bash
# Prerequisites: Rust (stable), Node 20+, pnpm, Tauri v2 deps
pnpm install
pnpm tauri dev          # development
pnpm tauri build        # production
```

## Tech Stack

Tauri 2 · Rust · React 19 · TypeScript · xterm.js · CodeMirror 6 · Vercel AI SDK · Tailwind v4 · shadcn/ui

## Contributing

Issues and PRs welcome.

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
