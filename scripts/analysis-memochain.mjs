/**
 * MemoChain efficiency analysis - traces the durable traces on this machine:
 *
 * 1. usage-ledger.jsonl (cloud, priced runs) - the per-request `fold` block
 *    (savedTokens / trimmedInputTokens / untrimmedInputTokens / recalled).
 *    NOTE: LOCAL runs are excluded from the ledger by design (unpriced), so
 *    local-model MemoChain efficiency comes from the capsule + store data.
 * 2. memochain/<session>/ - capsule.bin (fixed ~22 KB), meta.json (step,
 *    folded_hashes, fold_fallback_count), receipts.jsonl (one doc per turn),
 *    chunks.bin (MCC: count header + per-chunk step/hash/role/text/vec).
 * 3. ~/.kai/sessions/<session>.jsonl(.1) journals - "compact" events carry
 *    droppedCount (messages folded away) and the model's contextLimit.
 * 4. Roaming/app.kai.terminal/kai-sessions-*.json - the FULL persisted
 *    transcripts (the fold is model-bound only), used to estimate how many
 *    tokens a no-MemoChain request would have resent every step.
 *
 * Usage: node scripts/analysis-memochain.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = os.homedir();
const kai = path.join(home, ".kai");
const ledgerPath = path.join(kai, "usage-ledger.jsonl");
const memoDir = path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "app.kai.terminal", "memochain");
const journalDir = path.join(kai, "sessions");
const storeDir = path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "app.kai.terminal");

const fmtK = (n) => Math.round(n).toLocaleString("en-US");
const fmtM = (n) => (n / 1e6).toFixed(2) + "M";
const readJsonl = (p) => {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
};
/** ~4 chars/token estimate (rough, English+JSON mix). */
const estTokens = (s) => s.length / 4;

// Custom local window(s) from Settings -> Models -> Context (tokens): those
// sessions fold at 60% instead of 85% (ablation-tuned foldLimitsFor rules).
let customContextSizes = new Set();
try {
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "app.kai.terminal", "Kai-settings.json"), "utf8"));
  const c = settings.openaiCompatibleContextSize;
  if (typeof c === "number" && c > 0) customContextSizes.add(c);
  for (const v of Object.values(settings.lanContextSizes ?? {})) if (typeof v === "number") customContextSizes.add(v);
} catch { /* defaults */ }
const isCustomContext = (ctx) => customContextSizes.has(ctx);

// ── 1. Ledger (cloud runs) ────────────────────────────────────────────────
console.log("=".repeat(78));
console.log("1. USAGE LEDGER (cloud, priced runs - LOCAL RUNS EXCLUDED BY DESIGN)");
console.log("=".repeat(78));
const rows = [...readJsonl(ledgerPath), ...readJsonl(ledgerPath + ".1")]
  .filter((r) => r.kind === "usage")
  .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
