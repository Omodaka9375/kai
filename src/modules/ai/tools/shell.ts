import { tool } from "ai";
import { z } from "zod";
import { native } from "../lib/native";
import { checkShellCommand, powerShellFileSurgeryHint, powerShellBackslashQuoteHint, powerShellBashDollarHint } from "../lib/security";
import { IS_WINDOWS } from "@/lib/platform";
import { checkShellSandbox, sandboxConfinement } from "../lib/sandbox";
import { withExclusiveLock } from "../lib/mutationLock";
import { nativeForContext, sandboxOverrideForContext, type ToolContext } from "./context";
import { vaultEnvSchema } from "./vault";
// Deep import, not the workspace barrel (chatStore imports this module; the
// barrel drags ProjectRail -> groupChatStore into chatStore's eval before its
// own module bindings are initialized — TDZ boot crash. See chatStore.ts).
import { currentWorkspaceEnv } from "@/modules/workspace/env";
import { workspaceScopeKey } from "@/modules/workspace/env";

/**
 * Per-session lazy shell-session id. The agent gets one persistent shell per
 * chat session, so cwd survives across tool calls (cd, mkdir+cd, etc).
 *
 * Each entry carries a generation counter so delayed-close timeouts from
 * `cancelAllShellSessions` can never close a replacement session that got
 * the same numeric Rust id.
 */
const sessionShells = new Map<string, {
  promise: Promise<number>;
  generation: number;
  native: ReturnType<typeof nativeForContext>;
}>();
let shellGeneration = 0;

/** Cancel all running shell session commands. Called on agent stop. */
export function cancelAllShellSessions(sessionId?: string): void {
  for (const [key, entry] of sessionShells) {
    if (sessionId && key !== sessionId && !key.startsWith(`${sessionId}:`)) continue;
    void entry.promise.then((id) => {
      void entry.native.shellSessionCancel(id).catch((e) => {
        console.debug("shellSessionCancel failed during cancelAllShellSessions:", e);
      });
      // The registry entry is cleared below immediately. Close this RETIRED
      // native session after a grace period even when a replacement exists;
      // checking for the same map entry made this fallback unreachable and
      // leaked every interrupted native shell.
      setTimeout(() => {
        void entry.native.shellSessionClose(id).catch((e) => {
          console.debug("shellSessionClose after cancel failed:", e);
        });
      }, 3000);
    }).catch((e) => { console.debug("shell session open failed during cancellation:", e); });
  }
  // Also clear the session map so the next agent run creates a fresh shell
  // instead of reusing the stuck one.
  if (sessionId) {
    for (const key of sessionShells.keys()) {
      if (key === sessionId || key.startsWith(`${sessionId}:`)) sessionShells.delete(key);
    }
  } else {
    sessionShells.clear();
  }
}

/** Cancel the ACTIVE foreground command in this chat session. Safe when no
 *  command is running: native cancellation is a no-op for an idle shell.
 *  Resolves once the cancel request has been issued (not after a potentially
 *  hung native wait), so the UI can always offer a responsive Stop action. */
export async function stopCommand(sessionId: string): Promise<void> {
  const key = workspaceSessionKey(sessionId);
  const entry = sessionShells.get(key);
  if (!entry) return;
  const id = await entry.promise;
  await entry.native.shellSessionCancel(id);
  // Same fallback as agent-wide stop: if native cancellation cannot reap a
  // wedged child, retire the persistent session rather than leaving the next
  // command stuck behind it. Never close a replacement shell id by accident.
  setTimeout(() => {
    const current = sessionShells.get(key);
    if (current?.generation === entry.generation) {
      sessionShells.delete(key);
      void entry.native.shellSessionClose(id).catch((error) => {
        console.debug("shellSessionClose after stop failed:", error);
      });
    }
  }, 3000);
}

