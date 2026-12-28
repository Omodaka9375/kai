import { afterEach, describe, expect, it } from "vitest";
import {
  __resetSteerStateForTests,
  clearSteerState,
  enqueueSteer,
  getPendingSteers,
  hasExecutingTool,
  noteConsumedSteers,
  spliceSteerMessages,
  takeConsumedSteers,
  takePendingSteers,
} from "./steering";

/**
 * Steering guard (2026-12-19): a message sent while a command is EXECUTING
 * is queued, not a steer (must not abort the command). The detector decides
 * "is an executing tool part present?" from the message parts.
 */

const tool = (state: string, type = "tool-bash_run") => ({ type, state });

describe("hasExecutingTool", () => {
  it("true for an input-available tool part on the last assistant message", () => {
    expect(
      hasExecutingTool([
        { role: "user", parts: [{ type: "text", text: "go" }] },
        { role: "assistant", parts: [tool("input-available")] },
      ]),
    ).toBe(true);
  });

  it("true for approval-responded (approved, continuation about to run it)", () => {
    expect(
      hasExecutingTool([{ role: "assistant", parts: [tool("approval-responded")] }]),
    ).toBe(true);
  });

  it("false for input-streaming (model still generating args = talking, steerable)", () => {
    expect(
      hasExecutingTool([{ role: "assistant", parts: [tool("input-streaming")] }]),
    ).toBe(false);
  });

  it("false for approval-requested (parked on a card; steering releases it)", () => {
    expect(
      hasExecutingTool([{ role: "assistant", parts: [tool("approval-requested")] }]),
    ).toBe(false);
  });

  it("false once the tool output is back (output-available / output-error)", () => {
    expect(
      hasExecutingTool([
        { role: "assistant", parts: [tool("output-available"), { type: "text", text: "ok" }] },
      ]),
    ).toBe(false);
    expect(
      hasExecutingTool([{ role: "assistant", parts: [tool("output-error")] }]),
    ).toBe(false);
  });

  it("scans back past trailing user messages injected mid-run (watch / reminder)", () => {
    // A watch fire appends a user message while the command still runs; the
    // last assistant message still holds the executing part.
    expect(
      hasExecutingTool([
        { role: "assistant", parts: [tool("input-available")] },
        { role: "user", parts: [{ type: "text", text: "[watch] fired" }] },
      ]),
    ).toBe(true);
  });

  it("only the LAST assistant message counts (earlier steps are settled)", () => {
    expect(
      hasExecutingTool([
        { role: "assistant", parts: [tool("input-available")] },
        { role: "assistant", parts: [{ type: "text", text: "done, next" }] },
      ]),
    ).toBe(false);
  });

  it("handles dynamic-tool type and empty/garbage input", () => {
    expect(
      hasExecutingTool([{ role: "assistant", parts: [tool("input-available", "dynamic-tool")] }]),
    ).toBe(true);
    expect(hasExecutingTool([])).toBe(false);
    expect(hasExecutingTool([{ role: "assistant", parts: [null, undefined, 42] }])).toBe(false);
  });
});

// 2026-12-28 T3 parity: mid-run steering. A follow-up sent while the agent is
// busy is parked in the inbox, drained by the agent's next prepareStep and
// appended to THAT step's request - the run is never killed.
describe("mid-run steering inbox", () => {
  afterEach(() => {
    __resetSteerStateForTests();
  });

  it("parks steers per session in arrival order and drains them once", () => {
    enqueueSteer("s1", [{ type: "text", text: "first" }]);
    enqueueSteer("s1", [{ type: "text", text: "second" }]);
    enqueueSteer("s2", [{ type: "text", text: "other" }]);
    expect(getPendingSteers("s1").map((e) => e.parts[0]?.text)).toEqual(["first", "second"]);
    expect(getPendingSteers("s2")).toHaveLength(1);
    const drained = takePendingSteers("s1");
    expect(drained.map((e) => e.parts[0]?.text)).toEqual(["first", "second"]);
    expect(getPendingSteers("s1")).toEqual([]);
    expect(takePendingSteers("s1")).toEqual([]);
    // Other sessions untouched.
    expect(getPendingSteers("s2")).toHaveLength(1);
  });

  it("ignores empty enqueues and clears on session teardown", () => {
    enqueueSteer("s1", []);
    expect(getPendingSteers("s1")).toEqual([]);
    enqueueSteer("s1", [{ type: "text", text: "x" }]);
    noteConsumedSteers("s1", [[{ type: "text", text: "x" }]], 1);
    clearSteerState("s1");
    expect(getPendingSteers("s1")).toEqual([]);
    expect(takeConsumedSteers("s1")).toEqual([]);
  });

  it("records consumed steers with the step boundary and takes them once", () => {
    noteConsumedSteers("s1", [[{ type: "text", text: "a" }], [{ type: "text", text: "b" }]], 2);
    const consumed = takeConsumedSteers("s1");
    expect(consumed).toHaveLength(2);
    expect(consumed[0]).toMatchObject({ afterSteps: 2 });
    expect(takeConsumedSteers("s1")).toEqual([]);
  });

  it("splices a finished assistant message at the injection step boundary", () => {
    const assistant = {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "step-0" },
        { type: "step-start" },
        { type: "text", text: "step-1" },
        { type: "step-start" },
        { type: "text", text: "step-2" },
      ],
    };
    const out = spliceSteerMessages(
      assistant,
      [{ parts: [{ type: "text", text: "steer" }], afterSteps: 2 }],
      () => "u-steer-1",
    );
    // assistant half (steps 0-1) -> user steer -> assistant continuation (step 2)
    expect(out.map((s) => s.kind)).toEqual(["assistant", "user", "assistant"]);
    const first = out[0] as {
      kind: "assistant";
      message: { id: string; parts: Array<{ type: string }> };
    };
    expect(first.message.parts.filter((p) => p.type === "step-start")).toHaveLength(2);
    expect(out[1]).toMatchObject({ kind: "user", id: "u-steer-1" });
    const last = out[2] as {
      kind: "assistant";
      message: { id: string; parts: Array<{ type: string; text?: string }> };
    };
    expect(last.message.parts.some((p) => p.text === "step-2")).toBe(true);
    expect(first.message.id).not.toBe(last.message.id);
  });

  it("returns the message untouched when nothing was consumed", () => {
    const assistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "x" }] };
    const out = spliceSteerMessages(assistant, [], () => "u");
    expect(out).toEqual([{ kind: "assistant", message: assistant }]);
  });
});
