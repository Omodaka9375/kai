/**
 * Confined scratch workspace + tool policy for persona participants in
 * cross-project group chats.
 *
 * Personas own no project, but since the "full tool parity" change they run
 * with the REAL agent toolset (buildTools) against a ToolContext built here:
 *
 *   - Workspace/cwd = their per-persona scratch dir under
 *     `~/.kai/personas/<agentId-hash>/` (created lazily; persists while the
 *     persona is a member of any group, swept when it leaves its last one).
 *   - Sandbox = a `readOnly` SandboxOverride rooted at the scratch dir:
 *     READS pass anywhere the security deny-lists permit; WRITES are
 *     confined to the scratch dir. Because it is an OVERRIDE, the persona
 *     is also immune to the desktop's global sandbox root/mode (a headless
 *     persona turn must never be confined to - or by - the visible
 *     project).
 *   - Desktop-UI-bound tools (terminal IO, watches, screen capture, radio,
 *     voice, previews, terminal image/video) are EXCLUDED: they act on the
 *     foreground window's live surfaces, which a headless persona has no
 *     access to. Everything else - fs, edits, shell, search, subagents,
 *     web, memory, todos, MCP, media gen, mail/social reads - is
 *     available, with its production `needsApproval` flags intact: the
 *     persona's generateText run pauses and the group panel shows an
 *     approval card (see groupChatStore's persona approval registry).
 *
 * Tool results are fenced by the CALLER (runPersonaReply) with the persona
 * run's own fence state — scratch files can contain content fetched from
 * elsewhere, so they are untrusted from the model's perspective.
 */

import { homeDir } from "@tauri-apps/api/path";
import type { WorkspaceEnv } from "@/modules/workspace/env";
import { FileTracker } from "./fileTracker";
import { loadSandboxModeForProject, type SandboxOverride } from "./sandbox";
// Deep import (NOT the workspace barrel): workspaceTrust pulls no React and
// is safe here; the barrel would drag ProjectRail into every tool module.
import { isWorkspaceTrusted } from "@/modules/workspace/workspaceTrust";
import type { ToolContext } from "../tools/context";

/** Hash a path string into a safe filename component (DJB2, same as kaiPaths). */
function djb2(s: string): number {
  let hash = 5381;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) + hash + s.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

