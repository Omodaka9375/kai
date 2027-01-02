# Changelog

All notable changes to the KAI terminal emulator project are documented in this file. KAI adheres to Semantic Versioning.

---

## [4.7.1]

- Settings: UI and text cleanup.
- Menu: simplified.
- Fix: radio, approvals and model pickers.
- Removed an unused feature.

---

## [4.7.0]

- macOS local voice: local STT and TTS now work on Apple - whisper.cpp runs in-process with Metal (model-only download) and Piper neural TTS runs in-process through ONNX Runtime. Installs are atomic, the voice config file is verified, transcription has a hard timeout, and the Settings copy is platform-aware. Local TTS is Apple Silicon only (ONNX Runtime has no prebuilt for Intel macOS); the Intel build keeps local STT and shows a clear message instead of failing to build.
- Issue tracking: T3-style provider adapters (GitHub, GitLab, Forgejo, Linear, Azure DevOps, Jira, GitCafe, TanStack) with per-host keychain credentials, SSRF-guarded requests, real pagination cursors, issue agent tools and an IssuePanel in source control.
- Pull requests: multi-host in-app PR create, review, comment and merge (GitHub/GitLab/Forgejo/Azure/GitCafe/TanStack), with a head-moved merge guard.
- Providers: the ACP bridge is now generalized and five keyless subscription CLIs join Claude Code, Codex and Antigravity - OpenCode, Copilot, Kiro, Pi and Muse - each with its own conversation-id resume.
- AI: mid-run steering (a message sent while a tool runs steers the live run instead of killing it) and provider-dependent mid-thread model switching; duplicate-tool-id and reasoning-only-block 400s fixed; step cap is configurable.
- Automation: scheduled tasks (interval / daily prompt-on-timer) and a local webhook receiver that routes deliveries into a bound session.
- Remote: SSH host discovery from `~/.ssh/config`, BatchMode connectivity probe, approval-gated remote exec and Tailscale peer discovery.
- Custom themes: user-authored palettes with sanitized custom CSS, VS Code theme import/export, and a UI localization seam (en/de/fr/ja/zh) wired into the visible chrome.
- Editor: T3-style document and media previews.
- CLI: a `kai` CLI over the local control socket plus a new `app.version` action.
- Skills: `install_skill` approval-gated agent tool, standard YAML frontmatter, and quick install from a URL.
- Fix: Online Radio stuck on "connecting" forever - the Rust stream proxy panicked on request heads larger than 1 KB; upstream failures now return a real 502 instead of a silent close.
- Fix: macOS microphone permission - the app now carries the `com.apple.security.device.audio-input` entitlement so the hardened runtime allows the TCC prompt instead of rejecting capture silently.
- Fix: boot no longer stalls behind serial CLI install probes (single-flight probes, probe on picker open, awaited one-shot shells).
- Fix: session archive/freeze - streaming replies are no longer archived every 300 ms, legacy media blobs are stripped during the store migration, and a fresher sent entry cancels a stale held tail.
- Fix: no console window flash on Windows for ssh and tailscale spawns.
- Fix: code review follow-ups across automation, providers, i18n, theme, remote, issues and voice.

---

## [4.6.8]

- Fix: the CLI providers (Claude Code, Codex, Antigravity) were wrongly flagged as text-only. All their model rows are now tagged vision-capable, so attaching an image no longer shows the false "will receive extracted text" warning — the CLIs send the picture natively.

---

## [4.6.7]

- Feature: multiple local/LAN OpenAI-compatible endpoints. Settings → Models → "More endpoints" gains a "+ Endpoint" button; each entry (name, base URL, model id) becomes its own model row in the picker, so LM Studio and a LAN vLLM server can run side by side. Vision/thinking/context preferences and the single API key are shared across all endpoints; the legacy "Custom endpoint" slot keeps working unchanged.
- Fix: the Workspaces model picker now stamps the card to the correct session and caps the rendered rows.
- Fix: reasoning-only assistant messages are dropped before the provider request, preventing 400 content/tool_calls errors.
- Fix: stray fence-marker notes now use shorter, neutral wording to avoid triggering hallucinations.

---

## [4.2.6]

- Fix: the app no longer freezes when several workspaces run at once. Session messages moved out of the shared store file into one file per session (`session-messages/<id>.json`), so a streaming reply writes only that session's bytes instead of re-serializing a 20-53 MB store every ~300 ms. The shared store keeps only the session list + active id (a few KB); old in-store message blobs are migrated out at boot (measured: 53 MB store -> 7.7 KB).
- Fix: `rename ... os error 2` popups while a reply streams. Two overlapping flushes of the same session shared one temp file name; each write now gets a unique temp name and a per-session lock, and a failed rename can no longer delete the good file. A failed persist is logged instead of surfacing as an unhandled rejection.
- Fix: dictation could hang. Local transcription now has a hard 110 s timeout (the child is killed and the temp WAV removed on every path), and a local recording is capped at 5 minutes.
- Fix: an MCP server defined with a bare command (`uvx browserr-mcp`, `npx ...`) failed to start on macOS/Linux with `spawn failed: No such file or directory` when KAI was launched from Dock or a desktop launcher - those inherit a minimal PATH. The command is now resolved through the same install-dir search the subscription CLIs use (Homebrew, `/usr/local/bin`, `~/.local/bin`, Volta, mise) and the child gets that augmented PATH.

---

## [4.2.5]

- Local Reflex: the on-device classifier is now `kai-reflex` - our LoRA fine-tune of LiquidAI's LFM3-1.7B trained on the exact 28-tool runtime schema (one-shot JSON, no reasoning block, verbatim argument grounding). Held-out eval: 85% exact-match vs 28.3% for the previous stock Minico M2 (0 parse errors vs 3). Weights ship from KAI's own GitHub release (`kai-reflex-Q4_K_M.gguf`, 1.1 GB, SHA-pinned); the Mincofficial HF origin is dropped from the allowlist and the old GGUF is cleaned up on version migration. Training pipeline: `scripts/reflex-finetune/` (data conversion, conservative real-transcript mining, LoRA train, GGUF eval).
- Local Reflex settings panel: renamed to "Local Reflexes" and redesigned - live status card with download progress, a 3-step "How it works" walkthrough, a full catalogue of the 28 actions it can run (grouped, with example prompts), and an explicit "What it never does" list (no files, no shells, no guessing).
- Fix: subscription-CLI models (Claude Code, Codex, Antigravity) no longer appear selectable in the model picker when their CLI is not installed. Both pickers now probe `<program> --version` once per provider and gate CLI models until the binary answers.
- Fix: GLM/Z.ai tool calls in the bare-tag format (`<function=name>` with `<arg_key>` / `<arg_value>` pairs) are now parsed instead of leaking into the transcript as raw text, including the shape where the opening `<` is dropped.
- Fix: local classifier speed - reasoning is disabled at the engine level (`--reasoning-budget 0`), CLI ordering and manifest publishing were hardened, and subscription CLI description lines in Settings were shortened.

---

## [4.2.4]

- Subscription CLI providers: `antigravity-cli` (Antigravity CLI, `agy`) joins Claude Code and Codex as a third keyless chat provider - the user's Google subscription backs the run over the official CLI's Agent Client Protocol (stdio JSON-RPC). Eight Helium/Hydrogen model variants (including xhigh thought levels), permission requests ride KAI's normal approval cards, conversation id persists for `session/load` resume after restart, `GOOGLE_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed from the child so the subscription login always bills, and the Settings status card probes `agy --version`.
- CLI tool activity rows: Claude, Codex and Antigravity turns now show completed tool calls as done activity rows (tool name, input, output, error state) instead of only text and approval cards.
- Fix: DeepSeek's first-party DSML tool-call format (`<|DSML| calls>` / `invoke` / `parameter` - bar prefix, a space between prefix and tag, `calls` instead of `tool_calls`) is now parsed. Before, that markup streamed into the transcript as raw text after a while and the run wedged mid-stream, which also left an in-flight approval card unresponsive until the auto/ask toggle was flipped.
- Fix: the PowerShell quoting guard now also catches a multi-line double-quoted argument whose `\"` closes the string early (e.g. `python -c "..."` with an embedded regex) instead of letting PowerShell fail with a parse error.
- Fix: stray `</thought>` / `</reasoning>` closing tags (DeepSeek-style models emit them without an opening tag) no longer leak into the chat transcript as visible text.

---

## [4.2.3]

- Performance: app boot no longer pays a serial IPC waterfall - the five independent boot calls (preferences, project layouts, home dir, open-projects store, icon overrides) run concurrently behind one guarded race.
- Performance: Format Document loads all needed prettier plugins in parallel instead of one-by-one, and file-tree listings run off the IPC runtime (`spawn_blocking`) so one slow directory cannot stall every command.
- Performance: the reflex disabled-check on the send path no longer reads localStorage synchronously (cached; the Settings toggle refreshes it).
- UI: the agent "thinking" indicator is CSS typing dots (the Game-of-Life spinner is retired), and it keeps pulsing under `prefers-reduced-motion` instead of freezing.
- AI: a message sent while a tool/command is still running is QUEUED for the finished run, not injected as a steering instruction.
- Shell: two PowerShell quoting traps are refused with a clear error instead of silently mangling the command - backslash-escaped quotes inside double-quoted args, and bash-style `\$` escapes.

---

## [4.2.2]

- Telegram assistant: the KAI control plane (`kai_control`) is now grantable to the personal assistant (Settings > Assistant, Execute tier, off by default) - list projects / sessions / tabs, read a session transcript, check chat status, prompt or stop a BOUND project's agent, list and answer its approval cards, all from Telegram. No approval cards exist on the headless path, so a gate stands in for them: read actions are an explicit allowlist, `chat.send` / `chat.stop` / `approval.respond` work only for projects the owner bound via "Send to Assistant" (matched by project id, so the same path in a different WSL distro never matches), and desktop reconfiguration (project/session/tab/settings mutations, group actions) is refused. Refusals are audited.
- Control plane: new read action `usage.summary` - API spend / requests / tokens from the usage ledger with an optional `sinceDays` window (same aggregation as the Cost Tracker; subscription-CLI rows count tokens, never dollars; reports `truncated` when the ledger read cap cuts the window short).
- Approvals from Telegram: approvals raised in a session the desktop switched to after binding are now listed and answerable (`/approvals` and the control gate resolve the same bound-session set).

## [4.2.1]

