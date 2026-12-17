/**
 * Agent sandbox — frontend state for the per-project execution policy.
 *
 * The authoritative config lives in the project at `.kai/sandbox.json`,
 * enforced by the Rust layer. This module caches the loaded mode per
 * workspace root so consumers (session badge, tool gating) don't hammer
 * IPC on every render.
 */

import type { SandboxMode, SandboxStatus } from "./native";
import { native } from "./native";
import { IS_LINUX, IS_MAC, IS_WINDOWS } from "@/lib/platform";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
// Deep import (NOT the workspace barrel): workspaceTrust pulls no React and
// is safe here; the barrel would drag ProjectRail into every tool module.
import { isWorkspaceTrusted } from "@/modules/workspace/workspaceTrust";

export type SandboxCache = { root: string; mode: SandboxMode; client?: unknown } | null;

let cached: SandboxCache = null;
const rootModesCache = new Map<string, { mode: SandboxMode; client?: unknown }>();

/** The workspace root the sandbox confines tool IO to. Set by App.tsx from
 * the same live-context source tools resolve against. Null = no project →
 * sandboxing is a no-op. */
let currentRoot: string | null = null;
/** The owning PROJECT ID (projectIdFor) for currentRoot — set alongside it
 * so the no-config NEW-PROJECT default (read-only sandbox for untrusted
 * projects) can consult the trust registry. Null = rootless session. */
let currentProjectId: string | null = null;

/** Set the confinement root (App.tsx live-context effect). */
export function setSandboxRoot(root: string | null): void {
  const norm = root ? normPath(root) : null;
  if (norm === currentRoot) return;
  currentRoot = norm;
  currentProjectId = null;
}

/** Pair the root with its owning project id (App.tsx passes the active
 *  runtime's id; call right after setSandboxRoot with the same lifetime). */
export function setSandboxProjectId(projectId: string | null): void {
  currentProjectId = projectId;
}

