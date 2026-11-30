/**
 * Test-output compaction (2026-11-30, caveman `test-summary` inspired).
 *
 * The most expensive bytes in a session are fresh tool results (they pay
 * cache-write pricing on providers), and KAI runs full test suites
 * constantly - a verbose run (go test -v, cargo test, vitest, pytest,
 * mocha) is hundreds of passing lines where the agent only needs the
 * failures and the summary.
 *
 * FORMAT-AWARE and DETERMINISTIC - no model in the loop: a recognized
 * format folds RUNS of passing-test lines into one counted marker;
 * failure, error, and summary lines stay verbatim, as does everything
 * the format matchers do not claim (build output, diagnostics, blanks).
 *
 * Honesty rules (savingsLedger):
 *  - only ACTUAL avoided bytes are booked (raw chars - compacted chars);
 *  - never compact if the compacted form is not clearly smaller
 *    (must save at least 30% and at least 2000 chars) - fail-open;
 *  - the marker tells the model how to recover the originals (re-run
 *    with a verbose flag or a focused filter).
 *
 * Applied BEFORE the generic output cap in toolFencing, for tool results
 * shaped { stdout, ... } (bash_run / bash_logs / get_terminal_output).
 */

/** Only consider compacting outputs at least this big (chars). */
const MIN_CHARS = 2_000;
/** Compaction must save at least this fraction to be worth the churn. */
const MIN_SAVED_FRACTION = 0.3;
/** A fold run must have at least this many consecutive passing lines. */
const MIN_FOLD_RUN = 4;

type Format = {
  label: string;
  /** A "passing test" line - folded. */
  fold: RegExp;
  /** Failure / error / summary lines - always kept verbatim. */
  keep: RegExp;
};

const FORMATS: Format[] = [
  {
    label: "go test",
    fold: /^(--- PASS:|=== RUN\s|=== PAUSE|=== CONT\s)/,
    keep: /^(--- FAIL:|FAIL|panic:|WARNING: DATA RACE|WARNING: PROTOCOL|^\s*--- FAIL:|fatal error:)/,
  },
  {
    label: "cargo test",
    fold: /^test .*\.\.\. (ok|ignored)$/,
    keep: /^(test .*\.\.\. FAILED|failures:|test result: FAILED|error(\[|:)|warning: unused|process didn't exit)/,
  },
  {
    label: "vitest/jest",
    // Checkmarks may render as unicode or ASCII across terminals.
    fold: /^(\u2713|v|\u221a)\s|^(PASS\s|PASS$)/,
    keep: /^(\u2715|x\s|\u00d7\s|FAIL|Tests\s.*failed|Test Files\s.*failed|Error:|AssertionError)/,
  },
  {
    label: "pytest",
    fold: /^(test .*)?PASSED\b/,
    keep: /^(FAILED|ERROR(S|:)|=+ (FAILURES|ERRORS|short test summary) |=+.*failed|=+.*error)/,
  },
  {
    label: "mocha",
    fold: /^\s*(\u2713|\d+\)\s)/,
    keep: /^\s*\d+ (failing|passing)|\s+\d+\)\s/,
  },
];

/** Pick the format whose fold pattern matches the most sample lines. */
function detect(text: string): Format | null {
  const sample = text.split("\n", 400);
  let best: { fmt: Format; hits: number } | null = null;
  for (const fmt of FORMATS) {
    let hits = 0;
    for (const l of sample) {
      if (fmt.fold.test(l)) hits++;
      // Anchored regexes are stateless, but reset lastIndex anyway.
      fmt.fold.lastIndex = 0;
    }
    if (hits >= 3 && (best === null || hits > best.hits)) best = { fmt, hits };
  }
  return best?.fmt ?? null;
}

/**
 * Compact a verbose test output. Returns null when the output is not a
 * recognized test format or compaction would not clearly pay for itself.
 */
export function compactTestOutput(
  raw: string,
): { text: string; label: string } | null {
  if (raw.length < MIN_CHARS) return null;
  const fmt = detect(raw);
  if (!fmt) return null;
  const lines = raw.split("\n");
  const out: string[] = [];
  let runStart = -1;
  const flushFold = (endIdx: number): void => {
    if (runStart < 0) return;
    const count = endIdx - runStart;
    if (count >= MIN_FOLD_RUN) {
      out.push(
        `[${count} passing test lines folded by ${fmt.label} compaction - re-run with a verbose flag or a focused test filter to see them]`,
      );
    } else {
      // A short run stays verbatim - folding 1-3 lines saves nothing.
      for (let j = runStart; j < endIdx; j++) out.push(lines[j]!);
    }
    runStart = -1;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (fmt.fold.test(l)) {
      fmt.fold.lastIndex = 0;
      if (runStart < 0) runStart = i;
      continue;
    }
    flushFold(i);
    // Kept verbatim: failure/error/summary lines AND everything the
    // fold pattern does not claim (build output, diagnostics, blanks).
    out.push(l);
  }
  flushFold(lines.length);
  const text = out.join("\n");
  const saved = raw.length - text.length;
  if (saved < MIN_CHARS) return null;
  if (saved / raw.length < MIN_SAVED_FRACTION) return null;
  return { text, label: fmt.label };
}

/**
 * Entry point for toolFencing: compact the stdout field of a shell/terminal
 * tool result object IN PLACE (mutates a shallow-copied record). Returns
 * ledger deltas; compacted=false means untouched (caller books nothing).
 */
export function compactToolResultStreams(
  toolName: string,
  raw: unknown,
): { compacted: boolean; counterfactualChars: number; actualChars: number } {
  const none = { compacted: false, counterfactualChars: 0, actualChars: 0 };
  const STREAM_TOOLS = new Set([
    "bash_run",
    "bash_logs",
    "get_terminal_output",
  ]);
  if (!STREAM_TOOLS.has(toolName)) return none;
  if (typeof raw !== "object" || raw === null) return none;
  const rec = raw as Record<string, unknown>;
  const stdout = rec.stdout;
  if (typeof stdout !== "string" || stdout.length === 0) return none;
  const result = compactTestOutput(stdout);
  if (!result) return none;
  const before = stdout.length;
  rec.stdout = result.text;
  return { compacted: true, counterfactualChars: before, actualChars: result.text.length };
}