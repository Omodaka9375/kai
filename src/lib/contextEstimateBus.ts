import { useCallback, useEffect, useRef, useState } from "react";
import type { UIMessage } from "@ai-sdk/react";
import { estimateContextTokens } from "@/modules/ai/lib/media/contextTokens";

/**
 * Shared 1s context-estimate ticker (2026-12-17 perf pass).
 *
 * Before: every mounted Workspaces card / context ring ran its OWN
 * `setInterval(..., 1000)` that re-walked the chat transcript and called
 * setState unconditionally — N cards = N intervals = N re-renders per second
 * even when nothing changed, and Chromium throttled them all independently.
 *
 * Now: ONE visibility-aware interval feeds a tiny subscriber set; each
 * consumer recomputes its own estimate and setState is a no-op when the
 * number is unchanged (prev === next returns prev). One timer per window,
 * zero timers while hidden, and no wake-ups for an unchanged ring.
 */
type Listener = () => void;
const listeners = new Set<Listener>();
let timer: ReturnType<typeof setInterval> | null = null;

function wake() {
  for (const l of listeners) {
    try {
      l();
    } catch {
      // isolate a bad listener so one consumer cannot break the ticker
    }
  }
}

function start() {
  if (timer !== null) return;
  timer = setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    wake();
  }, 1000);
}

function stop() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function onVisibility() {
  if (typeof document === "undefined") return;
  if (document.hidden) stop();
  else {
    start();
    wake();
  }
}

/** Subscribe to the shared 1s tick. Returns the unsubscribe function and
 *  handles the visibility-aware start/stop of the single global timer. */
export function subscribeContextTick(fn: Listener): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    if (typeof document === "undefined" || !document.hidden) start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    }
  };
}

/** Shared context-token estimate state for a mounted consumer. Recomputed
 *  when the message COUNT changes and on the shared 1s tick; commits only
 *  when the value actually changed (no wasted re-renders). */
export function useContextEstimate(messages: UIMessage[]): number {
  const [estimated, setEstimated] = useState(() => estimateContextTokens(messages));
  const ref = useRef(messages);
  ref.current = messages;
  const tick = useCallback(() => {
    const next = estimateContextTokens(ref.current);
    setEstimated((prev) => (prev === next ? prev : next));
  }, []);
  const count = messages.length;
  useEffect(() => {
    tick();
  }, [count, tick]);
  useEffect(() => subscribeContextTick(tick), [tick]);
  return estimated;
}
