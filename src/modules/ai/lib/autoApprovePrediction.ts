/**
 * UI-side prediction of the bridge's auto-approve gate.
 *
 * AgentRunBridge's auto-approve effect is the AUTHORITATIVE decider — this
 * module is a deliberate MIRROR of its carve-outs (kept in lockstep by
 * autoApprovePrediction.test.ts, which pins the bridge source to the same
 * checks in the same order). Why it exists: in autoApprove "all" mode the
 * bridge approves each pending call on a `setTimeout(0)` after the next
 * messages update — up to a throttle cycle AFTER the approval part first
 * renders. The approval card used to paint the FULL bordered card for that
 * window and then collapse to the flat one-row chip, which read as a
 * blink/glitch on every single tool call. The card consults this predictor
 * and renders the flat row from the FIRST frame for calls the bridge is
 * guaranteed to approve.
 *
 * If the mirror ever diverges from the bridge, the failure mode is bounded:
 * a flat row for a call the bridge then leaves pending. The lockstep test
 * is what prevents that; keep both sides in sync when editing either.
 */

import { CONTROL_AGENT_POWER_ACTIONS } from "@/modules/control/catalog";

/**
 * Tools whose approval card is a PRIVACY boundary - auto-approve never
 * applies, even under autoApprove: "all". Mirrors the bridge's
 * PRIVACY_APPROVAL_TOOLS (see screenConsent.test.ts for the enforcement
 * pins on the bridge copy).
 */
const PRIVACY_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "look_at_screen",
]);

/**
 * Tools that change the agent's STANDING authority or leave persistent
 * artifacts that outlive the run. Even under autoApprove: "all" these must
 * stop for a click — Allow means "do my task without pestering me", not
 * "re-program what I am allowed to do in every future session".
 *
 * The distinction the original gate missed: elevated bash / screen capture /
 * signed commits are the only carve-outs, so every tool below silently
 * auto-approved in Allow mode. That let the agent, with zero prompts:
 *   - rewrite `customInstructions` (text appended to EVERY future prompt)
 *     and `defaultShell` (what every one-shot exec runs through),
 *   - register an MCP server whose tools then load into later sessions,
 *   - author a skill (standing reusable instructions, and a skill's
 *     `mcp_servers` relaunch silently on `#handle`),
 *   - start a watch (recurring unattended shell execution),
 *   - delete a persona (irreversible),
 *   - persist memory entries (`save_memory`): MEMORY.md is injected into
 *     EVERY future session's system prompt — the same standing-authority
 *     archetype as customInstructions, reachable by anything that can steer
 *     the model (fetched page, MCP output, poisoned repo file).
 *
 * This mirrors, for the interactive path, what `personaWorkspace.ts` already
 * does for headless personas ("global user-surface tools that mutate state
 * OUTLIVING the run"). The agent's own leash (`subagentMaxSteps`) rides
 * inside `settings_update_restricted`, so it is covered by the first entry.
 *
 * Only card-bearing tools belong here: a `needsApproval:false` tool never
 * reaches this gate, so listing it would be dead code that reads as a guard.
 */
export const STANDING_AUTHORITY_TOOLS: ReadonlySet<string> = new Set([
  "settings_update_restricted",
  "mcp_add_server",
  "create_skill",
  "update_skill",
  "install_skill",
  "watch_create",
  "delete_persona",
  "save_memory",
  // Scheduled tasks fire prompts into a session on a timer (or on ANY
  // webhook delivery) with no human at the keyboard - strictly stronger
  // standing authority than watch_create, which only polls and reports.
  "schedule_task",
  "cancel_task",
]);

/**
 * CONTROL-PLANE POWER ACTIONS (2026-12-16 review MUST): the kai_control
 * envelope can answer OTHER sessions' approval cards (approval.respond) and
 * start runs in ANY session (chat.send). Under Allow-all, a kai_control
 * card is auto-approved like any other — which would let an agent approve
 * another session's NEVER-auto-approved carve-out card (elevated bash,
 * screen capture, save_memory...) with zero clicks. Shape-based carve-out,
 * shared by the bridge gate and this mirror: a kai_control call whose
 * action is a power action ALWAYS stops for a click.
 */
// SINGLE SOURCE OF TRUTH (2026-12-16 second review): the power-action list
// lives in the control catalog (CONTROL_AGENT_POWER_ACTIONS) - the catalog is
// what the action set is validated against end to end, so deriving the gate
// set from it means a new power action added there is automatically carved
// out here too. (A private duplicate silently kept the old set when the
// catalog grew.)
const CONTROL_POWER_ACTIONS: ReadonlySet<string> = new Set(
  CONTROL_AGENT_POWER_ACTIONS,
);

/**
 * CROSS-PROJECT RUN-DRIVE + MEMBERSHIP GRANTS (2026-12-16 third review):
 * these tools send work to, grant workspace/membership to, or mutate the
 * state of OTHER projects' agents - the same agent-power class as the
 * control-plane actions above, reached through different plumbing. Under
 * Allow-all they previously auto-approved: an Allow-all agent could spin up
 * a group, become its coordinator, drive other projects' agents and consume
 * swarm copies with zero clicks. The approval card IS the human grant.
 * Not part of STANDING_AUTHORITY_TOOLS: these act NOW, on other projects,
 * not on the agent's own future permissions - and none are eligible for
 * the Always-Allow grant list.
 */