console.log(`rows: ${rows.length}`);
if (rows.length > 0) {
  console.log(`span: ${new Date(rows[0].ts).toISOString().slice(0, 10)} .. ${new Date(rows[rows.length - 1].ts).toISOString().slice(0, 10)}`);
  let saved = 0, trimmed = 0, untrimmed = 0, recalled = 0, savedUsd = 0;
  let savedRows = 0, passthroughRows = 0, totalIn = 0, totalCost = 0;
  const byModel = new Map();
  for (const r of rows) {
    totalIn += r.usage?.inputTokens ?? 0;
    totalCost += r.costUsd ?? 0;
    const f = r.fold ?? {};
    const st = f.savedTokens ?? 0;
    if (st > 0) {
      savedRows++;
      saved += st; savedUsd += f.savedUsd ?? 0;
    } else if ((f.untrimmedInputTokens ?? 0) > 0) {
      passthroughRows++;
    }
    trimmed += f.trimmedInputTokens ?? 0;
    untrimmed += f.untrimmedInputTokens ?? 0;
    recalled += f.recalledTokens ?? 0;
    const m = r.modelId ?? "?";
    const e = byModel.get(m) ?? { req: 0, in: 0, saved: 0, savedRows: 0 };
    e.req++; e.in += r.usage?.inputTokens ?? 0; e.saved += st; if (st > 0) e.savedRows++;
    byModel.set(m, e);
  }
  console.log(`sent input tokens: ${fmtM(totalIn)}   est. cost: $${totalCost.toFixed(2)}`);
  // Cloud savings ride the CACHE (cached prefix at cacheRead price), not the
  // fold - compute what the cached tokens would have cost at full input price.
  let cacheSavedUsd = 0;
  for (const r of rows) {
    const cached = r.usage?.cachedInputTokens ?? 0;
    const pin = r.price?.input ?? null, pc = r.price?.cacheRead ?? null;
    if (cached > 0 && pin != null && pc != null && pc < pin) cacheSavedUsd += (cached * (pin - pc)) / 1_000_000;
  }
  const totalCached = rows.reduce((a, r) => a + (r.usage?.cachedInputTokens ?? 0), 0);
  console.log(`cache-hit input: ${fmtM(totalCached)} tokens served at cache price - saved ~$${cacheSavedUsd.toFixed(2)} vs uncached prefill`);
  console.log(`MemoChain-active requests: ${savedRows + passthroughRows}  (saved >0: ${savedRows}, passthrough/no-net: ${passthroughRows})`);
  if (untrimmed > 0) {
    console.log(`would-have-sent (untrimmed): ${fmtM(untrimmed)}`);
    console.log(`actually sent (trimmed):     ${fmtM(trimmed)}`);
    console.log(`SAVED: ${fmtM(saved)} tokens ($${savedUsd.toFixed(2)}) = ${((1 - trimmed / untrimmed) * 100).toFixed(1)}% reduction`);
    console.log(`recalled back: ${fmtK(recalled)}`);
    console.log("\nper model (top 10 by saved):");
    for (const [m, e] of [...byModel.entries()].sort((a, b) => b.saved - a.saved).slice(0, 10)) {
      console.log(`  ${m} | reqs ${e.req} | saved ${fmtK(e.saved)} tok (${e.savedRows} reqs)`);
    }
  } else {
    console.log("=> no fold data on ANY ledger row: MemoChain was not active on any priced run in this window.");
  }
}

// ── 2. Capsules (works for local models too) ──────────────────────────────
console.log("");
console.log("=".repeat(78));
console.log("2. MEMOCHAIN CAPSULES (local + cloud sessions, durable on disk)");
console.log("=".repeat(78));
let sessionDirs = [];
try { sessionDirs = fs.readdirSync(memoDir).filter((d) => !d.startsWith(".")); } catch { /* none */ }

const capsules = [];
for (const s of sessionDirs) {
  const dir = path.join(memoDir, s);
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")); } catch { /* skip */ }
  if (!meta) continue;
  const foldedDocs = Array.isArray(meta.folded_hashes) ? meta.folded_hashes.length : 0;
  const fallbacks = meta.fold_fallback_count ?? 0;

  // Chunk store: MCC1/MCC2 = magic(4) count(u32LE) then entries.
  let chunks = 0;
  try {
    const raw = fs.readFileSync(path.join(dir, "chunks.bin"));
    const magic = raw.subarray(0, 4).toString("latin1");
    if (magic === "MCC1" || magic === "MCC2") chunks = raw.readUInt32LE(4);
  } catch { /* no chunks */ }
  let chunkStoreMB = 0;
  try { chunkStoreMB = fs.statSync(path.join(dir, "chunks.bin")).size / 1048576; } catch { /* n/a */ }
  let receipts = 0;
  try { receipts = fs.readFileSync(path.join(dir, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).length; } catch { /* n/a */ }

  // Journal: cumulative folded messages + the model's context limit.
  let journalFolds = 0, droppedMessages = 0, contextLimit = null;
  for (const suffix of [".jsonl", ".jsonl.1"]) {
    for (const e of readJsonl(path.join(journalDir, s + suffix))) {
      if (e.kind !== "compact") continue;
      journalFolds++;
      droppedMessages += e.droppedCount ?? 0;
      if (e.contextLimit) contextLimit = e.contextLimit;
    }
  }

  // Full persisted transcript (what a no-MemoChain request would resend).
  let historyMsgs = 0, historyTokEst = 0;
  try {
    for (const f of fs.readdirSync(storeDir)) {
      if (!/^kai-sessions.*\.json$/.test(f) || f.includes("repair-backup")) continue;
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(storeDir, f), "utf8")); } catch { continue; }
      const msgs = data?.[`messages:${s}`];
      if (!Array.isArray(msgs)) continue;
      historyMsgs = msgs.length;
      historyTokEst = msgs.reduce((a, m) => a + estTokens(JSON.stringify(m)), 0);
      break;
    }
  } catch { /* n/a */ }

  // Durable fold-savings counter (savings.json, 2026-12-08+).
  let durableSavedTokens = null, durableSavedUsd = null;
  try {
    const sv = JSON.parse(fs.readFileSync(path.join(dir, "savings.json"), "utf8"));
    if (typeof sv?.tokens === "number") durableSavedTokens = sv.tokens;
    if (typeof sv?.usd === "number") durableSavedUsd = sv.usd;
  } catch { /* pre-2026-12-08 capsule */ }

  capsules.push({
    session: s,
    steps: meta.step ?? 0,
    foldedDocs,
    fallbacks,
    chunks,
    chunkStoreMB,
    receipts,
    updated: meta.updated_at ? new Date(meta.updated_at).toISOString().slice(0, 16) : null,
    journalFolds,
    droppedMessages,
    contextLimit,
    historyMsgs,
    historyTokEst,
    durableSavedTokens,
    durableSavedUsd,
  });
}

