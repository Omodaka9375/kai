import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCliHandoffContext,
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
    // ACP subscription CLIs (T3 parity 2026-12-28): prefix + alias.
    expect(cliModelAlias("opencode-cli-auto")).toBe("auto");
    expect(cliModelAlias("copilot-cli-auto")).toBe("auto");
    expect(cliModelAlias("kiro-cli-auto")).toBe("auto");
    expect(cliModelAlias("pi-cli-auto")).toBe("auto");
    expect(cliModelAlias("muse-cli-auto")).toBe("auto");
    expect(cliModelAlias("antigravity-cli-helium-high")).toBe("helium-high");
    expect(cliModelAlias("claude-nonsense-cli")).toBeNull();
    expect(cliModelAlias("gpt-5.6-sol")).toBeNull();
  });
});

describe("cli turn wiring pins", () => {
  it("agent.ts throws for CLI providers (never builds a LanguageModel)", () => {
    const i = agentSource.indexOf('case "claude-cli":');
    expect(i).toBeGreaterThan(-1);
    // 2026-12-28 (T3 parity): the throw covers claude/codex plus the ACP
    // CLIs (opencode/copilot/kiro/pi/muse) through one grouped case arm.
    expect(agentSource.slice(i, i + 400)).toContain('case "opencode-cli":');
    expect(agentSource.slice(i, i + 500)).toContain('case "muse-cli":');
    expect(agentSource.slice(i, i + 700)).toContain("through its CLI");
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

// 2026-12-28 T3 parity: portable handoff into a fresh CLI thread. When a KAI
// session switches from an API model to a subscription CLI, the CLI's own
// thread starts empty - the handoff block carries a budgeted slice of the
// conversation so the model continues it (T3's "Context in portable
// handoffs").
describe("CLI context handoff on provider switch", () => {
  const msg = (role: "user" | "assistant", text: string) => ({
    id: `${role}-${Math.random()}`,
    role,
    parts: [{ type: "text", text }],
  });

  it("carries prior turns and keeps the newest prompt out of the block", () => {
    const out = buildCliHandoffContext([
      msg("user", "Build a login form"),
      msg("assistant", "Sure, using React Hook Form"),
      msg("user", "Also add validation"),
    ] as never);
    expect(out).not.toBeNull();
    expect(out).toContain("<prior-conversation>");
    expect(out).toContain("User: Build a login form");
    expect(out).toContain("Assistant: Sure, using React Hook Form");
    // The newest user turn is the prompt the CLI receives on its own.
    expect(out).not.toContain("Also add validation");
    expect(out).toContain("</prior-conversation>");
  });

  it("skips reasoning and tool parts - only prose transfers", () => {
    const out = buildCliHandoffContext([
      { id: "a", role: "assistant", parts: [{ type: "reasoning", text: "secret thinking" }, { type: "tool-bash_run", state: "output-available" }] },
      msg("user", "ok continue"),
      msg("assistant", "Done"),
      msg("user", "next"),
    ] as never);
    expect(out).not.toContain("secret thinking");
    expect(out).toContain("Assistant: Done");
  });

  it("budgets: keeps the original request + the newest turns, notes the omission", () => {
    const messages = [msg("user", "the original request")];
    for (let i = 0; i < 40; i++) {
      messages.push(msg("user", `filler user ${i} `.repeat(40)));
    }
    messages.push(msg("user", "latest prompt"));
    const out = buildCliHandoffContext(messages as never, 3000)!;
    expect(out).toContain("the original request");
    expect(out).toContain("omitted to fit the handoff budget");
    expect(out!.length).toBeLessThan(4000);
  });

  it("returns null when there is nothing to carry", () => {
    expect(buildCliHandoffContext([])).toBeNull();
    expect(buildCliHandoffContext([msg("assistant", "")] as never)).toBeNull();
  });

  it("cliTurn sends the handoff ahead of the prompt only for a fresh thread", () => {
    const cliSource = readFileSync(new URL("./cliTurn.ts", here), "utf8");
    expect(cliSource).toContain("buildCliHandoffContext(messages)");
    expect(cliSource).toContain("await driver.send(handoff ? `${handoff}${turn.text}` : turn.text, turn.images);");
    // A resumed CLI thread already owns the history - no block.
    expect(cliSource).toContain("if (!driver) await hydrateCliSessionStore();");
    expect(cliSource).toContain("const hasCliThread =");
  });
});
