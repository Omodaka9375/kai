import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

/**
 * MemoChain TS handler unit tests (2026-11-26): hashing parity with the
 * Python tooling, atomic eviction grouping, and the hot-window fold decision.
 * Native-backed paths (foldMessages/buildMemoryBlock) are exercised against
 * a mocked native.invoke to keep these pure.
 */

vi.mock("ai", async (orig) => {
  const actual = await orig<typeof import("ai")>();
  return {
    ...actual,
    generateText: vi.fn(),
  };
});

vi.mock("./native", () => ({
  native: {
    memochainFold: vi.fn(),
    memochainArchiveChunks: vi.fn(),
    memochainRecall: vi.fn(),
    memochainSetSummary: vi.fn(),
    memochainSessionInfo: vi.fn(),
    memochainGetFacts: vi.fn(),
    memochainAppendFacts: vi.fn(),
    memochainRecordFallback: vi.fn(),
    memochainNoteSavings: vi.fn(),
    memochainGetSavings: vi.fn(),
  },
}));

import {
  getMemoChainHotCeiling,
  setMemoChainHotCeiling,
} from "../config/models";
import {
  MEMOCHAIN_HOT_CEILING,
  MEMOCHAIN_HOT_LIMIT,
  MEMOCHAIN_KEEP_MIN,
  MEMOCHAIN_MAX_DOC_CHARS,
  MEMOCHAIN_RECALL_TOP_K,
  decideFold,
  foldMessages,
  getMemoChainSavings,
  hydrateMemoChainSavings,
  injectRecalledBeforeLastUser,
  memoChainFoldPrefix,
  memoChainMemorySections,
  estimateTokens,
  evictionGroups,
  foldLimitsFor,
  messageHash,
  messageText,
  messageWeightText,
  noteMemoChainSavings,
  resetMemoChainSavings,
} from "./memochain";
import type { ModelMessage } from "ai";

const user = (text: string): ModelMessage =>
  ({ role: "user", content: text }) as ModelMessage;

describe("estimateTokens", () => {
  it("matches the ~4-chars-per-token convention", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abc")).toBe(1); // floor, min 1
    expect(estimateTokens("a".repeat(400))).toBe(100);
    expect(estimateTokens("")).toBe(1);
  });
});

describe("messageHash", () => {
  it("is stable and role-sensitive", async () => {
    const a = await messageHash(user("hello"));
    const b = await messageHash(user("hello"));
    const c = await messageHash({ role: "assistant", content: "hello" } as ModelMessage);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches a manual sha256 of the same JSON payload (node:crypto parity oracle)", async () => {
    const m: ModelMessage = { role: "user", content: "x" } as ModelMessage;
    const payload = JSON.stringify({
      role: m.role,
      content: m.content,
      tool_calls: undefined,
      tool_call_id: undefined,
      name: undefined,
    });
    // node:crypto is the ORACLE here (test runs in Node), pinning that the
    // browser-subtle implementation in memochain.ts produces the same digest
    // as the Python tooling's hashlib.sha256(...).hexdigest().
    const manual = createHash("sha256").update(payload, "utf8").digest("hex");
    expect(await messageHash(m)).toBe(manual);
  });
});

describe("messageText", () => {
  it("joins text blocks of array content", () => {
    const m = {
      role: "assistant",
      content: [
        { type: "text", text: "part one" },
        { type: "text", text: "part two" },
      ],
    } as unknown as ModelMessage;
    expect(messageText(m)).toBe("part one\npart two");
  });

  it("returns string content verbatim", () => {
    expect(messageText(user("plain"))).toBe("plain");
  });
});

describe("evictionGroups", () => {
  it("fuses assistant tool_calls with their tool results", () => {
    const msgs: ModelMessage[] = [
      user("q"),
      { role: "assistant", content: "calling", tool_calls: [{ id: "t1" }] },
      { role: "tool", content: "r1", tool_call_id: "t1" } as unknown as ModelMessage,
      { role: "assistant", content: "done" },
    ] as ModelMessage[];
    const groups = evictionGroups(msgs);
    // user | (assistant+tool fused) | assistant
    expect(groups).toEqual([[0, 1], [1, 3], [3, 4]]);
  });

  it("single messages are their own group", () => {
    const groups = evictionGroups([user("a"), user("b")]);
    expect(groups).toEqual([[0, 1], [1, 2]]);
  });

  it("fuses SDK v6 tool-call content blocks with their tool-result blocks (2026-11-26 fix)", () => {
    // The wire shape KAI's converted history actually uses: assistant
    // content holds tool-call blocks, tool-role content holds tool-result
    // blocks. The original grouping only knew the native tool_calls field,
    // so runtime grouping fused NOTHING and a fold boundary could split a
    // call from its result.
    const msgs = [
      user("q"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } },
          { type: "tool-call", toolCallId: "c2", toolName: "read_file", input: { path: "y" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c2", toolName: "read_file", output: "file body" },
          { type: "tool-result", toolCallId: "c1", toolName: "grep", output: ["hit1"] },
        ],
      } as unknown as ModelMessage,
      { role: "assistant", content: "done" },
    ] as unknown as ModelMessage[];
    const groups = evictionGroups(msgs);
    // user | (assistant + its tool result fused, ids matched in any order) | assistant
    expect(groups).toEqual([[0, 1], [1, 3], [3, 4]]);
  });
});

describe("decideFold", () => {
  const big = (n: number) => Array.from({ length: n }, (_, i) => user(`msg ${i} ${"x".repeat(400)}`));

  it("no fold under the hot limit", () => {
    const msgs = big(3);
    const d = decideFold(msgs);
    expect(d.overflow).toBe(false);
    expect(d.foldEnd).toBe(0);
  });

  it("folds the oldest groups when over the limit, keeps the floor and last user turn", () => {
    // ~100 tokens per message: 300 messages ≈ 30k tokens... build a set that
    // crosses the limit while keeping the remainder above the keep floor.
    const msgs = big(300); // 300 * ~103 tokens ≈ 31k — need more.
    const huge = big(1000); // ≈ 103k tokens
    const d = decideFold(huge, MEMOCHAIN_HOT_LIMIT, MEMOCHAIN_KEEP_MIN);
    expect(d.overflow).toBe(true);
    expect(d.foldEnd).toBeGreaterThan(0);
    expect(d.foldEnd).toBeLessThan(huge.length);
    // The remainder must stay at/above the keep floor (or the fold stops).
    expect(d.hotTokens).toBeGreaterThanOrEqual(Math.min(MEMOCHAIN_KEEP_MIN, MEMOCHAIN_HOT_LIMIT) - 200);
    // The last message (active turn) is never folded.
    expect(d.foldEnd).toBeLessThan(1000);
    void msgs;
  });

  it("never folds a single group", () => {
    const msgs = big(1);
    expect(decideFold(msgs).overflow).toBe(false);
  });

  it("empty history is a no-op", () => {
    expect(decideFold([]).overflow).toBe(false);
  });
});

