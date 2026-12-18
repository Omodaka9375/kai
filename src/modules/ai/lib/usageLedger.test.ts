import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  aggregateUsage,
  buildUsageRow,
  formatUsd,
  isLocalEndpointRow,
  isSubscriptionCliRow,
  type UsageLedgerRow,
} from "./usageLedger";
import { MODEL_PRICING, getModelPricing, registerDynamicPricing } from "../config";

/**
 * Cost-tracker ledger tests (2026-11-27). Three properties the tracker's
 * honesty rests on:
 *  (a) ORACLE — replay captured per-request usage through the row builder +
 *      aggregator and assert totals against a hand-computed sum;
 *  (b) PRICE DRIFT — mutate the pricing table AFTER rows exist; the stored
 *      totals must not move (rows are priced at request time, history is
 *      immutable);
 *  (c) SAVINGS ARITHMETIC — the MemoChain counterfactual subtracts the
 *      recall overhead; a fold that adds back more than it trimmed cannot
 *      produce negative savings.
 */

// A real registry model with a stable price entry (deepseek-v4-flash:
// 0.15 / 0.6 / cacheRead 0.003 per 2026-11-27 pricing refresh).
const MODEL = "deepseek-v4-flash";

// Captured-style fixtures: the shape agent.ts accumulates per run.
const fixtureRuns = [
  {
    sessionId: "s-1",
    usage: { inputTokens: 120_000, cachedInputTokens: 90_000, outputTokens: 3_500, reasoningTokens: 900 },
    fold: null,
  },
  {
    sessionId: "s-1",
    usage: { inputTokens: 200_000, cachedInputTokens: 100_000, outputTokens: 8_000, reasoningTokens: 2_400 },
    fold: { untrimmedInputTokens: 180_000, trimmedInputTokens: 60_000, recalledTokens: 12_000 },
  },
] as const;

describe("usage ledger row builder (oracle)", () => {
  it("row cost matches a hand-computed estimate", () => {
    const row = buildUsageRow({
      sessionId: "s-1",
      modelId: MODEL,
      provider: "deepseek",
      usage: fixtureRuns[0]!.usage,
      fold: null,
    });
    const p = MODEL_PRICING[MODEL]!;
    // fresh = 120k - 90k = 30k at p.input; cached 90k at cacheRead; output at p.output.
    const expected =
      (30_000 * p.input + 90_000 * (p.cacheRead ?? p.input) + 3_500 * p.output) /
      1_000_000;
    expect(row.costUsd).toBeCloseTo(expected, 10);
    // Price snapshot frozen into the row.
    expect(row.price).toEqual({ input: p.input, output: p.output, cacheRead: p.cacheRead ?? null });
    // No fold → zero savings, not null (the spec: "zero, not null").
    expect(row.fold.savedUsd).toBe(0);
    expect(row.fold.savedTokens).toBe(0);
  });

  it("local-endpoint rows are unpriced, excluded from aggregation, and gated at append", () => {
    const row = buildUsageRow({
      sessionId: "s-2",
      modelId: "openai-compatible-custom",
      provider: "openai-compatible",
      usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 500, reasoningTokens: 0 },
      fold: null,
    });
    expect(row.costUsd).toBeNull();
    expect(row.price).toBeNull();
    // Row-level: local = unpriced compat provider. A PRICED compat model
    // (none today) would stay in the tracker.
    expect(isLocalEndpointRow(row)).toBe(true);
    // Aggregation: local rows never reach the totals at all.
    const report = aggregateUsage([row]);
    expect(report.totals.spentUsd).toBe(0);
    expect(report.totals.requests).toBe(0);
    expect(report.perModel).toEqual([]);
    // Append gate (mirrors the agent.ts onFinish check): a local run must
    // NOT produce a ledger row; a priced provider must.
    const localRun =
      row.provider === "openai-compatible" && getModelPricing(row.modelId) === null;
    expect(localRun).toBe(true);
    const pricedRun = getModelPricing(MODEL) !== null;
    expect(pricedRun).toBe(true);
  });

  it("subscription-CLI rows count tokens/requests but never dollars (plan-billed)", () => {
    const row = buildUsageRow({
      sessionId: "s-3",
      modelId: "claude-sonnet-cli",
      provider: "claude-cli",
      usage: { inputTokens: 12_000, cachedInputTokens: 0, outputTokens: 4_500, reasoningTokens: 0 },
      fold: null,
    });
    expect(isSubscriptionCliRow(row)).toBe(true);
    expect(isLocalEndpointRow(row)).toBe(false);
    // Unpriced model -> null cost snapshot (plan rows carry no price).
    expect(row.costUsd).toBeNull();
    expect(row.price).toBeNull();

    const report = aggregateUsage([row]);
    // Tokens and the request are real plan usage - they must show up.
    expect(report.totals.requests).toBe(1);
    expect(report.perModel[0]?.tokens.input).toBe(12_000);
    expect(report.perModel[0]?.modelId).toBe("claude-sonnet-cli");
    // ...but a plan turn never touches spentUsd or the unpriced count.
    expect(report.totals.spentUsd).toBe(0);
    expect(report.totals.unpricedRequests).toBe(0);

    // Codex rows follow the same rule.
    const codex = buildUsageRow({
      sessionId: "s-4",
      modelId: "codex-cli-sol",
      provider: "codex-cli",
      usage: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 200, reasoningTokens: 0 },
      fold: null,
    });
    expect(isSubscriptionCliRow(codex)).toBe(true);
    expect(aggregateUsage([codex]).totals.spentUsd).toBe(0);
  });
});

