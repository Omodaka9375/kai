/**
 * Central tool-output token cap (gortex budget-by-default pattern).
 *
 * Every tool result's MODEL-BOUND text is bounded by a generous backstop
 * budget. Tools that cap themselves (read_file's line/byte caps, grep's
 * max_results, bash ring buffers) never hit it in normal use - the cap
 * exists for the tools that DON'T: MCP servers that return 500KB of JSON,
 * web_browse pages, platform_reach comment trees, anything future.
 *
 * What it does:
 *  - String results longer than MAX_OUTPUT_CHARS are clipped; a marked
 *    in-band note tells the model the output was truncated and why.
 *  - Object results are STRINGIFIED (same JSON the model would receive),
 *    measured, and if over budget the value is REPLACED by a compact
 *    "truncated" stub carrying the original's keys summary. Structured
 *    content with its own toModelOutput projection never lands here - the
 *    fencing wrapper only caps the raw execute result.
 *
 * Honesty: the caller books the counterfactual (chars that would have been
 * shipped) into the savings ledger only when an actual clip happened.
 */

/** Backstop cap for a single tool result's model-bound text.
 *  2026-12-03 input-spend fix: 200k chars (~50k tokens) let one runaway MCP
 *  / scrape result dominate multiple steps of context at full price. 60k
 *  chars (~15k tokens) still dwarfs any legitimate single result (read_file
 *  pages, grep, bounded shell output are all far below) while capping the
 *  pathological ones; the in-band note tells the model to narrow and re-run. */
export const MAX_OUTPUT_CHARS = 60_000;

export type CappedResult = {
  value: unknown;
  _counterfactualChars: number;
  _actualChars: number;
};

function stringifyForMeasure(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
}

function truncateWithMarker(text: string): string {
  const head = text.slice(0, MAX_OUTPUT_CHARS);
  return (
    head +
    `\n\n[tool output truncated: ${text.length - head.length} of ${text.length} chars exceeded the ${MAX_OUTPUT_CHARS}-char tool output budget. Narrow the request (fewer results, tighter pattern, pagination) and re-run.]`
  );
}

/** Returns the original reference when under budget (cheap identity check
 *  for the common path); a CappedResult when clipping was needed. */
export function capToolOutput(
  toolName: string,
  raw: unknown,
): unknown | CappedResult {
  const text = stringifyForMeasure(raw);
  if (text === null || text.length <= MAX_OUTPUT_CHARS) return raw;
  const actual = truncateWithMarker(text);
  return {
    value:
      typeof raw === "string"
        ? actual
        : {
            truncated: true,
            tool: toolName,
            note: `Result exceeded the ${MAX_OUTPUT_CHARS}-char tool output budget (${text.length} chars serialized). The full value was NOT delivered. Narrow the request and re-run.`,
          },
    _counterfactualChars: text.length,
    _actualChars: actual.length,
  };
}

/** Type guard for the clipped case. */
export function isCappedResult(v: unknown): v is CappedResult {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as CappedResult)._counterfactualChars === "number"
  );
}