describe("messageWeightText (tool i/o counts toward the hot window, 2026-11-26 fix)", () => {
  it("counts SDK v6 tool-call input and tool-result output blocks", () => {
    const assistant = {
      role: "assistant",
      content: [
        { type: "text", text: "looking" },
        { type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "src/lib.rs", offset: 0, limit: 2000 } },
      ],
    } as unknown as ModelMessage;
    // messageText (hash/capsule parity) sees ONLY the text block; the weight
    // variant must see the tool input too - otherwise tool-heavy sessions
    // undercount forever and never fold.
    expect(messageText(assistant)).toBe("looking");
    expect(messageWeightText(assistant)).toContain("looking");
    expect(messageWeightText(assistant)).toContain("src/lib.rs");

    const tool = {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "read_file", output: "fn main() {}" },
      ],
    } as unknown as ModelMessage;
    expect(messageText(tool)).toBe("");
    expect(messageWeightText(tool)).toContain("fn main() {}");
  });

  it("counts reasoning and approval blocks (real request tokens)", () => {
    const m = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking it through" },
        { type: "tool-approval-request", approvalId: "a1", toolCallId: "c1" },
      ],
    } as unknown as ModelMessage;
    expect(messageWeightText(m)).toContain("thinking it through");
    expect(messageWeightText(m)).toContain("a1");
  });

  it("a tool-heavy session over the hot limit now folds (regression)", () => {
    // 200 user/tool exchanges whose TEXT is tiny but whose tool i/o is big -
    // the exact shape of the s-mwsdl9r0 session that never folded.
    const msgs: ModelMessage[] = [];
    for (let i = 0; i < 200; i++) {
      msgs.push({
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: `c${i}`, toolName: "bash_run", input: { command: `echo ${i}`, arg: "y".repeat(1200) } },
        ],
      } as unknown as ModelMessage);
      msgs.push({
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: `c${i}`, toolName: "bash_run", output: "z".repeat(1200) },
        ],
      } as unknown as ModelMessage);
    }
    // With the OLD text-only estimator this estimated ~0 tokens. The
    // weighted estimate must cross the default hot limit and fold.
    const d = decideFold(msgs, MEMOCHAIN_HOT_LIMIT, MEMOCHAIN_KEEP_MIN);
    expect(d.overflow).toBe(true);
    expect(d.foldEnd).toBeGreaterThan(0);
    // The fold boundary lands ON a group boundary (never splits a call
    // from its result).
    const groups = evictionGroups(msgs);
    expect(groups.some(([, e]) => e === d.foldEnd)).toBe(true);
  });
});

describe("constants parity with the Rust module", () => {
  it("hot window, keep floor, doc clip and recall depth match mod.rs", () => {
    expect(MEMOCHAIN_HOT_LIMIT).toBe(80_000);
    expect(MEMOCHAIN_KEEP_MIN).toBe(40_000);
    expect(MEMOCHAIN_MAX_DOC_CHARS).toBe(2000);
    expect(MEMOCHAIN_RECALL_TOP_K).toBe(6);
  });
});

