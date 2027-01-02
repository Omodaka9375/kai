import { buildEditTools } from "./edit";
import { buildFsTools } from "./fs";
import { buildImageGenTools } from "./image-gen";
import { buildVideoGenTools } from "./video-gen";
import { buildSearchTools } from "./search";
import { buildShellTools } from "./shell";
import { buildSubagentTools } from "./subagent";
import { buildTerminalTools } from "./terminal";
import { buildTodoTools } from "./todo";
import { buildWebTools } from "./web";
import { buildMemoryTools } from "./memory";
import { buildBatchEditTools } from "./batchEdit";
import { buildReplaceExactTools } from "./replaceExact";
import { buildTerminalImageTools } from "./terminalImage";
import { buildTerminalVideoTools } from "./terminalVideo";
import { buildWatchTools } from "./watch";
import { buildScreenTools } from "./screen";
import { buildMcpTools } from "./mcpTools";
import { buildRadioTools } from "./radio";
import { buildComposerTools } from "./composerTool";
import { buildControlTools } from "./control";
import { buildSettingsTools } from "./settings";
import { buildVoiceTools } from "./voice";
import { buildGroupTools, buildCreateGroupTool } from "./group";
import { buildGmailTools } from "./gmail";
import { buildSocialTools } from "./social";
import { buildReminderTools } from "./reminders";
import { buildTaskTools } from "./tasks";
import { buildPlatformReachTools } from "./platformReach";
import { buildDomainTools } from "./domain";
import { buildPersonaTools } from "./persona";
import { buildSkillTools } from "./skills";
import { buildVaultTools } from "./vault";
import { buildSessionTools } from "./session";
import { buildIssueTools } from "./issues";
import { buildPullRequestTools } from "./pullRequests";
import { buildRemoteHostTools } from "./remoteHosts";

export { resolvePath, type ToolContext } from "./context";

/** CODE MODE allowlist (2026-11-30): the coding core that ships when a
 *  session runs /code. Every id must exist in the live registry - pinned
 *  by codeMode.test.ts against the tools sources so a rename fails CI
 *  instead of silently shrinking the diet. Curated for: locate -> read ->
 *  edit -> run -> verify. */
export const CODE_MODE_TOOLS: readonly string[] = [
  // Locate
  "grep",
  "glob",
  "list_directory",
  "read_file",
  "get_terminal_output",
  // Edit (with undo + recovery)
  "edit",
  "batch_edit",
  "write_file",
  "replace_exact",
  "checkpoint_undo",
  "create_directory",
  // Run / verify
  "bash_run",
  "bash_background",
  "bash_logs",
  "bash_list",
  "bash_kill",
  // Trajectory & closed-loop session history
  "todo_write",
  "session_search",
  "session_read",
];

/** Core tools: filesystem, editing, shell, terminal — always available. */
export function buildCoreTools(ctx: import("./context").ToolContext) {
  return {
    ...buildFsTools(ctx),
    ...buildEditTools(ctx),
    ...buildShellTools(ctx),
    ...buildTerminalTools(ctx),
    ...buildMemoryTools(ctx),
    ...buildBatchEditTools(ctx),
    ...buildReplaceExactTools(ctx),
    ...buildTerminalImageTools(ctx),
    ...buildTerminalVideoTools(ctx),
    ...buildWatchTools(ctx),
    ...buildReminderTools(ctx),
    ...buildTaskTools(ctx),
    ...buildScreenTools(ctx),
    ...buildMcpTools(ctx),
    ...buildRadioTools(ctx),
    ...buildSettingsTools(ctx),
    ...buildVoiceTools(ctx),
    ...buildGroupTools(ctx),
    ...buildCreateGroupTool(ctx),
    ...buildPersonaTools(ctx),
    ...buildGmailTools(ctx),
    ...buildSocialTools(ctx),
    ...buildSkillTools(ctx),
    ...buildVaultTools(ctx),
    ...buildSessionTools(ctx),
    ...buildIssueTools(),
    ...buildPullRequestTools(),
    ...buildRemoteHostTools(),
    ...buildComposerTools(ctx),
    ...buildControlTools(ctx),
  } as const;
}

/** Extended tools: search, subagent, todo, web, media gen — loaded on demand. */
export function buildExtendedTools(ctx: import("./context").ToolContext) {
  return {
    ...buildSearchTools(ctx),
    ...buildSubagentTools(ctx),
    ...buildTodoTools(ctx),
    ...buildWebTools(ctx),
    ...buildDomainTools(),
    ...buildImageGenTools(ctx),
    ...buildVideoGenTools(ctx),
    ...buildPlatformReachTools(ctx),
  } as const;
}

/** All tools combined (core + extended + MCP). */
export function buildTools(
  ctx: import("./context").ToolContext,
  mcpTools?: Record<string, unknown>,
) {
  return {
    ...buildCoreTools(ctx),
    ...buildExtendedTools(ctx),
    ...(mcpTools ?? {}),
  } as const;
}

export type ChatTools = ReturnType<typeof buildTools>;
export type CoreTools = ReturnType<typeof buildCoreTools>;
export type ExtendedTools = ReturnType<typeof buildExtendedTools>;
