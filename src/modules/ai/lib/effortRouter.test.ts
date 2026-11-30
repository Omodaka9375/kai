import { describe, expect, it } from "vitest";
import { routeThinkingMode } from "./effortRouter";

describe("routeThinkingMode", () => {
  it("steps xhigh down to medium on a simple ask", () => {
    expect(routeThinkingMode("xhigh", "run the tests please")).toEqual({
      mode: "medium",
      steppedDown: true,
    });
  });

  it("steps high down to low on a simple ask", () => {
    expect(routeThinkingMode("high", "commit this")).toEqual({
      mode: "low",
      steppedDown: true,
    });
  });

  it("keeps xhigh when the ask carries code or an error", () => {
    const ask = "why does this throw:\n```\nTypeError: x is not a function\n```";
    expect(routeThinkingMode("xhigh", ask)).toEqual({
      mode: "xhigh",
      steppedDown: false,
    });
  });

  it("keeps the pinned mode on architecture/debug/investigate asks", () => {
    for (const ask of [
      "review the auth architecture",
      "debug the flaky test",
      "investigate why memory grows",
      "is this concurrent access safe?",
    ]) {
      expect(routeThinkingMode("xhigh", ask)).toEqual({
        mode: "xhigh",
        steppedDown: false,
      });
    }
  });

  it("never touches off / low / medium", () => {
    for (const mode of ["off", "low", "medium"] as const) {
      expect(routeThinkingMode(mode, "run the tests")).toEqual({
        mode,
        steppedDown: false,
      });
    }
  });

  it("keeps the pinned mode on long asks", () => {
    const ask = "please ".repeat(200) + "do it";
    expect(routeThinkingMode("xhigh", ask).steppedDown).toBe(false);
  });

  it("keeps the pinned mode on empty / null asks", () => {
    expect(routeThinkingMode("high", "").steppedDown).toBe(false);
    expect(routeThinkingMode("high", null).steppedDown).toBe(false);
  });
});