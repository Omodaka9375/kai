import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useVisibleInterval } from "@/lib/useVisibleInterval";
import {
  foldLimitsFor,
  getHotWindowTokens,
  getMemoChainSavings,
  memoChainCachePassthrough,
} from "../lib/memochain";
import { native, type MemoChainSessionInfo } from "../lib/native";
import { cacheHasNoDiscount, getModelContextLimit, hasCustomContextLimit } from "../config";
import {
  getToolSavings,
  getToolSavingsVersion,
  subscribeToolSavings,
} from "../lib/savingsLedger";
import { usePreferencesStore } from "@/modules/settings/preferences";

import { useT } from "@/modules/theme/locales";
/**
 * MemoChain context-dropdown stats (2026-11-26 ask): when a session's model
 * is toggled for durable memory, the context dropdown swaps the regular
 * window/budget rows for FOLD stats - what the durable-memory handler is
 * actually doing - instead of the compaction-pressure numbers whose meaning
 * no longer applies (the handler owns context; local compaction is off).
 *
 * One component, both surfaces: the AI mini-window ContextIndicator and the
 * Workspaces CardContextRing render the same rows.
 */

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Poll the session's MemoChain state while the rows are mounted (the
 *  hover-card content only mounts while open, so this polls only while the
 *  user is looking at it). Null until the first reply lands. */
export function useMemoChainSessionInfo(
  sessionId: string | null,
): MemoChainSessionInfo | null {
  const [info, setInfo] = useState<MemoChainSessionInfo | null>(null);
  const cancelledRef = useRef(false);
  const sidRef = useRef(sessionId);
  sidRef.current = sessionId;
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, [sessionId]);
  const load = useCallback(() => {
    const sid = sidRef.current;
    if (!sid) return;
    native
      .memochainSessionInfo(sid)
      .then((i) => {
        if (!cancelledRef.current) setInfo(i);
      })
      .catch(() => {
        // fail-open: the rows just show "no capsule yet"
      });
  }, []);
  useEffect(() => {
    if (sessionId) load();
  }, [sessionId, load]);
  // Visibility-aware 5s poll (2026-12-17): no poll while hidden, no leak.
  useVisibleInterval(load, 5_000, { paused: !sessionId });
  return info;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between text-muted-foreground">
      <span>{label}</span>
      <span className="font-mono text-foreground">{children}</span>
    </div>
  );
}

/** Independent tool-savings row shown in EVERY session's context dropdown
 *  (MemoChain on or off): unchanged re-read cache hits, output-cap / test
 *  compaction, and `/code` tool-diet savings. Subscribes reactively to the
 *  savings ledger so live events appear immediately. */
export function ToolSavingsRow({ sessionId }: { sessionId: string | null }) {
  const tr = useT();
  useSyncExternalStore(subscribeToolSavings, getToolSavingsVersion);
  const toolSavings = getToolSavings(sessionId);
  if (toolSavings.tokens <= 0) return null;
  return (
    <div
      className="flex items-center justify-between text-muted-foreground"
      title={tr("Tokens you did not pay for because tool responses were cheaper than the naive alternative: unchanged re-reads served from cache, oversized outputs clipped by the token budget, and the Code-mode tool diet. Independent of MemoChain - this ledger runs in every session.")}
    >
      <span>{tr("Tool savings")}</span>
      <span className="font-mono text-foreground">
        {toolSavings.usd > 0
          ? `${fmtTokens(toolSavings.tokens)} · $${toolSavings.usd < 0.01 ? toolSavings.usd.toFixed(4) : toolSavings.usd < 1 ? toolSavings.usd.toFixed(3) : toolSavings.usd.toFixed(2)} (${toolSavings.events} avoided)`
          : `${fmtTokens(toolSavings.tokens)} tokens (${toolSavings.events} avoided)`}
      </span>
    </div>
  );
}

/** Compact fold/memory rows for a durable-memory (MemoChain) session.
 *  Replaces the regular window rows in both AiMiniWindow and Workspaces
 *  CardContextRing so the popover stays scannable at a glance. */