describe("foldLimitsFor (ablation-tuned thresholds, 2026-12-01)", () => {
  it("missing or zero limit keeps the proxy defaults (cloud registry models)", () => {
    expect(foldLimitsFor(undefined)).toEqual({
      hotLimit: MEMOCHAIN_HOT_LIMIT,
      keepMin: MEMOCHAIN_KEEP_MIN,
    });
    expect(foldLimitsFor(0)).toEqual({
      hotLimit: MEMOCHAIN_HOT_LIMIT,
      keepMin: MEMOCHAIN_KEEP_MIN,
    });
  });

  it("cloud windows fold LATE at 85% (each fold resets the prefix cache)", () => {
    // Ablation (tools/ablation_fold_threshold.py, 40-turn kai_ab): on cached
    // providers a fold repays a full uncached re-prefill (DeepSeek arm: fold@80k
    // cost +78% MORE dollars than the raw oracle despite cutting tokens 66%),
    // so folding on cloud windows is an overflow guard - fire late and rarely;
    // cache passthrough carries the savings.
    // 1M model folds at 891,289 (85%), keep floor 445,644.
    expect(foldLimitsFor(1_048_576)).toEqual({ hotLimit: 891_289, keepMin: 445_644 });
    // 200k model folds at 170k, keeps 85k.
    expect(foldLimitsFor(200_000)).toEqual({ hotLimit: 170_000, keepMin: 85_000 });
    // 32k cloud model folds at 27.2k.
    expect(foldLimitsFor(32_000)).toEqual({ hotLimit: 27_200, keepMin: 13_600 });
  });

  it("custom local windows fold at the 60% sweet spot", () => {
    // Ablation on the 40k local Qwen3-8B arm: fold@24k saved 31% tokens with
    // 12/12 recall and zero cache penalty - the small-window sweet spot.
    expect(foldLimitsFor(40_000, { customOverride: true })).toEqual({ hotLimit: 24_000, keepMin: 12_000 });
    expect(foldLimitsFor(8_000, { customOverride: true })).toEqual({ hotLimit: 4_800, keepMin: 2_400 });
    expect(foldLimitsFor(16_384, { customOverride: true })).toEqual({ hotLimit: 9_830, keepMin: 4_915 });
  });

  it("custom local big windows cap at the 125k ceiling (2026-12-17)", () => {
    // Local 1M models: fold at 125k instead of 60% (629k). More context is
    // preserved verbatim before folding - the old uncapped 60% rule let big
    // local windows ride 600k+ and the 80k floor made cloud forget too often.
    expect(MEMOCHAIN_HOT_CEILING).toBe(125_000);
    expect(foldLimitsFor(1_048_576, { customOverride: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
    expect(foldLimitsFor(500_000, { customOverride: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
    // 200k window: 60% = 120k < 125k - small windows keep their share.
    expect(foldLimitsFor(200_000, { customOverride: true })).toEqual({ hotLimit: 120_000, keepMin: 60_000 });
    // 128k: 60% = 76.8k (unchanged).
    expect(foldLimitsFor(128_000, { customOverride: true })).toEqual({ hotLimit: 76_800, keepMin: 38_400 });
  });

  it("no-discount caches fold at the 125k ceiling (2026-12-10 policy, ceiling raised 2026-12-17)", () => {
    // Live evidence: OpenRouter z-ai/glm-5.3 (1M native window, cacheRead 0.069
    // vs input 0.07 = 99%) sat at ~300k hot for days and never folded - the 85%
    // guard waited for 850k while every request re-prefilled the full window
    // at full price. With no discount to protect, big windows converge on an
    // absolute ceiling instead of a proportional share. The ceiling was 80k
    // until 2026-12-17 - 80k made long cloud sessions forget too much, so the
    // same value now serves both capped policies (local override + no-discount
    // cloud): min(125k, 60% of window).
    expect(foldLimitsFor(1_048_576, { noCacheDiscount: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
    // 500k window -> same 125k ceiling.
    expect(foldLimitsFor(500_000, { noCacheDiscount: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
    // 256k window -> 60% of 256k = 153.6k, capped at 125k.
    expect(foldLimitsFor(256_000, { noCacheDiscount: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
    // 128k window: 60% = 76.8k < 125k - small windows keep the proportional
    // behavior, the cap never pushes the limit UP.
    expect(foldLimitsFor(128_000, { noCacheDiscount: true })).toEqual({ hotLimit: 76_800, keepMin: 38_400 });
    // Custom override WINS over the cache policy (local endpoints never
    // consult pricing; their capped rule is the same min(125k, 60%)).
    expect(foldLimitsFor(1_048_576, { customOverride: true, noCacheDiscount: true })).toEqual({ hotLimit: 125_000, keepMin: 62_500 });
  });

  it("the ceiling is tunable (Settings -> Models -> MemoChain) and clamps out-of-range values", () => {
    // Default 125k; a pushed preference moves the capped fold limit live.
    expect(getMemoChainHotCeiling()).toBe(125_000);
    expect(MEMOCHAIN_HOT_CEILING).toBe(125_000);
    setMemoChainHotCeiling(200_000);
    expect(getMemoChainHotCeiling()).toBe(200_000);
    expect(foldLimitsFor(1_048_576, { customOverride: true })).toEqual({ hotLimit: 200_000, keepMin: 100_000 });
    expect(foldLimitsFor(1_048_576, { noCacheDiscount: true })).toEqual({ hotLimit: 200_000, keepMin: 100_000 });
    // Missing/negative/NaN falls back to the default; high clamps to the max
    // (500k), low clamps to the min (20k).
    setMemoChainHotCeiling(-5);
    expect(getMemoChainHotCeiling()).toBe(125_000);
    setMemoChainHotCeiling(Number.NaN);
    expect(getMemoChainHotCeiling()).toBe(125_000);
    setMemoChainHotCeiling(9_999_999);
    expect(getMemoChainHotCeiling()).toBe(500_000);
    setMemoChainHotCeiling(1_000);
    expect(getMemoChainHotCeiling()).toBe(20_000);
    // Restore the default for any later test in this file.
    setMemoChainHotCeiling(125_000);
    expect(getMemoChainHotCeiling()).toBe(125_000);
  });

  it("keepMin never exceeds hotLimit and floors protect degenerate windows", () => {
    // 1k window: hot floors at the 1k minimum, keep at 500.
    expect(foldLimitsFor(1_000)).toEqual({ hotLimit: 1_000, keepMin: 500 });
    // keepMin (50% of hot) can only exceed hot if the floors cross - it can't
    // for sane inputs, but the min() guard is pinned for tampered values.
    const l = foldLimitsFor(2_000);
    expect(l.keepMin).toBeLessThanOrEqual(l.hotLimit);
  });

  it("decideFold fires under a scaled hot limit (small-window fold works)", () => {
    // 30k-token history against an 8k window: with the DEFAULT 80k limit this
    // never folds; with foldLimitsFor it must evict down to the keep floor.
    const { hotLimit, keepMin } = foldLimitsFor(8_000);
    const big = "x".repeat(120); // 30 tokens per message
    const msgs = Array.from({ length: 1000 }, (_, i) => user(`${i} ${big}`));
    const d = decideFold(msgs, hotLimit, keepMin);
    expect(d.overflow).toBe(true);
    expect(d.foldEnd).toBeGreaterThan(0);
    expect(d.hotTokens).toBeGreaterThanOrEqual(Math.min(keepMin, hotLimit) - 200);
  });
});

describe("memoChainFoldPrefix hot-window trim (2026-11-26 specialist review)", () => {
  it("returns the folded prefix REMOVED - the caller must send trimmedMessages, not its original", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainFold).mockResolvedValue({
      step: 1,
      stateDigest: "abc",
      weightsDigest: "w",
      receiptRows: 2,
      chunkCount: 2,
      docsFolded: 2,
    });
    // ~103 tokens/message x 1000: crosses the default hot limit.
    const msgs = Array.from(
      { length: 1000 },
      (_, i) => user(`msg ${i} ${"x".repeat(400)}`),
    );
    const result = await memoChainFoldPrefix("s-test", msgs);
    expect(result).not.toBeNull();
    // THE FIX: the folded messages leave the model-bound window.
    expect(result!.trimmedMessages.length).toBe(msgs.length - result!.foldedMessages);
    // And the trim is a real suffix of the original (not copies/mutations).
    expect(result!.trimmedMessages[0]).toBe(msgs[result!.foldedMessages]);
    expect(result!.trimmedMessages.length).toBeGreaterThan(0);
  });

  it("no fold under the limit returns null (no trim, full history)", async () => {
    const result = await memoChainFoldPrefix("s-test2", [user("hi"), user("there")]);
    expect(result).toBeNull();
  });
});

describe("memoChainFactSheet (honesty pass: locally-derived summary, 2026-11-26)", () => {
  it("derives asks/files/tools from the folded prefix and persists via set_summary", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: true,
      step: 3,
      stateDigest: "d",
      accumulator: "a",
      summary: "PREVIOUS SHEET",
      foldedHashes: ["h1"],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainSetSummary).mockResolvedValue(true);
    const folded = [
      user("Fix the login bug please"),
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "src/login.ts" } },
          { type: "tool-call", toolCallId: "c2", toolName: "edit", input: { path: "src/login.ts" } },
        ],
      } as unknown as ModelMessage,
    ];
    const { memoChainFactSheet } = await import("./memochain");
    await memoChainFactSheet("s-sheet", folded);
    const arg = vi.mocked(native.memochainSetSummary).mock.calls[0]?.[1] ?? "";
    // Merged with the existing sheet (older context kept).
    expect(arg).toContain("PREVIOUS SHEET");
    // Observables present, honestly labeled.
    expect(arg).toContain("Fix the login bug please");
    expect(arg).toContain("src/login.ts");
    expect(arg).toContain("read_file");
  });

  it("empty prefix is a no-op (no summary write)", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainSetSummary).mockClear();
    const { memoChainFactSheet } = await import("./memochain");
    await memoChainFactSheet("s-sheet2", []);
    expect(native.memochainSetSummary).not.toHaveBeenCalled();
  });

  it("keeps the NEWEST 2000 chars when merged summary exceeds the cap", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainSetSummary).mockClear();
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: true,
      step: 5,
      stateDigest: "d",
      accumulator: "a",
      summary: "OLD_SENTINEL_" + "a".repeat(1990),
      foldedHashes: [],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainSetSummary).mockResolvedValue(true);
    const { memoChainFactSheet } = await import("./memochain");
    await memoChainFactSheet("s-sheet-cap", [user("BRAND_NEW_ASK_MARKER")]);
    const written = vi.mocked(native.memochainSetSummary).mock.calls[0]?.[1] ?? "";
    expect(written.length).toBeLessThanOrEqual(2000);
    expect(written).toContain("BRAND_NEW_ASK_MARKER");
    expect(written).not.toContain("OLD_SENTINEL_");
  });

  it("skips its own injected memory blocks (memory-of-memory guard, 2026-11-27)", async () => {
    // LIVE DEFECT (3.5.6 dev build, session s-mwsdl9r0-2oqy2q): the recalled-
    // turns block is injected as a synthetic USER message before the latest
    // user turn; once folded, its header text landed verbatim in meta.json's
    // summary ("Earlier asks: [Durable memory - recalled turns]"). The fact
    // sheet must not summarize its own injections.
    const { native } = await import("./native");
    vi.mocked(native.memochainSetSummary).mockClear();
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: false,
      step: 0,
      stateDigest: "",
      accumulator: "",
      summary: "",
      foldedHashes: [],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainSetSummary).mockResolvedValue(true);
    const { memoChainFactSheet } = await import("./memochain");
    const syntheticRecall =
      "[Durable memory - recalled turns]\nRelevant verbatim turns recalled for the current question:\n[user] (score 0.91) use port 8080";
    await memoChainFactSheet("s-guard", [
      user(syntheticRecall),
      user("what port is the server on?"),
    ]);
    const written = vi.mocked(native.memochainSetSummary).mock.calls[0]?.[1] ?? "";
    expect(written).toContain("what port is the server on?");
    expect(written).not.toContain("[Durable memory");
  });

  it("never folds its own injected memory blocks into the capsule (mid-run fold, 2026-11-27)", async () => {
    // WRITE-SIDE GUARD: prepareStep's mid-run fold receives step messages
    // that still carry the CURRENT run's synthetic recall injection. The
    // pre-3.5.7 build folded those into capsule + chunks.bin, so later
    // recalls returned nested recall-of-recall blocks filling every top-K
    // slot (observed live). memoChainFoldPrefix must drop them BEFORE
    // hashing - and still fold the real turns around them.
    const { native } = await import("./native");
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: false,
      step: 0,
      stateDigest: "",
      accumulator: "",
      summary: "",
      foldedHashes: [],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainFold).mockClear();
    vi.mocked(native.memochainFold).mockResolvedValue({
      step: 1,
      stateDigest: "d1",
      weightsDigest: "w1",
      receiptRows: 1,
      chunkCount: 1,
      docsFolded: 1,
    });
    const { memoChainFoldPrefix } = await import("./memochain");
    const syntheticRecall =
      "[Durable memory - recalled turns]\nRelevant verbatim turns recalled for the current question:\n[user] (score 0.91) use port 8080";
    // Force a fold: 8k limit -> hot 6.4k / keep 4k, so ~7.5k tokens of history
    // overflows and decideFold evicts the leading groups.
    const msgs: ModelMessage[] = [
      user("old ask one " + "x".repeat(10_000)),
      user("old ask two " + "y".repeat(10_000)),
      user("old ask three " + "z".repeat(10_000)),
      user(syntheticRecall),
      user("current question"),
    ];
    const res = await memoChainFoldPrefix("s-fold-guard", msgs, 8_000);
    expect(res).not.toBeNull();
    const entries = vi.mocked(native.memochainFold).mock.calls[0]?.[1] ?? [];
    for (const e of entries) {
      expect(e.text).not.toContain("[Durable memory");
    }
    // Real turns around the injection still folded.
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((e) => e.text.includes("old ask one"))).toBe(true);
  });
});