function normPath(p: string): string {
  let s = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** Lexically collapse "." and ".." segments on a normalized (forward-slash)
 *  path. Unlike fs::canonicalize this works on NON-EXISTENT paths — the
 *  security.ts fallback paths canonicalize neither target nor parent, so a
 *  raw `<root>/a/../../evil` must be collapsed before any prefix check or
 *  it sails past `isWithin` (2026-12-07 swarm review MUST). Climb past the
 *  drive root (e.g. `C:/`) keeps the drive prefix, matching how the OS
 *  resolves a leading-rooted relative climb. */
export function collapseDots(p: string): string {
  const drive = /^[A-Za-z]:\//.test(p) ? p.slice(0, 3) : p.startsWith("/") ? "/" : "";
  const rest = p.slice(drive.length);
  const out: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  const joined = out.join("/");
  return drive + (joined === "" ? "" : joined);
}

/** True when `abs` is the root itself or a descendant. Case-insensitive on
 * Windows (case-preserving but case-insensitive FS). Both sides are
 * dot-collapsed first — a literal `..` segment is the classic prefix-match
 * escape. */
function isWithin(abs: string, root: string): boolean {
  const a = collapseDots(normPath(abs));
  const r = collapseDots(normPath(root));
  if (a === r) return true;
  if (IS_WINDOWS) {
    const al = a.toLowerCase();
    const rl = r.toLowerCase();
    return al === rl || al.startsWith(`${rl}/`);
  }
  return a.startsWith(`${r}/`);
}

export type SandboxDecision = { ok: true } | { ok: false; reason: string };

/**
 * A per-call confinement override that replaces the module-global sandbox
 * root + per-project mode. The Telegram assistant uses it to force
 * workspaceOnly confinement to its own scratch dir regardless of the
 * desktop's Settings → Sandbox — the global `currentRoot` is owned by
 * App.tsx for the active desktop project, and a single global can't safely
 * serve a headless assistant turn interleaved with a desktop agent at every
 * await point. The desktop path passes no override and behaves exactly as
 * before (global root + `.kai/sandbox.json`).
 */
export type SandboxOverride = { root: string; mode: SandboxMode };

/** Resolve (root, mode) for a check: an explicit override wins, else the
 *  global root + its per-project mode. `null` root = confinement is a no-op.
 *
 *  TRUST-AWARE (2026-11-25 "new projects start read-only" ask): the
 *  desktop path resolves through loadSandboxModeForProject, which applies
 *  the new-project default - an UNTRUSTED project with no explicit config
 *  file runs read-only (reads anywhere, writes confined). Explicit configs
 *  (including an explicit `off`) always win. Overrides (assistant scratch)
 *  are untouched. */
async function effectiveSandbox(
  override?: SandboxOverride | null,
): Promise<{ root: string | null; mode: SandboxMode }> {
  if (override) {
    const root = normPath(override.root);
    // Legacy/project override: `off` is the sentinel for this root's stored
    // config. Explicit non-off overrides (assistant scratch) stay mandatory.
    return { root, mode: override.mode === "off" ? await loadSandboxMode(root) : override.mode };
  }
  if (!currentRoot) return { root: null, mode: "off" };
  return {
    root: currentRoot,
    mode: await loadSandboxModeForProject(currentRoot, {
      trusted: isWorkspaceTrusted(currentProjectId),
      projectId: currentProjectId,
    }),
  };
}

/**
 * Confinement check applied on canonicalized paths by the security layer
 * (checkReadableCanonical / checkWritableCanonical) so every fs tool inherits
 * it. Semantics:
 *   off            — allow everything (no-op).
 *   readOnly       — reads allowed anywhere the security layer permits;
 *                    writes must be inside the project root.
 *   workspaceOnly  — reads AND writes must be inside the project root.
 *
 * `override` (see {@link SandboxOverride}) substitutes the root + mode for
 * this one call; omit it to use the global sandbox (desktop behavior).
 */
export async function checkSandbox(
  kind: "read" | "write",
  abs: string,
  override?: SandboxOverride | null,
): Promise<SandboxDecision> {
  const { root, mode } = await effectiveSandbox(override);
  if (!root) return { ok: true };
  if (mode === "off") return { ok: true };
  if (mode === "readOnly" && kind === "read") return { ok: true };
  if (isWithin(abs, root)) return { ok: true };
  const label = mode === "readOnly" ? "read-only" : "workspace-only";
  const area = override ? "the allowed root" : "the project";
  return {
    ok: false,
    reason: `Blocked by sandbox (${label}): ${kind}s outside ${area} are not allowed. Ask the user to change the sandbox mode in Settings > Sandbox if this is intended. Path: ${abs}`,
  };
}

// ── Shell command gating ─────────────────────────────────────────────────
//
// Full command parsing is L2's job (OS-level confinement). This is the
// best-effort L1 gate. CLASSIFICATION RULE (learned the hard way): a path
// claim must be a WHOLE shell argument, never a mid-string fragment —
// the previous substring tokenizer treated `src/lib/foo.test.ts` as the
// absolute path `/lib/foo.test.ts`, and matched sed expressions
// (`s/foo/bar/`), URL fragments (`https://...` → drive letter `s:`),
// date formats (`+%Y/%m`), regex args (`^/usr`), and shebangs inside
// string literals as path claims — blocking everyday commands in
// workspaceOnly mode.
//
// Unresolvable tokens fall through to the normal approval card — the user
// is the backstop, as with every shell command today.

/** URL scheme — `https://…`, `file://…`. Never a filesystem claim. */
const URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** Paths inside the user's own tree that tools legitimately touch even when
 * sandboxed (none today — listed for future additions like temp dirs). */
const SHELL_ALLOW_OUTSIDE: string[] = [];

/**
 * Split a shell command into argument tokens for path classification.
 * Quote-aware (single/double quotes strip and protect spaces); whitespace
 * and shell separators (`; | & ( ) < >`) outside quotes are boundaries.
 * Not a full parser — command substitutions and escapes pass through as
 * literal text and simply fail to classify as paths.
 */
export function splitShellArgs(command: string): string[] {
  return splitShellTokens(command).map((token) => token.value);
}

/** Small quote-aware shell lexer used by both path classification and
 *  redirection detection. Operators stay separate so `echo hi>/tmp/x`
 *  cannot masquerade as a read, while quoted ">" remains ordinary text. */
function splitShellTokens(command: string): Array<{ value: string; operator: boolean }> {
  const out: Array<{ value: string; operator: boolean }> = [];
  let cur = "";
  let curHasUnquoted = false;
  let quote: '"' | "'" | null = null;
  const push = () => {
    if (cur) {
      out.push({
        value: cur,
        // Operators must consist entirely of unquoted shell characters.
        operator: curHasUnquoted && /^(?:\d+)?(?:>>?|<<?)$/.test(cur),
      });
      cur = "";
      curHasUnquoted = false;
    }
  };
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Do NOT push: shell concatenates quoted/unquoted fragments into one
      // argument (`pre"/tmp/x"` is one word, not `/tmp/x` as a bare path).
      quote = ch;
      continue;
    }
    if (/[\s;|&()]/.test(ch)) {
      push();
      continue;
    }
    if (ch === "<" || ch === ">") {
      push();
      out.push({ value: ch, operator: true });
      curHasUnquoted = false;
      continue;
    }
    cur += ch;
    curHasUnquoted = true;
  }
  push();
  return out;
}

