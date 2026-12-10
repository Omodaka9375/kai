import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { UIMessage } from "@ai-sdk/react";
import {
  Context,
  ContextContent,
  ContextContentBody,
  ContextContentFooter,
  ContextContentHeader,
  ContextTrigger,
} from "@/components/ai-elements/context";
import { Switch } from "@/components/ui/switch";
import { MemoChainBadge } from "./MemoChainBadge";
import { MemoChainContextRows, ToolSavingsRow } from "./MemoChainContextStats";
import { estimateCost, getModel, getModelContextLimit } from "../config";
import {
  isMemoChainActiveForSession,
  setSessionPreferences,
  subscribeSessionPreferences,
} from "../store/sessionPreferences";
import { effectiveContextLimit } from "../lib/compact";
import { estimateContextTokens } from "../lib/media/contextTokens";
import { getOrCreateChat, useChatStore } from "../store/chatStore";
import { usePreferencesStore } from "@/modules/settings/preferences";

/** Context-usage circle (ring, or the MemoChain badge when the session's
 *  model is MemoChain-managed) with the full hover breakdown. Originally the
 *  AiMiniWindow header indicator; MOVED to the bottom status bar next to the
 *  model picker (2026-12-10 ask) so the model's context pressure sits with
 *  the model control. The component reads the ACTIVE session's chat from the
 *  store, so the status bar mounts it without props.
 *
 *  Kept verbatim otherwise: same estimate cadence (recompute on message
 *  count change + 1s tick), same max(lastInput, estimate) pressure rule,
 *  same hover card rows. */
/** Stable empty snapshot: the no-active-session case must not return a
 *  fresh [] per getSnapshot call (zustand v5 feeds the selector straight
 *  into useSyncExternalStore, which demands a cached value). */
const EMPTY_MESSAGES: UIMessage[] = [];