describe("regression guards (2026-11-26 audit fixes)", () => {
  it("preserves leading system messages during mid-run prepareStep fold", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: false,
      step: 0,
      stateDigest: "",
      accumulator: "",
      summary: "",
      foldedHashes: [],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainFold).mockClear();
    vi.mocked(native.memochainFold).mockResolvedValue({
      step: 5,
      stateDigest: "s5",
      weightsDigest: "w",
      receiptRows: 5,
      chunkCount: 5,
      docsFolded: 5,
    });
    const sysMsg: ModelMessage = { role: "system", content: "SYSTEM_PROMPT_MUST_SURVIVE" };
    const conv = Array.from(
      { length: 200 },
      (_, i) => user(`turn ${i} ${"x".repeat(200)}`),
    );
    const stepMessages: ModelMessage[] = [sysMsg, ...conv];
    const res = await memoChainFoldPrefix("s-prep", stepMessages, 8_000);
    expect(res).not.toBeNull();
    // System message stays verbatim at index 0 and is NEVER sent to memochainFold.
    expect(res!.trimmedMessages[0]).toBe(sysMsg);
    const foldedEntries = vi.mocked(native.memochainFold).mock.calls[0]?.[1] ?? [];
    expect(foldedEntries.some((e) => e.role === "system")).toBe(false);
    expect(foldedEntries.some((e) => e.text.includes("SYSTEM_PROMPT_MUST_SURVIVE"))).toBe(false);
  });

  it("strips already-folded prefix on subsequent turns without re-folding or repeating notices", async () => {
    const { native } = await import("./native");
    const msgs = Array.from({ length: 10 }, (_, i) => user(`turn ${i} ${"x".repeat(40)}`));
    const alreadyHashes = await Promise.all(msgs.slice(0, 4).map((m) => messageHash(m)));
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: true,
      step: 4,
      stateDigest: "d4",
      accumulator: "a4",
      summary: "earlier",
      foldedHashes: alreadyHashes,
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainFold).mockClear();
    // Total hot tail is well under limit, so NO new fold should run — only strip.
    const res = await memoChainFoldPrefix("s-strip", msgs, 128_000);
    expect(res).not.toBeNull();
    expect(res!.alreadyFolded).toBe(4);
    expect(res!.foldedMessages).toBe(0);
    expect(res!.newlyFolded).toEqual([]);
    expect(res!.trimmedMessages).toEqual(msgs.slice(4));
    expect(native.memochainFold).not.toHaveBeenCalled();
  });

  it("foldMessages indexes tool-only messages via messageWeightText so hashes and outputs are retained", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainFold).mockClear();
    vi.mocked(native.memochainFold).mockResolvedValue({
      step: 2,
      stateDigest: "d2",
      weightsDigest: "w",
      receiptRows: 2,
      chunkCount: 2,
      docsFolded: 2,
    });
    const msgs: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "src/app.ts" } },
        ],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "read_file", output: "export const PORT = 8080;" },
        ],
      } as unknown as ModelMessage,
    ];
    await foldMessages("s-tool", msgs);
    const entries = vi.mocked(native.memochainFold).mock.calls[0]?.[1] ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0].text).toContain("src/app.ts");
    expect(entries[1].text).toContain("PORT = 8080");
    expect(entries[0].msgHash).toBe(await messageHash(msgs[0]));
    expect(entries[1].msgHash).toBe(await messageHash(msgs[1]));
  });

  it("splits stable summary from per-turn recalled chunks and injects recall before the last user turn", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainRecall).mockResolvedValue({
      summary: "Earlier asks:\n- build server",
      step: 3,
      stateDigest: "d3",
      chunks: [{ score: 0.91, step: 1, role: "user", text: "use port 8080" }],
    });
    const fenceState = {
      nonces: { tool: "t1", web: "w1", watch: "wa1", mcp: "m1" },
    } as unknown as import("./fence").FenceState;
    const history: ModelMessage[] = [
      user("first ask"),
      { role: "assistant", content: "first reply" } as ModelMessage,
      user("which port?"),
    ];
    const sections = await memoChainMemorySections("s-split", history, fenceState);
    expect(sections).not.toBeNull();
    expect(sections!.summaryBlock).toContain("build server");
    expect(sections!.summaryBlock).not.toContain("use port 8080");
    expect(sections!.recalledBlock).toContain("use port 8080");
    expect(sections!.recalledBlock).toContain("[start tool_t1]");

    const injected = injectRecalledBeforeLastUser(history, sections!.recalledBlock);
    expect(injected).toHaveLength(4);
    expect(injected[2].role).toBe("user");
    expect(String(injected[2].content)).toContain("use port 8080");
    expect(injected[3]).toBe(history[2]);
  });

  it("filters polluted recall chunks and leaked summary lines (read-side guard, 2026-11-27)", async () => {
    // Chunk stores written by builds BEFORE the write-side guard contain
    // synthetic [Durable memory...] user messages. buildMemoryBlock must
    // drop them on read so a polluted store heals instead of injecting
    // nested recall-of-recall noise; summary lines leak the same way.
    const { native } = await import("./native");
    vi.mocked(native.memochainRecall).mockResolvedValue({
      summary:
        "Earlier asks:\n- [Durable memory - recalled turns]\n- rebuild the tarball\nFiles touched:\n- src/app.ts",
      step: 9,
      stateDigest: "d9",
      chunks: [
        {
          score: 0.9,
          step: 4,
          role: "user",
          text: "[Durable memory - recalled turns]\nRelevant verbatim turns:\n- [user] old ask",
        },
        { score: 0.85, step: 5, role: "user", text: "rebuild the tarball please" },
      ],
    });
    const fenceState = {
      nonces: { tool: "t1", web: "w1", watch: "wa1", mcp: "m1" },
    } as unknown as import("./fence").FenceState;
    const history: ModelMessage[] = [user("what did we build?")];
    const sections = await memoChainMemorySections("s-read-guard", history, fenceState);
    expect(sections).not.toBeNull();
    // The polluted chunk is gone; the real one survives.
    expect(sections!.recalledChunks).toHaveLength(1);
    expect(sections!.recalledChunks[0].text).toContain("rebuild the tarball");
    expect(sections!.summary).not.toContain("[Durable memory");
    expect(sections!.summary).toContain("rebuild the tarball");
    expect(sections!.summary).toContain("src/app.ts");
  });
});

