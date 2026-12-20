/**
 * Subscription-CLI tool names that can arrive on a KAI approval card
 * (docs/subscription-oauth.md section 8.3, 2026-12-18).
 *
 * A CLI permission request is emitted as a NATIVE `tool-*` part whose
 * toolName is the CLI's own name (Claude: `Bash` / `Edit` / `Write` / ...;
 * Codex: `commandExecution` / `fileChange` / `permissions`). The card reads
 * labels + preview from the shared registries (toolPresentations, policy,
 * AiToolApproval), so these names get their own rows there - the user must
 * see "Run command" and the command line, not a raw JSON dump.
 *
 * The part input is the normalized shape `{ label, detail }`: label = the
 * human phrase, detail = the command line, path, URL, or reason.
 */

export const CLI_APPROVAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Claude Code tool names
  "Bash",
  "BashOutput",
  "KillShell",
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Task",
  "TodoWrite",
  // Codex app-server approval kinds
  "commandExecution",
  "fileChange",
  "permissions",
  // Antigravity ACP (agy) permission kinds -> `agy-<kind>` tool names
  "agy-edit",
  "agy-execute",
  "agy-read",
  "agy-fetch",
  "agy-search",
  "agy-tool",
]);

/** True when `toolName` is a CLI approval card (see module doc). */
export function isCliApprovalToolName(toolName: string): boolean {
  return CLI_APPROVAL_TOOL_NAMES.has(toolName);
}