/** Close and remove the shell session for a deleted chat session. */
export function closeShellSession(sessionId: string): void {
  // Session keys are workspace-scoped; scan for any key starting with the
  // session id since we don't know the workspace scope at deletion time.
  for (const [key, entry] of sessionShells) {
    if (key === sessionId || key.startsWith(`${sessionId}:`)) {
      void entry.promise.then((id) => entry.native.shellSessionClose(id)).catch((e) => { console.debug("shellSessionClose failed during closeShellSession:", e); });
      sessionShells.delete(key);
    }
  }
  // Reap background processes owned by this session.
  void native.shellBgReap(sessionId).catch(() => {});
}

async function getSessionShell(
  sessionId: string,
  cwd: string | null,
  client: ReturnType<typeof nativeForContext> = native,
): Promise<number> {
  const existing = sessionShells.get(sessionId);
  if (existing) return existing.promise;
  const promise = client.shellSessionOpen(cwd);
  // `existing` is falsy here (we returned above if truthy), so create new.
    const generation = ++shellGeneration;
  sessionShells.set(sessionId, { promise, generation, native: client });
  return promise;
}

function retireSessionShell(key: string, id: number): void {
  const entry = sessionShells.get(key);
  sessionShells.delete(key);
  if (!entry) return;
  void entry.promise.then((openedId) => {
    if (openedId === id) return entry.native.shellSessionClose(openedId);
  }).catch(() => {});
}

function workspaceSessionKey(sessionId: string, env = currentWorkspaceEnv()): string {
  return `${sessionId}:${workspaceScopeKey(env)}`;
}

/**
 * Package-manager commands that are NOT dev servers — install, build, test,
 * lint, etc. Checked BEFORE dev-server patterns to avoid false positives
 * (e.g. `pnpm add @next/dev-utils` matching `\bdev\b`).
 * Not anchored with ^ so chained commands like `cd project && pnpm install`
 * are also recognized.
 */
function isPackageManagerForegroundCommand(cmd: string): boolean {
  const lower = cmd.toLowerCase();
  return /\b(npm|pnpm|yarn|bun)\s+(add|install|i|ci|remove|uninstall|up|update|upgrade|link|dedupe|build|run\s+build|test|run\s+test|lint|run\s+lint|typecheck|run\s+typecheck|format|run\s+format|check|run\s+check|run\s+preview|pack|publish|exec|dlx|why|ls|list|outdated|audit|prune|rebuild|clean)\b/.test(
    lower,
  );
}

/** Default timeout override for slow-but-foreground commands (seconds). */
function slowCommandTimeout(cmd: string): number | undefined {
  const lower = cmd.toLowerCase();
  // Package install commands — network I/O, can take 2+ minutes.
  if (/\b(npm|pnpm|yarn|bun)\s+(add|install|i|ci|update|upgrade)\b/.test(lower)) return 120;
  // Build commands — Rust/TS compilation can take 5+ minutes.
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b/.test(lower)) return 600;
  if (/\b(cargo\s+build|cargo\s+test|tsc)\b/.test(lower)) return 600;
  // Test commands — vitest/jest boot a per-file worker pool (node_modules
  // resolution alone is 30-60s cold) and a full suite can easily exceed 2
  // minutes through the pnpm -> node -> runner chain. 300s matches the
  // class of work, not the optimistic median (same reasoning 8a58c89
  // applied to builds: an undersized timeout kills the runner mid-test and
  // loses ALL collected output).
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|typecheck|check)\b/.test(lower)) return 300;
  // Bare runner invocations too (vitest run, jest).
  if (/\b(vitest|jest)\b/.test(lower)) return 300;
  // Network-heavy git operations — push/fetch/pull/clone can take minutes
  // on large repos or slow remotes. The old 30s default (now 120s) killed
  // these mid-transfer and the agent only ever saw partial output
  // (2026-11-03 report: "when a command takes long the model seems to
  // forget what it was doing").
  if (/\bgit\s+(push|fetch|pull|clone)\b/.test(lower)) return 300;
  // Downloads and pip installs — bounded by network speed, not work.
  if (/\b(curl|wget)\b/.test(lower)) return 120;
  if (/\b(pip|pip3)\s+(install|-m\s+pip\s+install)\b/.test(lower)) return 120;
  return undefined;
}

