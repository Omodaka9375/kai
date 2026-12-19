import { describe, expect, it } from "vitest";
import { hasExecutingTool } from "./steering";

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
