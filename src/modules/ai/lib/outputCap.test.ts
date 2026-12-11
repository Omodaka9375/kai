import { describe, expect, it } from "vitest";
import {
  capToolOutput,
  isCappedResult,
  MAX_OUTPUT_CHARS,
} from "./outputCap";
import {
  noteToolSavings,
  getToolSavings,
  resetToolSavings,
  subscribeToolSavings,
  getToolSavingsVersion,
} from "./savingsLedger";

// Gortex-inspired response-shaping disciplines (2026-11-28):
//  1. outputCap - budget-by-default backstop on every tool result
//  2. savingsLedger - honest accounting: only measured avoided bytes, no
//     zero-baseline rows (no counterfactual = no row)

describe("capToolOutput", () => {
  it("passes small results through untouched (same reference)", () => {
    const obj = { hello: "world" };
    expect(capToolOutput("read_file", obj)).toBe(obj);
    expect(capToolOutput("read_file", "short string")).toBe("short string");
    expect(capToolOutput("read_file", null)).toBe(null);
  });

  it("clips an oversized string with an in-band truncation marker", () => {
    const huge = "x".repeat(MAX_OUTPUT_CHARS + 5000);
    const capped = capToolOutput("bash_run", huge);
    expect(isCappedResult(capped)).toBe(true);
    if (!isCappedResult(capped)) return;
    const value = capped.value as string;
    expect(value.length).toBeLessThan(huge.length);
    expect(value).toContain("tool output truncated");
    expect(capped._counterfactualChars).toBe(huge.length);
  });

  it("replaces an oversized OBJECT with a marked stub, not silent loss", () => {
    const huge = { rows: ["y".repeat(MAX_OUTPUT_CHARS + 100)] };
    const capped = capToolOutput("mcp_tool", huge);
    expect(isCappedResult(capped)).toBe(true);
    if (!isCappedResult(capped)) return;
    const value = capped.value as { truncated: boolean; tool: string };
    expect(value.truncated).toBe(true);
    expect(value.tool).toBe("mcp_tool");
  });

  it("JSON.stringify-circular values pass through uncapped (never throws)", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => capToolOutput("read_file", circular)).not.toThrow();
    expect(capToolOutput("read_file", circular)).toBe(circular);
  });
});

describe("savingsLedger - honesty rules", () => {
  const SID = "test-savings-ledger";

  it("books only measured avoided bytes (counterfactual - actual)", () => {
    resetToolSavings(SID);
    noteToolSavings(SID, "unchanged-read", 80_000, 4_000);
    const s = getToolSavings(SID);
    expect(s.tokens).toBe(Math.round((80_000 - 4_000) / 4)); // 19k
    expect(s.events).toBe(1);
  });

  it("books NOTHING when there is no counterfactual (no zero-baseline rows)", () => {
    resetToolSavings(SID);
    // actual >= counterfactual: the tool shipped MORE than the naive path
    // would have - no savings to claim.
    noteToolSavings(SID, "unchanged-read", 4_000, 80_000);
    expect(getToolSavings(SID).tokens).toBe(0);
    expect(getToolSavings(SID).events).toBe(0);
    // zero avoided chars: same
    noteToolSavings(SID, "output-cap", 5_000, 5_000);
    expect(getToolSavings(SID).events).toBe(0);
  });

  it("ignores null session ids and caps pathological single events", () => {
    resetToolSavings(SID);
    noteToolSavings(null, "output-cap", 1_000_000, 0);
    expect(getToolSavings(null).tokens).toBe(0);
    noteToolSavings(SID, "output-cap", 10_000_000, 0);
    // capped at MAX_TOKENS_PER_EVENT = 100k
    expect(getToolSavings(SID).tokens).toBe(100_000);
  });

  it("prices USD at note time when a price is given", () => {
    resetToolSavings(SID);
    noteToolSavings(SID, "not-modified", 40_000, 0, 5);
    // 10k tokens * $5/M = $0.05
    expect(getToolSavings(SID).usd).toBeCloseTo(0.05, 6);
  });

  it("notifies subscribers and bumps version on savings updates and reset", () => {
    resetToolSavings(SID);
    let calls = 0;
    const unsub = subscribeToolSavings(() => {
      calls++;
    });
    const v0 = getToolSavingsVersion();
    noteToolSavings(SID, "tool-diet", 40_000, 10_000);
    expect(calls).toBe(1);
    expect(getToolSavingsVersion()).toBe(v0 + 1);
    resetToolSavings(SID);
    expect(calls).toBe(2);
    unsub();
    noteToolSavings(SID, "tool-diet", 40_000, 10_000);
    expect(calls).toBe(2);
  });

  it("ToolSavingsRow renders outside the MemoChain gate in both context dropdowns", async () => {
    const { readFileSync } = await import("node:fs");
    // The mini window's context ring moved out of AiMiniWindow into
    // ContextIndicator.tsx (41e6cf2); the savings row went with it.
    for (const rel of [
      "../components/ContextIndicator.tsx",
      "../components/ProjectChatGrid.tsx",
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src).toContain("<ToolSavingsRow sessionId={sessionId} />");
    }
    const statsSrc = readFileSync(
      new URL("../components/MemoChainContextStats.tsx", import.meta.url),
      "utf8",
    );
    const memoRows = statsSrc.split("export function MemoChainContextRows")[1] ?? "";
    expect(memoRows).not.toContain("Tool savings");
  });
});