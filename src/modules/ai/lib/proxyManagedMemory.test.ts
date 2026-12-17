import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MEMOCHAIN-MANAGED MEMORY gate (embedded handler, per-session toggle 2026-12-01).
 *
 * When MemoChain is active for a session (global default `memoChainEnabled`
 * or per-session override `sessionPreferences.memoChain`), the EMBEDDED memory
 * handler owns context: it caps the prompt at a hot window + compact memory
 * and verifies state with a SHA-256 receipt chain (bundled student weights,
 * 22,606-byte capsule, in-process Rust module). KAI's local context machinery
 * must stand down in that mode — any local rewrite of the history
 * (summarization, compaction elision, /compact) diverges the model-visible
 * prompt from the state the capsule is verifying.
 *
 * These pins lock every gate that disables local context handling:
 *   1. agent.ts pre-run elision skips compactModelMessagesDetailed,
 *   2. agent.ts prepareStep mid-run re-elision skips it too,
 *   3. transport.ts maybeSummarize returns the messages untouched,
 *   4. chatStore.ts /compact refuses (both active-session and
 *      by-id paths) with an explanatory message,
 *   5. both context-ring footers (ContextIndicator, ProjectChatGrid) expose the
 *      per-session switch and explain when MemoChain owns context memory.
 */

const root = join(dirname(fileURLToPathSafe()), "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function fileURLToPathSafe(): string {
  // Tiny wrapper so this file stays importable without node:url ceremony.
  return new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
}

async function importConfig(defaultEnabled: boolean) {
  vi.resetModules();
  const cfg = await import("../config");
  cfg.setMemoChainDefault(defaultEnabled);
  return cfg;
}

describe("isMemoChainEnabled (global default + per-session override)", () => {
  it("inherits global default when override is undefined", async () => {
    const cfgOff = await importConfig(false);
    expect(cfgOff.getMemoChainDefault()).toBe(false);
    expect(cfgOff.isMemoChainEnabled(undefined)).toBe(false);
    expect(cfgOff.isMemoChainEnabled()).toBe(false);

    const cfgOn = await importConfig(true);
    expect(cfgOn.getMemoChainDefault()).toBe(true);
    expect(cfgOn.isMemoChainEnabled(undefined)).toBe(true);
    expect(cfgOn.isMemoChainEnabled()).toBe(true);
  });

  it("explicit per-session boolean override always wins over global default", async () => {
    const cfgOff = await importConfig(false);
    expect(cfgOff.isMemoChainEnabled(true)).toBe(true);
    expect(cfgOff.isMemoChainEnabled(false)).toBe(false);

    const cfgOn = await importConfig(true);
    expect(cfgOn.isMemoChainEnabled(false)).toBe(false);
    expect(cfgOn.isMemoChainEnabled(true)).toBe(true);
  });

  it("sessionPreferences resolves per-session override and falls back to global default", async () => {
    vi.resetModules();
    vi.mock("@tauri-apps/plugin-store", () => ({
      LazyStore: class {
        async get() { return undefined; }
        async set() { /* noop */ }
        async save() { /* noop */ }
      },
    }));
    const cfg = await import("../config");
    const prefs = await import("../store/sessionPreferences");

    cfg.setMemoChainDefault(false);
    expect(prefs.isMemoChainActiveForSession("s-1")).toBe(false);
    expect(prefs.isMemoChainActiveForSession(null)).toBe(false);

    prefs.setSessionPreferences("s-1", { memoChain: true });
    expect(prefs.isMemoChainActiveForSession("s-1")).toBe(true);
    expect(prefs.isMemoChainActiveForSession("s-2")).toBe(false);

    cfg.setMemoChainDefault(true);
    expect(prefs.isMemoChainActiveForSession("s-2")).toBe(true);

    prefs.setSessionPreferences("s-2", { memoChain: false });
    expect(prefs.isMemoChainActiveForSession("s-2")).toBe(false);

    // Clearing the override returns the session to inheriting the global default.
    prefs.setSessionPreferences("s-2", { memoChain: undefined });
    expect(prefs.isMemoChainActiveForSession("s-2")).toBe(true);
  });

  it("preferences.ts pushes memoChainEnabled on hydrate and on change", () => {
    const src = read("modules/settings/preferences.ts");
    expect(src).toContain("syncMemoChainDefault(prefs)");
    expect(src).toContain('key === "memoChainEnabled"');
  });

  it("the fold ceiling is tunable from Settings (store + preferences wiring)", () => {
    // 2026-12-17: default 125k, tunable via Settings -> Models -> MemoChain.
    const prefs = read("modules/settings/preferences.ts");
    expect(prefs).toContain("syncMemoChainCeiling(prefs)");
    expect(prefs).toContain('key === "memoChainHotCeiling"');
    const store = read("modules/settings/store.ts");
    expect(store).toContain('const KEY_MEMOCHAIN_HOT_CEILING = "memoChainHotCeiling"');
    expect(store).toContain("export async function setMemoChainHotCeiling");
    expect(store).toContain("memoChainHotCeiling: CONFIG_MEMOCHAIN_HOT_CEILING_DEFAULT");
    const section = read("settings/sections/ModelsSection.tsx");
    expect(section).toContain("Hot ceiling");
    expect(section).toContain("setMemoChainHotCeiling");
  });

  it("settings/store.ts migrates non-empty legacy memoChainModelIds to memoChainEnabled=true", () => {
    const src = read("modules/settings/store.ts");
    expect(src).toContain('const KEY_MEMOCHAIN_ENABLED = "memoChainEnabled"');
    expect(src).toContain('const LEGACY_KEY_MEMOCHAIN_MODELS = "memoChainModelIds"');
    expect(src).toContain("export async function setMemoChainEnabled");
  });
});

