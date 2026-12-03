/**
 * Honest tool-savings ledger (gortex-inspired, 2026-11-28).
 *
 * Tracks input tokens the session did NOT pay because a tool response was
 * cheaper than the naive alternative - currently:
 *
 *  - unchanged re-reads: read_file returned a preview / not_modified stub
 *    instead of the full file body (the model had the bytes already);
 *  - output caps: a central token budget truncated an oversized tool result
 *    that would otherwise have shipped whole;
 *  - tool diet (/code, 2026-11-30): a Code-mode request shipped the ~17-tool
 *    coding core instead of the full registry; counterfactual = full-set
 *    schema chars, actual = diet chars, noted once per run.
 *
 * HONESTY RULES (the ledger's failure mode must be "looks worse than it
 * is", never "invented savings"):
 *  1. Only ACTUAL avoided bytes count - measured `counterfactual - actual`,
 *     never an estimate of "what the model might have read".
 *  2. A call with no measurable counterfactual books NOTHING (no zero-baseline
 *     rows: if the model never would have re-read the file, we cannot claim
 *     the preview "saved" anything - so unchanged responses only count when
 *     the SAME file was already read this session, which read_file's cache
 *     guarantees by construction).
 *  3. Counts are chars/4 estimates, the same heuristic everywhere, so
 *     metrics stay internally comparable.
 *  4. USD is priced at note time with the current model's input price
 *     (optional - unpriced sessions accumulate tokens only), mirroring the
 *     MemoChain savings immutability rule.
 */

export type ToolSavingsKind =
  | "unchanged-read"
  | "output-cap"
  | "not-modified"
  | "tool-diet";

type SavingsEntry = { tokens: number; usd: number; events: number };

const bySession = new Map<string, SavingsEntry>();
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version++;
  for (const l of listeners) l();
}

export function subscribeToolSavings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToolSavingsVersion(): number {
  return version;
}

/** Per-event cap so one pathological call cannot dominate the ledger. */
const MAX_TOKENS_PER_EVENT = 100_000;

export function noteToolSavings(
  sessionId: string | null | undefined,
  kind: ToolSavingsKind,
  counterfactualChars: number,
  actualChars: number,
  inputPricePerMillion?: number | null,
): void {
  if (!sessionId) return;
  const avoided = Math.max(0, counterfactualChars - Math.max(0, actualChars));
  if (avoided <= 0) return;
  const tokens = Math.min(MAX_TOKENS_PER_EVENT, Math.round(avoided / 4));
  if (tokens <= 0) return;
  const prev = bySession.get(sessionId) ?? { tokens: 0, usd: 0, events: 0 };
  bySession.set(sessionId, {
    tokens: prev.tokens + tokens,
    usd:
      prev.usd +
      (inputPricePerMillion != null
        ? (tokens * inputPricePerMillion) / 1_000_000
        : 0),
    events: prev.events + 1,
  });
  notify();
  void kind; // kind reserved for per-kind breakdown in the UI
}

export function getToolSavings(
  sessionId: string | null,
): { tokens: number; usd: number; events: number } {
  return sessionId ? (bySession.get(sessionId) ?? { tokens: 0, usd: 0, events: 0 }) : { tokens: 0, usd: 0, events: 0 };
}

/** Test isolation / session clear. */
export function resetToolSavings(sessionId: string): void {
  if (bySession.delete(sessionId)) notify();
}
