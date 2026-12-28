import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getModelPricing, MODELS } from "./models";
import { cacheHasNoDiscount, MODEL_PRICING } from "./models";

/**
 * Pricing coverage gate (added 2026-11-15 after a dropdown/pricing review).
 *
 * `estimateCost` returns null when it has no price, and the UI then drops the
 * "Session cost" row silently — a missing entry is invisible, so the table
 * rotted until 22 of 69 registry models could not be priced. This test makes
 * any NEW unpriced model a build failure and shrinks the allowlist below as
 * entries land.
 */

/** Placeholder entry for user-run OpenAI-compatible endpoints (LM Studio,
 *  Ollama, vLLM). The real model is whatever the user points at, so a price
 *  can never be known here. Permanently exempt. Same rule for the
 *  subscription-CLI models: a plan turn bills the subscription, not tokens. */
const UNPRICED_PLACEHOLDERS: readonly string[] = [
  "openai-compatible-custom",
  "claude-opus-cli",
  "claude-sonnet-cli",
  "claude-haiku-cli",
  "codex-cli-astra",
  "codex-cli-sol",
  "codex-cli-luna",
  // Antigravity CLI (agy) models have no API price - they bill the
  // subscription through the CLI, same as claude/codex above.
  "antigravity-cli-helium-xhigh",
  "antigravity-cli-helium-high",
  "antigravity-cli-helium-medium",
  "antigravity-cli-helium-low",
  "antigravity-cli-hydrogen-xhigh",
  "antigravity-cli-hydrogen-high",
  "antigravity-cli-hydrogen-medium",
  "antigravity-cli-hydrogen-low",
  // ACP subscription CLIs (T3 parity 2026-12-28): the login's plan bills
  // the turn, never tokens - same permanent exemption.
  "opencode-cli-auto",
  "copilot-cli-auto",
  "kiro-cli-auto",
  "pi-cli-auto",
  "muse-cli-auto",
];

/** Real models still missing a MODEL_PRICING entry. Every entry here is a
 *  known gap. This list must only ever get SHORTER — see the second test. */
const UNPRICED_TODO: readonly string[] = [
  // Direct Mistral API. Priced models are Large 4 / Medium 3.5 / Codestral,
  // but mistral.ai's pricing page is JS-rendered and the docs pricing route
  // moved — no scrapeable per-million numbers yet (2026-11-15).
  "mistral-large-latest",
  "mistral-medium-latest",
  "codestral-latest",
  // Cerebras dropped Llama 3.3 70B and Qwen 3 32B from its published dev
  // price sheet (now GPT OSS 120B + Qwen 3.8 27B). Registry refresh is the
  // real fix (G); pricing a possibly-retired id would invent data.
  "llama3.3-70b",
  "qwen-3-32b",
  // Groq: console.groq.com/pricing and the docs pricing page both 404
  // (2026-11-15); the price sheet moved behind the new console.
  "llama-3.3-70b-versatile",
  "deepseek-r1-distill-llama-70b",
  // Seed rows for models that ARE in the live OpenRouter catalog: at
  // runtime the catalog fetch registers their price in dynamicPricing, so
  // the static table deliberately omits them (one source of truth).
  "openai/gpt-oss-20b",
  "openai/gpt-5.5",
  "openai/gpt-5.4-mini",
  "google/gemini-3.1-pro-preview",
  "deepseek/deepseek-v4-pro",
  "meta-llama/llama-4-maverick",
  "moonshotai/kimi-k2.5",
];

const exempt = new Set<string>([...UNPRICED_PLACEHOLDERS, ...UNPRICED_TODO]);

describe("MODEL_PRICING coverage", () => {
  it("every registry model is either priced or explicitly exempted", () => {
    const unpriced = MODELS.filter(
      (m) => !exempt.has(m.id) && getModelPricing(m.id) === null,
    ).map((m) => m.id);
    expect(unpriced).toEqual([]);
  });

  it("the unpriced allowlist contains only ids that are still in the registry", () => {
    // A model removed from MODELS must be dropped from the allowlist too, so
    // the list cannot quietly accrete stale entries and hide real gaps.
    const live: Set<string> = new Set(MODELS.map((m) => m.id));
    const stale = UNPRICED_TODO.filter((id) => !live.has(id));
    expect(stale).toEqual([]);
  });

  it("prices are finite and non-negative with output >= input", () => {
    // output < input flags a transposed table row, the likeliest typo.
    const bad: string[] = [];
    for (const m of MODELS) {
      const p = getModelPricing(m.id);
      if (!p) continue;
      if (!Number.isFinite(p.input) || p.input < 0) bad.push(`${m.id} input`);
      if (!Number.isFinite(p.output) || p.output < 0) bad.push(`${m.id} output`);
      if (p.cacheRead !== undefined && (!Number.isFinite(p.cacheRead) || p.cacheRead < 0)) {
        bad.push(`${m.id} cacheRead`);
      }
      if (p.output < p.input) bad.push(`${m.id} output<input`);
    }
    expect(bad).toEqual([]);
  });
});

describe("cost display uses KAI pricing, not the bundled tokenlens catalog", () => {
  const src = readFileSync(
    new URL("../../../components/ai-elements/context.tsx", import.meta.url),
    "utf8",
  );

  it("context.tsx no longer imports tokenlens", () => {
    // tokenlens priced 12 of 69 models and returned an empty cost object for
    // the rest, which the old code formatted as a confident "$0.00".
    expect(src).not.toMatch(/from\s+"tokenlens"/);
    expect(src).not.toMatch(/\bgetUsage\s*\(/);
  });

  it("context.tsx resolves prices through the KAI registry", () => {
    expect(src).toContain("getModelPricing");
    expect(src).toContain("estimateCost");
  });
});

describe("cacheHasNoDiscount (fold-policy price ratio, 2026-12-10)", () => {
  it("flags OpenRouter GLM 5.3 - the live evidence case (0.069/0.07 = 99%)", () => {
    expect(cacheHasNoDiscount("z-ai/glm-5.3")).toBe(true);
    // The registry entry itself pins the ratio the policy keys on.
    const p = MODEL_PRICING["z-ai/glm-5.3"];
    expect(p.cacheRead! / p.input).toBeGreaterThanOrEqual(0.8);
  });

  it("does not flag cheap caches (the 85% overflow-guard population)", () => {
    expect(cacheHasNoDiscount("z-ai/glm-5.3-flash")).toBe(false); // 0.03/0.15 = 20%
    expect(cacheHasNoDiscount("deepseek-v4-flash")).toBe(false); // 0.003/0.15
    expect(cacheHasNoDiscount("claude-sonnet-5")).toBe(false); // 0.2/2 = 10%
    expect(cacheHasNoDiscount("gemini-4-neon")).toBe(false); // 0.3/3 = 10%
  });

  it("fails safe on unknown models and price entries without cacheRead", () => {
    // "no price reported" is NOT "no discount" - some providers cache
    // without publishing prices, so unknown must fall back to the 85% guard.
    expect(cacheHasNoDiscount("totally-unknown-model")).toBe(false);
    expect(cacheHasNoDiscount(undefined)).toBe(false);
    expect(cacheHasNoDiscount("grok-4-fast-reasoning")).toBe(false); // no cacheRead
    expect(cacheHasNoDiscount("gpt-oss-120b")).toBe(false); // no cacheRead
  });
});