/**
 * MEGA-CHAIN DETECTION (2026-11-06 report): agents combine
 * install + build + test into ONE command (`pnpm install; pnpm build;
 * pnpm test`). One chain = the SUM of all stages' timeouts (120+600+300 =
 * up to 20 minutes) of an un-stoppable foreground run; a timeout kills the
 * whole thing with only partial output, and the agent's retry habit is to
 * re-run the SAME combined command. Each stage belongs in its OWN
 * bash_run call: separate timeouts, separate outputs, and a failure in
 * stage 1 stops the chain before stages 2-3 burn time.
 */
export function megaChainHint(command: string): string | null {
  const chain = /(?:;|&&|\|\||\|)\s*/;
  // Split on shell separators (rough - good enough for detection; strings
  // containing separators are the false-positive risk we accept).
  const segments = command.split(chain).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (segments.length < 2) return null;
  const isInstall = (s: string) => /\b(npm|pnpm|yarn|bun)\s+(add|install|i|ci|update|upgrade)\b/.test(s) || /\b(pip|pip3)\s+install\b/.test(s);
  const isBuild = (s: string) => /\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b/.test(s) || /\b(cargo\s+build|tsc)\b/.test(s);
  const isTest = (s: string) => /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|typecheck|check)\b/.test(s) || /^(?:\s*)(?:npx\s+)?(vitest|jest|pytest)\b/.test(s) || /\bcargo\s+test\b/.test(s);
  const kinds = new Set<string>();
  for (const s of segments) {
    // ONE kind per segment, first match wins: `pnpm add vitest` is an
    // INSTALL (the vitest token is a package name, not a test invocation).
    // isInstall is checked FIRST precisely because installs may name
    // build/test packages in their args.
    if (isInstall(s)) kinds.add("install");
    else if (isBuild(s)) kinds.add("build");
    else if (isTest(s)) kinds.add("test");
  }
  if (kinds.size < 2) return null;
  return (
    "This command chains multiple slow stages (" +
    [...kinds].join(" + ") +
    ") into ONE run. That multiplies the timeout (each stage gets the chain's FULL budget), a failure in a later stage loses everything before it, and the user cannot stop a 20-minute mega-run except by killing it. Split into SEPARATE bash_run calls - one stage per call (install first, then build, then test) - so each gets its own timeout and output, and a stage-1 failure stops the chain."
  );
}

/** Detect commands that are long-running dev servers / watchers. */
function isDevServerCommand(cmd: string): boolean {
  // Package manager foreground commands are not servers — never block them.
  if (isPackageManagerForegroundCommand(cmd)) return false;
  const lower = cmd.toLowerCase().trim();
  // More specific patterns: require package-runner context or standalone
  // server binaries. Bare `\bdev\b` and `\bstart\b` were too broad.
  const DEV_PATTERNS = [
    /\b(npm|pnpm|yarn|bun)\s+(run\s+)?dev\b/,
    /\b(npm|pnpm|yarn|bun)\s+(run\s+)?start\b/,
    /\b(npm|pnpm|yarn|bun)\s+(run\s+)?serve\b/,
    /\b(npm|pnpm|yarn|bun)\s+(run\s+)?watch\b/,
    /\bnext\s+dev\b/,
    /\bvite\b(?!.*build)/,
    /\bgatsby\s+develop\b/,
    /\bng\s+serve\b/,
    /\bflask\s+run\b/,
    /\buvicorn\b/,
    /\bgunicorn\b/,
    /\bnodemon\b/,
    /\btsx\s+watch\b/,
    /\bcargo\s+watch\b/,
    /\blive-server\b/,
    /\bhttp-server\b/,
    /\btailwindcss.*--watch\b/,
  ];
  return DEV_PATTERNS.some((re) => re.test(lower));
}