console.log(`capsules found: ${capsules.length}`);
if (capsules.length > 0) {
  console.log("\nsession | updated | steps | folded docs | fallbacks | chunks | store MB | msgs folded | ctx limit | history msgs | ~history tok | saved (durable)");
  for (const c of capsules.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""))) {
    console.log(`${c.session} | ${c.updated ?? "?"} | ${c.steps} | ${c.foldedDocs} | ${c.fallbacks} | ${c.chunks} | ${c.chunkStoreMB.toFixed(1)} | ${c.droppedMessages} | ${c.contextLimit ?? "?"} | ${c.historyMsgs} | ${fmtK(c.historyTokEst)} | ${c.durableSavedTokens != null ? `${fmtK(c.durableSavedTokens)} tok ($${(c.durableSavedUsd ?? 0).toFixed(4)})` : "-"}`);
  }
  const totalDropped = capsules.reduce((a, c) => a + c.droppedMessages, 0);
  const totalSteps = capsules.reduce((a, c) => a + c.steps, 0);
  const totalFoldTok = capsules.reduce((a, c) => a + c.historyTokEst, 0);
  // Per-session fold budget mirrors foldLimitsFor(): cloud windows fold at
  // 85% of context (overflow guard, savings ride the cache), custom local
  // windows at 60% (real token cutting on self-hosted hardware). A session
  // whose history never exceeded the budget never folded - no savings claimed.
  const counterfactual = capsules.reduce((a, c) => a + c.steps * c.historyTokEst, 0);
  const actualSent = capsules.reduce((a, c) => {
    const hot = c.contextLimit ? Math.max(1_000, Math.floor(c.contextLimit * (isCustomContext(c.contextLimit) ? 0.6 : 0.85))) : 80_000;
    const perReq = Math.min(c.historyTokEst, hot);
    return a + c.steps * perReq;
  }, 0);
  console.log(`\nTOTAL: ${totalDropped} messages folded away; ${fmtK(totalSteps)} requests served across ${capsules.length} sessions`);
  console.log(`~${fmtM(totalFoldTok)} tokens of persisted history kept OUT of the request window by the fold`);
  console.log(`COUNTERFACTUAL (no MemoChain, full history resent every step, upper bound): ~${fmtM(counterfactual)} input tokens`);
  console.log(`ESTIMATED ACTUAL SENT (hot window <= context limit): ~${fmtM(actualSent)} input tokens`);
  if (counterfactual > 0) {
    console.log(`=> ~${((1 - actualSent / counterfactual) * 100).toFixed(0)}% fewer input tokens shipped across those sessions`);
  }
}

// ── 3. What is NOT traceable today (the gap) ─────────────────────────────
console.log("");
console.log("=".repeat(78));
console.log("3. GAPS (durable-efficiency blind spots)");
console.log("=".repeat(78));
console.log("- Local runs never reach the ledger (unpriced by design) => no savedTokens history for local MemoChain.");
console.log("- noteMemoChainSavings is IN-MEMORY ONLY: the context dropdown 'Saved' row resets on every restart.");
console.log("- History token numbers are ~4 chars/token estimates from the persisted store, not exact counts.");