export function ContextIndicator() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  // Chat resolution OUTSIDE the selector (2026-12-10 review fix):
  // getOrCreateChat mutates the LRU map and can construct a Chat or fire a
  // history load - side effects that must never run inside a snapshot
  // getter. Mirrors the established pattern (AgentRunBridge, AiMiniWindow,
  // grid cells): memoize per sessionId. Freshness rides the 1s estimate
  // tick below, the same cadence the old header copy had via useChat's
  // 50ms throttle - the ring is informational, 1s latency is invisible.
  const chat = useMemo(() => (sessionId ? getOrCreateChat(sessionId) : null), [sessionId]);
  const messages = chat ? (chat.messages as UIMessage[]) : EMPTY_MESSAGES;
  const modelId = useChatStore((s) => s.selectedModelId);
  const tokens = useChatStore((s) => s.agentMeta.tokens);
  const lastInput = useChatStore((s) => s.agentMeta.lastInputTokens);
  // MEMOCHAIN-MANAGED MEMORY (2026-12-01 per-session): resolves from this
  // session's override (if set) or the global default (`memoChainEnabled`).
  // Subscribe to both so toggling in Settings or from this dropdown updates
  // the badge and rows live.
  usePreferencesStore((s) => s.memoChainEnabled);
  const proxyManaged = useSyncExternalStore(
    subscribeSessionPreferences,
    () => isMemoChainActiveForSession(sessionId),
  );
  // estimateTokens is WeakMap-cached per historical message, and this effect
  // only recomputes immediately when the message COUNT changes (new turn /
  // session switch) plus once per second while streaming — never on every
  // 50ms token flush.
  const [estimated, setEstimated] = useState(() => estimateContextTokens(messages));
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    setEstimated(estimateContextTokens(messagesRef.current));
  }, [messages.length]);
  useEffect(() => {
    const t = setInterval(() => {
      setEstimated(estimateContextTokens(messagesRef.current));
    }, 1000);
    return () => clearInterval(t);
  }, []);
  // The provider reports the size of the request it actually received —
  // AFTER compaction elided/truncated tool results. A huge raw history can
  // trip compaction while `lastInput` stays small, which made the ring look
  // fine while the pipeline was already compressing. Take the max of the
  // two so the indicator reflects raw-history pressure, never less.
  const used = lastInput > 0 ? Math.max(lastInput, estimated) : estimated;
  const reported = tokens.inputTokens + tokens.outputTokens;
  // The conversation budget is the model window minus system prompt + tool
  // schemas. Compaction thresholds (40/60/75%) are measured against this same
  // effective limit — using it as the ring denominator keeps the UI honest
  // about when compaction will trigger, instead of showing a low percentage
  // against the raw model window while the pipeline is already compacting.
  const max = effectiveContextLimit(getModelContextLimit(modelId));
  const modelLabel = useMemo(() => {
    try {
      return getModel(modelId).label;
    } catch {
      return modelId;
    }
  }, [modelId]);
  const cost = estimateCost(modelId, tokens);
  const cacheRate =
    tokens.inputTokens > 0
      ? Math.round((tokens.cachedInputTokens / tokens.inputTokens) * 100)
      : 0;

  return (
    <Context usedTokens={used} maxTokens={max} modelId={modelId}>
      {/* MEMOCHAIN (2026-11-26 ask): when the session's model routes through
          the embedded durable-memory handler, the context ring is replaced
          by the brain badge — the ring's compaction-pressure meaning doesn't
          apply (the handler owns context; the ring is informational only),
          and the badge makes the toggle visible at a glance. */}
      {proxyManaged ? (
        <ContextTrigger asChild>
          <button
            type="button"
            aria-label="Durable memory (MemoChain) — context usage"
            className="kai-no-hover-bg flex h-6 shrink-0 items-center gap-1.5 rounded px-2 text-[10.5px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <MemoChainBadge sessionId={sessionId} size={13} className="text-primary" />
          </button>
        </ContextTrigger>
      ) : (
        <ContextTrigger className="kai-no-hover-bg h-6 gap-1.5 px-2 text-[10.5px] hover:bg-transparent dark:hover:bg-transparent" />
      )}
      {/* SIDE="top" (2026-12-10): the indicator sits in the BOTTOM status
          bar now; Radix's default side="bottom" would open the hover card
          downward, off-screen. Open upward into the app. */}
      <ContextContent side="top" className="w-56 text-[11px]">
        {!proxyManaged ? <ContextContentHeader /> : null}
        <ContextContentBody className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-muted-foreground">
            <span>Model</span>
            <span className="truncate font-mono text-foreground">{modelLabel}</span>
          </div>
          {proxyManaged ? (
            <MemoChainContextRows
              sessionId={sessionId}
              modelId={modelId}
              used={used}
            />
          ) : (
            <div className="flex items-center justify-between text-muted-foreground">
              <span>{used === lastInput && used > 0 ? "Context" : "Estimated"}</span>
              <span className="font-mono text-foreground">
                {formatTokens(used)} / {formatTokens(max)}
              </span>
            </div>
          )}
          <ToolSavingsRow sessionId={sessionId} />
          {reported > 0 && (
            <div className="flex items-center justify-between text-muted-foreground">
              <span>Session</span>
              <span className="font-mono text-foreground">
                {formatTokens(tokens.inputTokens)} in / {formatTokens(tokens.outputTokens)} out
              </span>
            </div>
          )}
          {tokens.cachedInputTokens > 0 && (
            <div
              className="flex items-center justify-between text-muted-foreground"
              title="Input tokens split into FRESH (billed at full price) vs CACHED (billed at ~10% on most providers). A high cached share is the sign the cache-friendly harness (stable prompt prefix, breakpoints) is working; a high fresh share on multi-step runs means the prefix is churning."
            >
              <span>Fresh / cached in</span>
              <span className="font-mono text-foreground">
                {formatTokens(tokens.inputTokens - tokens.cachedInputTokens)} / {formatTokens(tokens.cachedInputTokens)} ({cacheRate}%)
              </span>
            </div>
          )}
          {cost != null && reported > 0 && (
            <div
              className="flex items-center justify-between text-muted-foreground"
              title="Estimated cumulative spend for THIS session's runs (all steps, all turns), priced from KAI's model pricing registry. Cache-discounted. An estimate, not the provider's bill - local/unpriced models hide this row."
            >
              <span>Session cost (est.)</span>
              <span className="font-mono text-foreground">
                ${cost.toFixed(cost < 0.01 ? 4 : cost < 1 ? 3 : 2)}
              </span>
            </div>
          )}
        </ContextContentBody>
        <ContextContentFooter className="flex flex-col items-stretch gap-2 py-2">
          {sessionId && (
            <label
              className="flex w-full cursor-pointer items-center justify-between gap-2 text-[11px]"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-foreground">MemoChain</span>
              <Switch
                size="sm"
                aria-label="Toggle MemoChain for this session"
                checked={proxyManaged}
                onCheckedChange={(checked) => {
                  setSessionPreferences(sessionId, { memoChain: checked });
                }}
              />
            </label>
          )}
          <span className="text-[10px] text-muted-foreground">
            {proxyManaged
              ? "Durable-memory session (MemoChain)"
              : "Auto-compacts above 40% of conversation."}
          </span>
        </ContextContentFooter>
      </ContextContent>
    </Context>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
