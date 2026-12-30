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

// ── Mid-run steering inbox (2026-12-28, T3 parity: steer, don't kill) ──────
//
// When the agent is mid-run (a tool is executing) a follow-up from the user is
// no longer "stop the run and resend": the message is parked in this inbox and
// drained by the agent's OWN next `prepareStep`, which appends it to that
// step's request as a user message. The model sees it between steps, the run
// keeps its tools and context, nothing is aborted.
//
// Entries the run never drained (it finished / errored / was aborted first)
// STAY pending; AgentRunBridge's idle branch picks them up and sends them as
// the next turn.

export type SteerPart = { type: string; [k: string]: unknown };

export type SteerEntry = {
  /** Message parts as the user composed them (text + image file parts). */
  parts: SteerPart[];
  /** Monotonic arrival order. */
  seq: number;
};

/** A steer that a run actually INJECTED mid-flight. `afterSteps` is the
 *  number of completed agent steps before the injection point (0-based split
 *  marker into the assistant message's `step-start` parts). Surfaced by the
 *  UI at run finish so the transcript shows the steer between the two halves. */
export type ConsumedSteer = {
  parts: SteerPart[];
  afterSteps: number;
};

const steerInbox = new Map<string, SteerEntry[]>();
const consumedSteers = new Map<string, ConsumedSteer[]>();
let steerSeq = 0;

/** Park a follow-up for in-run injection on the session's active run. */
export function enqueueSteer(sessionId: string, parts: SteerPart[]): void {
  if (!sessionId || parts.length === 0) return;
  const list = steerInbox.get(sessionId) ?? [];
  list.push({ parts, seq: ++steerSeq });
  steerInbox.set(sessionId, list);
}

/** Pending (not yet injected) steers for a session, oldest first. */
export function getPendingSteers(sessionId: string): SteerEntry[] {
  return steerInbox.get(sessionId) ?? [];
}

/** Take every pending steer (removes them). Called at the run's next step and
 *  by the idle fallback path. */
export function takePendingSteers(sessionId: string): SteerEntry[] {
  const list = steerInbox.get(sessionId);
  if (!list || list.length === 0) return [];
  steerInbox.delete(sessionId);
  return list;
}

/** Record steers as injected after `afterSteps` completed steps. */
export function noteConsumedSteers(
  sessionId: string,
  entries: ReadonlyArray<SteerPart[]>,
  afterSteps: number,
): void {
  if (!sessionId || entries.length === 0) return;
  const list = consumedSteers.get(sessionId) ?? [];
  for (const parts of entries) list.push({ parts, afterSteps });
  consumedSteers.set(sessionId, list);
}

/** Read the consumed steers WITHOUT consuming them (pre-splice check). */
export function peekConsumedSteers(sessionId: string): ConsumedSteer[] {
  return consumedSteers.get(sessionId) ?? [];
}

/** Take the consumed steers to splice into the finished assistant message. */
export function takeConsumedSteers(sessionId: string): ConsumedSteer[] {
  const list = consumedSteers.get(sessionId);
  if (!list || list.length === 0) return [];
  consumedSteers.delete(sessionId);
  return list;
}

/** Session teardown: drop everything. */
export function clearSteerState(sessionId: string): void {
  steerInbox.delete(sessionId);
  consumedSteers.delete(sessionId);
}

/** Test hook. */
export function __resetSteerStateForTests(): void {
  steerInbox.clear();
  consumedSteers.clear();
  steerSeq = 0;
}

/**
 * Split a finished assistant message at the steer injection points.
 *
 * The SDK writes one `step-start` part per agent step, in order. A steer
 * consumed at `afterSteps = k` landed between step k-1 and step k, which is
 * the position of the (k+1)-th `step-start` part. Injected steers are
 * returned as user messages interleaved with the assistant halves, mirroring
 * T3's timeline: assistant half -> user steer -> assistant continuation.
 */
export function spliceSteerMessages<
  M extends { id: string; role: string; parts: Array<{ type: string; [k: string]: unknown }> },
>(
  assistant: M,
  consumes: ReadonlyArray<ConsumedSteer>,
  makeUserId: () => string,
): Array<
  | { kind: "assistant"; message: M }
  | { kind: "user"; id: string; parts: SteerPart[] }
> {
  if (consumes.length === 0) return [{ kind: "assistant", message: assistant }];

  // positions of step-start parts -> split indexes into assistant.parts
  const stepStarts: number[] = [];
  assistant.parts.forEach((p, i) => {
    if (p.type === "step-start") stepStarts.push(i);
  });

  const splitIndexFor = (afterSteps: number): number => {
    if (afterSteps <= 0) return 0;
    // after `afterSteps` completed steps = start of step number afterSteps
    if (afterSteps >= stepStarts.length) return assistant.parts.length;
    return stepStarts[afterSteps]!;
  };

  type Segment =
    | { kind: "assistant"; message: M }
    | { kind: "user"; id: string; parts: SteerPart[] };
  const out: Segment[] = [];
  const ordered = consumes
    .map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.afterSteps - b.c.afterSteps || a.i - b.i);

  let cursor = 0;
  let sliceIndex = 0;
  const sliceMessage = (parts: M["parts"]): M => {
    sliceIndex += 1;
    return { ...assistant, id: `${assistant.id}-steer-${sliceIndex}`, parts } as M;
  };
  for (const { c } of ordered) {
    const idx = Math.max(cursor, splitIndexFor(c.afterSteps));
    if (idx > cursor) {
      out.push({
        kind: "assistant",
        message: sliceMessage(assistant.parts.slice(cursor, idx)),
      });
    }
    out.push({ kind: "user", id: makeUserId(), parts: c.parts });
    cursor = idx;
  }
  if (cursor < assistant.parts.length) {
    out.push({
      kind: "assistant",
      message: sliceMessage(assistant.parts.slice(cursor)),
    });
  }
  // Drop empty assistant slivers (no parts) so the transcript has no blank row.
  return out.filter((s) => s.kind === "user" || s.message.parts.length > 0);
}