describe("cache-aware passthrough (mina parity, 2026-11-26)", () => {
  it("reaches passthrough only after the streak of high-hit responses", async () => {
    const { memoChainCachePassthrough, noteMemoChainCacheHitRatio, resetMemoChainPassthrough } =
      await import("./memochain");
    const sid = "s-pass";
    resetMemoChainPassthrough(sid);
    // No history yet: no passthrough.
    expect(memoChainCachePassthrough(sid)).toBe(false);
    // 70% hit (>= 0.5): streak 1 — not enough.
    expect(noteMemoChainCacheHitRatio(sid, 0.7)).toBe(false);
    expect(memoChainCachePassthrough(sid)).toBe(false);
    // Second consecutive high hit: streak 2 — passthrough NOW.
    expect(noteMemoChainCacheHitRatio(sid, 0.7)).toBe(true);
    expect(memoChainCachePassthrough(sid)).toBe(true);
  });

  it("resets the streak on a below-threshold response", async () => {
    const { memoChainCachePassthrough, noteMemoChainCacheHitRatio, resetMemoChainPassthrough } =
      await import("./memochain");
    const sid = "s-reset";
    resetMemoChainPassthrough(sid);
    expect(noteMemoChainCacheHitRatio(sid, 0.9)).toBe(false);
    expect(noteMemoChainCacheHitRatio(sid, 0.4)).toBe(false); // resets
    expect(memoChainCachePassthrough(sid)).toBe(false);
    // Streak restarts from zero: one high hit is not enough.
    expect(noteMemoChainCacheHitRatio(sid, 0.9)).toBe(false);
    expect(noteMemoChainCacheHitRatio(sid, 0.9)).toBe(true);
  });

  it("null ratio (no usage reported) resets the streak, like the proxy default 0.0", async () => {
    const { memoChainCachePassthrough, noteMemoChainCacheHitRatio, resetMemoChainPassthrough } =
      await import("./memochain");
    const sid = "s-null";
    resetMemoChainPassthrough(sid);
    expect(noteMemoChainCacheHitRatio(sid, 0.8)).toBe(false);
    expect(noteMemoChainCacheHitRatio(sid, null)).toBe(false); // provider silent: reset
    expect(memoChainCachePassthrough(sid)).toBe(false);
  });

  it("memoChainCacheHitRatio clamps to 1 and returns null on zero input", async () => {
    const { memoChainCacheHitRatio } = await import("./memochain");
    expect(memoChainCacheHitRatio(100, 70)).toBe(0.7);
    expect(memoChainCacheHitRatio(100, 500)).toBe(1); // clamped
    expect(memoChainCacheHitRatio(0, 0)).toBeNull();
  });

  it("is per-session: another session's streak does not leak", async () => {
    const { memoChainCachePassthrough, noteMemoChainCacheHitRatio, resetMemoChainPassthrough } =
      await import("./memochain");
    const a = "s-a";
    const b = "s-b";
    resetMemoChainPassthrough(a);
    resetMemoChainPassthrough(b);
    noteMemoChainCacheHitRatio(a, 0.9);
    noteMemoChainCacheHitRatio(a, 0.9);
    expect(memoChainCachePassthrough(a)).toBe(true);
    expect(memoChainCachePassthrough(b)).toBe(false);
  });
});

describe("cumulative savings accumulator (context dropdown Saved row)", () => {
  it("accumulates net avoided tokens across fold passes and floors negatives", async () => {
    const { getMemoChainSavings, noteMemoChainSavings, resetMemoChainSavings } = await import(
      "./memochain"
    );
    const sid = "s-savings";
    resetMemoChainSavings(sid);
    expect(getMemoChainSavings(sid).tokens).toBe(0);
    // No-fold / passthrough request: 0, no growth.
    noteMemoChainSavings(sid, 0);
    expect(getMemoChainSavings(sid).tokens).toBe(0);
    // A fold avoiding 12k net tokens, unpriced (local endpoint).
    noteMemoChainSavings(sid, 12_000);
    expect(getMemoChainSavings(sid).tokens).toBe(12_000);
    // Memory blocks cost more than the fold saved this request: floored, never negative.
    noteMemoChainSavings(sid, -500);
    expect(getMemoChainSavings(sid).tokens).toBe(12_000);
    // Second fold accumulates.
    noteMemoChainSavings(sid, 3_000);
    expect(getMemoChainSavings(sid).tokens).toBe(15_000);
    // Null session reads 0.
    expect(getMemoChainSavings(null).tokens).toBe(0);
  });

  it("prices each delta at note time - a model switch cannot reprice what earlier models saved", async () => {
    const { getMemoChainSavings, noteMemoChainSavings, resetMemoChainSavings } = await import(
      "./memochain"
    );
    const sid = "s-savings-switch";
    resetMemoChainSavings(sid);
    // 10k tokens saved by an expensive model ($5/M input) = $0.05.
    noteMemoChainSavings(sid, 10_000, 5);
    // User switches to a cheap model ($0.15/M): 10k more tokens saved = $0.0015.
    noteMemoChainSavings(sid, 10_000, 0.15);
    const after = getMemoChainSavings(sid);
    expect(after.tokens).toBe(20_000);
    // Sum of the two deltas at their OWN prices, NOT 20k x current price.
    expect(after.usd).toBeCloseTo(0.05 + 0.0015, 10);
    // Unpriced delta (local endpoint) adds tokens without touching USD.
    noteMemoChainSavings(sid, 5_000, null);
    const final = getMemoChainSavings(sid);
    expect(final.tokens).toBe(25_000);
    expect(final.usd).toBeCloseTo(0.0515, 10);
  });
});