describe("price-drift: historical totals are immutable", () => {
  it("mutating MODEL_PRICING after writes does not change aggregates", () => {
    const rows = fixtureRuns.map((r) =>
      buildUsageRow({
        sessionId: r.sessionId,
        modelId: MODEL,
        provider: "deepseek",
        usage: r.usage,
        fold: r.fold as never,
      }),
    );
    const before = aggregateUsage(rows);

    // The vendor doubles prices tomorrow.
    const original = MODEL_PRICING[MODEL]!;
    MODEL_PRICING[MODEL] = { input: 999, output: 999, cacheRead: 999 };
    try {
      // Re-aggregating the SAME rows must not move (rows carry their own cost).
      const after = aggregateUsage(rows);
      expect(after.totals.spentUsd).toBe(before.totals.spentUsd);
      // And a NEW request does get the new price — only history is frozen.
      const newRow = buildUsageRow({
        sessionId: "s-1",
        modelId: MODEL,
        provider: "deepseek",
        usage: fixtureRuns[0]!.usage,
        fold: null,
      });
      expect(newRow.costUsd).toBeGreaterThan(before.totals.spentUsd);
    } finally {
      MODEL_PRICING[MODEL] = original;
    }
  });

  it("dynamic (OpenRouter) pricing lands the same way and does not rewrite rows", () => {
    const original = MODEL_PRICING[MODEL]!;
    delete MODEL_PRICING[MODEL];
    try {
      registerDynamicPricing({ [MODEL]: { input: 0.15, output: 0.6, cacheRead: 0.003 } });
      const row = buildUsageRow({
        sessionId: "s-1",
        modelId: MODEL,
        provider: "deepseek",
        usage: fixtureRuns[0]!.usage,
        fold: null,
      });
      expect(row.costUsd).toBeGreaterThan(0);
      // Now the registry drops the dynamic entry — the ROW is unaffected.
      registerDynamicPricing({});
      expect(row.costUsd).toBeGreaterThan(0);
      expect(aggregateUsage([row]).totals.spentUsd).toBe(row.costUsd);
    } finally {
      MODEL_PRICING[MODEL] = original;
    }
  });
});

