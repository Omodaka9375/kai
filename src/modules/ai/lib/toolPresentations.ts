/**
 * Tool presentation + policy metadata registry — ONE source of truth for
 * per-tool display and behavior facts that used to live in four
 * independently-maintained string-keyed tables:
 *
 *  - agent.ts         TOOL_LABELS   (live step status text)
 *  - tool.tsx         TOOL_META     (card header label)
 *  - tool.tsx         deriveSummary (header one-liner from args)
 *  - toolFencing.ts   DEFAULT_EFFECT / NO_FENCE / REMOTE_SURFACE_TOOLS
 *
 * dsh's lesson (P4): a tool's presentation is part of its contract. Here it
 * is at least in ONE contract — adding a tool means filling one row, not
 * hunting five files. All functions are pure and synchronous: they must
 * render identically from a persisted transcript replay (args + output are
 * the only inputs, ever).
 *
 * Unknown tools (MCP, future additions) resolve through the defaults in
 * `presentationFor` — fence everything, treat `server__name` as remote,
 * NONE effect, generic label. A missing row is safe, never a crash.
 */

import type { EffectStatus } from "./effectStatus";

export type ToolPresentation = {
  /** Card header label (tool.tsx). undefined → `prettyToolName` fallback. */
  label?: string;
  /** Card title in AiToolApproval (fuller phrasing than the compact header
   *  label). undefined → raw tool name (existing fallback). */
  approvalLabel?: string;
  /** Live status-bar text, built from the call args (agent.ts onStepFinish).
   *  undefined → `Calling <name>` fallback. */
  status?: (args: Record<string, unknown>) => string;
  /** One-line arg summary in the card header. Tools without a custom summary
   *  use the compact generic formatter below, including MCP tools. */
  summary?: (args: Record<string, unknown>) => string | null;
  /** Default effect status before result inspection (toolFencing). */
  effect: EffectStatus;
  /** False = result is NOT fenced (structural/no-text-output tools). */
  fence: boolean;
  /** True = output comes from a surface KAI does not control → flips the
   *  session's injection-exposure provenance. MCP (`__`) is implied. */
  remoteSurface: boolean;
};

function shortPath(p: unknown): string {
  if (typeof p !== "string") return "";
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i === -1 ? p : p.slice(i + 1);
}

function ellipsize(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Shared string field reader for summaries. */
const str = (i: Record<string, unknown>, k: string): string | null =>
  typeof i[k] === "string" ? (i[k] as string) : null;

// Generic tools still need a useful collapsed row. Prefer the argument that
// identifies the target (an MCP URL or CSS selector, for example), then add
// a few scalar options. Never stringify nested input: it can be huge and can
// contain credentials or base64 payloads.
const PRIMARY_ARGUMENT_KEYS = [
  "url",
  "path",
  "selector",
  "query",
  "pattern",
  "command",
  "host",
  "name",
  "sourcePath",
  "remotePath",
  "localPath",
  "directory",
  "source",
  "destination",
  "station",
  "persona",
  "project",
] as const;
const SENSITIVE_ARGUMENT =
  /(?:api.?key|token|secret|password|passphrase|credential|authorization|cookie)/i;

function compactArgument(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    return text ? ellipsize(text, 80) : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 3)
      .map((item) =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
          ? compactArgument(item)
          : null,
      )
      .filter((item): item is string => item !== null);
    if (items.length === 0) return value.length === 0 ? "[]" : null;
    return `${items.join(", ")}${value.length > items.length ? ` +${value.length - items.length} more` : ""}`;
  }
  return null;
}