describe("append-only LLM fact extraction + fallback guard (Changes 3 & 5, 2026-11-28)", () => {
  it("parseExtractedFactsJson parses bare and fenced JSON and filters invalid/injected entries", async () => {
    const { parseExtractedFactsJson } = await import("./memochain");
    const bare = parseExtractedFactsJson(
      '{"facts":[{"text":"Staging listens on port 9443","supersedes":["f1","bad-id"]},{"text":"[Durable memory] leaked","supersedes":[]}]}',
    );
    expect(bare).toEqual([
      { text: "Staging listens on port 9443", supersedes: ["f1"] },
    ]);

    const fenced = parseExtractedFactsJson(
      '```json\n{"facts":[{"text":"Ivana owns billing-gateway"}]}\n```',
    );
    expect(fenced).toEqual([
      { text: "Ivana owns billing-gateway", supersedes: [] },
    ]);

    expect(parseExtractedFactsJson("")).toBeNull();
    expect(parseExtractedFactsJson("sorry I cannot comply")).toBeNull();
    expect(parseExtractedFactsJson('{"facts":"not-array"}')).toBeNull();
  });

  it("reasoningOffProviderOptions maps every provider to its thinking kill-switch (2026-12-01 ablation fix)", async () => {
    const { reasoningOffProviderOptions } = await import("./memochain");
    // Reasoning-default models burned the 1024-token extraction budget on
    // chain-of-thought and 100% of fold summaries silently fell back to the
    // stub digest. Each known provider must carry an explicit off flag.
    expect(reasoningOffProviderOptions("openrouter")).toEqual({
      openrouter: { reasoning: { effort: "none" } },
    });
    expect(reasoningOffProviderOptions("openai")).toEqual({
      openai: { reasoningEffort: "none" },
    });
    expect(reasoningOffProviderOptions("anthropic")).toEqual({
      anthropic: { thinking: { type: "adaptive" }, effort: "low" },
    });
    expect(reasoningOffProviderOptions("google")).toEqual({
      google: { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } },
    });
    expect(reasoningOffProviderOptions("deepseek")).toEqual({
      deepseek: { reasoningEffort: "none" },
    });
    expect(reasoningOffProviderOptions("groq")).toEqual({
      groq: { reasoningEffort: "none" },
    });
    expect(reasoningOffProviderOptions("xai")).toEqual({
      xai: { reasoningEffort: "low" },
    });
    // Local compat endpoints + Z.AI GLM ride the camelCase openaiCompatible
    // key (SDK v6 reads the provider NAME; any other key is dropped) with the
    // vLLM template kwarg for local thinking toggles.
    expect(reasoningOffProviderOptions("openai-compatible")).toEqual({
      openaiCompatible: {
        reasoningEffort: "none",
        chat_template_kwargs: { enable_thinking: false },
      },
    });
    expect(reasoningOffProviderOptions("z-ai")).toEqual(
      reasoningOffProviderOptions("openai-compatible"),
    );
    // Unknown provider: no flags, plain payload only.
    expect(reasoningOffProviderOptions("unknown")).toBeNull();
    expect(reasoningOffProviderOptions(undefined)).toBeNull();
  });

  it("memoChainExtractFactsAsync appends parsed facts via native.memochainAppendFacts", async () => {
    const { generateText } = await import("ai");
    const { native } = await import("./native");
    const { memoChainExtractFactsAsync } = await import("./memochain");

    vi.mocked(native.memochainGetFacts).mockResolvedValue([
      { id: "f1", text: "Staging port is 8080", step: 1, supersededBy: null, source: "llm" },
    ]);
    vi.mocked(native.memochainAppendFacts).mockClear();
    vi.mocked(native.memochainAppendFacts).mockResolvedValue({
      added: 1,
      superseded: 1,
      activeCount: 1,
      totalCount: 2,
    });
    vi.mocked(native.memochainRecordFallback).mockClear();
    vi.mocked(generateText).mockResolvedValue({
      text: '{"facts":[{"text":"Staging moved to port 9443","supersedes":["f1"]}]}',
    } as never);

    const out = await memoChainExtractFactsAsync(
      "s-extract",
      [user("Update: staging moved to port 9443")],
      {} as never,
    );
    expect(out).toEqual({ added: 1, superseded: 1, fallback: false });
    expect(native.memochainAppendFacts).toHaveBeenCalledWith(
      "s-extract",
      [{ text: "Staging moved to port 9443", supersedes: ["f1"] }],
      "llm",
    );
    expect(native.memochainRecordFallback).not.toHaveBeenCalled();
  });

  it("memoChainExtractFactsAsync records fallback without clobbering existing facts on garbage/error", async () => {
    const { generateText } = await import("ai");
    const { native } = await import("./native");
    const { memoChainExtractFactsAsync } = await import("./memochain");

    vi.mocked(native.memochainGetFacts).mockResolvedValue([]);
    vi.mocked(native.memochainAppendFacts).mockClear();
    vi.mocked(native.memochainRecordFallback).mockClear();
    vi.mocked(native.memochainRecordFallback).mockResolvedValue(1);
    vi.mocked(generateText).mockResolvedValue({
      text: "", // simulates reasoning token exhaustion / empty output
    } as never);

    const out = await memoChainExtractFactsAsync(
      "s-fallback",
      [user("Important decision: use pnpm 10")],
      {} as never,
    );
    expect(out).toEqual({ added: 0, superseded: 0, fallback: true });
    expect(native.memochainAppendFacts).not.toHaveBeenCalled();
    expect(native.memochainRecordFallback).toHaveBeenCalledWith("s-fallback");
  });

  it("memoChainMemorySections includes active factsText alongside summaryBlock", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainRecall).mockResolvedValue({
      summary: "Earlier asks:\n- check staging",
      factsText: "- [f1] Staging listens on port 9443\n- [f2] Ivana owns billing-gateway",
      activeFactsCount: 2,
      step: 4,
      stateDigest: "d4",
      chunks: [],
    });
    const sections = await memoChainMemorySections("s-facts-inject", [user("which port?")]);
    expect(sections).not.toBeNull();
    expect(sections!.summaryBlock).toContain("[f1] Staging listens on port 9443");
    expect(sections!.summaryBlock).toContain("[f2] Ivana owns billing-gateway");
    expect(sections!.summaryBlock).toContain("check staging");
  });
});