- Fix: subscription CLI providers (Claude Code / Codex) now resolve on macOS and Linux when KAI is launched from the desktop. The Settings status card probed through a login shell, which finds `claude` in Homebrew or `~/.local/bin`, but the chat spawn searched only the minimal PATH a GUI launch inherits - so the card showed "Installed" and the turn failed with "not installed or not on PATH". The spawn now also searches `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and the npm-global / Volta / mise shim dirs, and passes the augmented PATH to the child.

## [4.2.0]

- Subscription CLI providers (Option A, docs/subscription-oauth.md section 8): `claude-cli` (Claude Code) and `codex-cli` (Codex) as first-class keyless chat providers - the user's Claude Pro/Max or ChatGPT subscription backs the run through the official CLI, never an API key (Rust bridge scrubs provider API-key env vars so the subscription always bills).
- Rust process bridge `cli_agent.rs`: long-lived CLI child over stdio with Tauri channel streaming, Windows cmd.exe shim handling + Job Object tree kill, 32 MB line cap.
- Protocol adapters: Claude Code stream-json (`can_use_tool` -> KAI cards -> `control_response` with mandatory `updatedInput`/`message`) and Codex app-server JSON-RPC 2.0 (thread/start pins `approvalPolicy: "untrusted"` + `approvalsReviewer: "user"`; command/fileChange/permissions approvals -> decision).
- Approvals ride KAI's NORMAL card flow: cards render through the SDK's own `tool-approval-request` machinery, clicks route through `respondToApproval` before any SDK responder, the monotonic deny latch applies, Stop/process-exit cancels pending cards for the session.
- Six registry models (claude-opus/sonnet/haiku-cli, codex-cli-astra/sol/luna); `buildLanguageModel` throws for CLI ids (same contract as assemblyai/brave); SDK continuation after a card response is a no-op while the CLI turn runs.
- Settings: "Subscription CLIs" block with per-provider status cards probing `<program> --version` (Installed / Not found), sign-in hints, download links.
- Cost tracker: CLI turns append ledger rows (tokens counted as real plan usage) but never touch spentUsd - per-model rows show "plan" instead of a dollar amount.
- CLI turns carry image attachments natively (Claude base64 image blocks, Codex app-server `image` data URLs); provider-safe media types only, exotic/stripped payloads dropped.
- Untrusted-project gate: a subscription-CLI turn in an untrusted project is refused with an explicit message instead of spawning (the CLI loads repo hooks/config before any KAI card can fire).
- Resume after restart: the CLI conversation id is persisted per KAI session - Claude `--resume`, Codex `thread/resume` - so a respawned process continues the thread.
- Stop path fixes: the abort listener is detached at settle (a later run no longer kills a shared driver), already-aborted signals honoured, dead drivers reaped before reuse; Codex `thread/started` reads the documented `params.thread.id` shape.
- CLI approval cards are human: CLI tool names (`Bash`, `Edit`, `Write`, `commandExecution`, `fileChange`, `permissions`) get friendly card titles (`Run command (CLI)`, `Edit file (CLI)`) and the command/path detail renders as a code block instead of a JSON dump; CLI commands get the same shell-analyzer warnings. Settings hides "Test model" for CLI providers, and the model picker chips read `Claude CLI` / `Codex CLI`.
- Settings: the "Subscription CLIs" block now sits directly under Cloud providers (above the Local / LAN endpoint), and the Codex status card reads "Codex (subscription)".
- Media: Google image model upgraded to Nano Banana 3 (`gemini-nano-banana-3`) with the official NB3 aspect ratios and quality tiers (auto -> 1K, high -> 2K, max -> 8K), plus the full NB3 feature set on `generate_image`: transparent backgrounds, hard mask-based edits (`maskPath`), layer decomposition (`decompose`), dense perception (`perception`), layering to SVG (`svg_layering`), direct upscaling (`task`), thinking levels, and multi-turn chaining (`previousInteractionId` + `store`).
- Media: new `generate_image_batch` tool - up to 16 prompts in one asynchronous Google Batch job (50% cheaper), created by `requests[]` and polled by `batchName`.
- MemoChain: capped fold ceiling at 125k tokens for local + no-discount cloud models, now tunable in Settings -> Models (`memoChainHotCeiling`, 20k-500k).
- Cost tracker: "Saved" / "Without MemoChain" now follow the range selector, and the savings breakdown names which model produced them.
- Performance: session search offloads scoring to a Web Worker, one shared visibility-aware 1s ticker replaces per-card intervals, animations are compositor-only (no box-shadow keyframes, narrow transition properties).
- Fix: session search no longer freezes the app - the Rust side greps session archives with a bounded byte budget and caches the append-dedup map instead of pulling every transcript across IPC.
- Fix: AI chat jitter while typing or streaming - instant scroll-to-bottom, composer height transitions suppressed during typing, layout-effect textarea autoresize.
- Security: sandbox L2 is now fail-closed for BOTH confined modes (read-only gets an OS profile too: Linux bwrap `--ro-bind / /`, macOS Seatbelt read-only + write subpath, WSL) and a missing runner refuses the command instead of running it unconfined; the untrusted-project read-only seed only applies when a runner exists.
- Security: Windows control-socket token file gets an owner-only protected DACL, and the Mermaid / DOCX preview HTML sinks are sanitized with DOMPurify.
- macOS: traffic lights re-centered in the header (config + settings window), header padding made rail-aware; Linux TrustStrip points at the package manager instead of a dead-end Sandbox panel.

## [4.1.0]

- Control Plane (P0): app-wide observe envelope for the agent - `kai_control` observes every project, session, tab, setting, chat and group through one validated + audited + correlated request/response round-trip.
- Control Plane (P1): mutating actions (project/session/tab open, close, activate, create, delete, rename; settings get/set) with the tool-level approval card showing the action + target.
- Control Plane (P2): agent-run drive - `chat.send` prompts ANY session's agent (its runs carry their own approval gates), `chat.stop`/`chat.status`, `approval.list`/`approval.respond` (delegated card answering), and group actions. Power actions (`chat.send`, `approval.respond`) never auto-approve under Allow-all - one predictor with the cross-session carve-out serves the desktop bridge, the card renderer and the persona path.
- Control Plane (P3): event subscriptions (store transitions fan out to subscribed channels, pruned on failed send + capped) and a token-authed localhost control socket exposing the same actions to external CLI clients (`docs/control-socket.md` + reference Python client). Socket hardening across three review passes: byte-budgeted pre-auth reads (no memory DoS), read timeouts (no idle-slot wedge), one-audit-per-connection on auth refusal (no audit rotation via flood), 0600-at-create token file (no umask window), session-target audit lines.
- Reviews: three independent full-review passes over the control plane and ledger - all MUSTs/SHOULDs fixed (socket memory DoS + wedged slots, tab seam bound to the outgoing project after a rail switch, ledger race on clear, archive prune deleting the NEWEST history, event-subscription leak, reminders/digest ignoring the mute toggle).
- Cross-project drive tools (`create_group`, `invite_agent`, `send_to_project`, `stop_participants`, `swarm_member_apply`, `swarm_member_discard`) never auto-approve under Allow-all - the same agent-power class as control-plane power actions.
- Settings: "Mute desktop notifications" toggle (General) - mutes OS toasts from the digest AND from reminder fires, honored live at fire time.
- Cost tracker: 30d+ history retained - 16 rotated ledger generations plus the live file (~80k rows), UI read cap 60k rows, truncation notice reads cap+1 (no false alarm exactly-at-cap), and `clear` archives instead of destroying while pruning only the oldest stamps.
- macOS: traffic lights clear the project rail and header - position moved into the header zone, header/settings content padding widened on IS_MAC, activation read via `isActiveRef` in the tab seam gate.
- Reflex: typo/alias-tolerant theme resolution (free-form palette arg, alias table, 1-edit tolerance) and themes resolvable by their settings-picker labels.
- Swarm: first-post mirror skips tool-only textless messages instead of dead-ending.
- Docs: control-socket guide for external agents (wire protocol, auth, safety rules, working PowerShell/Python snippets).

---

## [4.0.0]

- Reflex: local fast-path classifier swapped to Minico M2 1.7B a slocal brain.
- Input rewrite: `#rewrite` is a native command — rewrites the input field in place.
- Tests: MemoChain/savings source pins follow the context indicator move.
- macOS: pinned traffic-light position; diagnostics: crash snapshots kept 14 days.

---

## [3.6.9]

- Workspaces: creating a session only updated the foreground store fields and never bound the project registry.
- MemoChain: cache-discount-aware fold threshold for cloud models.
- Cost tracker: "Clear history" archives instead of destroying.
- Personas: fixed the default agent-created persona in new sessions.
- UI: the context-usage circle moved from the AI window header to the bottom status bar beside the model picker.
- Workspaces: the hidden-projects "+N" chip replaces the in-grid notice row.
- Review: the status-bar ContextIndicator resolves its Chat outside the zustand selector.

---

## [3.6.8]