function summarizeToolArguments(
  args: Record<string, unknown>,
): string | null {
  const entries = Object.entries(args).filter(([key]) => !key.startsWith("_"));
  if (entries.length === 0) return null;
  const primary = PRIMARY_ARGUMENT_KEYS.find(
    (key) => compactArgument(args[key]) !== null,
  );
  const ordered = primary
    ? [
        [primary, args[primary]] as const,
        ...entries.filter(([key]) => key !== primary),
      ]
    : entries;
  const parts: string[] = [];
  for (const [key, value] of ordered) {
    if (parts.length >= 3) break;
    const text = SENSITIVE_ARGUMENT.test(key)
      ? "[hidden]"
      : key === "base64_data" && typeof value === "string"
        ? `[${Math.ceil((value.length * 3) / 4 / 1024)} KB base64]`
        : compactArgument(value);
    if (text === null) continue;
    parts.push(parts.length === 0 && key === primary ? text : `${key}=${text}`);
  }
  return parts.length > 0 ? ellipsize(parts.join(" "), 160) : null;
}

const REGISTRY: Record<string, ToolPresentation> = {
  // ── Filesystem ────────────────────────────────────────────────────────
  read_file: {
    label: "Read",
    status: (a) => `Reading ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  list_directory: {
    label: "List",
    status: (a) => `Listing ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  write_file: {
    label: "Write",
    approvalLabel: "Write file",
    status: (a) => `Writing ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  edit: {
    label: "Edit",
    approvalLabel: "Edit file",
    status: (a) => `Editing ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  replace_exact: {
    label: "Replace exact",
    approvalLabel: "Replace exact bytes (recovery)",
    status: (a) => `Byte-replacing ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  batch_edit: {
    label: "Edit",
    approvalLabel: "Apply edits",
    status: (a) => {
      const edits = Array.isArray(a.edits) ? a.edits.length : 0;
      const files = new Set(
        (Array.isArray(a.edits) ? a.edits : [])
          .map((e) => (e as { path?: unknown }).path)
          .filter((p): p is string => typeof p === "string"),
      ).size;
      return `Editing ${edits} spot${edits === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}`;
    },
    summary: (a) => {
      const first = (Array.isArray(a.edits) ? a.edits : []).find(
        (e) => typeof (e as { path?: unknown }).path === "string",
      ) as { path?: string } | undefined;
      const files = new Set(
        (Array.isArray(a.edits) ? a.edits : [])
          .map((e) => (e as { path?: unknown }).path)
          .filter((p): p is string => typeof p === "string"),
      ).size;
      const firstPath = first?.path;
      return firstPath
        ? files > 1
          ? `${files} files, starting ${shortPath(firstPath)}`
          : shortPath(firstPath)
        : null;
    },
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  create_directory: {
    label: "Create dir",
    approvalLabel: "Create directory",
    status: (a) => `Creating ${shortPath(a.path)}`,
    summary: (a) => str(a, "path"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  fs_delete: { effect: "COMMITTED", fence: true, remoteSurface: false },
  fs_rename: { effect: "COMMITTED", fence: true, remoteSurface: false },
  fs_create_file: { effect: "COMMITTED", fence: true, remoteSurface: false },

  // ── Search ────────────────────────────────────────────────────────────
  grep: {
    label: "Search",
    status: (a) => `Grepping ${ellipsize(String(a.pattern ?? ""), 40)}`,
    summary: (a) => str(a, "pattern") ?? str(a, "query"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  glob: {
    label: "Glob",
    status: (a) => `Globbing ${ellipsize(String(a.pattern ?? ""), 40)}`,
    summary: (a) => str(a, "pattern"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  fs_search: { effect: "NONE", fence: true, remoteSurface: false },
  fs_grep: { effect: "NONE", fence: true, remoteSurface: false },

  // ── Shell / processes ─────────────────────────────────────────────────
  bash_run: {
    label: "Run",
    approvalLabel: "Run shell command",
    status: (a) => `Running ${ellipsize(String(a.command ?? ""), 60)}`,
    summary: (a) => str(a, "command"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  bash_background: {
    label: "Spawn",
    approvalLabel: "Spawn background process",
    status: (a) => `Spawning ${ellipsize(String(a.command ?? ""), 60)}`,
    summary: (a) => str(a, "command"),
    effect: "UNKNOWN",
    fence: false, // structural (handle only)
    remoteSurface: false,
  },
  bash_logs: {
    label: "Logs",
    status: () => `Reading logs`,
    summary: (a) =>
      str(a, "id") ?? (a.handle !== undefined ? String(a.handle) : null),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  bash_list: {
    label: "Jobs",
    status: () => `Listing background processes`,
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  bash_kill: {
    label: "Kill",
    status: () => `Stopping background process`,
    summary: (a) =>
      str(a, "id") ?? (a.handle !== undefined ? String(a.handle) : null),
    effect: "UNKNOWN",
    fence: false,
    remoteSurface: false,
  },
  sleep: {
    label: "Wait",
    status: (a) => {
      const s = typeof a.seconds === "number" ? `${a.seconds}s` : "";
      const r = str(a, "reason");
      return `Waiting ${s}${r ? ` — ${ellipsize(r, 40)}` : ""}`.trim();
    },
    summary: (a) => {
      const s = typeof a.seconds === "number" ? `${a.seconds}s` : null;
      const r = str(a, "reason");
      if (s && r) return `${s} — ${ellipsize(r, 50)}`;
      return s ?? r;
    },
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  shell_session_run: { effect: "COMMITTED", fence: true, remoteSurface: false },
  get_terminal_output: { effect: "NONE", fence: true, remoteSurface: false },

  // ── Web ───────────────────────────────────────────────────────────────
  web_browse: { effect: "NONE", fence: true, remoteSurface: true },
  web_fetch: { effect: "NONE", fence: true, remoteSurface: true },
  web_search: { effect: "NONE", fence: true, remoteSurface: true },
  domain_check: {
    label: "Domain check",
    status: (a) =>
      `Checking ${Array.isArray(a.domains) ? a.domains.length : 1} domain${Array.isArray(a.domains) && a.domains.length === 1 ? "" : "s"}`,
    summary: (a) => (Array.isArray(a.domains) ? a.domains.join(", ") : null),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  domain_find: {
    label: "Domain find",
    status: (a) =>
      `Finding domains for ${Array.isArray(a.keywords) ? a.keywords.join(" ") : "keywords"}`,
    summary: (a) => (Array.isArray(a.keywords) ? a.keywords.join(" ") : null),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },

  // Platform reach (KAI-native channel adapters: GitHub issues+PRs with
  // comments, Reddit threads, V2EX topics, HN, Stack Overflow, YouTube
  // metadata). All results are remote content - fence + provenance
  // exactly like the web tools above.
  platform_reach: {
    label: "Platform",
    approvalLabel: "Search platform",
    status: (a) => {
      const channel = str(a, "channel");
      const action = str(a, "action");
      const url = str(a, "url");
      const target = url ?? str(a, "query") ?? "";
      if (channel && action) {
        return `${channel} ${action}${target ? ` - ${ellipsize(target, 30)}` : ""}`;
      }
      return url ? `reading ${ellipsize(url, 40)}` : "platform reach";
    },
    summary: (a) =>
      str(a, "url") ??
      str(a, "query") ??
      `${str(a, "channel") ?? ""} ${str(a, "action") ?? ""}`.trim(),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },

  // Mail (read-only IMAP bridge). Bodies are sender-authored text — fence
  // like web content, flag injection-exposure provenance like any remote
  // surface.
  gmail_read: {
    label: "Gmail",
    approvalLabel: "Search Gmail",
    status: (a) => `Searching Gmail: ${ellipsize(str(a, "query") ?? "", 40)}`,
    summary: (a) => str(a, "query"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  social_read: {
    label: "X / Twitter",
    approvalLabel: "Read X (Twitter)",
    status: (a) =>
      str(a, "username")
        ? `Reading @${str(a, "username")} on X`
        : `Searching X: ${ellipsize(str(a, "query") ?? "", 40)}`,
    summary: (a) =>
      (str(a, "username") ? `@${str(a, "username")}` : str(a, "query")) ?? null,
    // Posts are sender-authored untrusted text — fence + provenance like
    // web content and mail.
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },

  // ── Skills (authoring is approval-gated; listing is a local read) ─────
  create_skill: {
    label: "Create skill",
    approvalLabel: "Create skill",
    status: (a) => `Creating skill ${str(a, "name") ?? ""}`.trim(),
    summary: (a) =>
      [str(a, "name"), str(a, "scope") ? `(${str(a, "scope")})` : null]
        .filter(Boolean)
        .join(" "),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  update_skill: {
    label: "Update skill",
    approvalLabel: "Update skill",
    status: (a) => `Updating skill ${str(a, "name") ?? ""}`.trim(),
    summary: (a) => str(a, "name"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  install_skill: {
    label: "Install skill",
    approvalLabel: "Install skill",
    status: (a) => `Installing skill from ${str(a, "url") ?? ""}`.trim(),
    // overwrite and sha256 MUST be visible on the card: overwrite silently
    // replaces an existing skill, and a pinned checksum is a security
    // property the user should be able to verify at approval time.
    summary: (a) =>
      [
        str(a, "url"),
        str(a, "scope") ? `(${str(a, "scope")})` : null,
        a.overwrite === true ? "OVERWRITE existing" : null,
        typeof a.sha256 === "string" ? `sha256 ${a.sha256.slice(0, 12)}…` : null,
      ]
        .filter(Boolean)
        .join(" "),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  list_skills: {
    label: "Skills",
    status: (a) =>
      str(a, "query") ? `Listing skills: ${str(a, "query")}` : "Listing skills",
    summary: (a) => str(a, "query"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },

  // ── Run #5 core session tools (2026-11-23) ─────────────────────────────
  // Zero-argument, every-instance reads + session lifecycle. All local
  // data or this-session state: no fencing needed (nothing remote), and
  // no side effects beyond stop/new session (both keep transcripts).
  get_time: {
    label: "Time",
    status: () => "Reading the current date and time",
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  stop_agent: {
    label: "Stop",
    status: () => "Stopping the current run",
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  new_session: {
    label: "New session",
    status: () => "Starting a fresh session",
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  list_personas: {
    label: "Personas",
    status: () => "Listing personas",
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  list_sessions: {
    label: "Sessions",
    status: () => "Listing sessions",
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  session_search: {
    label: "Search sessions",
    status: (a) => `Searching sessions for ${ellipsize(String(a.query ?? ""), 40)}`,
    summary: (a) => str(a, "query"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  session_read: {
    label: "Read session",
    status: (a) => `Reading session ${str(a, "sessionId") ?? "current"}`,
    summary: (a) => {
      const sid = str(a, "sessionId") ?? "current";
      const from = typeof a.fromTurn === "number" ? a.fromTurn : null;
      const to = typeof a.toTurn === "number" ? a.toTurn : null;
      if (from != null && to != null) return `${sid} (${from}..${to})`;
      if (from != null) return `${sid} (from ${from})`;
      return sid;
    },
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },

  // ── Structure / delegation ────────────────────────────────────────────
  todo_write: {
    label: "Todos",
    status: (a) =>
      `Updating plan (${Array.isArray(a.todos) ? a.todos.length : 0} items)`,
    summary: (a) => {
      const items = Array.isArray(a.todos) ? a.todos : null;
      return items
        ? `${items.length} item${items.length === 1 ? "" : "s"}`
        : null;
    },
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  checkpoint_undo: {
    status: () => `Undoing last AI edits`,
    effect: "ROLLED_BACK",
    fence: false,
    remoteSurface: false,
  },
  run_subagent: {
    label: "Subagent",
    status: (a) => `Spawning ${String(a.type ?? "subagent")} subagent`,
    summary: (a) => str(a, "description") ?? str(a, "type"),
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  send_to_project: {
    label: "Group send",
    approvalLabel: "Send to project agent",
    status: (a) => `Delegating to ${String(a.project ?? "project")}`,
    summary: (a) => str(a, "message"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  invite_agent: {
    label: "Group invite",
    approvalLabel: "Invite agent into group",
    status: (a) => `Inviting ${String(a.agent ?? "agent")}`,
    summary: (a) => str(a, "announce") ?? str(a, "agent"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  create_group: {
    label: "Group create",
    approvalLabel: "Create group chat",
    status: (a) =>
      `Creating group${Array.isArray(a.members) ? ` with ${(a.members as string[]).length} members` : ""}`,
    summary: (a) => str(a, "group_name") ?? "cross-project group",
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  stop_participants: {
    label: "Group stop",
    approvalLabel: "Stop all group participants",
    status: () => "Stopping group participants",
    summary: () => "stop every running participant, group stays open",
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  swarm_member_diff: {
    label: "Swarm diff",
    approvalLabel: "Review swarm member changes",
    status: (a) => `Reviewing ${String(a.member ?? "member")}'s changes`,
    summary: (a) => str(a, "member"),
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  swarm_member_apply: {
    label: "Swarm apply",
    approvalLabel: "Apply swarm member's changes to the project",
    status: (a) => `Applying ${String(a.member ?? "member")}'s changes`,
    summary: (a) => str(a, "member"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  swarm_member_discard: {
    label: "Swarm discard",
    approvalLabel: "Discard swarm member's changes",
    status: (a) => `Discarding ${String(a.member ?? "member")}'s changes`,
    summary: (a) => str(a, "member"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  close_group: {
    label: "Group close",
    approvalLabel: "End and close the group",
    status: () => "Ending the group",
    summary: () => "stop participants and end the group",
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  create_persona: {
    label: "New persona",
    status: (a) => `Creating ${String(a.name ?? "persona")} persona`,
    summary: (a) => str(a, "instructions"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  set_persona: {
    label: "Switch persona",
    status: (a) => `Switching to ${String(a.persona ?? "persona")}`,
    summary: (a) => str(a, "persona"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  delete_persona: {
    approvalLabel: "Delete persona",
    status: (a) => `Deleting persona ${String(a.persona ?? "")}`,
    summary: (a) => str(a, "persona"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  project_status: {
    label: "Group status",
    status: (a) => `Checking ${String(a.project ?? "project")}`,
    summary: (a) => str(a, "project"),
    effect: "NONE",
    fence: false,
    remoteSurface: false,
  },
  save_memory: {
    approvalLabel: "Save memory",
    status: (a) => `Saving to memory: ${ellipsize(String(a.entry ?? ""), 40)}`,
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },

  // ── Terminal surfaces / media ─────────────────────────────────────────
  suggest_command: {
    label: "Suggest",
    status: (a) => `Suggesting ${ellipsize(String(a.command ?? ""), 60)}`,
    summary: (a) => str(a, "intent") ?? str(a, "description"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  open_preview: {
    label: "Preview",
    summary: (a) => str(a, "path") ?? str(a, "url"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  display_image: {
    label: "Display img",
    status: () => `Displaying image in chat`,
    summary: (a) => str(a, "path") ?? str(a, "name"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  display_video: {
    label: "Display vid",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  look_at_screen: {
    summary: (a) => str(a, "display") ?? "screen",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  generate_image: { effect: "NONE", fence: false, remoteSurface: false },
  generate_image_batch: { effect: "NONE", fence: false, remoteSurface: false },
  generate_video: { effect: "NONE", fence: false, remoteSurface: false },

  // ── Conversion / scheduled work / MCP management ──────────────────────
  convert_to_pdf: {
    label: "Convert PDF",
    summary: (a) => str(a, "targetPath") ?? str(a, "sourcePath"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  convert_image: {
    label: "Convert img",
    summary: (a) => str(a, "targetPath") ?? str(a, "sourcePath"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  watch_create: {
    label: "Watch",
    approvalLabel: "Create watch",
    status: (a) => `Watching ${ellipsize(String(a.command ?? ""), 50)}`,
    summary: (a) => str(a, "label") ?? str(a, "command"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  watch_list: {
    label: "Watches",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  watch_kill: {
    label: "Unwatch",
    summary: (a) => str(a, "watch_id"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  reminder_create: {
    label: "Reminder",
    status: (a) =>
      `Setting reminder: ${ellipsize(String(a.message ?? ""), 40)}`,
    summary: (a) =>
      `${str(a, "dueAt") ?? "?"}${a.repeat ? ` (${String(a.repeat)})` : ""}`,
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
    vault_list: {
    label: "Vault",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  reminder_list: {
    label: "Reminders",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  reminder_cancel: {
    label: "Cancel reminder",
    summary: (a) => str(a, "id"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  mcp_add_server: {
    label: "Add MCP",
    approvalLabel: "Register MCP server",
    summary: (a) => str(a, "name"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  mcp_use_server: {
    label: "MCP activate",
    status: (a) => `Activating MCP server ${String(a.name ?? "")}`,
    summary: (a) => str(a, "name"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  mcp_stop_server: {
    label: "MCP deactivate",
    status: (a) => `Deactivating MCP server ${String(a.name ?? "")}`,
    summary: (a) => str(a, "name"),
    effect: "COMMITTED",
    fence: false,
    remoteSurface: false,
  },
  mcp_list_servers: {
    label: "MCP servers",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },

  // ── Voice / radio ─────────────────────────────────────────────────────
  voice_settings: {
    label: "Voice",
    effect: "NONE", // read/list calls have no effect; changed[] → COMMITTED
    fence: true,
    remoteSurface: false,
  },
  settings: {
    label: "Settings",
    summary: () => null,
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  settings_update: {
    label: "Settings",
    summary: (a) => {
      const keys = Object.keys(a).filter((k) => k !== "list");
      return keys.length ? keys.join(", ") : null;
    },
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  settings_update_restricted: {
    label: "Settings",
    approvalLabel: "Change app settings",
    summary: (a) => {
      const keys = Object.keys(a);
      return keys.length ? keys.join(", ") : null;
    },
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  play_radio: {
    label: "Radio",
    summary: (a) => str(a, "station"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  stop_radio: {
    label: "Stop radio",
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  list_issues: {
    label: "List issues",
    summary: (a) => str(a, "repo"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  get_issue: {
    label: "Get issue",
    summary: (a) => str(a, "key"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  create_issue: {
    label: "Create issue",
    summary: (a) => str(a, "title"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  comment_issue: {
    label: "Comment issue",
    summary: (a) => str(a, "key"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  set_issue_state: {
    label: "Set issue state",
    summary: (a) => str(a, "key"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  list_pull_requests: {
    label: "List pull requests",
    summary: (a) => str(a, "repo"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  get_pull_request: {
    label: "Get pull request",
    summary: (a) => str(a, "key"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  create_pull_request: {
    label: "Create pull request",
    summary: (a) => str(a, "title"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  comment_pull_request: {
    label: "Comment pull request",
    summary: (a) => str(a, "key"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  merge_pull_request: {
    label: "Merge pull request",
    summary: (a) => str(a, "key"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  set_pull_request_state: {
    label: "Set pull request state",
    summary: (a) => str(a, "key"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: true,
  },
  ssh_list_hosts: {
    label: "List SSH hosts",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  ssh_check: {
    label: "Check SSH host",
    summary: (a) => str(a, "host"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  ssh_exec: {
    label: "Run over SSH",
    summary: (a) => `${str(a, "host")} ${str(a, "command")}`,
    effect: "COMMITTED",
    fence: true,
    // Remote stdout/stderr is attacker-influenceable → mark the session
    // injection-exposed, like web tools.
    remoteSurface: true,
  },
  tailscale_status: {
    label: "Tailscale status",
    effect: "NONE",
    fence: true,
    // Peer list comes from the tailnet (device names are user-set).
    remoteSurface: true,
  },
  schedule_task: {
    label: "Schedule task",
    summary: (a) => str(a, "prompt"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  list_tasks: {
    label: "List scheduled tasks",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  cancel_task: {
    label: "Cancel scheduled task",
    summary: (a) => str(a, "id"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  radio_list_stations: {
    label: "Stations",
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  radio_now_playing: {
    label: "Now playing",
    summary: (a) => str(a, "station"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  composer_set_text: {
    label: "Rewrote input",
    summary: (a) => {
      const t = str(a, "text") ?? "";
      return t.length > 60 ? `${t.slice(0, 57)}…` : t;
    },
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  kai_control: {
    label: "App control",
    summary: (a) => str(a, "action") ?? null,
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  // SUBSCRIPTION-CLI approval cards (docs/subscription-oauth.md 8.3,
  // 2026-12-18): a CLI permission request arrives as a native tool part whose
  // toolName is the CLI's own name and whose input is the normalized
  // `{ label, detail }` shape. Card title = CLI-appropriate phrasing, body =
  // the detail line (command / path / URL / reason) - never a raw JSON dump.
  Bash: {
    label: "Run command",
    approvalLabel: "Run command (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  BashOutput: {
    label: "Command output",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  KillShell: {
    label: "Stop shell",
    approvalLabel: "Stop background shell (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  Read: {
    label: "Read",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  Edit: {
    label: "Edit",
    approvalLabel: "Edit file (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  MultiEdit: {
    label: "Edit",
    approvalLabel: "Edit files (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  Write: {
    label: "Write",
    approvalLabel: "Write file (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  NotebookEdit: {
    label: "Edit notebook",
    approvalLabel: "Edit notebook (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  Glob: {
    label: "Find files",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  Grep: {
    label: "Search",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  LS: {
    label: "List",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  WebFetch: {
    label: "Fetch URL",
    approvalLabel: "Fetch URL (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  WebSearch: {
    label: "Web search",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  Task: {
    label: "Sub-task",
    approvalLabel: "Run sub-task (CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  TodoWrite: {
    label: "Todos",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  commandExecution: {
    label: "Run command",
    approvalLabel: "Run command (Codex)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  fileChange: {
    label: "Edit file",
    approvalLabel: "Edit file (Codex)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  permissions: {
    label: "Grant permission",
    approvalLabel: "Grant extra permissions (Codex)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  // Antigravity ACP (agy) permission kinds
  "agy-execute": {
    label: "Run command",
    approvalLabel: "Run command (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  "agy-edit": {
    label: "Edit file",
    approvalLabel: "Edit file (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
  "agy-read": {
    label: "Read file",
    approvalLabel: "Read file (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: false,
  },
  "agy-fetch": {
    label: "Fetch URL",
    approvalLabel: "Fetch URL (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  "agy-search": {
    label: "Search",
    approvalLabel: "Search (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "NONE",
    fence: true,
    remoteSurface: true,
  },
  "agy-tool": {
    label: "Tool",
    approvalLabel: "Tool (Antigravity CLI)",
    summary: (a) => str(a, "detail"),
    effect: "COMMITTED",
    fence: true,
    remoteSurface: false,
  },
};

/** Every registered tool name, exported for inventory/coverage gates. */
export function registeredToolPresentations(): readonly string[] {
  return Object.keys(REGISTRY);
}

/** Resolve the presentation for a tool name, applying safe defaults. */
export function presentationFor(toolName: string): ToolPresentation {
  const row = REGISTRY[toolName];
  if (row) {
    return row.summary
      ? row
      : { ...row, summary: summarizeToolArguments };
  }
  // Unknown tool (MCP `server__name`, future additions): conservative —
  // fence everything, assume remote if namespaced, no side effects claimed.
  // The collapsed row still shows its safe, scalar arguments inline.
  return {
    summary: summarizeToolArguments,
    effect: "NONE",
    fence: true,
    remoteSurface: toolName.includes("__"),
  };
}
