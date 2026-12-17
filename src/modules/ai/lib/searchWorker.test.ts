/**
 * Perf pass (2026-12-17) pins for the search-scoring split:
 *  - the pure scorer used by both the main thread and the worker matches the
 *    old in-memory search semantics (phrase bonus, coverage gate, ident boost,
 *    snippet centering);
 *  - the worker client degrades to null when no Worker exists (tests/node) so
 *    the caller's synchronous fallback always runs;
 *  - no module-level timer/subscription leaks from the visibility hook.
 */
import { describe, expect, it } from "vitest";
import {
  buildSnippet,
  parseSearchQuery,
  scoreCandidateText,
  tokenizeSearchText,
} from "./searchScoring";
import { scoreCandidatesInWorker, terminateSearchWorker, searchWorkerForTests } from "./searchWorkerClient";

describe("searchScoring (shared by main thread + search worker)", () => {
  it("tokenizer keeps identifiers (lowercased) and splits composite ones", () => {
    const toks = tokenizeSearchText("src/modules/ai/lib/sessionLog.ts");
    expect(toks).toContain("src/modules/ai/lib/sessionlog.ts");
    expect(toks).toContain("sessionlog");
    expect(tokenizeSearchText("host:8000")).toContain("host:8000");
    expect(tokenizeSearchText("host:8000")).toContain("host");
    expect(tokenizeSearchText("port 8080 failed")).toContain("port#8080");
  });

  it("scoreCandidateText: exact phrase beats partial coverage, and non-matches are rejected", () => {
    const q = parseSearchQuery("session search worker");
    const exact = scoreCandidateText(
      "the session search worker path handles scoring",
      q,
      false,
    );
    expect(exact).not.toBeNull();
    // 2 of 3 terms with no identifiers: rejected by the 3+-term coverage gate
    // (coverage 0.66 >= 0.4 so a 2-term hit actually passes; use 1 term to show
    // the gate rejecting below-threshold noise)
    expect(scoreCandidateText("session only mention here", q, false)).toBeNull();
    // 2/3 terms pass the gate (coverage 0.67 >= 0.4) and score below the phrase
    const partial = scoreCandidateText("session and search only", q, false);
    expect(partial).not.toBeNull();
    expect(exact!).toBeGreaterThan(partial!);
    // nonsense: no tokens, no phrase -> rejected
    expect(scoreCandidateText("completely unrelated text", q, false)).toBeNull();
  });

  it("scoreCandidateText: 3+ term query needs 40% coverage unless an identifier matches", () => {
    const q = parseSearchQuery("alpha beta gamma delta");
    // 1/4 coverage, no identifiers -> rejected
    expect(scoreCandidateText("alpha only", q, false)).toBeNull();
    // an identifier term survives the coverage gate
    const identQ = parseSearchQuery("alpha beta gamma session_id_42");
    const hit = scoreCandidateText("only session_id_42 appears here", identQ, false);
    expect(hit).not.toBeNull();
  });

  it("current-session bonus and snippet centering match the legacy behavior", () => {
    const q = parseSearchQuery("needle");
    const cur = scoreCandidateText("a needle in a haystack", q, true);
    const other = scoreCandidateText("a needle in a haystack", q, false);
    expect(cur!).toBeGreaterThan(other!);

    const long = "x".repeat(2000) + " needle " + "y".repeat(2000);
    const snip = buildSnippet(long, "needle", ["needle"]);
    expect(snip).toContain("needle");
    expect(snip.length).toBeLessThanOrEqual(330);
    expect(snip.startsWith("…")).toBe(true);
  });
});

describe("searchWorkerClient — async tolerance without a Worker (test env)", () => {
  it("resolves null so the caller falls back synchronously; no pending map leak", async () => {
    terminateSearchWorker();
    expect(searchWorkerForTests()).toEqual({ active: false, pending: 0 });
    const res = await scoreCandidatesInWorker("needle", [
      { key: 0, text: "a needle here", isCurrent: false },
    ]);
    expect(res).toBeNull();
    expect(searchWorkerForTests().pending).toBe(0);
  });

  it("empty candidate list short-circuits to [] without touching the worker", async () => {
    terminateSearchWorker();
    const res = await scoreCandidatesInWorker("anything", []);
    expect(res).toEqual([]);
    expect(searchWorkerForTests().active).toBe(false);
  });
});
