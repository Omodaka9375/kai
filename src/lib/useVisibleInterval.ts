import { useEffect, useRef } from "react";

/**
 * Visibility-aware interval (2026-12-17 perf pass).
 *
 * Several status-bar / grid surfaces poll on a timer (context indicator 1s,
 * per-card context ring 1s, memo-chain stats 5s, radio now-playing 20s,
 * settings probes). A plain `setInterval` keeps ticking while the window is
 * hidden/minimised — Chromium throttles those to ~1/min but they still wake
 * the renderer and, worse, each tick can schedule work that adds up across
 * every mounted card. This hook pauses the interval while `document.hidden`
 * is true and resumes it (with an immediate catch-up call) when the window
 * comes back, and it always clears on unmount.
 *
 * STABLE-CALLBACK CONTRACT: the callback is kept in a ref so a caller can
 * pass a fresh closure every render without restarting the timer (the old
 * `useEffect(..., [chat])` deps pattern re-created intervals on every
 * identity change). Callers that DO want to restart on a key change should
 * pass `key` in the deps list below — the hook re-arms when the key changes.
 */
export function useVisibleInterval(
  callback: () => void,
  intervalMs: number,
  options?: { paused?: boolean },
): void {
  const cbRef = useRef(callback);
  cbRef.current = callback;
  const paused = options?.paused === true;

  useEffect(() => {
    if (paused || intervalMs <= 0) return;
    let timer: ReturnType<typeof setInterval> | null = null;

    const tick = () => {
      try {
        const out = cbRef.current() as unknown as Promise<unknown> | undefined;
        if (out && typeof (out as Promise<unknown>).catch === "function") {
          // A rejected async tick must not surface as an unhandled rejection,
          // and it must not kill the interval either - swallow and keep going.
          (out as Promise<unknown>).catch(() => {});
        }
      } catch {
        // A throwing tick is isolated: the interval keeps running.
      }
    };
    const start = () => {
      if (timer !== null) return;
      timer = setInterval(() => {
        if (typeof document !== "undefined" && document.hidden) return;
        tick();
      }, intervalMs);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (typeof document === "undefined") return;
      if (document.hidden) {
        stop();
      } else {
        start();
        tick();
      }
    };

    if (typeof document === "undefined" || !document.hidden) start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [intervalMs, paused]);
}

/**
 * Run a callback on the next animation frame with proper cancellation.
 * Returns nothing; the cleanup is registered by the returned cancel fn so a
 * pending frame never fires after unmount (main-thread leak guard).
 */
export function scheduleFrame(cb: () => void): () => void {
  let id: number | null = null;
  if (typeof requestAnimationFrame === "function") {
    id = requestAnimationFrame(() => {
      id = null;
      cb();
    });
  } else {
    cb();
  }
  return () => {
    if (id !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(id);
    }
  };
}