/** Detect interactive commands that prompt for input (stdin is null so they hang). */
function getInteractiveCommandHint(cmd: string): string | null {
  const lower = cmd.toLowerCase().trim();
  // npm/pnpm/yarn create / init scaffolders
  if (
    /\b(npm|pnpm|yarn|npx|bunx?)\s+(create|init)\b/.test(lower) ||
    /\b(npx|bunx?)\s+create-/.test(lower)
  ) {
    return `"${cmd}" is interactive and will hang (stdin is not connected). Instead, write the project files directly using write_file — create package.json, index.html, src/main.jsx, vite.config.js, etc. manually. This is faster and more reliable than running a scaffolder.`;
  }
  // Other known interactive commands
  if (/\b(vim|nano|less|more|top|htop|man)\b/.test(lower)) {
    return `"${cmd}" is interactive and cannot run in this shell (no TTY). Use non-interactive alternatives.`;
  }
  return null;
}

const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/**
 * Bound how much of a stream actually reaches the model's context. The Rust
 * capture cap (MAX_OUTPUT_BYTES = 256 KiB) protects the host's memory, but
 * streaming even a fraction of that into a turn is what "the agent eats a
 * huge amount of context/time on a verbose command" really is. A failed
 * build's useful signal is at the HEAD (the command + first error) and the
 * TAIL (the summary / final error), never the middle — so keep both ends and
 * elide the centre with an explicit marker (same head+tail discipline as
 * grep/read_file truncation). `elided` reports how many chars were dropped so
 * callers can flip the `truncated` flag and say so honestly.
 *
 * Defaults: 8 KiB head + 8 KiB tail per stream (~4k tokens worst case),
 * well above any normal `git status` / single test file yet far below a
 * runaway `cat` of a generated bundle.
 */
export function capOutputForContext(
  s: string,
  head = 8192,
  tail = 8192,
): { text: string; elided: number } {
  if (s.length <= head + tail) return { text: s, elided: 0 };
  const elided = s.length - head - tail;
  const marker =
    `\n\n[… ${elided.toLocaleString("en-US")} characters elided (${s.length.toLocaleString("en-US")} total) — showing the first ${head.toLocaleString("en-US")} and last ${tail.toLocaleString("en-US")}. Re-run redirecting to a file (e.g. \`<cmd> > out.log 2>&1\`) then grep/read_file it to inspect the middle.]\n\n`;
  return { text: s.slice(0, head) + marker + s.slice(s.length - tail), elided };
}

