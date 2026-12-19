import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * usage.summary (2026-12-19) — READ control action over the usage ledger.
 * Same aggregation as the Cost Tracker UI: optional sinceDays window,
 * per-model rows, plan/local rules inherited from aggregateUsage.
 */

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const rowsMock = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock("@/modules/ai/lib/usageLedger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/ai/lib/usageLedger")>();
  return {
    ...actual,
    readUsageLedger: async () => rowsMock.rows,
  };
});

import { __controlHandlersForTest, installControlBridge } from "./controlBridge";

function makeRow(ts: number, modelId: string, costUsd: number) {
  return {
    schemaVersion: 1,
    kind: "usage",
    ts,
    sessionId: "s1",
    modelId,
    provider: "openai",
    usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reasoningTokens: 0 },
    price: { input: 1, output: 2, cacheRead: null },
    costUsd,
    fold: { untrimmedInputTokens: 0, trimmedInputTokens: 0, recalledTokens: 0, savedUsd: 0, savedTokens: 0 },
  };
}

beforeEach(async () => {
  await installControlBridge();
  rowsMock.rows = [];
});

describe("usage.summary handler", () => {
  it("defaults to a 7-day window and sums spend/requests per model", async () => {
    const now = Date.now();
    rowsMock.rows = [
      makeRow(now - 1000, "openai/gpt-x", 1.5),
      makeRow(now - 2 * 86_400_000, "openai/gpt-x", 0.5),
      makeRow(now - 30 * 86_400_000, "openai/gpt-old", 99), // outside 7d
    ];
    const out = (await __controlHandlersForTest()["usage.summary"]!({})) as {
      sinceDays: number;
      truncated: boolean;
      requests: number;
      spentUsd: number;
      perModel: Array<{ modelId: string; requests: number; spentUsd: number }>;
    };
    expect(out.sinceDays).toBe(7);
    expect(out.truncated).toBe(false);
    expect(out.requests).toBe(2);
    expect(out.spentUsd).toBeCloseTo(2.0);
    expect(out.perModel.map((m) => m.modelId)).toEqual(["openai/gpt-x"]);
  });

  it("honors a wider sinceDays and clamps out-of-range input", async () => {
    const now = Date.now();
    rowsMock.rows = [makeRow(now - 30 * 86_400_000, "openai/gpt-old", 3)];
    const handlers = __controlHandlersForTest();
    const wide = (await handlers["usage.summary"]!({ sinceDays: 60 })) as {
      sinceDays: number;
      requests: number;
    };
    expect(wide.sinceDays).toBe(60);
    expect(wide.requests).toBe(1);
    const clamped = (await handlers["usage.summary"]!({ sinceDays: 99999 })) as {
      sinceDays: number;
    };
    expect(clamped.sinceDays).toBe(365);
    const bad = (await handlers["usage.summary"]!({ sinceDays: "nope" })) as {
      sinceDays: number;
    };
    expect(bad.sinceDays).toBe(7);
  });

  it("flags truncated=true when the 60k-row cap cut the window short", async () => {
    // Newest-first capped read: if we got 60k rows AND the oldest visible
    // row is still inside the window, older rows exist that we could not
    // see — the summary must say so instead of silently under-reporting.
    const now = Date.now();
    const many: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 60_000; i++) many.push(makeRow(now - i * 1000, "openai/gpt-x", 0.01));
    const { readUsageLedger } = await import("@/modules/ai/lib/usageLedger");
    void readUsageLedger;
    rowsMock.rows = many;
    const out = (await __controlHandlersForTest()["usage.summary"]!({ sinceDays: 365 })) as {
      truncated: boolean;
      requests: number;
    };
    expect(out.truncated).toBe(true);
    expect(out.requests).toBe(60_000);
  });

  it("subscription-CLI rows count requests/tokens but never dollars (plan-billed)", async () => {
    const now = Date.now();
    const cli = makeRow(now - 1000, "codex-cli-sol", 5);
    cli.provider = "codex-cli";
    rowsMock.rows = [cli];
    const out = (await __controlHandlersForTest()["usage.summary"]!({})) as {
      requests: number;
      spentUsd: number;
    };
    expect(out.requests).toBe(1);
    expect(out.spentUsd).toBe(0);
  });
});