- Linux ARM64: release builds for aarch64 (Omarchy on M1 Macs is Asahi/Arch ARM - the previous x86_64-only AppImage could not run there at all). The release matrix gains a `ubuntu-22.04-arm` arm (GitHub arm64 hosted runners), the PipeWire header build step derives its pkg-config triplet via `gcc -dumpmachine` instead of hardcoding x86_64, the in-app updater emits a `linux-aarch64` key, and the release verification job fails if that key is missing. CI's Rust job matrices over amd64 + arm64 so an aarch64-only compile break surfaces before a release.
- MemoChain: per-session fold savings persist to disk (`savings.json` in the session's memochain dir) - local-model efficiency is now traceable in Cost Tracker instead of living only in memory for one boot; savings hydrate memoized (max of disk and in-memory) and reset cleanly.
- MemoChain: the context dropdown's Saved row now says `0 · cache passthrough` when the cache-aware passthrough is active instead of showing nothing - a silent zero read as "MemoChain is off" while the toggle was actually honored (the fold deliberately stands down because the provider cache already covers the hot window at cache-read price).
- Code mode: the diet prompt no longer instructs the model to use pruned tools - the kept Shell section told /code sessions to use the native `sleep` tool and `watch_create`/`watch_list`/`watch_kill`, none of which exist in the reduced set. Waiting guidance is now mode-safe (`bash_logs` `wait_secs`), the Watches section moves into the diet's cut range, and on allowlist/registry drift the whole run fails open coherently (prompt, toolset, MCP block, X notice and journal flag switch to the full set together) instead of shipping a diet prompt over the full toolset.
- Model picker: rows carry a provider badge (LOCAL / OR / Z.AI / ...) - three registry entries share the label "GLM 5.3 Flash" (OpenRouter, Z.ai cloud, local custom endpoint) and identically-labeled rows made it easy to pick cloud while believing the request runs local.
- Tooling: MemoChain efficiency analysis script
- 
---


## [3.6.7]

- Terminal: paced live PTY output at a per-frame byte budget - a flooding child (vitest/cargo suites) no longer owns the main thread; typed input and every other tab stay responsive, with a visible truncation notice on extreme floods.
- Workspaces: fixed the multi-project persist freeze - per-path stores are now cached instead of re-read and re-parsed on every streaming flush (cd71afe).
- Swarm chats: hardened the review findings - the shadow copy is kept when conflicts or deletions remain (re-diff works), the stop-then-apply busy-guard TOCTOU is closed, persona strip lists are synced with the standing-authority set, and the shared-tree fallback clamps `..` escapes (dot-collapse in every path-containment copy).
- Swarm chats: keyed shadow-copy creation now serializes behind a process-wide lock (the 8 GiB aggregate budget can no longer be double-spent) and the copy size is re-checked at merge time.
- Drift gates: three repeated mistake classes are now checked in the test suite with failure messages naming the fix - per-call store construction, whole-module `#![cfg]` gates (Linux CI), and probe-less redaction patterns (streaming freeze).
---


## [3.6.6]

- Shadow/swarm merge: fixed the Linux empty-plan bug
---


## [3.6.5]

- MemoChain: cloud + local folding fixed - the 80k cap is restored for cloud models (a 1M model was folding at 800k), the summary block stays pinned in passthrough, intra-turn tool loops fold, the system prompt is excluded from the hot-window count, and Step 0 / cheap-model ledger attribution are fixed.
- MemoChain: ablation-tuned fold thresholds - cloud models fold late (85% of the window), local models fold early (60% sweet spot); fold-side extraction calls run reasoning-off.
- MemoChain: switched from a per-model picker to a global default plus a per-session toggle in the context dropdown.
- MemoChain: fixed single-digit turn-number recall - digit spans and index word-number pair tokens are kept in the Rust chunk store (proxy ablation bug 2 parity).
- Swarm chats: persona instances with host-project workspace access - `create_group` swarm mode spawns repeated persona instances (e.g. 3x Coder + Reviewer) with instance ids, each member working in its own keyed shadow copy of the project with lead-only `swarm_member_diff` / `swarm_member_apply` / `swarm_member_discard` review tools and a fail-open shared-tree fallback; member workflow enforces file-ownership discipline and lead-only git commits.
- Swarm chats: hardened isolation - atomic keyed-copy publish (build in a temp dir, rename as the commit point - no TOCTOU on concurrent same-key creates), an 8 GiB aggregate budget across all keyed copies of one project, and write confinement to the member's copy even on trusted projects (reads stay free).
- Swarm chats: the merge plan treats files created in BOTH the copy and the real project as conflicts (clobber hole), instance keys are group-scoped, apply/discard refuse while the member still runs, and the copy lifecycle (removal, group delete) is cleaned up.
- Swarm UI: a Swarm prefix and pill in the group panel header, group pill, and resume picker.
- Skills: `#swarm` and `#group` ship as built-in factory skills - every install gets the swarm-chat and cross-project group-chat workflows under their hashtags by default; the agent asks for the missing task/roster or goal/members before creating anything.
- Workspaces: grid shape picker in the header (left of the search bar, Workspaces mode) - six shapes including the "hero" split (one tall 50%-width card on the left, a 2x2 square of smaller cards on the right), persisted as a preference; pinned shapes cap the cards to their capacity and overflow projects surface the "close one to make room" notice.
- UI: context-dropdown numbers clarified - the cost row is labeled "Session cost (est.)" with a tooltip (cumulative for this session, cache-discounted, priced from KAI's registry), the Tool savings row explains the honest ledger (unchanged re-reads, output caps, tool diet - independent of MemoChain), and a mojibake separator in the Tool savings row is fixed.
- Digest: hidden-window "finished" toasts no longer fire for intermediary runs - a busy transition retracts that project's queued done/error toasts (an agent that immediately continues - approval round, steering, retry - started a new run), the settle fuse is 12s so staggered finishes coalesce, and approvals keep their 0ms latency.
- Local Reflex: the *(local)* provenance label renders inline with the last summary line instead of two rows below it.

---

## [3.6.4]

- Workspaces: fixed the "agent deploys in home directory" bug - starting a new conversation on a background Workspaces card (a project not yet switched into this boot) seeded `useWorkspaceCwd` with `launchCwd ?? home`, so `explorerRoot` resolved to the user's home directory and short-circuited the live handle, causing agents to report home as `workspace_root` and load the wrong project memory. `useWorkspaceCwd`, the project live handle (`getWorkspaceRoot` / `findCwd`), sandbox confinement root, activation watchdog, and session hydration all prefer the project's mounted root before falling back to home.
- CI: `ARCHITECTURE-BREAKDOWN` drift gate skips cleanly when the gitignored local doc is absent on a fresh CI checkout; fixed a date-dependent reminder test fixture.

---

## [3.6.3]

- Sessions: fixed the "project reverted to an old date" bug - a session chatted on a background Workspaces card lost its session meta on every restart. The meta list used to be written into the FOREGROUND project's file (whose owner filter dropped every other project's entries), so background sessions survived only as orphaned transcripts. Meta lists now persist per-session root into each project's own file. Deleted sessions in this state can be recovered - the transcripts were never lost.
- Skills: user-made skills no longer resurrect after restart - the one-time legacy snippet import re-ran on every boot, re-creating any skill it had ever migrated (delete -> restart -> back). The import is now guarded by a persisted marker; deleting a migrated skill sticks.
- Agent: Code mode (`/code`) - a per-session token diet that swaps the full tool belt for a 17-tool coding core plus a slim system prompt, with honest ledger accounting of what the diet saved.
- Thinking: new xhigh thinking level - the ladder extends to xhigh and per-provider maps translate or clamp it per backend support.
- Thinking: local OpenAI-compatible models send xhigh reasoning_effort verbatim (dedicated compat map, no clamp to high).
- Thinking: the reasoning tag is restored on 10 OpenRouter models per the live catalog (thinking was previously gated off).
- Thinking: test-output compaction plus heuristic effort auto-routing for requests without an explicit effort.
- Docs: drift gate for ARCHITECTURE-BREAKDOWN.md (path claims, module enumerations, provider count) - CI now fails when the doc lies about the code.

---

## [3.6.2]

- MemoChain: fixed the "Unhandled rejection: Cannot access 'K' before initialization" banner - the background fact-extraction chain referenced a binding declared ~100 lines later, and the callback could fire during an await before initialization (async temporal dead zone). The ledger context is now declared before the fold block.
- MemoChain: both folds (pre-run and mid-run) are fail-open in try/catch - a fold crash (Rust IPC error, capsule write failure, endpoint hiccup) logs a console warning and the run proceeds with the FULL history, never a killed request.
- MemoChain: the fold budget now READS the per-model "Context memory" setting instead of capping at 80k - a 1M local model folds at 800k, an 8k Ollama model at 6.4k; the setting IS the budget (floors still guard degenerate values).

---

- Cost tracker (Settings -> Models): append-only usage ledger with frozen price snapshots, so past sessions keep the price they actually paid; local endpoints excluded, rows server-stamped.
- Cost tracker chart: range selector (7d / 30d / 6mo / 1y), USD-vs-tokens metric toggle, stacked per-model bars, model color legend, plus a review pass (hooks above early returns, readable token formatting, a11y).
- Models: pricing table refreshed to 2026-11-27 rates; DeepSeek corrected to official vendor rates (peak/off-peak documented).
- Models: Gemini 4 Neon, Carbon, Hydrogen added to the registry.
- MemoChain: upgraded to v0.2.0 (Phases A-D parity with the standalone tooling).
- MemoChain: per-step passthrough budget - a passthrough session re-checks the window every step and folds when fresh mid-run tool results push it past the context limit (previously a hard request failure).
- MemoChain: savings priced at note time with the earning model's rate - switching models mid-conversation no longer reprices past savings.
- Workspaces: card inputs show the themed AI input context menu on right-click.
- Workspaces: card click flips the active project and closes the grid in one batched paint - the previous project can no longer flash through during the grid fade-out.
- Agent: read_file conditional reads - every read returns an etag (content hash); echoing it back via if_none_match on a re-read returns a tiny not_modified stub instead of the full body (near-zero tokens, fold-safe since the etag IS the content hash).
- Agent: central tool-output cap - every tool result's model-bound text (MCP included) is bounded by a 200k-char backstop; oversized strings clip with an in-band marker, oversized objects get a marked stub, never silent loss.
- Agent: honest tool-savings ledger - only measured avoided bytes count (counterfactual minus actual, no zero-baseline rows), USD priced at note time, per-event cap; the context dropdown gains a "Tool savings" row beside the MemoChain Saved row.

---

## [3.6.0]

- MemoChain: cache-aware passthrough (mina parity) - folded prefixes replay from the capsule without re-sending them, and the context dropdown gains a Saved row showing what durable memory kept.
- MemoChain: the fact sheet and recall skip the agent's own injected [Durable memory] blocks, so memory-of-memory loops cannot feed the capsule its own output (mid-run guard covers both paths).
- Workspaces: card header close X, rail-parity right-click menu on card headers, and the context usage ring now sits inside the model pill.
- Workspaces: the card session picker lists New session first, not last.
- AI window: expanded header pickers (agent persona, session) match their dropdown panel width - fixed widths instead of unbounded flex growth, and the dropdowns no longer blow out to max-content inside the portal.
- AI window: session rows no longer shift on hover - the pin/edit/delete/merge icons float over the right edge with an opaque backdrop, and a hovered pinned row shows one pin instead of two.
- Chat: the floating day pill only appears once you scroll into past days (hidden while in today's messages) and tracks scroll live on the conversation scroller.
- Chat: scrolling near the top of a long transcript auto-loads older messages with scroll-position restore, instead of requiring the Show earlier messages button.
- CI: release ships the committed 12L reflex weights via LFS and uploads the Local Reflex assets (weights/tools/manifest).

---

## [3.5.6]

- Approvals: stuck "approving…" cards fixed — a predicted auto-approval that the bridge fails to resolve now escalates to the full interactive card after a 3s grace window, and the bridge retries a failed auto-approve respond up to 4 times with backoff (latch-safe), so Allow-mode cards can no longer dead-end while the model sits parked.
- Approvals: a latched-dropped human Approve logs a visible warning instead of silently no-oping.
- MemoChain: the Settings picker lists the SAME catalog as the status-bar model dropdown (OpenRouter-synced merged list), so every selectable model can be toggled for durable memory.
- MemoChain: the context-dropdown "Hot window" row resets to the actual post-fold trimmed window after each fold instead of showing the ever-growing full-history estimate ("84k/80k" forever).
- MemoChain: the in-chat "Durable memory - folded" banner is removed; fold status stays visible in the context dropdown (hot window / folded / capsule rows).

---

## [3.5.5]

- MemoChain: the fold now counts tool call inputs, tool result outputs, approval blocks, reasoning and string content, so tool-heavy sessions actually reach the hot limit (previously they silently never folded).
- MemoChain: fold trims the model-bound window (folded prefixs never ride the request again) and the store dedupes re-folds, so an interleaved pre-run/mid-run fold cannot double-count the capsule.
- MemoChain: meta race closed with a per-session write lock; meta.folded_hashes and meta.step reconcile across concurrent folds.
- MemoChain: `memochain_session_info` lazily reads the bundled weights file instead of re-hashing the 3.6 MB blob on every 5s UI poll.
- MemoChain: the mid-run fold keeps system-role messages intact (never folded or dropped).
- MemoChain: fold status/integrity shown in the context dropdown (hot window, steps, folded count) for durable-memory sessions; badge replaces the context ring.
- MemoChain: fold notice says "folded, not elided"; a locally-derived fact sheet replaces the never-implemented LLM rolling summary; truthful copy everywhere.
- MemoChain: context budgets scale with the model context limit (min 1k/500 floors), and the 1M-context cap keeps MemoChain folding on big models.
- MemoChain: browser-safe WebCrypto hashing (node:crypto can't ship in the browser bundle).
- Group chat: the main AI input bar doubles as the group input while a group owns the rail - the panel composer is removed and the input-bar gap is fixed.
- Group chat: the coordinator authors its own transcript lines instead of the recipient.
- Group chat: coordinator gains stop_participants and close_group tools (approval-gated).
- Group chat: deliveries render as a collapsed group pill in project chat, not watch fires or raw bubbles.
- Approvals: pending approvals count only responded parts on the live tail (stale history no longer pins sessions busy).
- Recovery: transient transport drops (error decoding response body) get stall-class auto-retry and a friendly error card.
- Workspaces: grid adapts to open-project count (1x1, 1x2, 2x4, 3x8) with a 24-cell cap and a safe overflow notice.
- Workspaces: hands-free voice transcripts auto-submit in Allow mode like the main composer.
- Workspaces: project icon palette expanded (19 presets).
- AI: `effectiveAuthorityGrants` returns a stable empty array (React #185 fix) for untrusted projects.
- UI: polish AI input bars (stop square on the right of the box, allow pill left, multi-line inputs collapse/expand correctly), Workspaces cards (same pattern), context popover (slimmed, quicker read), and compact ModelPicker.
- UI: macOS header traffic-light padding so the traffic lights clear the sidebar toggle; overlay title bar explicitly enabled.

---

## [3.5.4]

- MemoChain durable memory is now EMBEDDED (2026-11-26): the Proxy endpoint model slot (3.5.3) is REMOVED and replaced by a per-model "Durable memory (MemoChain)" toggle in Settings -> Models. No external proxy process, no base URL/model id configuration - the memory fold runs in-process against weights bundled with the app (3.6 MB distilled student model, SHA-256-verified on load).
- MemoChain handler: a toggled session folds its overflowing history into a verifiable memory capsule under app-data (`memochain/<session>/` - capsule.bin 22,606 bytes, meta.json, receipts.jsonl, chunks.bin; byte-compatible with the standalone MemoChain tooling). Overflowing prefixes fold into the capsule pre-run AND mid-run; the model receives a [Durable memory] system block with a rolling summary plus top-K recalled verbatim turns (fenced like tool output). Fold failures fail-open (the run proceeds with the full window).
- MemoChain gates: toggled sessions keep the full history verbatim - local compaction, automatic summarization, and /compact stand down (both context-ring hover cards explain this when active). Rust commands: memochain_status / session_info / fold / set_summary / recall / verify / delete / clear_all.
- x-session-id: still sent on every openai-compatible request for keyless local endpoints that want it (the header contract is unchanged); chat sessions keep the same stable id across restarts.

## [3.5.3]

- Proxy endpoint: added a first-class Proxy endpoint (MemoChain) model slot in Settings -> Models, separate from the local/LAN OpenAI-compatible slot, with Base URL test/save, a searchable backend Model ID picker (plus free-text and live Fetch), and an optional BYOK API key. (REMOVED in 3.5.4 - superseded by the embedded per-model MemoChain toggle.)
- Proxy sessions: every chat, group persona, and assistant request sends a stable per-session `x-session-id` header across restarts and model switches so memory proxies key durable capsules per session.
- Proxy memory: sessions routed through the Proxy endpoint disable KAI's local compaction, automatic summarization, and `/compact` so the proxy owns context memory; both context-ring hover cards explain this when active.
- UI: replaced the green/amber Stop Agent dot in the AI window and the X stop button in Workspaces chat cards with a pulsing red square.
- UI: Workspaces card model pills and the main model picker now show the configured proxy model name when the Proxy endpoint is selected, matching local models.
- UI: added horizontal padding to the AI window context pill and stopped its background from changing color on hover.

---

## [3.5.2]

- Security: every new (untrusted) project starts in a read-only sandbox by default - reads anywhere, writes confined to the project - seeded in memory until the user picks a mode; an explicit `.kai/sandbox.json` (including an explicit `off`) always wins.
- Security: Allow mode stays effective for untrusted projects while a sandbox (read-only or workspace-only) is active - the sandbox is the safety net the trust gate forces Ask for; only sandbox `off` forces Ask until the project is trusted.
- Security: all sandbox surfaces (badge, Workspaces card icon, fs/shell gates, Settings) read one trust-aware resolution, and Trust/Untrust flips now drop the caches so no surface shows a stale mode.
- Workspaces: the radio marquee is centered in the top bar (same optical position as the bottom status bar); the station dropdown opens downward, start-aligned.
- AI: the agent is anchored to its own project root - cross-project searches and path resolutions no longer leak into other open workspaces.

---

## [3.5.1]

- Reflex: two live false positives fixed - "how is it progressing" no longer executes a settings read, and "its been 10 mins check" no longer creates a bogus reminder. Both tool classes now require their domain vocabulary in the prompt (domain trigger floors), whatever the classifier's confidence.
- Workspaces: fixed an infinite loop in the chat LRU when every eviction candidate was pinned by the Workspaces grid.
- Chat: images persisted across restarts render a placeholder chip instead of a corrupted <img> when inline storage was stripped.
- AI window: the header is tinted with the active project's icon color.
- Streaming: inline <thinking> text now rides the same 80ms render throttle as normal text, eliminating a quadratic slowdown on long local-model thinking streams.
- Streaming: settled tool cards no longer re-render at 20Hz during token streaming, and the expensive output unfencing runs only while a card is expanded.
- Workspaces: per-card scroll listeners and ResizeObservers bind once per transcript element instead of being recreated on every stream flush.
- Group chat: pending approvals are enumerated from cached message scans scoped to the group's own sessions instead of rescanning full chat histories on every tick.
- Chat: session preferences (drafts, per-session model/persona) persist only the changed session's entry on a debounce instead of rewriting the whole cross-project map.
- Terminal: error detection is isolated per terminal (buffers no longer mix across panes) and hidden terminals skip decoding and scanning entirely.

---

## [3.5.0]

- Local fast path: optional on-device `kai-reflex-v1` (Needle 3 12L) classifier handles short desktop controls locally (theme, radio, voice, reminders, personas, preview, time, stop agent, new session, and list commands) with one-click setup in Settings and strict prompt-grounding guards.
- Workspaces: each card top bar now includes a sandbox indicator, context usage ring, model picker, persona picker (showing the effective agent icon), session switcher toggle, compact Ask/Allow shield toggle, and + new session button.
- Workspaces: fixed a chat LRU eviction bug that could reset or wipe visible project sessions when switching projects.
- Workspaces: card transcript text is selectable with copy/quote right-click, clicking the Todos card expands the checklist, cards keep scroll position during drag-reorder, Close Project right-click is scoped to the card header, and phantom blank gaps between tool steps are removed.
- Workspaces: the top bar gains a left-aligned + launcher for New Project / Open Project while the file tab strip is hidden in grid mode, and card inputs support `#` skills, `/` slash commands, and multi-line Shift+Enter input.
- Settings: split the Credential Vault into its own Vault panel alongside Security.
- Shell: added native `sleep` tool (up to 600s) and long-polling `bash_logs` (`wait_secs`) to replace shell sleep loops.
- Chat: multi-line Shift+Enter input (up to 5 lines) across the main AI bar, Workspaces cards, and group chat; `/compact` now elides stale images; retry/Continue banners stay scoped to the owning session.
- UI: larger cube sandbox badge in the AI window header, compact two-line hover tooltips on the project rail, and faster long-chat streaming.

---

## [3.4.0]

- Radio: in Workspaces mode the header station picker opens below and left-aligned.
- Terminal: terminal text no longer bleeds from behind an expanded AI/group window or the Workspaces grid.
- Assistant: a stale custom endpoint override cleanup.
- Chat: removing a per-chunk re-render across all open project cards.
- Agents: bash_list, bash_logs and bash_kill are project-scoped. A project's agent can't see, reuse or kill another project's dev servers.
- Keys: key loading retries with backoff on temporary outage.
- Inputs: placeholder text is no longer selectable.

---

## [3.3.2]

- Workspaces: tool approvals in a card now resolve on their own. 
- Workspaces: a background project restores its saved mode.
- Workspaces: cards reorder by dragging, order is saved across restarts.
- Workspaces: the card bar double-click opens the project.
- Workspaces: group cards name the group in the title bar, so a group surface is never mistaken for the project chat.
- Chat: group card transcripts use the same chat zoom as the AI window.
- Chat: Settings → Agents adds reply style fields (how-to-write-to-me), sent with every turn.
- Approvals: a stranded approval continuation is no longer dropped, so an interrupted run does not stall on a card.
- Anthropic: 4.6+ and 5.x models get adaptive thinking, fixing a 400 on every request. SDK-unknown ids get a larger output cap so agentic runs stop truncating mid tool call.
- Anthropic: the system prompt stays stable, so toggling Ask/Allow or plan mode no longer breaks replayed thinking signatures.
- OpenAI: reasoning parts stay on the wire for the Responses API, fixing unpaired function calls.
- Models: Route to model and Assistant pickers list the same merged catalog as the status bar picker, so current OpenRouter models appear.
- UI: the File menu tile for models is now "API Keys (providers & models)".

---

## [3.3.1]

- Workspaces: card inputs accept pastes. Group cards accept the same pastes.
- UI: the Add Project button fix.

---

## [3.3.0]

- Workspaces: a new universal 2x4 project chat grid. One view of every open project's chat, each card live (lazy-loaded without a click), with its own input, shared voice recording, Ask/Allow approval pill, and a status dot that pulses while the agent runs or awaits input.
- Workspaces: cards bind to the project's ACTIVE surface - the group panel when a live group owns the stack rail, otherwise the project's AI chat. Group cards render the group transcript and fan messages out to every participant.
- Workspaces: opening the grid collapses the sidebar, hides the per-project AI window, the project rail, the status bar and the bottom composer for a tight universal view; the radio marquee moves into the top bar while music is on.
- Workspaces: clicking a card opens that project and closes the grid, so the click never lands on a hidden workspace.
- Workspaces: cards fill the full window down to a small bottom margin (no reserved status-bar gap), and wide code blocks and long text now wrap and scroll inside each card instead of clipping on the right.
- Workspaces: uniform card borders (no "selected" outline in the universal view) and one 12px padding rhythm across every card region, so text and controls align on all cards.
- Chat: display_image and display_video render in the chat only. The experimental terminal write path that could echo megabytes of base64 into the shell is removed.
- Chat: the machine block added under uploaded images no longer leaks as raw text in the transcript.

---

## [3.2.1]

- Credential vault: Settings → Security adds a keyring-backed vault for project-independent secrets (HF_TOKEN, passwords, keys).
- Chat zoom: Ctrl+scroll / Ctrl+±/0 now scales the whole transcript symmetrically.
- Chat: new "Thinking"/"Thought process" label.
- UI: the sandbox shield in the AI window header matches its neighbor icons.

---

## [3.2.0]

- PDF export: convert_to_pdf renders through headless Edge/Chrome with the real OS font stack, so emoji, tables and code blocks come out correct in any viewer; falls back to the plain-text renderer only when no browser is installed.
- Windows: the auto-update restart used to hand KAI a machine-only PATH — every terminal, agent command and background process lost node/pnpm/uvx until a manual restart. All child spawns now get the registry-merged PATH.
- Chat: Settings → General → Chat adds a "Show model inner thinking" toggle; the reasoning pill now uses an animated brain icon (pulsing while thinking) instead of static "Thinking" text.
- Watches: a watch firing during a long-running command is no longer silently deferred forever — the agent is woken once the run truly settles.

---

## [3.1.3]

- Approvals: denied tool calls tell the model why, so the agent acknowledges the rejection instead of improvising after a Deny.
- Chat: commands interrupted with Stop show "canceled" (muted) instead of the red "failed" pill.
- Windows: an installer-launched KAI that inherited Redirection Guard auto-relaunches with a clean process token at startup, fixing WinError 448 on junctioned node_modules in agent shells and tests.
- AI window: context % indicator and sandbox pill swapped; the sandbox pill shows the shield icon alone when off (no "off" label).
- Docs: landing page wordmark replaced with the logo, site moved to kaiide.com, llms.txt added.

---

## [3.1.2]

- MCP: servers launched from an installer can resolve commands (uvx, npx).
- Sandbox: mode changes in Settings now reach the AI window, in every window.
- Sandbox: the sandbox pill in the AI window is now a picker.
- Chat: uploaded image attachments are saved to ~/.kai/media and the model gets their file path.

---

## [3.1.1]

- Approve: Always approve flow edge case fixed.

---

## [3.1.0]

- AI: Local vision models get the image delivered with the next request. Truly text-only models still get OCR.
- Staff: new Staff panel in Settings with a live inventory of the agent's personas, skills, MCP servers, and reminders for audit.
- Security: the central tool guard re-checks symlinked paths.
- Linux: API keys move into the system keyring (Secret Service) when it is reachable, with a one-time migration from the plaintext fallback.
- Models: a startup probe for local OpenAI-compatible endpoints
- Settings: new Social panel hosting the Gmail and X/Twitter account cards.
- Group chat: new groups get a short creative name shown with a "Group:" label on the header.
- Chat: user messages have a copy button next to fork, and both reveal on hover.
- MCP: packages with no known runtime are refused with an explanation.
- MCP: the X/Twitter read tool is pruned when no Bearer token is configured.

---

## [3.0.2]

- Chat: a new session opens ready to type.
- Group chat: each agent's replies get their own tint.
- Media: a notice shows when an image or video finishes generating.
- Projects: cleaner icon badge on the project tiles.
- Models: cost estimates are accurate, and more current models now appear.
- MCP: a status-bar warning shows when a connected tool stops working.
- Warning overlays are now smaller and closable.

---

## [3.0.1]

- Terminal: fixed the blank first terminal when opening a project on Windows.
- UI: Git Graph shrinks an expanded AI window or group panel out of the way, like opening a file from the explorer.
- UI: the expand toggle sits at the left edge of the AI and group chat headers, with minimize staying at the far right.
- Group chat: the pill below a window stretches to the expanded window's width instead of staying fixed.
- Group chat: expanded/docked state now carries across pill-click swaps both ways..
- Group chat: stop button is icon-only, and the composer matches the main input bar's padding and height.
- Group chat: collapsed header hides the group name; Members/Coordinator/End are icon-only.
- Sessions: pin and unpin in the session picker; pinned sessions stack on top and show a highlighted row.
- Chat: body text uses chat-scale typography with dimmed prose so bold and headings stand out.
- Chat: a quote picked in one project no longer appears in every project's input bar.
- Editing: non-breaking spaces pasted from web/Word no longer break agent edit matching.
- Search: the inline search placeholder shows just the shortcut.
- MCP: Detail popover with author, full description, external links, required environment variables, and trust signals.

---

## [3.0.0]

- Chat: with generated media the model gets a short summary with the saved path.
- Chat: video cards play inline again (CSP allowed data).
- Media: Google image generation works again (the endpoint only accepts image/jpeg responses now).
- Watches: first poll waits for the interval, and Telegram pings only fire for projects explicitly sent to Telegram.
- Assistant: screenshots taken by the agent display from a local file path.
- Assistant: an interrupted command can no longer cancel later turns.
- Projects: each project remembers its own sidebar and AI window layout.

---

## [2.2.9]

- Media: updated native providers to current models and APIs: OpenAI GPT Image 2.6 Flare, Google Nano Banana 2.1, xAI Grok Imagine Image 2.0, and Google Gemini Omni 1.2 Flash.
- Media: added xAI Grok Imagine Video 1.5 Lite generation with polling and download.
- Media: image editing now works with Google, OpenAI, and xAI, and generated images retain their real dimensions and local paths for follow-up edits or animation.
- Media: fixed Google video requests by enabling stored interactions required for URI delivery.
- Media: different reference images no longer share cached results.
- Assistant: Telegram delivery failures are not silent now.

---

## [2.2.8]

- Media: fixed the image lightbox text painting on top of it.
- Media: save button on media uses a native save dialog.
- Media: video generation moved to Google Gemini Omni Flash (the old Veo 3.1 endpoint was shut down).
- Media: a generated image path are summarized to a short note and saved.

---

## [2.2.7]

- Projects: right-click a project tile to change its icon and color.
- Chats: long sessions keep their history after a restart or update.
- Media: one request generates exactly one image, with counts up to 4 images or 3 videos when you ask for several.
- Media: generations now outlive the agent turn instead of being cancelled mid-render.
- Media: OpenAI and xAI requests no longer fail with 400/404, and saving a generation uses a clean filename instead of the whole prompt.
- Editing: reloading a file no longer throws the caret to the last line.
- Editing: Format Document works for json/ts/tsx again, and vue/html/markdown now format their embedded script.
- Editing: Windows Batch plus around 30 more languages are highlighted, and Dockerfile-style names are detected on Windows paths.
- Assistant: Telegram replies render bullet, numbered and task lists as real lists instead of raw dashes and asterisks.
- UI: opening a source-control diff shrinks the expanded AI window out of the way.
- UI: collapsed tool rows show their arguments inline, so calls can be told apart without expanding them.
- Chat: code blocks in replies highlight again on builds where two copies of the syntax-tree library could be installed.

---

## [2.2.6]

- Quoting: quote controls stay visible as the input bar grows.
- Watches: stopping a watch cancels its shell without late notifications.
- Assistant: Telegram project handoff now follows the current session correctly.
- Assistant: the session action is now "Send to Assistant", visible only when the assistant is enabled.

---

## [2.2.5]

- Approvals: Auto mode no longer opens AI diff tabs for edits it resolves itself.
- Media: generated images survive long streaming responses, Google failures are visible, and invalid image payloads are rejected.
- Groups: ended chats no longer leave a phantom pill gap; expanding the group panel no longer crashes the AI pill.
- UI: AI diff tabs can be split right, and pending attachments no longer leak between chats or duplicate.
- MCP: disabling a server no longer crashes the app with an undefined Channel handler.

---

## [2.2.4]


- Agents: subagents that use up their step budget write a final report.
- Agents: platform and web lookups validate the remote API's response shape, so a third-party change degrades cleanly instead of erroring.
- Attachments: images larger than the provider limit are now downscaled automatically.
- Chats: a session started with a #skill no longer gets titled after the skill tag.
- Editing: line-ending corruption from PowerShell is now blocked up front, caught by the test suite, and safely repaired (pnpm eol:check / eol:fix).
- Models: local models get more patient stall detection.
- Radio: the radio pill now shows "playing" in every project.
- Tabs: closing an AI diff tab returns you to the file or terminal you were working in, instead of throwing you to the first tab on every agent edit.
- UI: the expanded AI window and group panel backdrop.

---

## [2.2.3]

- Agents: a watch firing wake turns now resolve their working directory from session project.
- Agents: workspace routing is anchored to the session's own environment.
- Release: the release pipeline now verifies the updater manifest shape.
- Release: running the release workflow outside a version tag is now caught.

---

## [2.2.2]

- Shell: interrupting a hung command no longer leaves the command stalling.
- Models: fix model override the target project's model.
- Mini window: renaming a session is no longer aborted by mouse movement and typing works properly mid-rename.

---

## [2.2.1]

- Search tool: Enable Brave Search API if key is available as primary.
- UI: Icon colors and cleanup.

---

## [2.2.0]

- Edit tool: local servers that alphabetize tool arguments can truncate the trailing path field on long edits.
- Media: videos and images shown by the agent now render as playable/viewable cards in the chat, not only in the terminal.
- Approvals: flipping Allow to Ask mid-run stops auto-approval now - pending timers cancel and the approval card un-freezes into clickable buttons.
- Mini window: a minimize button collapses the AI window to a small pill (like the group chat) - the agent keeps running behind it with a live busy indicator.
- Search: web_search can use the Brave Search API (add a key in Settings → Models).
- Themes: four new UI themes - Kanagawa, Gruvbox, Solarized, and One Dark (12 total).
- Shell: agents can no longer launch combined install+build+test one-liners - slow stages must run as separate commands.

---

## [2.1.9]

- AI input: right-clicking a misspelled word now shows up to 5 spelling suggestions plus Add-to-dictionary (persisted per project; identifiers, paths and code tokens are never flagged).
- Voice: hands-free dictation no longer repeats the same sentence many times - a transient error mid-recording delivered the transcript twice, and the local whisper route could hallucinate repeats over the auto-stop silence tail.
- Settings: double-clicking a menu option on a lagging UI can no longer crash the settings window with an "already exists" error - the second click just focuses the window.
- Performance: switching projects while an agent is thinking no longer freezes for a second - history saving stopped re-serializing the whole conversation on every streaming tick.
- Attachments: uploading an exotic image format (AVIF, HEIC, BMP, TIFF) no longer breaks the whole conversation - such uploads are converted to PNG automatically, and already-broken sessions recover on their own.
- Assistant: Telegram replies now render bold, headings, code and links properly instead of showing raw asterisks and hashes.
- Search: web_search can now use the Brave Search API - add a Brave key in Settings → Models and results come from Brave's own index (no more bot-walled DuckDuckGo or junk-filled Bing scrapes). Without a key everything works exactly as before.

---

## [2.1.8]

- Hardening: pnpm exec, vitest, cargo and similar now run at below-normal priority, so the UI and project switching stay smooth.
- Assistant: re-sending a photo no longer gets a "no photo attached" reply - a text sent seconds before the photo now rides along with the photo.

---

## [2.1.7]

- Long commands and group chats under load - continuity and pacing fixes.
- Chat: long-running commands no longer delay or derail the agent.
- Chat: a message sent while a long command is running is no longer swallowed.
- Chat UI: the Stop button is now a small blinking amber square, so you can tell at a glance that the agent is running and the control is live.
- Groups: fixed a leak where a participant's reply to its own project chat.
- Groups: a message delivered to an agent that is paused on an approval card now waits for that approval.
- Groups: pacing pass - agents' @-mentions to each other no longer burn the anti-ping-pong limit when no mention actually routes.

---

## [2.1.6]

- Polish pass on skills and personas, plus smoother project switching.
- Personas: you can now ask the agent to remove a persona by name. 
- Skills: a skill the agent creates now shows up under # right away.
- Skills: typing #skill no longer pastes the full skill text into your message.
- Personas: the delete button on a persona card in Settings is now always visible. 
- Menus: the main menu item that opened snippets is now labeled Skills, matching where things moved.
- Groups: the group-chat button now shows on a brand-new install too.
- Groups: A file-change review tab could fail to open if you switched projects at just the wrong moment.
- Performance: switching between two projects is smoother when an agent is actively thinking or writing in the background.

---

## [2.1.5]

The agent-learnable skills release, plus a hardening pass

### Added

- Skills: snippets grew into an agent-learnable skills system. A skill is a folder with an Anthropic-compatible SKILL.md, stored globally in `~/.kai/skills` (every project) or per-project in `.kai/skills` (committable). `#handle` works in any project exactly as before; agents get a pull-only `list_skills` (metadata only — a skill library never inflates context, no matter its size) and can create/update skills only when you explicitly ask — never offered proactively. Your existing snippets migrated automatically.
- Telegram groups: allow-listed group chats can now talk to your assistant. Binding is owner-only (`/bindgroup` inside the group after arming it in Settings; also disable the bot's privacy mode in @BotFather). One shared conversation per group, replies attributed by sender, members restricted to a read-only tool subset with no reach into your reminders, settings, or MCP servers.
- Group hygiene from review: sender names are sanitized so transcript attribution can't be forged, and machine pings (reminders, watches) send as plain text so crafted links can't render clickable from the bot.

### Fixed

- Project switching: switching between two projects with actively streaming agents no longer lags — activation moved from a prop to a context, so a switch no longer reconciles either workspace tree. Follow-up fixes: shortcut routing now resolves at keypress (Cmd+T could spawn tabs in a hidden project), background terminals no longer ghost-paint through the visible workspace, and menus/link interception work in projects that were added while in the background.
- Sessions: never-visited open projects no longer report "no active chat session" in group chats (sessions resolve lazily from disk), and a guard now refuses to overwrite a populated conversation with an empty one.
- Terminal: the green activity dot no longer lights on freshly opened idle tabs — it now tracks real command execution (OSC 133 C), including a proper execution marker for PowerShell.
- Voice: a transcript finishing after a project switch lands in the chat you were dictating in, never in the newly visible project.

### Security

- Skill writes now pass the same security layer as write_file, and refuse symlinked skill folders that resolve outside the skills directory.
- Telegram group members can no longer reach reminder tools (which could push member-written Markdown text into your private chat) or read your custom instructions via settings; the group prompt embeds neither your instructions nor your MCP configuration.

---

## [2.1.4]

- Rail: projects can be reordered by dragging their tiles — the manual order persists across restarts.
- Group chats: the panel no longer gets stuck at the top-left of the screen when you create a group.

---

## [2.1.3]

- Group chats: voice input in the group chat composer, the same mic and STT engines as the main AI input bar (no TTS).
- Notifications: no more phantom "needs your approval" notifications while an agent runs in auto mode.
- Performance: switching between parallel running projects no longer freezes.

---

## [2.1.2]

- Group chats: a slow participant no longer stalls the conversation.
- Group chats: agents learn each other's project.
- Group chats: the header's expand toggle moved to the far right, matching the AI mini window.
- Settings: the agent can now read and change KAI's settings — theme, editor, terminal, and more — when you ask.

---

## [2.1.1]

- Group chats: persona invites are discoverable at any roster size — the invite dropdown's scroll viewport fit ~6 rows with an invisible fold that read as a hard cap; the popover now has a filter box, a taller viewport, and a count row ("17 personas" / "2 of 17" while filtering), and the live-group Members popover is scroll-bounded instead of overflowing the screen.
- Group chats: agent replies no longer render as black slabs — bubbles sit on the panel gray exactly like the main AI chat, and embedded quote previews use the main chat's muted treatment.
- AI tools: domain_check and domain_find — keyless domain research with no API key or MCP server: check up to 10 names for registered/available with registrar, dates, and nameservers (registry RDAP with DNS corroboration), or sweep keywords across practical TLDs and get the available ones sorted exact-first.
- Security: agent-authored group text (coordinator wakes, send_to_project, @-mention routing, persona deliveries) now arrives fenced with the receiving model's own nonce — fenced hostile content can no longer launder into trusted instructions across model hops — plus two PTY spawn-path fixes (master no longer dropped inline under the spawn lock; the output flusher no longer leaks when the waiter thread fails to spawn). Joint audit report: docs/2.1.1-review.md.

---

## [2.1.0]

- Reminders: long-term reminders survive restarts and notify you passively.
- Tray: closing the window minimizes KAI to the tray — everything keeps running.
- Notifications: OS toasts for approvals, finished runs, and errors while the window is minimized.
- Group chats: personas can be invited as participants.
- Telegram: the assistant can watch your projects and handle approvals from chat.
- Voice: AssemblyAI added for speech input and spoken replies.
- Rail: the + button offers New Project and Open Project.
- Agent reliability: fewer false stops, steadier previews, and better edit matching.
- UI: a batch of fixes and polish, including a crash on opening the group chat.
- Updater: the changelog now renders in the update dialog.

---

## [2.0.0]

- Group chats: added cross-project group chats where multiple agents coordinate (phases 1–3), with a status-bar entry and one merged rail status dot.
- Group chats: fixed a boot crash after the group-chat commit (module-cycle TDZ and hooks nested in an effect) and added a boot trap + watchdog for diagnosing blank windows.
- Agent OS: replaced the plain browser popups with a themed "needs input" dot pulsing violet in the project rail, and project close now confirms via a themed dialog.
- Group chat UI: fixed the invite dialog positioning and styling, and the mini-window expand icon now swaps with its state.
- Fit check: added a built-in model "fit check" with deterministic fixture grading, and made its setup dedupe parent dirs and clean up after itself.
- Rail: folder icons in the project rail are tinted with a deterministic muted hue.
- Projects: single-instance enforcement — a second launch forwards its project dirs to the already-running window instead of opening a dead one.
- AI: fixed cross-project model bleed on project switch — the restore path no longer mirrors side effects.
- Performance: heavy activation work is deferred out of the project-switch paint, and large transcripts mount in two phases, so switching projects mid-stream no longer freezes the UI for seconds.
- Gmail: added a read-only Gmail tool (IMAP with an app password) so the agent can search your inbox; it cannot send or modify mail.
- AI: overhauled the multi_edit contract and PowerShell execution reliability.
- UI: fixed the tool-card done-state dot jumping (ring-inset instead of border).
- X/Twitter: added a read-only X tool (developer Bearer token) for topic search and account timelines; it cannot post, like, or follow.
- Settings: Gmail and X credential cards redesigned as compact full-width forms with one-line guidance.
- Windows: no more console flash when the agent runs commands — CREATE_NO_WINDOW on the PowerShell parser probe, tesseract, and ffmpeg.
- Telegram: made the poll-lease test hermetic with a per-test mutex name.
- Build: pinned staticVCRuntime and upgraded the Tauri CLI to 2.12.4 to drop the deprecated STATIC_VCRUNTIME env injection.

---

## [1.9.7]

- Assistant: tool allowlists, isolated model endpoint, scratch-dir sandboxing, and shared image→text extraction with no duplicate tool runs on OCR retries.
- AI: web_search works again via Bing RSS with DuckDuckGo fallback; local reasoning options use the correct provider key.
- Shell: robust PowerShell execution, clearer parse-error hints, capped output, and better tool guidance.
- AI: hardened approvals, central tool guards, vision-aware behavior, MCP timeouts, loop nudges, and serialized shell runs.
- AI: unified tool presentation, session-event journal, KAI.md drift checks, and frontend tests now run in CI.
- AI: completed text/code renders progressively; model picker is resizable and persistent with corrected capability controls.
- Approvals: removed persistent command pins; hardened LAN policy, shell parsing, secret redaction, and hidden-HTML extraction.

---

## [1.9.6]

- AI: `/init` now builds a relationship-first codebase map — typed cross-file edges, EXTRACTED/INFERRED/AMBIGUOUS labels, data-flow paths, and central-node hotspots.
- AI: fixed `/init` writing the wrong-cased `Kai.md` on Linux, so the map now actually loads there.
- AI: tool-result cards no longer dump big text fields (web_browse, MCP output) as one escaped `\n` line; multi-line text prints readably.
- Assistant: fixed the "messages do not match the ModelMessage schema" error that broke every Telegram photo upload.
- Assistant: Telegram photos are stored as on-disk references and downscaled, not kept as inline base64 bloating history and every later request.

---

## [1.9.3]

- Terminal: the renderer-bind watchdog silently defused itself when the tab's visible flag arrived late and never re-armed.
- Terminal: leaf lifecycle events
- AI: fixed the mini window collapsing when approving a tool
- AI: local engines now get the full 10-min prefill / 4-min inter-chunk budgets.

---

## [1.9.2]

- AI: watch fires render collapsed — a one-line pill (⏱ label · exit code) that expands on click, so a firing no longer scrolls the whole chat with raw stdout.
- AI: watch fires that land mid-conversation are passive — they ride the next request instead of queueing a self-initiated wake that interrupted your exchange; idle fires still wake proactively.
- AI: old watch firings are elided from model context (newest 2 stay verbatim) — a long monitoring session no longer re-sends every firing on every turn.
- AI: fixed the "Ended after tool call" flash that self-resumed — an answered approval now suppresses the banner until the continuation stream actually starts.
- AI: approving a tool no longer unmounts the mini window (React #310 hoisting violation in SessionPicker; same latent violation fixed in WorkspaceEnvSelector).
- AI: multi_edit call shapes pinned by tests — top-level `path`, per-edit `path` fallback, and `line_hint` all validate and execute; description spells out the contract.
- Sessions: project switches no longer re-pollute session metadata — meta-list and activeId writes are scope-filtered; shipped a re-homing repair script for already-corrupted store files.
- Radio: global mute shortcut (Ctrl/Cmd+Shift+M).

---

## [1.9.1]

- Security: update restart now works — `process:default` capability was missing, so relaunch failed in release builds.
- Security: SSRF hardening — cross-host redirects on private-network endpoints are now blocked instead of followed unpinned.
- Security: preview pane only loads http(s) URLs; other schemes can no longer reach the app origin.
- AI: the agent now knows it can run elevated commands (`elevated: true`) — OS consent prompt with captured output; prefers silent installs.
- AI: elevated command timeouts now kill the whole elevated process tree, not just the shell.
- Preview: removed the Proxy URL setting and iframe workaround — local URLs open in the preview tab, everything else in the system browser.
- Settings: GPG commit signing and the Default shell picker moved to the Security tab.
- Cleanup: radio prefs now share the single settings store (no more lost updates); dead code and stale comments removed.

---

## [1.9.0]

- AI: switching projects no longer corrupts session history — late writes are re-routed to the session's own project file.
- AI: fast project switches can no longer leave the previous project's conversation on screen.
- AI: opening a file collapses an expanded AI window so the editor is never hidden behind it.
- AI: removed the built-in `youtube_transcript` tool — brittle against YouTube's bot wall and duplicative of MCP servers users can opt into.
- AI: `web_browse` description no longer claims a browser render — it's plain HTTP fetch, no JavaScript.

---

## [1.8.5]

- Security: hardened the agent against prompt injection from tool output.
- AI: fixed the agent silently stopping after a tool call
- AI: screenshots now always require your explicit approval
- Settings: context-size pills for local models; search honors the LAN-only network policy.

---
## [1.8.4]

- Media: Nano Banana 2 image editing — `generate_image` accepts `imagePath` (Google only): the image rides as an inlineData part and the prompt describes the edits (restyle, add/remove objects, composites).
- Media: Veo image-to-video — `generate_video` accepts `imagePath`: Veo animates the image as the opening frame; the prompt describes the motion.
- Assistant: Telegram photo edit/animate — attach a photo and ask ("make this watercolor" / "animate this, slow zoom"); the just-sent photo is the reference image, delivered straight back to the chat.
- AI: fixed the whole-window freeze when clicking a running subagent card — its streamed prompt re-rendered per token with no height cap.
- AI: verify timeouts are inconclusive — a slow-but-green suite no longer wakes the agent in an endless "fix these failures" loop that reloaded the conversation on every run end.
- AI: fixed `can&apos;t` rendering literally in the non-vision paste notice.
- Settings: local/LAN OpenAI-compatible endpoints are first-class — "Local / LAN" labeling, one-click presets (Ollama / llama.cpp / vLLM / LM Studio), LAN-shaped placeholders.
- Installer: Explorer context menu reads "Open with KAI".

---

## [1.8.3]

- AI: opening a file collapses an expanded AI window so the editor is never hidden behind it.
- AI: fast project switches can no longer leave the previous project's conversation on screen.
- Source Control: focusing the window no longer repaints the panel when nothing changed.
- Source Control: header shows a compact sync spinner.
- Extensions: MCP registry search commits on Enter — with a spinner, an uncommitted-input hint, and dimmed results while fetching.
- UI: approval pill reads Ask / Allow.

---

## [1.8.2]

- Security: agent audit trail - append-only.
- Security: LAN-only agent network policy.
- AI: bash_run no longer terminates test runners mid-run.
- Watch: dedup match-mode firings.
- Settings: Security panel reachable from the menu + covered by the window-state denylist.
- Assistant: searchable model picker with its own model override.
- EOL: LF enforced repo-wide (.gitattributes + editorconfig + VS Code).
- Settings: Assistant panel.
- Settings: Security panel "open audit folder" button.
- Security: approval audit events record the tool name.
- AI: pinned "always allow" commands now auto-approve in every mode.
- Security: audit trail panel shows the last 5 events — Open folder for the full history.
- Source Control: fixed the full-panel blink on refresh.
- AI: new `voice_settings` tool — the agent can change the TTS engine (OpenAI/local/off), voice, and model on request.
- AI: "Always allow" no longer over-blocks `~` and `/tmp/` paths.
- AI: the approval pill is two-state (Ask / Auto).
- AI: the `/goal` goal-loop feature removed.
- Terminal: drag-and-drop cross-platform fix.

---

## [1.8.1]

- Watch: fixed a whole-app freeze — a watch firing while the agent was busy re-queued itself into the live wake-up set forever; the scheduler now iterates a snapshot.
- Watch: conditions now evaluate in the packaged app (a stricter script policy had broken every conditional watch after 10 polls); broken conditions self-report the actual reason.
- Tabs: "Open chat" on the start screen now opens the AI panel and mini window together, matching the status-bar agent button.
- AI: write_file refuses to overwrite a file from a truncated read — silent content loss is no longer possible.
- UI: MCP tool calls render clean — `server__tool` labels read as "server: tool name", and MCP result payloads (structuredContent / JSON text parts) pretty-print instead of arriving as escaped one-liners.

---

## [1.8.0]

- Tabs: terminal tabs say “terminal”, not the project folder name (private stays “private”).
- Chat: replies no longer break into raw unstyled text — the </-triggered paragraph deletion in stripLeakedTokens is gone.
- Settings: clicking Assistant opens Assistant — the Rust panel-key validator missed the rename.
- About: uptime only — memory/session rows and the 10s poll removed.
- About: Report an issue sits next to Copy diagnostics on its own row.
- Updater: release notes render at 11px so the changelog fits the dialog.

## [1.7.9]

- Assistant: the External panel is now **Assistant** (menu, sidebar, window).
- Assistant: the Voice replies toggle refuses to turn on until a TTS engine is picked.
- Assistant: replies follow an execution-clarity protocol — past tense, no action+question mixing.
- Agents: selected persona is remembered per project (like the model); legacy global stays as fallback.
- Voice: TTS reads only the final text part — no more step-by-step narration.
- Chat: JSON tool output (MCP results) renders pretty-printed in tool cards.
- Media: missing-key errors tell the user to add a key in Settings → Models or use an MCP server.

## [1.7.8]

- Assistant: Telegram replies no longer silently dropped — event payloads serialize camelCase, pinned by a wire test.
- Assistant: MCP tools with dotted names (`net.ping`) no longer break every reply.
- Assistant: image/video generation is assistant-native on Telegram — delivered straight to the chat.
- Media: Google image gen fixed — Nano Banana 2 model, invalid `responseMimeType` removed.
- Media: Google video gen rewritten to the current Veo REST contract; durations clamped to 4-8s.
- Media: Kling and Seedance native integrations removed — Google Veo only, others via MCP.
- Settings: STT model picker and installer moved into the Speech-to-text section.

## [1.7.7]

- Assistant: /start binding reliable end to end — no dead-channel loops, no zombie poll loops, no per-tool-step chat spam.
- Assistant: IPC contract tests pin the Telegram command argument shapes.

## [1.7.6]

- Assistant: Telegram enable now actually starts the bot; the Owner row updates live in Settings.

## [1.7.5]

- Assistant: fixed saving the Telegram bot token (a wrong argument name failed the keychain write).
- Voice: Auto end mode now engages after changing the setting (stale closure fixed).

## [1.7.4]

- Voice: new Auto end mode — one click to record, silence detection stops it. Turn-based stays default.

## [1.7.3]

- Voice: TTS reads the reply that just finished, not the previous turn's.

## [1.7.2]

- Settings: the File menu now includes External, for Telegram assistant setup.

## [1.7.1]

- AI tools: write_file refuses to overwrite from a partial read — capped reads are tracked.
- AI: watch conditions work in the packaged app (CSP-safe parser).
- Windows/Linux: the window has square corners, matching each platform's native look.
- Assistant: chat with KAI from Telegram — text and voice notes, fenced to a scratch folder, /start binds the owner.
- Assistant: multiple named chats (/new, /sessions, /use), photo input, media delivery, and /watch pings.

## [1.7.0]

- Terminal: display_image works — images render inline in the terminal (JPEG, PNG, GIF, WebP).
- Terminal: new display_video shows a video poster frame inline (uses local ffmpeg).
- AI: Shadow mode — work on an isolated copy of your files with a branched chat, then Apply or Discard.
- AI: subagent cards are clickable — see the prompt while running and the full findings when done.
- AI: watches self-heal — broken conditions and dead shells self-report instead of failing silently.
- AI: removed built-in ComfyUI — local image/video generation belongs in MCP servers now.
- MCP: live status dots and the server version are shown in Settings.
- Settings: each panel opens as its own window; the shared tabbed window is gone.
- Voice: a yellow speaker button appears while the AI speaks — click it to stop.
- Source control: branch switching is instant and the header shows the right branch immediately.
- Sidebar: KAI always opens on the file tree, keeping startup fast.
- Docs: landing page redesigned in a minimal monochrome editorial style.
- Security: hardened the new media tools (safe command building, download limits).

---

## [1.6.9]

- Voice: local STT/TTS fixed on Windows.
- Voice: macOS build fixed; local engines stay Windows/Linux only.
- Voice: OpenAI TTS now speaks (key from keyring, test button, visible errors).
- Voice: picking a TTS mode is the auto-speak opt-in (checkbox removed).
- Voice: long replies are spoken in full.
- Voice: the selected Piper voice (Amy/Lessac) is respected.
- Source control: projects open on the file tree again, stale data cleared, syncing indicator shown.
- Shell: PowerShell backtick mangling fixed in agent commands.
- Status bar: breadcrumb shows the project folder when no terminal is open.

---

## [1.6.8]

- Sessions: switching projects now switches the AI session - the previous project's conversation no longer stays active or pinned in the picker; returning to a project restores its last-active session.
- AI: restored per-project models resolve at launch - the model catalog is seeded at startup and the selection re-announced once dynamic models register.
- AI: reasoning effort patch for compatible-endpoint options; added OpenRouter, DeepSeek, and Z.AI mappings.
- Sandbox: closed the OS-layer escapes.
- Watch: watches fire reliably.
- Voice: new Voice settings section with API and local STT/TTS - whisper.cpp and Piper download on demand; spoken replies are sanitized to prose only.

---

## [1.6.7]

- AI tools: fixed multi_edit looping on "file changed since your last read" - the read cache stored sizes in two units (disk bytes vs character count), so the tool's own previous write falsely tripped the stale guard on any file with non-ASCII content, pushing models to fall back to single edit calls. The guard now compares content hash only, and a stale bounce counts toward the retry cap that points the model at write_file.
- AI tools: multi_edit accepts line_hint to disambiguate repeated old_string values (it was silently dropped by the schema before, causing endless not-unique retries).
- AI tools: batch_edit no longer writes partially applied content to disk when a batch fails validation - validation happens entirely in memory before anything is written, so failures just report the error.
- Header: the project label shows the folder name only (the folder icon was removed).
- AI: removed the multi_edit prompt guidance block - the fixed tool behavior makes the extra instructions obsolete.
- AI tools: run_subagent now asks for user approval before spawning, following the auto-approve mode - auto-runs only in "all" mode, and the approval card gates the model spend, not file safety.
- Radio: the status-bar marquee now shows the live track (artist - title) while playing and scrolls the text only when it overflows.

---

## [1.6.6]

- Header: the current project folder name is shown next to the sidebar toggle.
- Radio: the SomaFM station picker stacks each station's genre under its name, matching the session-picker layout.
- Docs: redesigned the GitHub Pages landing page (animated agent demo, live theme switcher, keyboard-shortcut strip, OS install tabs) and added a keyboard-shortcuts table to the README.
- Shortcuts: the terminal now keeps its shell control keys (Ctrl+R/D/W/E/L/M/...) when it has focus on Windows/Linux - a focused terminal is no longer hijacked by app shortcuts that share the same chord.
- Shortcuts: added Save file (Cmd/Ctrl+S) so it works from anywhere, not just inside the editor.
- Shortcuts: the editor keeps Cmd/Ctrl+F and Cmd/Ctrl+H for its own find/replace when focused.
- Shortcuts: the terminal's delete-word-backward and Shift+Enter (multiline prompt) conveniences are now listed, customizable, and grouped under Terminal.
- Shortcuts: Split pane down now matches Split pane right for non-terminal tabs.
- Shortcuts: added tests for key matching, terminal-collision detection, and registry integrity (no duplicate ids or bindings).

---

## [1.6.5]

- Radio: fixed "Playback rejected (NotSupportedError)" on every station - the CSP media-src allowed SomaFM hosts but not the local icecast proxy URL (http://127.0.0.1) that the audio element actually loads; media-src now allows the proxy, localhost, and SomaFM.
- Build: restored `http://127.0.0.1:*` in the CSP connect-src - it was silently corrupted to a literal `http://*********:*` (dead entry, matches nothing) by an earlier commit.
- Terminal: fixed the blank first terminal when opening one from the StartPage on a cold start (close+reopen used to fix it) - pwsh's DSR cursor query lands in the dormant ring while the renderer slot is still waiting on the font gate, which disarmed the 1.5s CPR reply; first-output classification now runs on both delivery paths and the CPR reply falls back to a truthful 1;1 position when no term buffer exists yet.
- Tests: radio stop teardown no longer triggers an unhandled promise rejection outside Tauri.

---

## [1.6.4]

- Terminal: fixed the intermittent blank first pane — pwsh/PSReadLine blocks on a DSR cursor query (`\x1b[6n`) whose reply intermittently never lands; nudges are no longer disarmed by control-only output and a truthful synthetic CPR reply unblocks the shell (1.5s for the exact signature, 6s last resort).
- Git Graph: commit popover shows the full commit message body (Description section).
- Tabs: ai-diff tab closes on approve/reject (no more lingering tabs).
- Radio: no auto-resume on launch — playback only on explicit action; live ice6 stream URLs.
- Radio: CSP media-src allows SomaFM stream hosts.
- Radio: WebView2 refused live Icecast streams — added a Rust-side local proxy that re-frames the stream as clean chunked HTTP/1.1.
- Radio: Stop playback item in the station picker (keeps the selection).
- Radio: volume is now inline in the status bar — the speaker icon toggles mute directly and a thin slider reveals on hover (no more popover); default volume is 40%; stop moved to its own inline button.
- Build: esbuild postinstall approval via package.json.
- Build: removed placeholder pnpm-workspace.yaml that broke every pnpm command.

---

## [1.6.3]

- Radio: fix statio picker fail
- Radio: the marquee is now centered in the status bar; the pill opens the station picker, and the speaker icon is a mute toggle with a volume slider.
- Header: removed the split-terminal button — splitting lives in the tab context menu and keyboard shortcuts.

---

## [1.6.2]

- AI: message timestamps — messages are stamped with `createdAt` at first persist; 
- AI: session list rows show compact relative ages (just now / 5m ago / yesterday / Oct 3) with the full local time on hover
- Session picker: bounded, scrollable menu fix
- Tabs: fixed new terminals spawning in the previous project after switching projects — the remembered terminal cwd outlived the project switch; a new terminal on a fresh project's StartPage now inherits the current project root.
- Radio: new opt-in SomaFM radio in the status bar (General settings → Mood) — a bounded now-playing marquee with a station picker (12 curated channels). Every operation is fail-safe: a dead stream or offline network degrades to a quiet unavailable state and never blocks or crashes the app.
- AI: `play_radio`, `stop_radio`, and `radio_list_stations` tools — the agent can pick a station by name or genre ("put on something ambient") and drive the same player as the status-bar widget.

---

## [1.6.1]

- Tabs: project open closes all tabs, kills all terminal sessions, and shows the StartPage. No terminal is auto-spawned on project open or launch.
- AI: fixed incorrect tool name in the Windows instructions; added multi-edit usage rules and reduced to-do update frequency in agent guidance.
- UI: slash commands show the `/` prefix in the command picker, chips, and submit path; `#` is reserved for snippets.
- Tools: multi_edit skips identical old/new edits instead of rejecting the batch; all-no-op batches error without touching the file; a stale-read guard bounces the call when the file changed since the model's last read.
- Tools: todo_write normalizes shape mistakes (duplicate ids, multiple in-progress items, empty titles) and reports repairs instead of failing the call.
- AI: the `<env>` block carries a verified environment inventory — real agent shell + version and installed/absent tool lists, probed once per launch on the Rust side (new `fs_env_inventory` command). Replaces the hardcoded `shell: powershell` assumption.
- AI: write tools mark the project for verification; when a run settles, KAI runs the project's verify command once (`package.json` verify script, `tsc --noEmit`, or `cargo check`) and a failed check wakes the agent with the exact errors as a new message. No per-write latency; no checks on half-edited states.
- Windows: Settings (and any section — General, Sandbox, MCP) opens again — the WebView2 Ceto voice fix was applied to the main window only; a second webview on the same user-data folder with mismatched browser arguments fails with ERROR_INVALID_STATE (0x8007139F), leaving an invisible window that every later click only focused. Both webview builders now share one `WINDOWS_BROWSER_ARGS` constant, and a hidden leftover settings window is destroyed and recreated on open instead of focused.
- AI: a session with a malformed tool part (empty tool name and empty call id, emitted by the SDK when a tool call fails to parse) is recoverable again — the poison part converted to an empty `tool_call_id` and every provider rejected the whole request, permanently: the part lives in persisted history, so Retry re-sent it every time. Malformed tool parts are now dropped before conversion, and the post-conversion sanitizer removes any call/result pair with an invalid or orphaned id.

---

## [1.6.0]

- AI: `look_at_screen` delivers screenshots as image parts; unsupported providers fall back to OCR text.
- AI: `generate_image` results are stripped from model-bound history.
- Tabs: project open switches the workspace and closes the previous project's tabs, with confirmation when editors are dirty.
- Voice: disabled the WebView2 Ceto speech service that 403s in WebView2 Runtime 153+ (WebView2Feedback #5724).
- Editor: word wrap on by default.
- Settings: dialog always opens centered; excluded from window-state save/restore.
- Explorer: hidden files visible by default.
- Office files: read support for DOCX (rich preview) and XLSX/XLSM/XLSB/XLS/ODS (grid preview) in the editor; `read_file` and attachments parse spreadsheets to TSV text.
- Images: new `convert_image` tool — PNG/JPEG/WebP/BMP/GIF conversion, JPEG quality, aspect-preserving downscale, alpha flattened to white.
- Images: `convert_image` operations pipeline — resize, crop, rotate, flip, blur, sharpen, brighten, contrast, hue rotate, grayscale, invert.

---

## [1.5.9]

- Tabs: project open (hamburger > Recent, "Open with KAI") spawns a terminal tab in the project.
- Terminal: blank pane after "+ > New Terminal can no longer wedge — stale hasSlot flag rolls back; render watchdog retries.
- Tabs: close button shown on the last tab.
- UI: "Format Document" menu entry on one row.
- Tabs: "Close others" in the tab context menu.
- Editor: CodeMirror's built-in search bar no longer appears on Ctrl+F; query re-synced before every navigation.
- SCM: git panel refreshes on editor saves and finished terminal commands (OSC 133), debounced.

---

## [1.5.8]

- Tabs: StartPage replaces the launch auto-spawn; closing the last tab is a legal state.
- Tabs: project open keeps every open terminal alive; only local ↔ WSL env switch resets.
- AI: cloud stalls retry automatically (fresh connection), capped at 2 consecutive attempts.
- Voice: mic usable while the agent runs — mid-run recordings land in the steering queue.
- SCM: Open-PR button gated to feature branches; PR base derived from the remote's default branch.
- Windows: paste no longer triggers a stuck native permission prompt — CLIPBOARD_READ allowed in the webview.
- UI: auto-approved tools use the standard dot indicator.
- AI: independent run_subagent calls batch in one step and run concurrently.
- Voice: ⌘/Ctrl+M toggles voice input from anywhere.
- AI: /compact elides tail tool outputs over 500 chars; context ring stays under 100%.

---

## [1.5.7]

- AI: local models that stall at high context recover automatically — endpoint-aware watchdog budgets (10/4 min local, 5/2 cloud), auto-compact, in-session retry.
- Voice: hands-free mode — stopping voice capture submits the transcription under auto-approve.
- Voice: listening/transcribing status moved into the input placeholder.
- AI: slash commands show their outcome under the input bar.
- AI: `/goal` discoverable in the `#` picker and works from both `/` and `#`.
- AI: PowerShell quote-mangling recovery hints cover child-interpreter truncation errors.
- AI: multi-line commit messages go through `write_file` → `git commit -F` on the first try.
- SCM: Publish button enabled on unpublished branches; ahead counted against the default remote's HEAD.

---

## [1.5.6]

- Fixed: updater popup showed no release notes since 1.5.3 — both note parsers accept flat bullets.
- Fixed: voice error banner pushed Dismiss off-screen on long errors.
- AI: `bash_run` timeout ceiling 300s → 1000s; build/cargo/tsc auto-timeout 600s.

---

## [1.5.5]

- AI: `/compact` resets context in place; LM Studio default context budget 32k → 128k.
- AI: agents can register MCP servers (`mcp_add_server` / `mcp_list_servers`).
- SCM: UI-created branches can be published (push -u) and a PR page opened for GitHub/GitLab/Bitbucket.
- AI: PDF/DOCX attachments extract real text (pdfjs/mammoth) via the + button.
- AI: PowerShell quoting guidance in prompt and tool schema; recovery hint on parse errors.
- Fixed: MCP Extensions panel showed literal `Loading…` while the registry loaded.

---

## [1.5.4]

- AI: `look_at_screen` — agent vision on your displays; OCR fallback for text-only models; every capture needs approval.
- AI: local vision models receive the image, detected from the runtime model name.
- AI: Settings → Models Vision override (Auto/On/Off) for local endpoints.
- AI: fixed mid-stream React #185 render-loop crash during multi-tool auto-approve.
- AI: `look_at_screen` cross-platform — macOS permission string, Linux bundle deps, CI build lists.
- Terminal: fixed blank pane on project reopen — renderer bind rolls back and retries.
- Voice: removed bundled local Whisper engine — OpenAI API (whisper-1) with browser Speech API fallback.

---

## [1.5.3]

- Editor: right-click menus no longer stack.
- AI: fixed zombie "agent running" state from stale approval cards; image attachments survive the redirect.
- Git: panel refresh fetches from the remote; pull reports what arrived.
- AI: project memory loads the newest tail of MEMORY.md with a truncation notice.
- AI: fixed mid-stream React #185 crash — approvals defer one macrotask each.

---

## [1.5.2]

- AI: `display_image` elides base64 from tool cards.
- AI: `display_image` and injected commands fall back to the most recent terminal tab.
- AI: base64 tool-call payloads elided from model context after the call.
- AI: same payloads elided from session persistence (512KB store cap).

---

## [1.5.1]

- AI: image attachments no longer vanish on text-only models — swap at request time; transcript keeps the thumbnail.
- AI: fixed attachment extraction (`data:` URLs, absolute temp paths, extension detection); Rust-side OCR cached per image.
- AI: previously-attached images render as placeholder chips after restart.
- AI: amber hint when attaching an image to a model without vision.

---

## [1.5.0]

- Editor: "Format Document" / "Format Selection" with language detection by extension.
- Editor: prettier in-process for JS/TS/JSON/HTML/CSS/Markdown/YAML/GraphQL; `black` for Python when on PATH.
- Editor: selection formatting restores the selection; disabled rows for unsupported extensions.

---

## [1.4.2]

- Voice: selectable local Whisper models (tiny/base/small, English or multilingual); CPU-friendly catalog; timeout scales with recording length; all-cores inference.

---

## [1.4.1]

- Fixed: multi-instance support.

---

## [1.4.0]

- SCM: branch list, switch/create/delete.
- SCM: merge-conflict banner with per-file line locations.
- AI: "Ask KAI to resolve" on the conflict banner.
- AI: session merge (fork into another); "shadow session" relabeled "detached copy".
- AI: watch wake-ups queued while the agent is mid-turn.
- Fixed: stale/missing project memory; memory writing to the detached copy.
- Fixed: blank terminals on project open (ConPTY teardown drain).

---

## [1.3.9]

- Fixed: React #185 render-loop error.

---

## [1.3.8]

- Fixed: in-app updates on Windows — kill-on-close Job Object no longer kills the NSIS installer.
- Fixed: DSML middleware stream stall watchdog.

---

## [1.3.7]

- OpenRouter model list persisted and seeded at startup; failed syncs retry. GLM 5.3 / Flash / FlashX added.
- Error card decodes raw provider errors with a Retry button; frontend errors logged to file.
- About page shows real process uptime.
- Sandbox: dropped the detection-only Docker/devcontainer row.

---

## [1.3.6]

- Added: agent sandbox — policy (`off` / `readOnly` / `workspaceOnly`), OS confinement (bubblewrap / Seatbelt / `kai-sandbox` WSL distro), shadow sessions (conflict-safe merges, 2 GiB cap).
- Added: sandbox badge in the AI session header.
- Fixed: watch results wake the agent when idle.
- Fixed: sandbox gating false-positives on everyday commands.
- Fixed: shadow merge never writes the shadow's `.git` over the real repository.
- Fixed: gitignored build outputs no longer bloat shadow copies.

---

## [1.3.5]

- Checkpoints moved to `~/.kai/`; steering no longer swallowed mid-run; agent shell no longer AV-flagged; context ring matches compaction thresholds; ResizeObserver leak and estimateTokens storm fixed; health counters in About; editable save_memory approvals.

---

## [1.3.4]

- Fixed: Windows double-terminal trigger guard.
- Fixed: image/video rendering in editor; OCR extraction is explicit.

---

## [1.3.3]

- Case-insensitive workspace identity; session-migration backup; startup sweep of stale per-instance artifacts; window title shows the project name; markdown/UI polish.

---

## [1.3.2]

- Multi-instance support — per-process WebView2 profiles, logs, tmp files; per-project sessions and window geometry.

---

## [1.3.1]

- Added: git stashes — list, apply, pop, drop, stash-all.
- Fixed: tool output hides internal fence markers; markdown headings/rules/tables render; fetch/pull/push reliability; `.kai/` gitignored.

---

## [1.3.0]

- Added: privilege-elevated command execution (sudo/runas/UAC); private terminal; agent security hardening.
- Fixed: stop button halts the agent; runaway agents auto-stop; local tokens/sec estimate; compaction notice shown once; sticky focus outlines; commit-signing approvals honored under auto-approve; dead shell recovery; issue-prefill URL length.

---

## [1.2.9]

- Added: one-click issue reporting with logs and crash snapshots; copy-diagnostics button (redacted).
- Changed: image/video generation no longer blocks the chat; ComfyUI video duration defaults 5s.
- Fixed: window title shows `KAI — <project>`.

---

## [1.2.8]

- Fixed: README/markdown preview images render; no console flash opening General settings on Windows; explorer drag-drop inserts relative paths.

---

## [1.2.7]

- Added: local Whisper voice transcription with Silero VAD; optional GPG commit signing; explorer multi-select; drag-drop to terminal.
- Changed: removed AI inline autocomplete.
- Fixed: terminal no longer blanks on heavy startup; badge count tracks the active panel; menu naming.

---

## [1.2.6]

- Fixed: git push/pull error pill capped to short actionable summaries.
- Fixed: watch notifications rendered as markdown via Streamdown.
- Fixed: PowerShell CLIXML decoded in watch output.

---

## [1.2.5]

- Fixed: README images inlined as `data:` URLs in markdown preview; CSP `img-src` widened.
- Fixed: list items not classified as ASCII art.
- Fixed: streaming renders throttled ~12fps (was O(n²) per token).
- Fixed: sessions with an ignored tool approval recover on load.

---

## [1.2.4]

- Fixed: updater dialog scrolls within a capped height; release notes render as markdown.

---

## [1.2.3]

- Fixed: PTY exit deadlock; SSRF bypass via IPv4-mapped IPv6; orphaned shell children killed on timeout; OCR output stem; UNC path canonicalization; MCP stdio quoting on Windows; session races; empty text-block bubbles; session dropdown hydration; updater notes source; stop line suppression; snippet picker scroll; Groq reasoning_effort.

---

## [1.2.2]

- Added: MCP child stderr piped, logged, and forwarded — spawn and exit details logged.
- Fixed: Escape in editor/terminal no longer stops the agent; Git Graph opens the pinned project's history; Stopped status shows a precise finish reason; same-file edits serialized by a per-path mutation lock; MCP stderr truncation no longer panics on multi-byte boundaries.

---

## [1.2.1]

- Added: plain-text table copy; provider errors unwrapped to HTTP status and body; inline session rename; branch pill links to GitHub.
- Fixed: terminal `cd` no longer resets the workspace root (pinned to launch dir); agent continues after compaction with an explicit TASK NOT COMPLETE directive; orphaned thinking markers stripped; ASCII art detection widened; pull no longer double-fetches and forces a merge commit; status pill wraps.

---

## [1.2.0]

- Added: universal file extraction (archives, audio metadata, image dimensions + OCR); text-only model fallback for attachments; updater popup reads CHANGELOG.md.
- Fixed: OCR degrades cleanly without tesseract; session title strips snippet markup; clippy cleanups.

---

## [1.1.9]

- Fixed: internal `_effect`/warning fields stripped from tool results before the model sees them (caused premature stops).
- Added: thinking toggle wired for OpenAI-compatible local models.

---

## [1.1.8]

- Added: nonce-delimited prompt-injection fences around tool output; typed tool outcome statuses (EffectStatus); watch system with condition DSL; four-tier output guard (injection, role, meta, camouflage); trajectory model decoupling persistence from UIMessage; tool irreversibility registry; per-model thinking toggle in the status-bar picker; background shell owner scoping.
- Fixed: normal tool denial no longer aborts the run; dead terminal on project open retried.

---

## [1.1.7]

- Fixed: DSML tool-call leakage on DeepSeek V4 (structural tag matching); `</thinking>` variants handled in the renderer; "Run edited" no longer re-runs the original; `batch_edit` CRLF support; CI clippy `as_chunks`.

---

## [1.1.5]

- Added: auto-fill commit message for single-file changes.
- Fixed: terminal typing sluggish under spawn lock; DSML variants and entity decoding; multi-edit retries per-edit on batch failure; edited commands injected into the PTY directly; SCM ghosted files after commit; Pull handles diverged branches (non-ff merge); native window title; CI clippy cfg gates.
- Changed: SCM status pill restyled.

---

## [1.1.4]

- Added: editable shell-command approval cards.
- Fixed: DeepSeek V4 DSML tool calls on OpenRouter via stream middleware.

---

## [1.1.3]

- Added: per-model thinking modes with provider mappings.
- Fixed: UI freeze from O(n) regex per token; fork uses live messages; Windows voice permissions; stop releases pending approvals; long-context degrader drops old reasoning traces; sessions filtered by workspace root.

---

## [1.1.2]

- Added: `.kai/rules/` ancestor discovery with path-scoped frontmatter; automatic edit checkpoints and `checkpoint_undo`; auto-memory (`save_memory` tool); multi-file atomic `batch_edit`; OSC 1337 `display_image` and parser; agent hooks (`.kai/hooks/`); smart file context auto-attach.
- Fixed: poison-tolerant grep workers; thread spawns return Err; dead code and silent catches logged.

---

## [1.1.1]

- Fixed: tool-call leak after auto-approve toggle; PowerShell `-EncodedCommand` for inline node; multi-edit CRLF corruption.

---

## [1.1.0]

- Fixed: model persistence across workspace switches; title bar shows the project name; attachments counted in token estimates; ESC closes the mini-window only while busy; double-escaped regex; tab drag jitter; nested code fences.

---

## [1.0.9]

- Fixed: denied tool calls no longer retried by the agent; Escape `defaultPrevented` check; PTY/renderer/MCP memory leaks (WebGL dispose, nudge timers, channel handlers, background drop threads).

---

## [1.0.8]

- Added: project folder name in the title bar.
- Fixed: unknown model IDs in saved sessions fall back instead of crashing; missing registry models added; sessions filtered per workspace; stop button active during approvals; native folder picker.

---

## [1.0.6]

- Fixed: store load deserializes only the session list; messages lazy per session; 512KB truncation guard on save.

---

## [1.0.5]

- Fixed: AI panel and mini-window close together; single toggle owns both.

---

## [1.0.4]

- Fixed: agent button opens and closes both windows; TPS pill Infinity guard; dynamic model pricing registration; redundant close button removed.
- Changed: TPS is a separate pill; Privacy/Browse removed from the new-tab menu.

---

## [1.0.3]

- Fixed: agent button is a proper open/close toggle.

---

## [1.0.2]

- Fixed: palette themes auto-derive sidebar/chart/radius variables; theme clearing only removes what was set; redundant applies and self-echoes skipped.

---

## [1.0.0]

- Added: auto-sync OpenRouter model list; latest model additions (GPT-5.6, Claude Opus/Sonnet/Fable 5, Gemini 3.6 Flash, Kimi K3, MiniMax M3, Qwen 3.7 family, and more); sequential approval queue (one interactive, rest queued); leaked tool-call detection with correction nudge; secret-path deny-list on read and write with canonical-path re-check; poison-tolerant state locks.
- Fixed: Stop button cancels running shell commands (`abortSignal`); dangling `<thinking>` regex no longer truncates responses (negative lookahead); `->` operators no longer stripped from code blocks.

---

## [1.0.1]

- Fixed: text no longer truncated after `>` in responses; OpenRouter dynamic models register their real context limits; six model context limits corrected; duplicate GLM 5.2 entries removed; custom instructions textarea bounds; ASCII/Unicode diagrams fenced.

---

## [0.9.5]

- Added: tab split view (all tab kinds) and draggable tabs; subagent step limit exposed in settings (24 default).
- Fixed: `cd` into a subdirectory keeps the chat session; plan-mode system message concatenation; `<thinking>` tags rendered as reasoning pills; editor selection visibility; folder-delete confirmation via ref; prompt redraw on no-output processes.

---

## [0.9.39]

- Fixed: tool-call inputs sanitized to objects before send; orphaned tool_use without tool_result stripped; stuck shell commands force-closed after 3s on cancel; denied-tool-call retry rule in the prompt; chat text wraps.

---

## [0.9.38]

- Fixed: all approval cards clickable during fast edits; Windows folder delete/rename with backslash paths; table download disabled in the webview; chat auto-scrolls on user messages.
- Changed: agent identity decoupled from the persona name.

---

## [0.9.37]

- Fixed: agent stopped before injecting steering messages (orphaned tool_use blocks).

---

## [0.9.36]

- Added: dedicated MCP Settings panel; Snippets settings panel; lazy-loaded settings sections.
- Fixed: MCP store hydration on settings reopen.
- Docs: Claude Code CLI guide in README.

---

## [0.9.35]

- Fixed: `GIT_ASKPASS`/`SSH_ASKPASS` no longer blanked — credential helpers work; terminal CR fallback.

---

## [0.9.34]

- Added: per-project model memory; Save / Save All in the File menu; themed AI input context menu.
- Fixed: Windows startup prompt (ConPTY settle + resize nudge); summarization loop; Anthropic empty-image payloads; Opus context limits; input bar expansion; unstage icon.

---

## [0.9.33]

- Fixed: unsafe transmute replaced with `Arc<AtomicBool>`; per-session CWD sentinel token; PTY final output join deadline 500ms; TodoStrip effect dependency.
- Added: shell resource caps (32 sessions, 16 background).
- Improved: push `expect`, WebGL logging, shared `djb2` hash module.

---

## [0.9.32]

- Added: regex text search in the file-tree explorer with files/content toggle, case sensitivity, inline previews, click-to-line navigation; merge-conflict detection disables Commit and Generate; isolated settings modals.
- Fixed: commit-message generation static imports.

---

## [0.9.31]

- Added: File dropdown menu (New/Open/Recent project, settings shortcuts); native directory picker command per platform.
- Fixed: shortcuts button in the header; DWM shadow disabled on the settings window; clippy `needless_borrows`.

---

## [0.9.30]

- Added: File dropdown menu — New Project, Open Project, Recent (10), settings section shortcuts; platform-agnostic native `pick_project_folder` command.
- Fixed: settings window DWM shadow (thin border).

---

## [0.9.29]

- Added: workspace-scoped AI sessions; deferred hydration until the workspace root resolves; background project claiming for legacy chats; LaTeX arrow token translation.
- Fixed: boot-time session races.

---

## [0.9.28]

- Added: mic and attachment buttons moved to the input bar; local loopback bypasses in the preview proxy; enforced proxy percent-encoding.
- Fixed: mini-window margins standardized; mic-before-add button order.

---

## [0.9.27]

- Added: assistant copy button; project memory guide in README.
- Fixed: expanded chat margins symmetric; header clamp; input-bar padding; fork button alignment.

---

## [0.9.26]

- Fixed: tool-call stripping resilient to unclosed tags.
- Added: README revamp — features, personas, LM Studio and MCP setup guides.

---

## [0.9.25]

- Added: "Open in Live Preview" for .html files (http-server on 5500 + preview tab); auto-close of preview tabs on server stop; inline user image previews.
- Fixed: server port flag for the address-bar stop button.

---

## [0.9.24]

- Fixed: `blob:` in CSP `frame-src` unblocks the PDF viewer.

---

## [0.9.23]

- Fixed: `npx` commands get `--yes`; long commands wrap in tool cards.

---

## [0.9.22]

- Added: Game-of-Life thinking spinner; Escape interrupts in-flight runs and background shells.

---

## [0.9.21]

- Fixed: links open natively via the opener plugin; redundant safety dialog removed.

---

## [0.9.20]

- Added: editable built-in personas with reset; "Assistant" general-purpose agent.
- Fixed: agents view Zustand infinite loop (blank panel).

---

## [0.9.19]

- Added: clipboard image pasting into the AI input; inline upload previews; MCP registry `streamable-http` → `sse` mapping.

---

## [0.9.18]

- Fixed: local model dropdown race ("No models found" before resolution).

---

## [0.9.17]

- Fixed: input-bar height locked to 42px (flush split panel); leaked JSON tool calls and thought markers sanitized.

---

## [0.9.16]

- Added: auto-healing edit guards (hash checks replaced with match-and-apply); stop button embedded in the todo strip; todos auto-complete and dismiss.

---

## [0.9.15]

- Added: `convert_to_pdf` tool (md/txt/docx → PDF) backed by `fs_write_file_bytes`.

---

## [0.9.14]

- Added: Z.ai (GLM) as a first-class provider; Qwen 3.7 Max / Plus models.

---

## [0.9.13]

- Added: custom selection-aware context menu (copy/paste, split layouts, Ask Kai); spellcheck toggles.