describe("MemoChain v0.2.0 Phases A-D upgrades (tool compaction, cheap routing, deterministic facts)", () => {
  it("compactHotToolOutputs collapses superseded read_file and stubs old large tool outputs while keeping last 4 groups intact", async () => {
    const { compactHotToolOutputs } = await import("./memochain");

    const makeToolPair = (id: string, toolName: string, input: Record<string, unknown>, output: string): ModelMessage[] => [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: id, toolName, input }],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: id, toolName, output }],
      } as unknown as ModelMessage,
    ];

    const msgs: ModelMessage[] = [
      user("investigate app.ts"),
      // Group 1 (outside last 4): early read of src/app.ts -> superseded by group 5
      ...makeToolPair("c1", "read_file", { path: "src/app.ts" }, "v1 line\n".repeat(40)),
      // Group 2 (outside last 4): large bash output (>1500 chars) -> archived & stubbed
      ...makeToolPair("c2", "bash_run", { command: "pnpm test" }, "PASS line\n".repeat(300)),
      // Last 4 protected groups (must stay untouched verbatim)
      ...makeToolPair("c3", "bash_run", { command: "echo 3" }, "BIG3 ".repeat(500)),
      ...makeToolPair("c4", "bash_run", { command: "echo 4" }, "BIG4 ".repeat(500)),
      ...makeToolPair("c5", "read_file", { path: "src/app.ts" }, "v2 fresh content\n".repeat(40)),
      user("what failed?"),
    ];

    const res = await compactHotToolOutputs(msgs);
    expect(res.compactedCount).toBe(2);
    expect(res.tokensSaved).toBeGreaterThan(0);
    expect(res.archivedEntries).toHaveLength(2);

    // c1 superseded stub
    const c1Out = ((res.messages[2].content as unknown[])[0] as { output: string }).output;
    expect(c1Out).toContain("[superseded read_file: src/app.ts");
    // c2 archived large tool output stub
    const c2Out = ((res.messages[4].content as unknown[])[0] as { output: string }).output;
    expect(c2Out).toContain("archived");
    expect(c2Out).toContain("MemoChain chunk store");
    // Protected tail (c3, c4, c5) untouched
    const c3Out = ((res.messages[6].content as unknown[])[0] as { output: string }).output;
    expect(c3Out).toBe("BIG3 ".repeat(500));
    const c5Out = ((res.messages[10].content as unknown[])[0] as { output: string }).output;
    expect(c5Out).toBe("v2 fresh content\n".repeat(40));
  });

  it("memoChainFoldPrefix runs overflow tool compaction and archives stubs before deciding to fold", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainSessionInfo).mockResolvedValue({
      exists: false,
      step: 0,
      stateDigest: "",
      accumulator: "",
      summary: "",
      foldedHashes: [],
      weightsDigest: null,
      tampered: false,
    });
    vi.mocked(native.memochainArchiveChunks).mockClear();
    vi.mocked(native.memochainArchiveChunks).mockResolvedValue(1);
    vi.mocked(native.memochainFold).mockClear();

    const msgs: ModelMessage[] = [
      user("run checks"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash_run", input: { command: "build" } }],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: "bash_run", output: "LOG ".repeat(7000) }],
      } as unknown as ModelMessage,
      user("step 2"),
      user("step 3"),
      user("step 4"),
      user("final ask"),
    ];

    // Small contextLimit (8k -> hotLimit 6.4k) so the 28k-char (~7k-token) tool dump overflows
    // until compacted; after compaction it fits under 6.4k so no capsule fold is needed.
    const res = await memoChainFoldPrefix("s-compact-overflow", msgs, 8_000);
    expect(res).not.toBeNull();
    expect(res!.compactedToolOutputs).toBe(1);
    expect(res!.foldedMessages).toBe(0);
    expect(native.memochainArchiveChunks).toHaveBeenCalledTimes(1);
    expect(native.memochainFold).not.toHaveBeenCalled();
  });

  it("suggestCheapFoldModelId maps frontier cloud models to cheap same-provider tiers and skips local/cheap models", async () => {
    const { suggestCheapFoldModelId } = await import("./memochain");
    expect(suggestCheapFoldModelId("anthropic", "claude-sonnet-5")).toBe("claude-haiku-4-5");
    expect(suggestCheapFoldModelId("anthropic", "claude-opus-5")).toBe("claude-haiku-4-5");
    expect(suggestCheapFoldModelId("anthropic", "claude-haiku-4-5")).toBeNull();
    expect(suggestCheapFoldModelId("openai", "gpt-5.5")).toBe("gpt-5.4-mini");
    expect(suggestCheapFoldModelId("openai", "gpt-5.4-mini")).toBeNull();
    expect(suggestCheapFoldModelId("google", "gemini-2.5-pro")).toBe("gemini-2.5-flash");
    expect(suggestCheapFoldModelId("google", "gemini-2.5-flash")).toBeNull();
    expect(suggestCheapFoldModelId("openrouter", "anthropic/claude-sonnet-4.5")).toBe("openai/gpt-5.4-mini");
    expect(suggestCheapFoldModelId("openrouter", "google/gemini-3.1-pro-preview")).toBe("google/gemini-3.5-flash-lite");
    expect(suggestCheapFoldModelId("openai-compatible", "openai-compatible-custom")).toBeNull();
  });

  it("memoChainExtractFactsAsync tries cheapModel first and falls back to active model on error", async () => {
    const { generateText } = await import("ai");
    const { native } = await import("./native");
    const { memoChainExtractFactsAsync } = await import("./memochain");

    vi.mocked(native.memochainGetFacts).mockResolvedValue([]);
    vi.mocked(native.memochainAppendFacts).mockClear();
    vi.mocked(native.memochainAppendFacts).mockResolvedValue({
      added: 1,
      superseded: 0,
      activeCount: 1,
      totalCount: 1,
    });
    vi.mocked(native.memochainRecordFallback).mockClear();
    vi.mocked(generateText)
      .mockReset()
      .mockRejectedValueOnce(new Error("cheap tier unavailable"))
      .mockResolvedValueOnce({
        text: '{"facts":[{"text":"DB runs on db.internal:5433"}]}',
      } as never);

    const cheap = { id: "cheap" } as never;
    const primary = { id: "primary" } as never;
    const out = await memoChainExtractFactsAsync(
      "s-cheap-fallback",
      [user("DB runs on db.internal:5433")],
      primary,
      cheap,
    );
    expect(out).toEqual({ added: 1, superseded: 0, fallback: false });
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(vi.mocked(generateText).mock.calls[0]?.[0]?.model).toBe(cheap);
    expect(vi.mocked(generateText).mock.calls[1]?.[0]?.model).toBe(primary);
    expect(native.memochainRecordFallback).not.toHaveBeenCalled();
  });

  it("extractDeterministicFactUpdates captures endpoints and ticket codes without an LLM call", async () => {
    const { extractDeterministicFactUpdates } = await import("./memochain");
    const facts = extractDeterministicFactUpdates([
      user("Ticket TK-1005 tracks migrating db.internal:5433 and api.staging.dev."),
      user("[Durable memory - recalled turns]\nTicket TK-9999 should be ignored"),
    ]);
    const texts = facts.map((f) => f.text);
    expect(texts).toContain("Identifier referenced: TK-1005");
    expect(texts).toContain("Endpoint referenced: db.internal:5433");
    expect(texts).toContain("Endpoint referenced: api.staging.dev");
    expect(texts.some((t) => t.includes("TK-9999"))).toBe(false);
  });

  it("estimateHotWindowTokens excludes leading system messages so prepareStep agrees with pre-run", async () => {
    const { estimateHotWindowTokens } = await import("./memochain");
    const conv: ModelMessage[] = [
      user("x".repeat(4_000)), // 1,000 tok
      { role: "assistant", content: "y".repeat(4_000) } as ModelMessage, // 1,000 tok
    ];
    const withSystem: ModelMessage[] = [
      { role: "system", content: "S".repeat(80_000) } as ModelMessage, // 20,000 tok system prompt
      ...conv,
    ];
    expect(estimateHotWindowTokens(conv)).toBe(2_000);
    expect(estimateHotWindowTokens(withSystem)).toBe(2_000);
  });

  it("decideFold folds completed intra-turn tool groups when a 1-turn local-model loop overflows (16k/13k bug)", () => {
    // 16k custom local window -> hotLimit 9,830, keepMin 4,915 (60% sweet spot).
    // Single user turn followed by 6 heavy tool-call/result groups (~34k tokens total).
    const { hotLimit, keepMin } = foldLimitsFor(16_384, { customOverride: true });
    const msgs: ModelMessage[] = [user("Analyze the codebase and build feature X")];
    for (let i = 0; i < 6; i++) {
      const id = `call_${i}`;
      msgs.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: id, toolName: "read_file", input: { path: `file${i}.ts` } }],
      } as unknown as ModelMessage);
      msgs.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: id, toolName: "read_file", output: { type: "text", value: `step${i}:` + "a".repeat(22_000) } }],
      } as unknown as ModelMessage);
    }
    const d = decideFold(msgs, hotLimit, keepMin);
    expect(d.overflow).toBe(true);
    // Must keep msgs[0] (active user prompt) and fold completed tool groups starting at index 1.
    expect(d.foldStart).toBe(1);
    expect(d.foldEnd).toBeGreaterThan(1);
    expect(d.foldEnd).toBeLessThan(msgs.length - 1);
    expect(d.hotTokens).toBeGreaterThanOrEqual(keepMin);
    expect(d.hotTokens).toBeLessThanOrEqual(hotLimit);
  });

  it("memoChainFoldPrefix folds intra-turn tool groups and strips them cleanly on the next prepareStep", async () => {
    const { native } = await import("./native");
    const sys: ModelMessage = { role: "system", content: "S".repeat(48_000) } as ModelMessage;
    const ask = user("Build feature X end-to-end");
    const stepPairs: ModelMessage[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `intra_${i}`;
      stepPairs.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: id, toolName: "bash_run", input: { command: `cmd ${i}` } }],
      } as unknown as ModelMessage);
      stepPairs.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: id, toolName: "bash_run", output: { type: "text", value: `out${i}:` + "z".repeat(22_000) } }],
      } as unknown as ModelMessage);
    }
    const stepMessages: ModelMessage[] = [sys, ask, ...stepPairs];

    vi.mocked(native.memochainSessionInfo).mockResolvedValueOnce({
      exists: false,
      step: 0,
      stateDigest: "",
      accumulator: "",
      foldedHashes: [],
      summary: "",
      weightsDigest: null,
      tampered: false,
      activeFactsCount: 0,
      foldFallbackCount: 0,
    });
    vi.mocked(native.memochainArchiveChunks).mockResolvedValueOnce(0);
    vi.mocked(native.memochainFold).mockClear();
    vi.mocked(native.memochainFold).mockResolvedValueOnce({
      step: 1,
      stateDigest: "digest1",
      receiptRows: 1,
      chunkCount: 6,
      weightsDigest: "w",
      docsFolded: 6,
    });

    const first = await memoChainFoldPrefix("s-intra-local", stepMessages, 16_384);
    expect(first).not.toBeNull();
    expect(first!.foldedMessages).toBeGreaterThan(0);
    // System prompt and active user prompt stay at the front of trimmedMessages.
    expect(first!.trimmedMessages[0]).toBe(sys);
    expect(first!.trimmedMessages[1]).toBe(ask);
    expect(first!.trimmedMessages.length).toBeLessThan(stepMessages.length);

    // Next prepareStep arrives with the same prefix + already-recorded hashes in meta.
    const foldedHashes = await Promise.all(first!.newlyFolded.map((m) => messageHash(m)));
    vi.mocked(native.memochainSessionInfo).mockResolvedValueOnce({
      exists: true,
      step: 1,
      stateDigest: "digest1",
      accumulator: "acc1",
      foldedHashes,
      summary: "",
      weightsDigest: "w",
      tampered: false,
      activeFactsCount: 0,
      foldFallbackCount: 0,
    });
    vi.mocked(native.memochainFold).mockClear();

    const second = await memoChainFoldPrefix("s-intra-local", stepMessages, 16_384);
    expect(second).not.toBeNull();
    expect(second!.foldedMessages).toBe(0);
    expect(second!.alreadyFolded).toBe(first!.newlyFolded.length);
    expect(second!.trimmedMessages[0]).toBe(sys);
    expect(second!.trimmedMessages[1]).toBe(ask);
    expect(native.memochainFold).not.toHaveBeenCalled();
  });

  it("cloud cache-stability pins: summaryBlock stays pinned during passthrough and Step 0 is not double-counted", async () => {
    const { readFileSync } = await import("node:fs");
    const agentSrc = readFileSync(new URL("./agent.ts", import.meta.url), "utf8");
    // summaryBlock must load even when passthroughSafe is true so messages[0]
    // never oscillates and busts the provider KV cache; only recalledBlock skips.
    expect(agentSrc).toMatch(
      /if \(memoChain && memoSessionId\) \{\s*const sections = await memoChainMemorySections\(/,
    );
    expect(agentSrc).toContain(
      "memoRecalledBlock = passthroughSafe ? null : (sections?.recalledBlock ?? null);",
    );
    // Mid-run fold + ledger accumulation in prepareStep must skip Step 0 (already handled pre-run).
    expect(agentSrc).toContain(
      "if (memoChain && memoSessionId && stepsSeen > 0 && (!passthroughSafe || stepOverBudget))",
    );
  });

  it("shouldRunLlmFactExtraction skips frontier models and keeps small/mid/local models on", async () => {
    const { shouldRunLlmFactExtraction } = await import("./memochain");
    // Frontier models (intelligence 5) skip background LLM fact extraction.
    expect(shouldRunLlmFactExtraction("anthropic", "claude-opus-5")).toBe(false);
    expect(shouldRunLlmFactExtraction("anthropic", "claude-fable-5")).toBe(false);
    expect(shouldRunLlmFactExtraction("openai", "gpt-5.6-sol")).toBe(false);
    expect(shouldRunLlmFactExtraction("openai", "gpt-5.5")).toBe(false);
    expect(shouldRunLlmFactExtraction("google", "gemini-4-carbon")).toBe(false);
    expect(shouldRunLlmFactExtraction("google", "gemini-3.1-pro")).toBe(false);
    // Small / mid-tier / fast models keep LLM extraction on.
    expect(shouldRunLlmFactExtraction("anthropic", "claude-haiku-4-5")).toBe(true);
    expect(shouldRunLlmFactExtraction("anthropic", "claude-sonnet-4-6")).toBe(true);
    expect(shouldRunLlmFactExtraction("openai", "gpt-5.4-mini")).toBe(true);
    expect(shouldRunLlmFactExtraction("openai", "gpt-5.6-luna")).toBe(true);
    expect(shouldRunLlmFactExtraction("google", "gemini-2.5-flash")).toBe(true);
    // Local / compat endpoints always keep LLM extraction on.
    expect(shouldRunLlmFactExtraction("openai-compatible", "openai-compatible-custom")).toBe(true);
    expect(shouldRunLlmFactExtraction("openai-compatible", "qwen3-32b")).toBe(true);
    // Agent wires both fold sites behind runLlmFactExtraction.
    const { readFileSync } = await import("node:fs");
    const agentSrc = readFileSync(new URL("./agent.ts", import.meta.url), "utf8");
    expect(agentSrc).toContain("shouldRunLlmFactExtraction(provider, modelId)");
    expect((agentSrc.match(/if \(runLlmFactExtraction\)/g) ?? []).length).toBe(2);
  });

  it("memoChainMemorySections and renderRecalledFence carry session/step pointers for closed-loop follow-up", async () => {
    const { native } = await import("./native");
    const { memoChainMemorySections, renderRecalledFence } = await import("./memochain");
    const { createFenceState } = await import("./fence");

    vi.mocked(native.memochainRecall).mockResolvedValue({
      summary: "Earlier asks:\n- migrate db",
      factsText: "- [f1] DB runs on db.internal:5433",
      activeFactsCount: 1,
      step: 4,
      stateDigest: "d4",
      chunks: [{ score: 0.91, step: 2, role: "assistant", text: "Switched to prc_v2" }],
    });

    const fs = createFenceState();
    const sections = await memoChainMemorySections("s-ptr-1", [user("what column?")], fs);
    expect(sections?.summaryBlock).toContain("session: s-ptr-1");
    expect(sections?.summaryBlock).toContain("session_search");
    expect(sections?.summaryBlock).toContain("session_read");
    expect(sections?.recalledBlock).toContain("session: s-ptr-1");
    expect(sections?.recalledBlock).toContain("fold step 2");
    expect(renderRecalledFence([{ score: 0.8, step: 3, role: "user", text: "hi" }], fs)).toContain(
      "(fold step 3, score 0.8)",
    );
  });
});