export function MemoChainContextRows({
  sessionId,
  modelId,
  used,
}: {
  sessionId: string | null;
  modelId: string;
  used: number;
}) {
  const tr = useT();
  const info = useMemoChainSessionInfo(sessionId);
  // Subscribe to the custom-endpoint context size so changing Context (tokens)
  // in Settings immediately updates the Hot window denominator without waiting
  // for a 5s poll or remount.
  usePreferencesStore((s) => s.openaiCompatibleContextSize);
  // Same for the tunable fold ceiling (Settings -> Models -> MemoChain) so
  // changing it updates the Hot-window denominator immediately.
  usePreferencesStore((s) => s.memoChainHotCeiling);
  // Mirrors agent.ts's memoFoldOpts (2026-12-10, ceiling 2026-12-17) so the
  // Hot-window row shows the limit the fold actually enforces: custom override
  // and no-discount cache (cacheRead >= 80% of input, e.g. OpenRouter GLM 5.3)
  // -> min(125k, 60% of window); otherwise the 85% overflow-guard default.
  const hot = foldLimitsFor(getModelContextLimit(modelId), {
    customOverride: hasCustomContextLimit(modelId),
    noCacheDiscount: !hasCustomContextLimit(modelId) && cacheHasNoDiscount(modelId),
  }).hotLimit;
  const exists = info?.exists ?? false;
  const tampered = info?.tampered ?? false;
  const step = info?.step ?? 0;
  const folded = info?.foldedHashes?.length ?? 0;
  const activeFacts = info?.activeFactsCount ?? 0;
  const fallbacks = info?.foldFallbackCount ?? 0;
  // HOT WINDOW (2026-11-26 ask): the model-bound trimmed window the LAST
  // request actually carried (noted by agent.ts after each fold pass), NOT
  // the full-history estimate - the persisted Chat history grows forever, so
  // estimating from it made the row read "84k / 80k" permanently after the
  // first fold. Falls back to the estimate only before the first request on
  // a toggled model.
  const usedWindow = getHotWindowTokens(sessionId) ?? used;
  // SAVED (2026-11-26 ask): cumulative estimated input tokens this session
  // did NOT pay for because the fold sent the trimmed window + a memory
  // block instead of the full history. PRICED-AT-NOTE-TIME (2026-11-28
  // model-switch fix): each delta's dollars were computed with the price of
  // the model that earned it and accumulated - the current model's price is
  // NOT applied retroactively, so switching models mid-conversation shows
  // the sum of what each model actually saved. Unpriced deltas (local
  // endpoints) accumulate tokens only; the USD part shows the priced subset
  // - "free" would be a lie (local inference costs electricity and VRAM).
  const saved = getMemoChainSavings(sessionId);
  return (
    <>
      <div className="mt-1 flex items-center justify-between text-muted-foreground">
        <span>{tr("Hot window")}</span>
        <span className="font-mono text-foreground">
          {fmtTokens(usedWindow)} / {fmtTokens(hot)}
        </span>
      </div>
      {saved.tokens > 0 && (
        <Row label={tr("Saved (fold)")}>
          {saved.usd > 0
            ? `${fmtTokens(saved.tokens)} · $${saved.usd < 0.01 ? saved.usd.toFixed(4) : saved.usd < 1 ? saved.usd.toFixed(3) : saved.usd.toFixed(2)}`
            : `${fmtTokens(saved.tokens)} tokens`}
        </Row>
      )}
      {/* PASSTHROUGH vs OFF distinction (2026-12-08): a 0 in the Saved row
          previously read as "MemoChain is off". When the cache-aware
          passthrough is active it means the opposite - the toggle IS honored,
          the fold deliberately stands down because the provider cache
          already covers the hot window at cache-read price and folding would
          bust that prefix (cost, not save). */}
      {saved.tokens === 0 && sessionId !== null && memoChainCachePassthrough(sessionId) && (
        <Row label={tr("Saved (fold)")}>
          <span className="text-muted-foreground">{tr("0 · cache passthrough")}</span>
        </Row>
      )}
      <Row label={tr("Folded")}>
        {exists ? `${folded} msgs (${step} ${step === 1 ? "step" : "steps"})` : "none yet"}
      </Row>
      {sessionId !== null && memoChainCachePassthrough(sessionId) && (
        <Row label={tr("Cache")}>
          <span className="text-emerald-500">{tr("passthrough")}</span>
        </Row>
      )}
      {activeFacts > 0 && (
        <Row label={tr("Facts")}>
          {activeFacts} {tr("active")}{" "}</Row>
      )}
      {fallbacks > 0 && (
        <Row label={tr("Fallbacks")}>
          <span className="text-amber-500">{fallbacks}</span>
        </Row>
      )}
      <Row label={tr("Capsule")}>
        <span
          title={exists && info?.stateDigest ? info.stateDigest : undefined}
          className={tampered ? "text-destructive" : undefined}
        >
          {!exists
            ? "not folded"
            : tampered
              ? "integrity failed"
              : "verified"}
        </span>
      </Row>
    </>
  );
}