describe("MemoChain savings arithmetic", () => {
  it("saved tokens = untrimmed - trimmed - recalled (recall overhead subtracted)", () => {
    const row = buildUsageRow({
      sessionId: "s-1",
      modelId: MODEL,
      provider: "deepseek",
      usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 1_000, reasoningTokens: 0 },
      fold: { untrimmedInputTokens: 180_000, trimmedInputTokens: 60_000, recalledTokens: 12_000 },
    });
    expect(row.fold.savedTokens).toBe(108_000); // 180k - 60k - 12k
    const p = MODEL_PRICING[MODEL]!;
    // Cache-read priced: skipped prefix would mostly have been a cache HIT.
    expect(row.fold.savedUsd).toBeCloseTo((108_000 * (p.cacheRead ?? p.input)) / 1_000_000, 12);
  });

  it("a fold that adds back more than it trimmed cannot go negative", () => {
    const row = buildUsageRow({
      sessionId: "s-1",
      modelId: MODEL,
      provider: "deepseek",
      usage: { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 500, reasoningTokens: 0 },
      fold: { untrimmedInputTokens: 50_000, trimmedInputTokens: 40_000, recalledTokens: 30_000 },
    });
    expect(row.fold.savedTokens).toBe(0); // clamped, not -20k
    expect(row.fold.savedUsd).toBe(0);
  });

  it("aggregation sums per model, per day, and nets savings; a row without ts buckets to epoch day, never crashes", () => {
    const rows: UsageLedgerRow[] = fixtureRuns.map((r, i) => {
      const row = buildUsageRow({
        sessionId: r.sessionId,
        modelId: MODEL,
        provider: "deepseek",
        usage: r.usage,
        fold: r.fold as never,
      });
      // ts is server-stamped; simulate a stamped read for the day bucketing.
      if (i === 1) row.ts = Date.UTC(2026, 10, 27);
      return row;
    });
    const report = aggregateUsage(rows);
    const spent = rows[0]!.costUsd! + rows[1]!.costUsd!;
    expect(report.totals.spentUsd).toBeCloseTo(spent, 10);
    expect(report.totals.savedUsd).toBeCloseTo(rows[1]!.fold.savedUsd, 12);
    // netUsd is ACTUAL spend; withoutMemoChainUsd is the counterfactual.
    expect(report.totals.netUsd).toBeCloseTo(spent, 10);
    expect(report.totals.withoutMemoChainUsd).toBeCloseTo(spent + rows[1]!.fold.savedUsd, 10);
    expect(report.perModel).toHaveLength(1);
    expect(report.perModel[0]!.requests).toBe(2);
    expect(report.perModel[0]!.tokens.input).toBe(320_000);
    expect(report.perDay.map((d) => d.day)).toEqual(["1970-01-01", "2026-11-27"]);
    expect(report.perDay[0]!.spentUsd).toBeCloseTo(rows[0]!.costUsd!, 10);
    // Per-day savedUsd (2026-12-17): the range-scoped KPIs (Saved, Without
    // MemoChain) read these buckets so they follow the range selector
    // alongside spentUsd. Row 0 has no fold, row 1 carries the savings.
    expect(report.perDay[0]!.savedUsd).toBe(0);
    expect(report.perDay[1]!.savedUsd).toBeCloseTo(rows[1]!.fold.savedUsd, 12);
    expect(report.perDay.reduce((a, d) => a + d.savedUsd, 0)).toBeCloseTo(
      report.totals.savedUsd,
      12,
    );
    // Per-model savings inside each day bucket (2026-12-17): the Cost
    // tracker names the model the range-scoped savings came from.
    const model = rows[1]!.modelId;
    expect(report.perDay[0]!.savedByModel[model] ?? 0).toBe(0);
    expect(report.perDay[1]!.savedByModel[model]).toBeCloseTo(
      rows[1]!.fold.savedUsd,
      12,
    );
  });
});

describe("formatUsd", () => {
  it("renders readable amounts at the scales real sessions hit", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(1.234)).toBe("$1.23");
  });
});

describe("ledger retention covers the 30d cost-tracker range (2026-12-16)", () => {
  // Regression pins: at ~750 rows/day of heavy use, a 30-day window needs
  // ~22.5k rows. The old 4000-row UI cap truncated in ~2 days AND the Rust
  // side kept only one .1 rotation (~4 MB). Both caps must stay above a
  // 30-day budget - pin a conservative 20k floor for the UI cap.
  const here = new URL(".", import.meta.url);
  const readSrc = (rel: string) => readFileSync(new URL(rel, here), "utf8");

  it("the UI read cap is at least 20k rows (30d of heavy use)", () => {
    const ui = readSrc("../../../settings/sections/ModelsSection.tsx");
    const m = ui.match(/const LEDGER_READ_CAP = ([\d_]+)/);
    expect(m, "LEDGER_READ_CAP constant must exist").not.toBeNull();
    expect(Number(m![1]!.replace(/_/g, ""))).toBeGreaterThanOrEqual(20_000);
  });

  it("the Rust READ_LIMIT sits above the UI cap and rotation keeps multiple generations", () => {
    const rust = readSrc("../../../../src-tauri/src/modules/usage_ledger.rs");
    const limit = rust.match(/const READ_LIMIT: usize = ([\d_]+)/);
    const gens = rust.match(/const GENERATIONS: usize = ([\d_]+)/);
    expect(limit).not.toBeNull();
    expect(gens).not.toBeNull();
    expect(Number(limit![1]!.replace(/_/g, ""))).toBeGreaterThanOrEqual(20_000);
    expect(Number(gens![1]!.replace(/_/g, ""))).toBeGreaterThanOrEqual(8);
  });
});
