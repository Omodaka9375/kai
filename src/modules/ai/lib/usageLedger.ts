/**
 * API usage ledger client + Cost Tracker aggregation.
 *
 * Rows are appended once per finished agent run (agent.ts onFinish) with the
 * PRICE SNAPSHOT taken at request time; totals below are sums of stored row
 * costs and NEVER recomputed from today's MODEL_PRICING — that is the whole
 * point (a price-table update must not rewrite history).
 *
 * Rust side: `usage_ledger.rs` (~/.kai/usage-ledger.jsonl, append-only,
 * rotated, scrubbed). Fire-and-forget by design: a failed append must never
 * break the run it observes.
 */

import { invoke } from "@tauri-apps/api/core";
import { estimateCost, getModelPricing, type ModelPricing } from "../config";
import { isCliProvider } from "@/modules/ai/config/providers";

export const USAGE_LEDGER_SCHEMA_VERSION = 1;

export type UsageLedgerRow = {
  schemaVersion: number;
  kind: "usage";
  /** Server-stamped by the Rust ledger when the row lands on disk. Absent
   *  from rows built in-process (buildUsageRow) so the stamp is authoritative
   *  — a client-side 0 would bucket every request into 1970 in the per-day
   *  chart. */
  ts?: number;
  sessionId: string;
  modelId: string;
  provider: string;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  };
  /** $/1M price snapshot frozen at request time; null when unknown. */
  price: { input: number; output: number; cacheRead: number | null } | null;
  /** Cost of THIS request computed with the snapshot price. */
  costUsd: number | null;
  /** MemoChain fold delta for the run; zeros when no fold ran. */
  fold: {
    untrimmedInputTokens: number;
    trimmedInputTokens: number;
    recalledTokens: number;
    /** (untrimmed − trimmed − recalled) × inputPrice; 0 when no fold. */
    savedUsd: number;
    savedTokens: number;
  };
};

/** Build a ledger row. Pure so the oracle test can drive it directly. */
export function buildUsageRow(input: {
  sessionId: string;
  modelId: string;
  provider: string;
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningTokens: number };
  fold: { untrimmedInputTokens: number; trimmedInputTokens: number; recalledTokens: number } | null;
}): UsageLedgerRow {
  const usage = input.usage;
  const price: ModelPricing | null = getModelPricing(input.modelId);
  // Cost frozen NOW, with NOW's price — historical rows are immutable.
  const costUsd = estimateCost(input.modelId, {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens,
  });
  // Savings counterfactual: tokens the fold removed from the request window,
  // minus the tokens the memory blocks ADD back. Priced at the same snapshot.
  const fold = input.fold;
  const savedTokens =
    fold === null
      ? 0
      : Math.max(
          0,
          fold.untrimmedInputTokens - fold.trimmedInputTokens - fold.recalledTokens,
        );
  // SAVINGS PRICED AT CACHE-READ RATE: the folded-away prefix would mostly
  // have been a cache HIT on providers with prompt caching, so pricing the
  // skipped tokens at full input price overstated savings. When the model
  // has a cacheRead price, use it; fall back to full input price for
  // providers without cache pricing.
  const savedUsd =
    fold === null || price === null
      ? 0
      : (savedTokens * (price.cacheRead ?? price.input)) / 1_000_000;
  return {
    schemaVersion: USAGE_LEDGER_SCHEMA_VERSION,
    kind: "usage",
    // ts intentionally absent — the Rust append stamps it (see row type).
    sessionId: input.sessionId,
    modelId: input.modelId,
    provider: input.provider,
    usage,
    price: price
      ? { input: price.input, output: price.output, cacheRead: price.cacheRead ?? null }
      : null,
    costUsd,
    fold: {
      untrimmedInputTokens: fold?.untrimmedInputTokens ?? 0,
      trimmedInputTokens: fold?.trimmedInputTokens ?? 0,
      recalledTokens: fold?.recalledTokens ?? 0,
      savedUsd: fold === null ? 0 : savedUsd,
      savedTokens: fold === null ? 0 : savedTokens,
    },
  };
}

/** Fire-and-forget append; never throws on the run path. */
export function appendUsageRows(rows: UsageLedgerRow[]): void {
  if (rows.length === 0) return;
  void invoke("usage_ledger_append", { rowsJson: JSON.stringify(rows) }).catch(
    (e) => {
      console.debug("[kai] usage ledger append failed:", e);
    },
  );
}

export async function readUsageLedger(limit?: number): Promise<UsageLedgerRow[]> {
  const raw = await invoke<Record<string, unknown>[]>("usage_ledger_read", {
    limit: limit ?? 2000,
  });
  // Tolerate unknown/missing fields from future schema versions.
  return raw.filter((r): r is UsageLedgerRow => r && typeof r === "object");
}