/** True when the command redirects output (including fd-prefixed and
 *  whitespace-free forms: >, >>, 2>, 2>>). */
function hasOutputRedirection(command: string): boolean {
  const tokens = splitShellTokens(command);
  return tokens.some(
    (token, index) =>
      token.operator &&
      token.value.includes(">") &&
      tokens[index + 1]?.value,
  );
}

/** True when a token contains a `..` path segment — relative traversal
 * that can escape the project (resolved against the agent's cwd). */
function isEscapeTraversal(tok: string): boolean {
  return tok.split(/[\\/]/).includes("..");
}

/**
 * Classify one shell argument as a filesystem claim, or null when it is
 * not one (options, URLs, relative paths, substitution soup).
 *   - Windows absolute: single drive letter + separator (`D:/…`, `D:\\…`).
 *     The drive must be ONE letter — `s://…` (URL residue) never matches.
 *   - Unix absolute: argument STARTS with `/`.
 *   - Home-relative: `~/…` (home is never inside the project → outside).
 *   - Traversal: any `..` segment (relative escape, e.g. `../secrets`).
 */
function pathClaim(tok: string): string | null {
  if (!tok || tok.startsWith("-")) return null; // options
  if (URL_RE.test(tok)) return null;
  if (/^[A-Za-z]:[\\/]/.test(tok)) return tok;
  if (tok.startsWith("/")) {
    // Quote-stripped substitution soup (awk programs, brace groups) is not
    // a path. Real absolute paths carry no shell metacharacters.
    return /[{}"'`$*?|;]/.test(tok) ? null : tok;
  }
  if (/^~\//.test(tok) || /^~\\/.test(tok)) return tok; // ~/… but not bare ~
  if (isEscapeTraversal(tok)) return tok;
  return null;
}

/**
 * Gate a shell command against the sandbox. Flags commands whose ARGUMENTS
 * name paths outside the project. Write-shaped commands (cp/mv/rm/tee/…,
 * output redirection) are blocked on ANY outside claim in both modes;
 * read-shaped commands naming outside paths are allowed in readOnly (the
 * approval card is the gate for reads) and blocked in workspaceOnly.
 */
export async function checkShellSandbox(
  command: string,
  override?: SandboxOverride | null,
): Promise<SandboxDecision> {
  const { root, mode } = await effectiveSandbox(override);
  if (!root) return { ok: true };
  if (mode === "off") return { ok: true };

  const writeShaped =
    /\b(cp|mv|rm|rmdir|mkdir|tee|touch|truncate|shred|install|rsync|dd)\b/i.test(
      command,
    ) || hasOutputRedirection(command);

  const outside: string[] = [];
  for (const tok of splitShellArgs(command)) {
    const claim = pathClaim(tok);
    if (!claim) continue;
    if (isWithin(claim, root)) continue;
    if (SHELL_ALLOW_OUTSIDE.some((p) => isWithin(claim, p))) continue;
    outside.push(claim);
  }
  if (outside.length === 0) return { ok: true };
  if (!writeShaped && mode === "readOnly") {
    // Reads outside are allowed in readOnly mode — shell commands may
    // legitimately inspect other locations; the approval card is the gate.
    return { ok: true };
  }
  const label = mode === "readOnly" ? "read-only" : "workspace-only";
  const area = override ? "the allowed root" : "the project";
  return {
    ok: false,
    reason: `Blocked by sandbox (${label}): the command names path(s) outside ${area}:\n  ${outside.slice(0, 5).join("\n  ")}\nRun it inside ${area}, or ask the user to change the sandbox mode in Settings > Sandbox.`,
  };
}

/** Load the sandbox mode for a workspace root (cached per root). */
export async function loadSandboxMode(
  root: string | null | undefined,
  client: Pick<typeof native, "sandboxLoadConfig"> = native,
): Promise<SandboxMode> {
  if (!root) return "off";
  const norm = normPath(root);
  if (cached?.root === norm && (cached.client === undefined || cached.client === client)) return cached.mode;
  const hit = rootModesCache.get(norm);
  if (hit && (hit.client === undefined || hit.client === client)) return hit.mode;
  try {
    const c = await client.sandboxLoadConfig(root);
    cached = { root: norm, mode: c.mode, client };
    rootModesCache.set(norm, { mode: c.mode, client });
    return c.mode;
  } catch {
    return "off";
  }
}

/**
 * SANDBOX DEFAULT FOR NEW PROJECTS (2026-11-25 ask): a project the user
 * has NOT trusted gets a read-only sandbox by default when no config
 * file exists yet - reads anywhere, writes confined to the project.
 * An explicit config (including an explicit `off`) always wins; trusted
 * projects keep the old no-config = off behavior. Never throws - the
 * sandbox is a safety net, not a gate that can fail the boot.
 */
export const DEFAULT_UNTRUSTED_SANDBOX_MODE: SandboxMode = "readOnly";

/** Cache the resolved mode without a config file (per-root). */
const seededModes = new Map<string, SandboxMode>();

/**
 * Resolve the SANDBOX MODE FOR A SESSION'S PROJECT with the new-project
 * default applied: untrusted project + no explicit config file ->
 * DEFAULT_UNTRUSTED_SANDBOX_MODE (in-memory, nothing written to the
 * user's repo until they set a mode themselves). Everything else reads
 * the stored config unchanged.
 *
 * CACHE DISCIPLINE: the seeded default lives ONLY in `seededModes`
 * (consulted solely by this untrusted path) — NEVER in rootModesCache,
 * which the TRUSTED path (loadSandboxMode) shares. Seeding rootModesCache
 * would poison it: after the user clicks Trust, the trusted path would
 * keep reading the stale seeded "readOnly" instead of the real
 * (missing-file) "off". seededModes is cleared by invalidateSandboxCache
 * (every Settings write broadcasts it), so a Settings mode change
 * re-probes correctly.
 */
export async function loadSandboxModeForProject(
  root: string | null | undefined,
  opts?: {
    trusted?: boolean;
    client?: Pick<typeof native, "sandboxLoadConfig">;
    /** The owning project id (projectIdFor form) — WSL projects can never
     *  be host-confined, so the seeded default must not claim they are. */
    projectId?: string | null;
  },
): Promise<SandboxMode> {
  if (!root) return "off";
  const norm = normPath(root);
  const client = opts?.client ?? native;
  // TRUSTED (or caller said so): the stored config is the whole answer.
  if (opts?.trusted ?? true) return loadSandboxMode(root, client);
  // UNTRUSTED: one probe per invalidation cycle, cached in seededModes.
  const cachedSeed = seededModes.get(norm);
  if (cachedSeed) return cachedSeed;
  try {
    const c = await client.sandboxLoadConfig(root);
    if (c.explicit) {
      // Explicit config (including an explicit off): cache in seededModes
      // for this cycle; Settings writes invalidate and re-probe.
      seededModes.set(norm, c.mode);
      return c.mode;
    }
  } catch {
    // Probe failed (non-Tauri test context): fall through to the default.
  }
  // Seed the read-only default ONLY when this machine can actually enforce
  // it (a runner exists and the workspace is host-visible). Since the L2
  // fail-closed change a sandboxed shell is REFUSED when the runner is
  // missing (Windows without the kai-sandbox distro, WSL workspaces) —
  // seeding readOnly there would refuse every shell command under a
  // "read-only" badge that does not exist. Without a runner the seed is
  // "off": the untrusted project asks before each action until the user
  // trusts it (TrustStrip), and trusting makes everything allowed.
  const seeded: SandboxMode = (await sandboxRunnerAvailable(opts?.projectId))
    ? DEFAULT_UNTRUSTED_SANDBOX_MODE
    : "off";
  seededModes.set(norm, seeded);
  return seeded;
}

// ── L2 runner availability ────────────────────────────────────────────────
//
// Mirrors the probes exec.rs's try_wrap relies on (sandbox_status): a
// mismatch between the badge and the runner is an un-runnable shell.

/** Pure: does this host have the runner try_wrap would use? */
export function hostSandboxRunnerAvailable(
  platform: string,
  status: SandboxStatus | null,
): boolean {
  if (!status) return false;
  if (platform === "windows") return status.kaiSandboxDistro;
  if (platform === "macos") return status.sandboxExec;
  if (platform === "linux") return status.bwrap;
  return false;
}

const HOST_PLATFORM = IS_WINDOWS ? "windows" : IS_MAC ? "macos" : IS_LINUX ? "linux" : "";

let runnerProbe: Promise<boolean> | null = null;
/** Test seam: force the runner-available answer; null = use the real probe. */
let runnerOverrideForTests: boolean | null = null;
export function __setSandboxRunnerAvailableForTests(v: boolean | null): void {
  runnerOverrideForTests = v;
  runnerProbe = null;
}

/**
 * Can THIS project's workspace be OS-confined on this machine? A WSL
 * workspace is never host-confined (exec.rs try_wrap rejects it: the host
 * runner cannot see inside the distro), so it answers false regardless of
 * the host status. Null/unknown status (probe failed) = false — never claim
 * a wall that may not exist.
 */
export async function sandboxRunnerAvailable(
  projectId?: string | null,
): Promise<boolean> {
  if (projectId && projectId.startsWith("wsl:")) return false;
  if (runnerOverrideForTests !== null) return runnerOverrideForTests;
  if (!runnerProbe) {
    runnerProbe = native
      .sandboxStatus()
      .then((s) => hostSandboxRunnerAvailable(HOST_PLATFORM, s))
      .catch(() => false);
  }
  return runnerProbe;
}

/** Drop a seeded default (Settings write or trust change re-reads fresh). */
export function clearSeededSandboxDefaults(): void {
  seededModes.clear();
}

/**
 * Effective SANDBOX mode snapshot for a project (sync, cached) — the
 * chatStore Allow gate reads this to decide whether an UNTRUSTED project
 * may keep Allow mode: read-only/workspace-only sandboxes are the safety
 * net that make Allow safe (writes stay confined to the project), so
 * "off" is the only mode that forces Ask. The cache refreshes on
 * subscribeSandboxChanged broadcasts and setSandboxRoot switches; the
 * first read after a change may be one tick stale, which only ever
 * delays Allow by one resolution - it can never wrongly GRANT Allow
 * (the cache starts unset and is only filled by a real resolution).
 */
const effectiveModeCache = new Map<string, SandboxMode>();

/** Sync effective-sandbox read for the Allow gate (see doc above). */
export function getCachedEffectiveSandboxMode(
  root: string | null | undefined,
): SandboxMode {
  if (!root) return "off";
  return effectiveModeCache.get(normPath(root)) ?? "off";
}

/** Refresh the snapshot for a root (called by the same paths that
 *  invalidate the cache: root switch, sandbox-change broadcast). */
export async function refreshEffectiveSandboxCache(
  root: string | null | undefined,
  opts?: { trusted?: boolean; projectId?: string | null },
): Promise<void> {
  if (!root) return;
  const norm = normPath(root);
  const mode = await loadSandboxModeForProject(root, {
    trusted: opts?.trusted ?? isWorkspaceTrusted(currentProjectId),
    projectId: opts?.projectId ?? currentProjectId,
  });
  effectiveModeCache.set(norm, mode);
}

/** Drop the cache — after settings writes or workspace switches. */
export function invalidateSandboxCache(): void {
  cached = null;
  rootModesCache.clear();
  seededModes.clear();
  effectiveModeCache.clear();
  runnerProbe = null;
}

// ── Cross-window invalidation ────────────────────────────────────────────
//
// The settings page runs in its own webview (separate JS context), so its
// `invalidateSandboxCache()` call only cleared THAT window's module state —
// the main window's cache (tool gating + the session badge) stayed stale
// until a project switch or restart, and the sandbox pill never updated.
// Mirror the write through a Tauri event (same pattern as
// PREFS_CHANGED_EVENT in settings/store.ts) so every window reloads.

const SANDBOX_CHANGED_EVENT = "Kai://sandbox-changed";

/** Call AFTER a sandbox config write (Settings → Sandbox): drop the local
 *  cache AND broadcast the change to every window. */
export function notifySandboxConfigChanged(): void {
  invalidateSandboxCache();
  // Fire-and-forget: outside the Tauri runtime (tests) emit rejects; a
  // failed broadcast must never fail the settings save.
  void emit(SANDBOX_CHANGED_EVENT).catch(() => {});
}

/** Subscribe to sandbox config changes (Settings → Sandbox in another
 *  webview). Invalidates the cache first so the callback's reload hits
 *  IPC, not the stale cache. Returns an unlisten fn (or a no-op when the
 *  Tauri runtime is absent — tests, non-Tauri contexts). */
export function subscribeSandboxChanged(cb: () => void): Promise<UnlistenFn> {
  return listen(SANDBOX_CHANGED_EVENT, () => {
    invalidateSandboxCache();
    cb();
  }).catch(() => () => {});
}

// ── Trust-change cache drop ─────────────────────────────────────────────
//
// TRUST <-> SANDBOX COHERENCE (2026-11-25 review, 3.5.2): the new-project
// read-only default keys off TRUST, so a trust FLIP must drop the sandbox
// caches too - otherwise the badge/grid icon keep the seeded "readOnly"
// after Trust (real mode: off) and stay "off" after Untrust (should re-seed
// readOnly). workspaceTrust has no import back into this module (it fires
// a plain listener on every trustWorkspace/untrustWorkspace), so this
// subscription keeps both directions coherent in EVERY window with zero
// per-consumer wiring. The in-window broadcast from notifySandboxConfigChanged
// does NOT reach this path (it is a different event), so an explicit drop
// here is required.

let trustDropWired = false;
/** Wire the trust->cache-drop subscription once per JS context (idempotent;
 *  outside Tauri - tests - subscribeWorkspaceTrust degrades to a no-op). */
function wireTrustCacheDrop(): void {
  if (trustDropWired) return;
  trustDropWired = true;
  // Dynamic import: keeps workspaceTrust out of the module-load graph of
  // every tool module in non-Tauri contexts (it is already statically
  // imported above for isWorkspaceTrusted - but the subscription must not
  // run at import time in tests).
  void Promise.resolve(
    (async () => {
      const { subscribeWorkspaceTrust } = await import(
        "@/modules/workspace/workspaceTrust"
      );
      subscribeWorkspaceTrust(() => {
        invalidateSandboxCache();
      });
    })(),
  ).catch(() => {});
}

wireTrustCacheDrop();

/** Test seam: pin the mode resolved for `loadSandboxMode`, bypassing IPC. */
export function __setSandboxModeForTests(
  root: string | null,
  mode: SandboxMode,
): void {
  const norm = root ? normPath(root) : null;
  cached = norm ? { root: norm, mode } : null;
  rootModesCache.clear();
  if (norm) rootModesCache.set(norm, { mode });
}

export const SANDBOX_LABELS: Record<SandboxMode, string> = {
  off: "Sandbox off",
  readOnly: "Sandbox: read-only (writes confined to project)",
  workspaceOnly: "Sandbox: workspace only (all IO confined to project)",
};

/** What the OS-confinement layer (Layer 2) must enforce for an agent shell. */
export type SandboxConfinement = {
  /** The project root the wall is anchored at. */
  root: string;
  /** true → writes confined to root, reads allowed anywhere (readOnly).
   *  false → reads AND writes confined to root (workspaceOnly). */
  readOnly: boolean;
};

/**
 * The OS-confinement spec (Layer 2) for shell commands, or null when the
 * sandbox is off. BOTH confined modes OS-confine (2026-12-17 review fix):
 * readOnly used to skip the OS wall on the reasoning that a wall blocks
 * reads, but the OS profiles are mode-specific — readOnly binds the project
 * read-write over an otherwise read-only view, so the kernel enforces the
 * write half for EVERY command shape (the L1 tokenizer stays a UX filter).
 * The Rust side FAILS CLOSED when the platform runner is missing.
 */
export async function sandboxConfinement(
  override?: SandboxOverride | null,
): Promise<SandboxConfinement | null> {
  const { root, mode } = await effectiveSandbox(override);
  if (!root || mode === "off") return null;
  return { root, readOnly: mode === "readOnly" };
}

/**
 * Trust-aware confinement for a project ROOT the caller resolved itself (the
 * autoVerify loop runs from the bridge, not a ToolContext). Unlike
 * sandboxConfinement it applies the new-project default: an untrusted project
 * with no explicit config gets readOnly (writes confined), never "off".
 * Null = no confinement (trusted project with sandbox off, or no root).
 */
export async function sandboxConfinementForRoot(
  root: string | null | undefined,
  opts?: { projectId?: string | null; trusted?: boolean },
): Promise<SandboxConfinement | null> {
  if (!root) return null;
  const trusted =
    opts?.trusted ?? isWorkspaceTrusted(opts?.projectId ?? currentProjectId);
  const mode = await loadSandboxModeForProject(root, {
    trusted,
    projectId: opts?.projectId ?? currentProjectId,
  });
  if (mode === "off") return null;
  return { root: normPath(root), readOnly: mode === "readOnly" };
}