describe("memoChain sessions disable local context handling (source pins)", () => {
  beforeEach(() => { void root; });

  it("agent.ts gates both elision sites by session and folds via the handler", () => {
    const src = read("modules/ai/lib/agent.ts");
    expect(src).toContain("isMemoChainActiveForSession(memoSessionId)");
    // Pre-run elision folds through the handler instead.
    const preRun = src.split("MEMOCHAIN-MANAGED MEMORY (2026-12-01 per-session)")[1]?.split("// PLAN MODE")[0] ?? "";
    expect(preRun).toContain("memoChainFoldPrefix");
    expect(preRun).toContain("const memoChain = isMemoChainActiveForSession(memoSessionId)");
    // prepareStep re-elision carries the same gate + mid-run fold.
    const prepareStep = src.split("MEMOCHAIN-MANAGED MEMORY: same gate")[1]?.split("// USER-MESSAGE IMAGE HANDOFF")[0] ?? "";
    expect(prepareStep).toContain("memoChain");
    // The memory sections ride the system prompt (stable summary) + pre-last-user recall.
    expect(src).toContain("memoChainMemorySections");
    expect(src).toContain("injectRecalledBeforeLastUser");
  });

  it("transport.ts maybeSummarize stands down for memoChain sessions", () => {
    const src = read("modules/ai/lib/transport.ts");
    const maybe = src.split("async function maybeSummarize")[1]?.split("/**")[0] ?? "";
    expect(maybe).toContain("if (isMemoChainActiveForSession(sessionId)) return messages;");
  });

  it("chatStore.ts /compact refuses memoChain sessions (both paths)", () => {
    const src = read("modules/ai/store/chatStore.ts");
    const refusals = src.match(/durable memory \(MemoChain\)/g)?.length ?? 0;
    expect(refusals).toBeGreaterThanOrEqual(2);
    const active = src.split("compactActiveSession: () => {")[1]?.split("compactSessionById:")[0] ?? "";
    const byId = src.split("compactSessionById: (sessionId: string) => {")[1]?.split("\n  },")[0] ?? "";
    for (const block of [active, byId]) {
      expect(block).toContain("isMemoChainActiveForSession(");
    }
  });

  it("both context-ring footers expose a per-session MemoChain switch and explanation", () => {
    // The context ring moved from the AI window header to the status bar
    // (41e6cf2): AiMiniWindow's inline copy was extracted verbatim into
    // ContextIndicator.tsx, which AiStatusBarControls mounts beside the
    // model picker. The ProjectChatGrid copy is unchanged.
    for (const p of [
      "modules/ai/components/ContextIndicator.tsx",
      "modules/ai/components/ProjectChatGrid.tsx",
    ]) {
      const src = read(p);
      expect(src).toContain("Durable-memory session (MemoChain)");
      expect(src).toContain("isMemoChainActiveForSession");
      expect(src).toContain("Toggle MemoChain for this session");
      expect(src).toContain("setSessionPreferences(sessionId, { memoChain: checked })");
    }
  });

  it("Settings exposes a single global default switch and /memo toggles per session", () => {
    const section = read("settings/sections/ModelsSection.tsx");
    expect(section).toContain("Enable MemoChain by default");
    expect(section).toContain("setMemoChainEnabled");
    expect(section).not.toContain("MemoChainModelPicker");

    const slash = read("modules/ai/lib/slashCommands.ts");
    expect(slash).toContain('invocation: "/memo"');
    expect(slash).toContain('case "memo":');

    // Fold budgets still scale to the model's context limit.
    const memo = read("modules/ai/lib/memochain.ts");
    expect(memo).toContain("export function foldLimitsFor");
    const agent = read("modules/ai/lib/agent.ts");
    expect(agent).toMatch(/memoChainFoldPrefix\(\s*memoSessionId,\s*history,\s*contextLimit/);
    expect(agent).toMatch(/memoChainFoldPrefix\(\s*memoSessionId,\s*messages,\s*contextLimit/);
  });

  it("the proxy endpoint slot is fully removed", () => {
    // No provider, no model entry, no build path.
    const providers = read("modules/ai/config/providers.ts");
    expect(providers).not.toContain('"proxy"');
    const models = read("modules/ai/config/models.ts");
    expect(models).not.toContain("proxy-custom");
    const agent = read("modules/ai/lib/agent.ts");
    expect(agent).not.toContain('case "proxy"');
    const store = read("modules/settings/store.ts");
    expect(store).not.toContain("proxyBaseURL");
    expect(store).not.toContain("proxyModelId");
    expect(store).toContain("memoChainEnabled");
  });
});