const CROSS_PROJECT_DRIVE_TOOLS: ReadonlySet<string> = new Set([
  "create_group",
  "invite_agent",
  "send_to_project",
  "stop_participants",
  "swarm_member_apply",
  "swarm_member_discard",
]);

/** True when this tool call is a kai_control invocation whose action is an
 *  agent-power action (cross-session run drive / card answer). Pure. */
export function isPowerControlCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (toolName !== "kai_control") return false;
  const action =
    typeof input?.action === "string" ? input.action : undefined;
  return action !== undefined && CONTROL_POWER_ACTIONS.has(action);
}

/** Detect a `git commit` invocation (not commit-tree) inside a bash_run
 *  command. Mirrors the bridge's isGitCommitCommand. */
function isGitCommitCommand(command: string | undefined): boolean {
  if (!command) return false;
  return (
    /\bgit\s+commit(?:\s|$)/.test(command) &&
    !/\bgit\s+commit-tree\b/.test(command)
  );
}

export type AutoApprovalPrediction = {
  /** The owning session's auto-approve mode ("off" | "all"). */
  autoApprove: "off" | "all";
  toolName: string;
  input: Record<string, unknown> | undefined;
  /** Commit signing is set to "ask for approval". */
  signingApprovalRequired: boolean;
  /** Standing-authority tools the user granted "Always Allow" on the
   *  approval card. Read from the preferences store by the callers; kept
   *  as an explicit arg (not a store import) so this module stays pure and
   *  both callers pass the SAME list. Absent = no grants. */
  alwaysAllowedAuthorityTools?: readonly string[];
};

/** True when the bridge WILL auto-approve this pending call. Mirrors the
 *  bridge's per-part gate exactly (elevated → privacy → signed commit).
 *  The carve-outs are SHAPE-based, not name-based — MCP (`server__*`)
 *  wrappers of shell execution or git commits stop for the same clicks
 *  their first-party equivalents do. */
export function predictAutoApproval(
  args: AutoApprovalPrediction,
): boolean {
  if (args.autoApprove !== "all") return false;
  // Elevation is a stronger trust boundary — never auto-approved, even
  // under "all". The user must click the elevation card.
  if (args.input?.elevated === true) {
    return false;
  }
  // CONTROL-PLANE POWER ACTIONS (2026-12-16 review MUST): a kai_control
  // call that answers another session's approval card or drives a run in
  // another session never auto-approves. Without this, an Allow-all agent
  // approves a DIFFERENT session's carved-out card (elevated bash, screen
  // capture, save_memory) with zero clicks — the cross-session bypass.
  // Outranks Always-Allow grants: those cover standing-authority TOOLS,
  // not the power-action shape.
  if (isPowerControlCall(args.toolName, args.input)) return false;
  // Cross-project run-drive / membership grants (group + swarm tools):
  // never auto-approved, same agent-power class as control power actions.
  if (CROSS_PROJECT_DRIVE_TOOLS.has(args.toolName)) return false;
  // Screen capture's approval card IS the privacy boundary.
  if (PRIVACY_APPROVAL_TOOLS.has(args.toolName)) return false;
  // Standing-authority changes (app behavior, MCP registration, skills,
  // watches, persona deletion) are never auto-approved — Allow governs the
  // current task, not what the agent may permanently reconfigure. EXCEPT
  // an explicit user grant ("Always Allow" on the card, revocable in
  // Settings → Security): that is a per-tool decision the user already
  // made, not session-level Allow being stretched.
  if (
    STANDING_AUTHORITY_TOOLS.has(args.toolName) &&
    !(args.alwaysAllowedAuthorityTools ?? []).includes(args.toolName)
  ) {
    return false;
  }
  // Commit-signing "ask for approval" outranks autoApprove: "all". Command-
  // shaped inputs across first-party and MCP shapes (command/cmd/script —
  // the same field set the central tool guards probe).
  if (
    args.signingApprovalRequired &&
    isGitCommitCommand(
      (args.input?.command ?? args.input?.cmd ?? args.input?.script) as
        | string
        | undefined,
    )
  ) {
    return false;
  }
  return true;
}

/** True when NO approval card should wait for the user, in ANY mode — the
 *  one-click grant case. Ask mode never bypasses anything EXCEPT an
 *  explicitly granted authority tool: the user clicked "Always Allow" on
 *  that exact tool, so the card would be a rubber stamp they already
 *  stamped. Everything else (elevated, privacy, signed commits, non-granted
 *  authority tools) still stops in Ask mode. Used by the bridge's manual
 *  pending-count and by the card renderer to know a grant applies. */
export function isAlwaysAllowedAuthorityTool(
  toolName: string,
  alwaysAllowedAuthorityTools: readonly string[] | undefined,
): boolean {
  return (
    STANDING_AUTHORITY_TOOLS.has(toolName) &&
    (alwaysAllowedAuthorityTools ?? []).includes(toolName)
  );
}