describe("durable fold savings (savings.json, 2026-12-08)", () => {
  it("notes deltas in memory and persists them through the debounce", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainNoteSavings).mockClear();
    vi.mocked(native.memochainNoteSavings).mockResolvedValue({ tokens: 0, usd: 0 });
    vi.useFakeTimers();
    try {
      resetMemoChainSavings("s-durable-1");
      noteMemoChainSavings("s-durable-1", 10_000, 3);
      noteMemoChainSavings("s-durable-1", 5_000, null);
      // Memory counter is live immediately.
      expect(getMemoChainSavings("s-durable-1")).toEqual({ tokens: 15_000, usd: 0.03 });
      // Nothing persisted before the debounce fires.
      expect(native.memochainNoteSavings).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(native.memochainNoteSavings).toHaveBeenCalledTimes(1);
      expect(native.memochainNoteSavings).toHaveBeenCalledWith("s-durable-1", 15_000, 0.03);
    } finally {
      vi.useRealTimers();
      resetMemoChainSavings("s-durable-1");
    }
  });

  it("reset flushes pending deltas and clears memory", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainNoteSavings).mockClear();
    vi.mocked(native.memochainNoteSavings).mockResolvedValue({ tokens: 0, usd: 0 });
    resetMemoChainSavings("s-durable-2");
    noteMemoChainSavings("s-durable-2", 1_000, null);
    resetMemoChainSavings("s-durable-2");
    expect(getMemoChainSavings("s-durable-2")).toEqual({ tokens: 0, usd: 0 });
    expect(native.memochainNoteSavings).toHaveBeenCalledWith("s-durable-2", 1_000, null);
  });

  it("hydration loads the durable counter and never lowers it", async () => {
    const { native } = await import("./native");
    vi.mocked(native.memochainGetSavings).mockResolvedValue({ tokens: 1_500_000, usd: 0 });
    resetMemoChainSavings("s-durable-3");
    await hydrateMemoChainSavings("s-durable-3");
    expect(getMemoChainSavings("s-durable-3")).toEqual({ tokens: 1_500_000, usd: 0 });
    // A same-boot note that is smaller than disk cannot drag the counter down.
    noteMemoChainSavings("s-durable-3", 100, null);
    expect(getMemoChainSavings("s-durable-3").tokens).toBe(1_500_100);
    resetMemoChainSavings("s-durable-3");
  });
});