export function clearUsageLedger(): void {
  void invoke("usage_ledger_clear").catch(() => {});
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export type CostTotals = {
  spentUsd: number;
  savedUsd: number;
  /** spent + saved: what the session WOULD have cost without the fold. */
  withoutMemoChainUsd: number;
  netUsd: number;
  requests: number;
  unpricedRequests: number;
};

export type ModelBreakdown = {
  modelId: string;
  provider: string;
  spentUsd: number;
  savedUsd: number;
  requests: number;
  tokens: { input: number; output: number; cached: number };
};

export type DayBucket = {
  day: string;
  spentUsd: number;
  /** MemoChain fold savings for this day (2026-12-17) - lets range-scoped
   *  KPIs (Saved / Without MemoChain) follow the range selector alongside
   *  spentUsd instead of mixing all-time with range-scoped numbers. */
  savedUsd: number;
  /** Per-model MemoChain savings for the day (2026-12-17) - lets the Cost
   *  tracker show WHICH model the range-scoped savings came from, not just a
   *  single total. */
  savedByModel: Record<string, number>;
  /** input + output tokens billed that day (cached input counts as input). */
  tokens: { input: number; output: number };
  /** Per-model spend for the day — the stacked-bar segments. */
  byModel: Record<string, number>;
  /** Per-model token counts for the day - tokens-mode chart segments. */
  tokensByModel: Record<string, number>;
};

export type CostReport = {
  totals: CostTotals;
  perModel: ModelBreakdown[];
  perDay: DayBucket[]; // oldest → newest
};

/** Normalize a row's ts into a local YYYY-MM-DD day key. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Pure aggregation over rows — the store just caches this. Local-endpoint
 * rows (user-run OpenAI-compatible servers) are NOT API spend and are
 * excluded entirely, including rows already on disk from before the append
 * gate existed. */
export function isLocalEndpointRow(
  r: Pick<UsageLedgerRow, "modelId" | "provider" | "price">,
): boolean {
  // The custom endpoint (openai-compatible-custom) is the registry's
  // placeholder for user-run endpoints — LM Studio, Ollama, vLLM, LAN boxes.
  // It is permanently unpriced; a null price on that provider marks the row
  // as local. Pairing provider AND null price keeps a future priced remote
  // compat endpoint (if one is ever added) in the tracker.
  return r.provider === "openai-compatible" && r.price === null;
}

/** True for subscription-CLI rows (all CLI providers: claude-cli / codex-cli
 *  / the ACP CLIs). These count in the token/request totals — the plan
 *  usage is real and users want to see how much of their subscription they
 *  exercised — but never in spentUsd: a plan turn bills the subscription,
 *  not tokens. The CostTracker shows "included in plan" instead of a dollar
 *  amount for these rows. */
export function isSubscriptionCliRow(
  r: Pick<UsageLedgerRow, "modelId" | "provider" | "price">,
): boolean {
  return isCliProvider(r.provider as Parameters<typeof isCliProvider>[0]);
}

export function aggregateUsage(rows: UsageLedgerRow[]): CostReport {
  const apiRows = rows.filter((r) => !isLocalEndpointRow(r));
  const totals: CostTotals = {
    spentUsd: 0,
    savedUsd: 0,
    withoutMemoChainUsd: 0,
    netUsd: 0,
    requests: apiRows.length,
    unpricedRequests: 0,
  };
  const byModel = new Map<string, ModelBreakdown>();
  const byDay = new Map<string, DayBucket>();
  for (const r of apiRows) {
    // Subscription-CLI rows: tokens/requests count, dollars never (plan-billed).
    const cliRow = isSubscriptionCliRow(r);
    const cost = cliRow ? 0 : (r.costUsd ?? 0);
    if (!cliRow && r.costUsd === null) totals.unpricedRequests += 1;
    totals.spentUsd += cost;
    totals.savedUsd += r.fold?.savedUsd ?? 0;
    const m =
      byModel.get(r.modelId) ??
      ({
        modelId: r.modelId,
        provider: r.provider,
        spentUsd: 0,
        savedUsd: 0,
        requests: 0,
        tokens: { input: 0, output: 0, cached: 0 },
      } satisfies ModelBreakdown);
    m.spentUsd += cost;
    m.savedUsd += r.fold?.savedUsd ?? 0;
    m.requests += 1;
    m.tokens.input += r.usage.inputTokens;
    m.tokens.output += r.usage.outputTokens;
    m.tokens.cached += r.usage.cachedInputTokens;
    byModel.set(r.modelId, m);
    const key = dayKey(r.ts ?? 0);
    const bucket = byDay.get(key) ?? {
      day: key,
      spentUsd: 0,
      savedUsd: 0,
      tokens: { input: 0, output: 0 },
      byModel: {} as Record<string, number>,
      tokensByModel: {} as Record<string, number>,
      savedByModel: {} as Record<string, number>,
    };
    bucket.spentUsd += cost;
    bucket.savedUsd += r.fold?.savedUsd ?? 0;
    bucket.savedByModel[r.modelId] =
      (bucket.savedByModel[r.modelId] ?? 0) + (r.fold?.savedUsd ?? 0);
    bucket.tokens.input += r.usage.inputTokens;
    bucket.tokens.output += r.usage.outputTokens;
    bucket.byModel[r.modelId] = (bucket.byModel[r.modelId] ?? 0) + cost;
    bucket.tokensByModel[r.modelId] =
      (bucket.tokensByModel[r.modelId] ?? 0) +
      r.usage.inputTokens +
      r.usage.outputTokens;
    byDay.set(key, bucket);
  }
  totals.withoutMemoChainUsd = totals.spentUsd + totals.savedUsd;
  totals.netUsd = totals.spentUsd;
  const perDay = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const perModel = [...byModel.values()].sort((a, b) => b.spentUsd - a.spentUsd);
  return { totals, perModel, perDay };
}

export function formatUsd(v: number): string {
  if (v === 0) return "$0.00";
  if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

/** Compact token count: 340 / 12.3k / 4.56M — never "0.0k" for small runs. */
export function formatTokens(v: number): string {
  if (v < 1_000) return String(Math.round(v));
  if (v < 1_000_000) return `${(v / 1_000).toFixed(1)}k`;
  return `${(v / 1_000_000).toFixed(2)}M`;
}