export function buildShellTools(ctx: ToolContext) {
  const native = nativeForContext(ctx);
  return {
    bash_run: tool({
      description:
        "Run a short-lived foreground command (build, test, install, git) in this session's persistent agent shell; cwd persists. Dev servers/watchers → `bash_background`. NEVER interactive tools (vim/less/top). ONE COMMAND PER CALL - no `;`/`&&` chains (timeouts sum, one failure kills all); one responsibility per call, use dedicated tools (grep/edit) over shell pipelines. Pass timeout_secs for slow stages (installs ~120s, builds ~600s, tests ~300s); on timeout, split or raise the budget - never re-run unchanged. Windows = PowerShell: single-quoted strings are literal (literal quote = two quotes); for multiline/JSON use a single-quoted here-string (closing '@ at line start) or write_file the payload and pass the path. NEVER escape a quote with a backslash - inside double quotes `\\\"` is a literal backslash followed by the CLOSING quote, so the argument is split; escape with a backtick instead (`` `\" ``) or wrap the whole argument in single quotes. Executed verbatim. `elevated: true` only for genuine admin needs.",
      inputSchema: z.object({
        command: z.string(),
        timeout_secs: z.number().min(1).max(1000).optional(),
        elevated: z.boolean().optional().describe(
          "Run with administrator/root privileges. Triggers a UAC / auth dialog. Only for commands that cannot run unprivileged.",
        ),
        env: vaultEnvSchema,
      }),
      needsApproval: true,
      execute: async ({ command, timeout_secs, elevated, env }, options) => {
        const safety = checkShellCommand(command);
        if (!safety.ok) return { error: safety.reason };
        const surgeryHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellFileSurgeryHint(command)
          : null;
        if (surgeryHint) return { error: surgeryHint };
        // Windows-local only: backslash-quote splitting is PowerShell's
        // behaviour; the same text is valid bash on Unix/WSL workspaces.
        const quoteHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellBackslashQuoteHint(command)
          : null;
        if (quoteHint) return { error: quoteHint };
        // Windows-local only: bash-style `\$` inside double quotes makes
        // PowerShell evaluate $(...) LOCALLY (2026-12-20: ssh ... "for v in
        // \$(docker ...)" ran docker on this machine, not the remote host).
        const dollarHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellBashDollarHint(command)
          : null;
        if (dollarHint) return { error: dollarHint };
        const sandbox = await checkShellSandbox(command, await sandboxOverrideForContext(ctx));
        if (!sandbox.ok) return { error: sandbox.reason };
        // Check abort before any work — agent was stopped before we started.
        if (options?.abortSignal?.aborted) {
          return { error: "Command cancelled — agent stopped." };
        }
        // Block long-running dev server commands — they hang bash_run.
        if (isDevServerCommand(command)) {
          return {
            error: `"${command}" is a long-running dev server. Use bash_background instead of bash_run for dev servers, watchers, and daemons. Then use bash_logs to read output and open_preview to show the page.`,
          };
        }
        // MEGA-CHAIN GUARD (2026-11-06): install+build+test one-liners run
        // 20+ minutes un-stoppable and timeout as a unit. Refuse and split.
        const chainHint = megaChainHint(command);
        if (chainHint) return { error: chainHint };
        // Block interactive scaffolding commands that prompt for input.
        const scaffoldHint = getInteractiveCommandHint(command);
        if (scaffoldHint) {
          return { error: scaffoldHint };
        }
        const sid = ctx.getSessionId();
        if (!sid) return { error: "no active chat session" };
        const cwd = ctx.getCwd();
        const shellKey = workspaceSessionKey(sid, ctx.workspaceEnv);
        const effectiveTimeout = timeout_secs ?? slowCommandTimeout(command);
        const abortSignal = options?.abortSignal;
        let shellId: number | null = null;
        let cancelled = abortSignal?.aborted ?? false;
        const onAbort = () => {
          cancelled = true;
          if (shellId === null) return;
          // An aborted command must not leave its native shell holding the
          // cancellation flag or a hung run for the next turn. Retire the
          // exact entry opened for this command; a new shell is independent.
          retireSessionShell(shellKey, shellId);
          void native.shellSessionCancel(shellId).catch((e) => {
            console.debug("shellSessionCancel on abort failed:", e);
          });
        };
        abortSignal?.addEventListener("abort", onAbort, { once: true });
        try {
          // A shell that finishes opening after cancellation is retired, not
          // allowed to receive the stale queued command.
          const openedShellId = await getSessionShell(shellKey, cwd, native);
          shellId = openedShellId;
          if (cancelled) {
            retireSessionShell(shellKey, openedShellId);
            // An earlier tool cancelled during this shared open may already
            // have queued work here. Retire it instead of dispatching after
            // its cancellation was consumed by that earlier command.
            sessionShells.delete(shellKey);
            void native.shellSessionCancel(openedShellId).catch(() => {});
            void native.shellSessionClose(openedShellId).catch(() => {});
            return { error: "Command cancelled by stop.", cancelled: true };
          }

          // `npx` without `--yes`/`-y` prompts interactively on a first run, which
          // hangs the non-interactive agent shell. Previously we silently appended
          // `--yes` — but that changed the command AFTER the user had approved the
          // original on the approval card. Reject it instead so the command the
          // user sees is the command that runs. Only match npx at the command
          // position (start of string, or after ; && || | &), never inside strings.
          const npxRe = /(?:^|[;|&]\s*)\bnpx\b/;
          if (npxRe.test(command) && !/(?:^|[;|&]\s*)\bnpx\s+(?:-y|--yes)\b/.test(command)) {
            return {
              error:
                "npx without --yes will prompt interactively and hang. Re-run with `npx --yes <pkg>` (or `-y`).",
            };
          }

          // Elevated mode already requests admin/root itself — a command that
          // also calls sudo/runas would double-elevate (`sudo` inside pkexec,
          // `runas` inside an already-elevated shell) and fail. Keep the two
          // mechanisms mutually exclusive.
          if (elevated && /\b(sudo|runas)\b/i.test(command)) {
            return {
              error:
                "Do not combine `elevated: true` with `sudo`/`runas` — the elevated flag already runs with administrator/root privileges. Remove the sudo/runas prefix.",
            };
          }

          if (cancelled) {
            return { error: "Command cancelled by stop.", cancelled: true };
          }

          // Elevated runs are one-shot (no persistent shell session) so there
          // is no tracked cwd afterwards; the session path reports the shell's
          // new cwd. Branch separately to keep both result shapes precise.
          if (elevated) {
            const r = await native.runElevatedCommand(command, cwd, effectiveTimeout);
            const so = capOutputForContext(stripAnsi(r.stdout));
            const se = capOutputForContext(stripAnsi(r.stderr));
            return {
              command,
              elevated: true,
              stdout: so.text,
              stderr: se.text,
              exit_code: r.exit_code,
              timed_out: r.timed_out,
              truncated: r.truncated || so.elided > 0 || se.elided > 0,
            };
          }

          const confinement = await sandboxConfinement(
            await sandboxOverrideForContext(ctx),
          );
          if (cancelled) {
            return { error: "Command cancelled by stop.", cancelled: true };
          }
          // Serialize on the shared per-session shell. The AI SDK runs
          // sibling tool calls from one step CONCURRENTLY, and two bash_run
          // commands would otherwise interleave on the SAME PTY — garbled
          // output and a cwd race (same corruption class as the clobbered
          // terminal logger). The RUN is the critical section (the PTY is
          // busy for its whole duration), not the post-processing, so only
          // the native call is locked. Elevated runs spawn a separate
          // one-shot process and take no lock; watch tools own a DIFFERENT
          // shell session, so they never contend for this key.
          // Key the lock by the native shell, not only the chat. A retired
          // native call cannot block the replacement shell after Stop.
          const r = await withExclusiveLock(
            `${shellKey}:${openedShellId}`,
            () => native.shellSessionRun(
              openedShellId,
              command,
              cwd,
              effectiveTimeout,
              confinement?.root ?? null,
              confinement?.readOnly ?? null,
              env,
            ),
            3_600_000,
            abortSignal,
          );
          // Bound each stream before it reaches the model's context; flip the
          // truncated flag if we elided anything so the result says so.
          const stdoutCapped = capOutputForContext(stripAnsi(r.stdout));
          const stderrCapped = capOutputForContext(stripAnsi(r.stderr));
          const stdout = stdoutCapped.text;
          const stderr = stderrCapped.text;
          const outTruncated = r.truncated || stdoutCapped.elided > 0 || stderrCapped.elided > 0;
          if (r.cancelled) {
            return {
              command,
              stdout,
              stderr,
              exit_code: r.exit_code,
              timed_out: false,
              cancelled: true,
              truncated: outTruncated,
              cwd_after: r.cwd_after,
              hint: "Command stopped by the user.",
            };
          }
          if (r.timed_out) {
            // A timeout kills the whole process tree (Job Object) — the
            // runner dies mid-run with no exit code, and the agent sees only
            // partial output with no explanation. Say WHAT happened, HOW LONG
            // the budget was, and WHAT to do: re-run detached so the runner
            // survives past the tool call, then poll its log. This is the
            // recurring "killed mid-test" artifact — make it actionable.
            return {
              command,
              elevated: false,
              stdout,
              stderr,
              exit_code: r.exit_code,
              timed_out: true,
              truncated: outTruncated,
              cwd_after: r.cwd_after,
              hint: `Command exceeded the ${effectiveTimeout}s timeout and was force-killed (partial output above). Do NOT re-run the same command unchanged - it will time out the same way. Instead: (1) if this is a chained one-liner, split it into separate bash_run calls, one stage each; (2) if the work legitimately needs longer, re-spawn it via bash_background (not subject to the foreground timeout) and poll bash_logs; (3) for a genuinely long foreground stage, pass a larger timeout_secs (max 1000) explicitly.`,
            };
          }
          return {
            command,
            elevated: false,
            stdout,
            stderr,
            exit_code: r.exit_code,
            timed_out: false,
            truncated: outTruncated,
            cwd_after: r.cwd_after,
          };
        } catch (e) {
          return { error: String(e) };
        } finally {
          abortSignal?.removeEventListener("abort", onAbort);
        }
      },
    }),

    bash_background: tool({
      description:
        "Spawn a long-running background process (e.g. `pnpm dev`, `cargo watch`, log tailers). Returns a handle; use `bash_logs` to read its output and `bash_kill` to stop it. Output is captured into a 4MB ring buffer. Asks for user approval.",
      inputSchema: z.object({
        command: z.string(),
        cwd: z.string().nullable().optional(),
        env: vaultEnvSchema,
      }),
      needsApproval: true,
      execute: async ({ command, cwd, env }) => {
        const safety = checkShellCommand(command);
        if (!safety.ok) return { error: safety.reason };
        const surgeryHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellFileSurgeryHint(command)
          : null;
        if (surgeryHint) return { error: surgeryHint };
        const quoteHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellBackslashQuoteHint(command)
          : null;
        if (quoteHint) return { error: quoteHint };
        const dollarHint = IS_WINDOWS && ctx.workspaceEnv?.kind !== "wsl"
          ? powerShellBashDollarHint(command)
          : null;
        if (dollarHint) return { error: dollarHint };
        const sandbox = await checkShellSandbox(command, await sandboxOverrideForContext(ctx));
        if (!sandbox.ok) return { error: sandbox.reason };
        const effectiveCwd = cwd ?? ctx.getCwd();
        try {
          const owner = ctx.getSessionId() ?? undefined;
          const label = command.length > 80
            ? command.slice(0, 77) + "..."
            : command;
          const bgConfinement = await sandboxConfinement(
            await sandboxOverrideForContext(ctx),
          );
          const handle = await native.shellBgSpawn(
            command,
            effectiveCwd,
            owner,
            label,
            bgConfinement?.root ?? null,
            bgConfinement?.readOnly ?? null,
            env,
            ctx.projectId,
          );
          return { handle, command, cwd: effectiveCwd, ok: true };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_logs: tool({
      needsApproval: false,
      description:
        "Read accumulated logs from a `bash_background` process. Pass `since_offset` from the previous response's `next_offset` to tail incrementally. When waiting for new output or process exit, pass `wait_secs` (default 5s when `since_offset` is provided; up to 60s) — Rust long-polls on a Condvar and returns IMMEDIATELY as soon as new bytes arrive or the process exits, or after `wait_secs` if still quiet. This prevents 1-second polling loops. Pass `wait_secs: 0` only for an instant non-blocking peek.",
      inputSchema: z.object({
        handle: z.number(),
        since_offset: z.number().optional(),
        wait_secs: z
          .number()
          .min(0)
          .max(60)
          .optional()
          .describe(
            "Max seconds to block waiting for new output or exit when the buffer has no new bytes at `since_offset` (default 5s when tailing; 0 = instant peek). Returns immediately as soon as new output arrives or the process exits.",
          ),
      }),
      execute: async ({ handle, since_offset, wait_secs }, options) => {
        if (options?.abortSignal?.aborted) {
          return { error: "Log wait cancelled — agent stopped.", cancelled: true };
        }
        const safeSince =
          since_offset !== undefined
            ? Math.max(0, Math.floor(since_offset))
            : undefined;
        const rawWait =
          wait_secs ?? (safeSince !== undefined && safeSince > 0 ? 5 : 0);
        const effectiveWait = Math.min(60, Math.max(0, Math.round(rawWait)));
        let onAbort: (() => void) | undefined;
        try {
          const logsPromise = native.shellBgLogs(
            handle,
            safeSince,
            ctx.projectId,
            effectiveWait,
          );
          if (effectiveWait > 0 && options?.abortSignal) {
            const signal = options.abortSignal;
            const abortPromise = new Promise<{ cancelled: true }>((resolve) => {
              if (signal.aborted) {
                resolve({ cancelled: true });
                return;
              }
              onAbort = () => resolve({ cancelled: true });
              signal.addEventListener("abort", onAbort, { once: true });
            });
            const raced = await Promise.race([
              logsPromise.then((r) => ({ cancelled: false as const, r })),
              abortPromise,
            ]);
            if (raced.cancelled) {
              return { error: "Log wait cancelled by stop.", cancelled: true };
            }
            return {
              ...raced.r,
              bytes: stripAnsi(raced.r.bytes),
            };
          }
          const r = await logsPromise;
          return {
            ...r,
            bytes: stripAnsi(r.bytes),
          };
        } catch (e) {
          return { error: String(e) };
        } finally {
          if (onAbort && options?.abortSignal) {
            options.abortSignal.removeEventListener("abort", onAbort);
          }
        }
      },
    }),

    sleep: tool({
      needsApproval: false,
      description:
        "Pause for `seconds` (0.1 to 600) natively in Rust without spawning a shell. Use this whenever you need a fixed delay (rate-limit backoff, waiting for an external service to settle, model weight loads) instead of `Start-Sleep`, `sleep`, `timeout /t`, or `python -c \"time.sleep(...)\"` in `bash_run`. Note: to wait for a `bash_background` process's output, prefer `bash_logs` with `wait_secs` (it wakes immediately when output arrives). Auto-executes.",
      inputSchema: z.object({
        seconds: z
          .number()
          .min(0.1)
          .max(600)
          .describe("Seconds to sleep (0.1 to 600)."),
        reason: z
          .string()
          .optional()
          .describe("Short note explaining what you are waiting for."),
      }),
      execute: async ({ seconds, reason }, options) => {
        if (options?.abortSignal?.aborted) {
          return { error: "Sleep cancelled — agent stopped.", cancelled: true };
        }
        let onAbort: (() => void) | undefined;
        try {
          const clamped = Math.min(600, Math.max(0.1, seconds));
          const abortPromise = new Promise<{ cancelled: true }>((resolve) => {
            const signal = options?.abortSignal;
            if (!signal) return;
            if (signal.aborted) {
              resolve({ cancelled: true });
              return;
            }
            onAbort = () => resolve({ cancelled: true });
            signal.addEventListener("abort", onAbort, { once: true });
          });
          const raced = await Promise.race([
            native.shellSleep(clamped).then((slept_ms) => ({
              cancelled: false as const,
              slept_ms,
            })),
            abortPromise,
          ]);
          if (raced.cancelled) {
            return { error: "Sleep cancelled by stop.", cancelled: true };
          }
          return {
            ok: true,
            slept_ms: raced.slept_ms,
            seconds: clamped,
            ...(reason ? { reason } : {}),
          };
        } catch (e) {
          return { error: String(e) };
        } finally {
          if (onAbort && options?.abortSignal) {
            options.abortSignal.removeEventListener("abort", onAbort);
          }
        }
      },
    }),

    bash_list: tool({
      needsApproval: false,
      description:
        "List background processes spawned by `bash_background` IN THIS PROJECT — running and exited. Other projects' processes are deliberately hidden so you never confuse them with yours. **Always call this BEFORE spawning a new long-running process** (especially dev servers like `pnpm dev`, `next dev`, `vite`) to avoid duplicates. If a matching process is already running, reuse it (call `open_preview` again instead of respawning). Auto-executes.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const list = await native.shellBgList(ctx.projectId);
          return { processes: list };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_kill: tool({
      needsApproval: false,
      description:
        "Terminate a `bash_background` process by handle. Idempotent — kills nothing if the handle is unknown or already exited.",
      inputSchema: z.object({ handle: z.number() }),
      execute: async ({ handle }) => {
        try {
          await native.shellBgKill(handle, ctx.projectId);
          return { handle, ok: true };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),
  } as const;
}
