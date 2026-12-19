/**
 * Steering guards (2026-12-19).
 *
 * Steering = the user sends a message while the agent is busy. When the
 * model is TALKING (streaming text), the composer path stops the run and
 * sends the queued message as the next user turn — that is the expected
 * "steer the conversation" behavior.
 *
 * When the model is RUNNING A COMMAND (a tool call is executing — a long
 * bash_run, a media job, an MCP call), aborting the run kills the command
 * mid-flight through the tool's AbortSignal. The steering message must wait
 * for the current command to finish, then behave exactly like the talking
 * case (2026-12-19 report: "if it's running a command, it stops the
 * command. It shouldn't — it should just do it after the command").
 */

/** Tool-part states that mean a tool call is ACTUALLY EXECUTING:
 *  - `input-available`: args fully received, execution in flight, output
 *    not back yet.
 *  - `approval-responded`: approved, the continuation is about to run it.
 *  NOT `input-streaming` (the model is still generating the args — that is
 *  the "talking" case, steerable) and NOT `approval-requested` (the run is
 *  paused waiting on the user; steering there intentionally releases it). */
export const EXECUTING_TOOL_STATES: ReadonlySet<string> = new Set([
  "input-available",
  "approval-responded",
]);

type LooseMessage = {
  role?: string;
  parts?: ReadonlyArray<unknown>;
};

function isExecutingToolPart(part: unknown): boolean {
  const p = part as { type?: unknown; state?: unknown } | null;
  if (!p || typeof p !== "object") return false;
  const type = typeof p.type === "string" ? p.type : "";
  // Tool parts are `tool-<name>`; dynamic tools use the literal type.
  if (!type.startsWith("tool-") && type !== "dynamic-tool") return false;
  const state = typeof p.state === "string" ? p.state : "";
  return EXECUTING_TOOL_STATES.has(state);
}

/**
 * True when the session's LAST assistant message holds a tool part that is
 * executing right now. Scans backwards past any trailing user/system
 * messages (watch injections append those mid-run) to the last assistant
 * message — only its parts can be live; earlier steps are settled.
 */
export function hasExecutingTool(messages: ReadonlyArray<LooseMessage>): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    for (const p of m.parts ?? []) {
      if (isExecutingToolPart(p)) return true;
    }
    return false;
  }
  return false;
}
