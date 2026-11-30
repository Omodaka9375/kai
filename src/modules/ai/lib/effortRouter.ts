/**
 * Per-ask effort auto-routing (2026-11-30, caveman Auto inspired).
 *
 * Most of a session's effort spend is wasted on easy asks: a run pinned at
 * xhigh/high thinks hard about "run the tests" too. Caveman's Auto showed
 * most of its 0.46x saving came from LOWERING effort on simple asks, with
 * no measurable quality loss (their JetBrains A/B).
 *
 * This is the heuristic version - no model call, no routing service:
 *  - Only ever steps DOWN. off/low/medium pass through untouched. A
 *    pinned xhigh/high on a complex ask stays exactly as set.
 *  - Reads only the LAST user message of the request (the ask that drives
 *    the whole run) plus nothing else.
 *  - Conservative by design: simple asks (short, no code, no error text,
 *    no deep-reasoning verbs) get one step down (xhigh -> high would be no
 *    visible change for most providers, so xhigh -> medium, high -> low).
 *    Anything ambiguous stays at the pinned effort.
 *
 * Honest accounting: the effort delta is journaled per turn via
 * sessionEvents (thinkingMode field) - the routed value rides the request,
 * the pinned value stays in the store.
 */

import type { ThinkingMode } from "../config";

/** Ask is only considered "simple" below this many chars. */
const MAX_ASK_CHARS = 300;

/** Deep-reasoning verbs - their presence means the full pinned effort. */
const COMPLEX_SIGNALS: RegExp[] = [
  /code\s*(block|snippet)?/i,
  /error|traceback|exception|stack\s*trace/i,
  /debug|investigate|root\s*cause|why\s+(is|does|do)/i,
  /architect|design|refactor|review|analyz|audit|secur/i,
  /test\s+plan|edge\s*case|race\s+condition|concurren/i,
  /step\s+by\s+step|walk\s+me|explain\s+in\s+detail/i,
  /```/,
];

/** Route the pinned effort for this ask; returns null = keep pinned. */
export function routeThinkingMode(
  pinned: ThinkingMode,
  lastUserText: string | null | undefined,
): { mode: ThinkingMode; steppedDown: boolean } {
  if (pinned !== "high" && pinned !== "xhigh") {
    return { mode: pinned, steppedDown: false };
  }
  const ask = (lastUserText ?? "").trim();
  if (ask.length === 0 || ask.length > MAX_ASK_CHARS) {
    return { mode: pinned, steppedDown: false };
  }
  for (const re of COMPLEX_SIGNALS) {
    re.lastIndex = 0;
    if (re.test(ask)) return { mode: pinned, steppedDown: false };
  }
  // Simple ask: one step down. xhigh -> medium (a 0.46x-class cut on the
  // heavy tier), high -> low (the "just do it" tier).
  const mode: ThinkingMode = pinned === "xhigh" ? "medium" : "low";
  return { mode, steppedDown: true };
}