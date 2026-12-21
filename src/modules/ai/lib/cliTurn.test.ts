import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cliModelAlias,
  cliNoopStream,
  isCliProviderTurn,
} from "./cliTurn";
import { isCliProvider, providerSupportsKey, PROVIDERS } from "../config/providers";
import { getModel } from "../config/models";

/**
 * Phase A5 pins (docs/subscription-oauth.md section 8.4/8.5): the CLI turn
 * path must be structurally separate from the API model path - a CLI model
 * can never build a LanguageModel, never render a key card, and the
 * transport branch must be visible in the source (CLI turn + continuation
 * no-op).
 */

const here = new URL(".", import.meta.url);
const transportSource = readFileSync(new URL("./transport.ts", here), "utf8");
const agentSource = readFileSync(new URL("./agent.ts", here), "utf8");

describe("cli provider registry", () => {
  it("marks claude-cli / codex-cli as CLI providers with no key card", () => {
    expect(isCliProvider("claude-cli")).toBe(true);
    expect(isCliProvider("codex-cli")).toBe(true);
    expect(isCliProvider("anthropic")).toBe(false);
    expect(providerSupportsKey("claude-cli")).toBe(false);
    expect(providerSupportsKey("codex-cli")).toBe(false);
  });

  it("PROVIDERS carries the two CLI entries with program + login hint", () => {
    const claude = PROVIDERS.find((p) => p.id === "claude-cli");
    const codex = PROVIDERS.find((p) => p.id === "codex-cli");
    expect(claude?.cli?.program).toBe("claude");
    expect(codex?.cli?.program).toBe("codex");
    expect(claude?.cli?.loginHint).toContain("/login");
    expect(codex?.cli?.loginHint).toContain("codex login");
  });

  it("every CLI registry model maps to a CLI alias", () => {
    for (const m of ["claude-opus-cli", "claude-sonnet-cli", "claude-haiku-cli"]) {
      const model = getModel(m as never);
      expect(isCliProviderTurn(model?.provider ?? "openai")).toBe(true);
    }
    expect(cliModelAlias("claude-opus-cli")).toBe("opus");
    expect(cliModelAlias("claude-sonnet-cli")).toBe("sonnet");
    expect(cliModelAlias("claude-haiku-cli")).toBe("haiku");
    expect(cliModelAlias("codex-cli-astra")).toBe("gpt-6.3-astra");
    expect(cliModelAlias("claude-nonsense-cli")).toBeNull();
    expect(cliModelAlias("gpt-5.6-sol")).toBeNull();
  });
});

describe("cli turn wiring pins", () => {
  it("agent.ts throws for CLI providers (never builds a LanguageModel)", () => {
    const i = agentSource.indexOf('case "claude-cli":');
    expect(i).toBeGreaterThan(-1);
    expect(agentSource.slice(i, i + 400)).toContain("case \"codex-cli\":");
    expect(agentSource.slice(i, i + 500)).toContain("through its CLI");
  });

  it("transport.ts branches CLI turns and no-ops SDK continuations", () => {
    expect(transportSource).toContain("cliTurnInFlight(sessionId)");
    expect(transportSource).toContain("cliNoopStream()");
    expect(transportSource).toContain("runCliTurnStream(modelId");
    // ORDER (2026-12-21): the in-flight continuation guard runs BEFORE the
    // reflex block (a continuation must never be re-sent), but the CLI SPAWN
    // sits AFTER the reflex block: short desktop commands ("dark mode",
    // "play groove salad") answer locally even when a subscription-CLI model
    // is selected, instead of spawning the CLI for a toggle.
    const guardPos = transportSource.indexOf("CLI continuation no-op");
    const reflexPos = transportSource.indexOf("LOCAL REFLEX fast path");
    const cliSpawnPos = transportSource.indexOf("SUBSCRIPTION-CLI turn path");
    expect(guardPos).toBeGreaterThan(-1);
    expect(reflexPos).toBeGreaterThan(guardPos);
    expect(cliSpawnPos).toBeGreaterThan(reflexPos);
  });

  it("noop stream emits the minimal chunk sequence and closes", async () => {
    const reader = cliNoopStream().getReader();
    const chunks: unknown[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks.map((c) => (c as { type: string }).type)).toEqual([
      "start",
      "start-step",
      "finish-step",
      "finish",
    ]);
  });

  it("CLI turn end appends a plan ledger row (tokens counted, costUsd null)", () => {
    const i = transportSource.indexOf("SUBSCRIPTION-CLI turn path");
    const cliSource = readFileSync(new URL("./cliTurn.ts", here), "utf8");
    expect(cliSource).toContain("appendUsageRows([");
    expect(cliSource).toContain("buildUsageRow({");
    // The row rides isSubscriptionCliRow's provider names, and a failed
    // append must never kill the turn (fire-and-forget contract).
    expect(cliSource).toContain("deps.sessionId,\n                modelId,");
    expect(cliSource).toContain("// Ledger append is fire-and-forget");
    void i;
  });
});