function norm(p: string): string {
  let s = p.replace(/\\/g, "/");
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** True when `abs` is inside `root` (case-insensitive, drive-letter aware).
 *  Dot-collapses both sides first (2026-12-07 swarm review) — the local
 *  `collapse` handles `.`/`..` so a raw traversal segment cannot defeat the
 *  prefix match. */
function isWithin(abs: string, root: string): boolean {
  const a = collapse(abs);
  const r = collapse(root);
  const al = a.toLowerCase();
  const rl = r.toLowerCase();
  return al === rl || al.startsWith(`${rl}/`);
}

/** Collapse `.`/`..` segments in a normalized forward-slash path. */
function collapse(p: string): string {
  const out: string[] = [];
  for (const seg of norm(p).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  // Preserve the Windows drive prefix (the first segment can be "C:").
  if (out.length > 0 && /^[a-zA-Z]:$/.test(out[0]!)) {
    return `${out[0]}/${out.slice(1).join("/")}`;
  }
  return out.join("/");
}

const resolved = new Map<string, string>();

/**
 * Resolve (and cache) a persona's scratch dir under
 * `~/.kai/personas/<hash-of-agentId>/`. The hash keeps agent ids (which may
 * contain `:` or other path-hostile chars) out of the filesystem.
 * Returns null when the home dir is unavailable (headless tests) — callers
 * treat that as "no scratch workspace; persona runs without tools".
 */
export async function personaWorkspaceRoot(
  agentId: string,
): Promise<string | null> {
  const cached = resolved.get(agentId);
  if (cached) return cached;
  try {
    const home = await homeDir();
    const homeNorm = home.replace(/\\/g, "/").replace(/\/+$/, "");
    const dir = `${homeNorm}/.kai/personas/${djb2(agentId).toString(16)}`;
    resolved.set(agentId, dir);
    return dir;
  } catch {
    return null;
  }
}

/** True when `path` (after collapse) stays inside the scratch root.
 *  Exposed for store-level guards and tests. */
export function personaPathWithin(path: string, root: string): boolean {
  return isWithin(collapse(path), root);
}

/**
 * SWARM INSTANCE IDS (2026-12-01): a swarm member's participant id is
 * `persona:<agentId>` for the first instance and `persona:<agentId>#2`,
 * `#3`, ... for additional instances of the SAME persona ("3x Coder").
 * The scratch dir, fence state, and registry lookups all key off the
 * BASE agent id — parse it here so no call site slices by hand.
 */
export function personaBaseAgentId(participantId: string): string {
  const bare = participantId.startsWith("persona:")
    ? participantId.slice("persona:".length)
    : participantId;
  const hash = bare.indexOf("#");
  return hash === -1 ? bare : bare.slice(0, hash);
}

/** Test seam: collapse + containment without a full ToolContext. */
export const resolvePersonaPathForTest = (requested: string, root: string) =>
  personaPathWithin(requested, root)
    ? collapse(
        norm(requested).startsWith(norm(root).toLowerCase())
          ? requested
          : `${root}/${requested}`,
      )
    : collapse(requested);

/**
 * Tools a headless persona must not reach. Two classes:
 *
 * 1. Desktop-UI-bound tools a headless run CANNOT meaningfully use. They
 *    act on the foreground window's live surfaces (the visible terminal,
 *    the user's display, the status-bar radio, the preview tab) or on
 *    machinery keyed to a real Chat session (watches inject into the
 *    session's chat; a persona has no chat). Removing them keeps the model
 *    from calling a tool whose result would always be "unavailable" - and,
 *    for screen capture, from grabbing the display without the interactive
 *    context a foreground agent has.
 *
 * 2. Global user-surface tools that mutate state OUTLIVING the group run
 *    with no approval card in between (2026-11-01 audit M2): settings
 *    (global app config), create_persona/set_persona (the global agent
 *    registry - a headless participant re-writing the user's personas),
 *    reminder_* (persistent, restart-surviving, Telegram-pinging
 *    notifications), mcp_add_server (global MCP config). A headless group
 *    participant has no business re-configuring the user's app or leaving
 *    scheduled artifacts behind.
 */
export const PERSONA_EXCLUDED_TOOLS: readonly string[] = [
  // terminal.ts - active-tab surfaces
  "get_terminal_output",
  "suggest_command",
  "open_preview",
  // terminalImage.ts / terminalVideo.ts - render INTO the active terminal
  "display_image",
  "display_video",
  // Media jobs patch a project chat via chatStore.resolveMedia; a persona
  // has no such chat or media-rendering surface. Do not charge for an
  // invisible result (the group transcript stores only message text).
  "generate_image",
  "generate_image_batch",
  "generate_video",
  // watch.ts - watch results inject into the owning session's Chat
  "watch_create",
  "watch_list",
  "watch_kill",
  // tasks.ts - a persona has no desktop session to inject prompts into, and
  // standing-authority tools must never reach headless personas anyway.
  "schedule_task",
  "cancel_task",
  "list_tasks",
  // screen.ts - captures the user's whole display
  "look_at_screen",
  // radio.ts - status-bar music player
  "play_radio",
  "stop_radio",
  "radio_list_stations",
  "radio_now_playing",
  // voice.ts - global TTS preferences
  "voice_settings",
  // settings.ts - global app configuration (theme, shell, instructions);
  // a headless group participant has no business re-configuring the app
  "settings",
  "settings_update",
  "settings_update_restricted",
  // persona.ts - create_persona/set_persona mutate the GLOBAL agent
  // registry (useAgentsStore.upsert) and persist a session preference;
  // needsApproval is false on both. Same user-surface class as settings.
  "create_persona",
  "set_persona",
  // reminders.ts - persistent, restart-surviving, Telegram-pinging
  // scheduled notifications, all auto-execute. A headless participant
  // must not leave scheduled artifacts behind (radio/voice class).
  "reminder_create",
  "reminder_list",
  "reminder_cancel",
  // mcpTools.ts - mutates global MCP server config from a headless
  // context (defense-in-depth: it is approval-gated, but the card would
  // land in the group panel with no desktop context).
  "mcp_add_server",
  // STANDING-AUTHORITY SYNC (2026-12-07 swarm review): these four are in
  // STANDING_AUTHORITY_TOOLS (autoApprovePrediction.ts) — the carve-out
  // class that is never auto-approved for the foreground agent because
  // they mutate durable user surfaces. They were missing here, so persona
  // and swarm members could still reach them (approval-gated, but a
  // headless run has no desktop context to justify the card): skill
  // bodies ride every future system prompt (create/update_skill), the
  // global agent registry (delete_persona), and MEMORY.md, which is
  // injected into every future session (save_memory).
  "create_skill",
  "update_skill",
  "install_skill",
  "delete_persona",
  "save_memory",
];

/**
 * Build the persona's ToolContext. Same shape a project session gets from
 * makeChatSync, minus the live-UI surfaces, plus the scratch-confinement
 * override. Fresh readCache + FileTracker per call (per RUN, matching the
 * per-session lifetime of the project path).
 */
export function buildPersonaToolContext(
  agentId: string,
  root: string,
  sessionId: string,
): ToolContext {
  void agentId;
  // The readOnly override is the whole write policy: reads pass, writes
  // must stay within `root`. Passed through getSandboxOverrideAsync so
  // every fs/shell/edit tool inherits it via sandboxOverrideForContext.
  const override: SandboxOverride = { root, mode: "readOnly" };
  const env: WorkspaceEnv = { kind: "local" };
  return {
    getCwd: () => root,
    getWorkspaceRoot: () => root,
    getRealWorkspaceRoot: () => root,
    workspaceEnv: env,
    getSandboxOverrideAsync: async () => override,
    // Live-UI surfaces: no desktop window follows a headless persona.
    // The tools that would call these are in PERSONA_EXCLUDED_TOOLS; the
    // stubs exist only to satisfy the ToolContext contract.
    getTerminalContext: () => null,
    isActiveTerminalPrivate: () => false,
    injectIntoActivePty: () => false,
    openPreview: () => false,
    // Session-scoped machinery keys off the synthetic persona id: shell
    // sessions, todos, subagent shells. It is a stable, unique key, so
    // the same persona reuses its shell session across runs.
    getSessionId: () => sessionId,
    readCache: new Map(),
    fileTracker: new FileTracker(),
    // Generous static budget: persona replies are short; tools use this
    // only to truncate their own output when context is tight.
    getRemainingContextTokens: () => 128_000,
    // Persona tool results stringify on the generateText path - hand the
    // model OCR text instead of image parts (matches text-only local models).
    supportsToolResultImages: () => false,
  };
}

/**
 * SWARM MODE (2026-12-01): a swarm chat is a group chat whose members are
 * persona INSTANCES granted workspace access to ONE project. This builder
 * roots the member at `workRoot` — its OWN ISOLATED COPY of the project
 * (or the real project in the fail-open shared-tree fallback).
 *
 * SANDBOX POLICY (2026-12-01 hardening): the override resolves the PROJECT'S
 * trust-aware mode via the `mode: "off"` sentinel (trusted = full access,
 * untrusted = read-only confined) — but WRITES are additionally confined to
 * the COPY root: an isolated member's writes escaping to the real tree (via
 * absolute paths on a trusted project) would defeat isolation silently.
 * `readOnly` mode already passes writes anywhere-reads, so it is kept as-is;
 * `workspaceOnly` and `off` both clamp to write-inside-the-copy.
 *
 * The session key stays the synthetic persona id so shell sessions, todos,
 * and subagent shells stay per-instance.
 */
export function buildSwarmToolContext(
  workRoot: string,
  projectRoot: string,
  projectId: string,
  sessionId: string,
): ToolContext {
  // Resolved lazily per call: resolve the project's stored mode first, then
  // clamp. mode "off" = resolve this root's stored config (see sandbox.ts
  // effectiveSandbox: overrides with mode off read loadSandboxMode(root)).
  const overrideFor = async (): Promise<SandboxOverride> => {
    const mode = await loadSandboxModeForProject(projectRoot, {
      trusted: isWorkspaceTrusted(projectId),
      projectId,
    });
    if (mode === "readOnly") {
      // Untrusted project: reads anywhere, writes confined to the project —
      // the copy is INSIDE ~/.kai/shadow, not the project, so confine to the
      // copy instead (the member's whole write surface).
      return { root: workRoot, mode: "workspaceOnly" };
    }
    if (workRoot === projectRoot) {
      // Fail-open shared-tree fallback: the member IS in the project — the
      // project's own mode governs.
      return { root: projectRoot, mode };
    }
    // Isolated copy on a trusted/off project: reads stay free (project
    // files, deps, anywhere), writes confined to the copy.
    return { root: workRoot, mode: "workspaceOnly" };
  };
  const env: WorkspaceEnv = { kind: "local" };
  return {
    projectId,
    workspaceEnv: env,
    getCwd: () => workRoot,
    getWorkspaceRoot: () => workRoot,
    getRealWorkspaceRoot: () => workRoot,
    getSandboxOverrideAsync: overrideFor,
    getTerminalContext: () => null,
    isActiveTerminalPrivate: () => false,
    injectIntoActivePty: () => false,
    openPreview: () => false,
    getSessionId: () => sessionId,
    readCache: new Map(),
    fileTracker: new FileTracker(),
    getRemainingContextTokens: () => 128_000,
    supportsToolResultImages: () => false,
  };
}

/**
 * Pre-resolve the sandbox mode for the swarm system prompt (informational
 * only — enforcement is the override above). Returns the project's
 * effective mode, trust-aware, exactly like the desktop path.
 */
export async function swarmSandboxMode(
  projectRoot: string,
  projectId: string,
): Promise<string> {
  return loadSandboxModeForProject(projectRoot, {
    trusted: isWorkspaceTrusted(projectId),
    projectId,
  });
}

/**
 * Remove a persona's scratch workspace. Called when the persona is no
 * longer a member of any group (removed from its last group, or its last
 * group was deleted) so scratch content never lingers on disk. Best-effort:
 * failures are swallowed (lifecycle paths must not fail because a sweep
 * hiccuped). Group END deliberately does NOT sweep — ended groups resume
 * with their participants intact.
 */
export async function sweepPersonaWorkspace(agentId: string): Promise<void> {
  const root = await personaWorkspaceRoot(agentId);
  if (!root) return;
  resolved.delete(agentId);
  try {
    const { native } = await import("./native");
    await native.deleteFile(root);
  } catch {
    // Already gone or FS hiccup - the sweep is best-effort.
  }
}
