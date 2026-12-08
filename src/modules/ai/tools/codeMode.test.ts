import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CODE_MODE_TOOLS } from "./tools";
import { buildStableSystem } from "../lib/agent";

/**
 * CODE MODE pins (2026-11-30):
 *
 *  1. ALLOWLIST: every CODE_MODE_TOOLS id must exist in the live tool
 *     registry (parsed straight from the tools sources, same technique as
 *     kaiMdDriftGate.test.ts). A rename that orphans a diet tool must fail
 *     CI here, not silently cripple /code sessions (agent.ts fail-opens to
 *     the full set on a holey allowlist - this test makes that path the
 *     rare exception, not the norm).
 *
 *  2. PROMPT DIET: buildStableSystem(codeMode) must swap the tool sections
 *     (no "# Screen access", no "# MCP servers") and carry the reduced-set
 *     notice, while KEEPING the sections the coding core exercises
 *     (Editing, Path resolution, Shell, Output style).
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..", "..");

/** Parse the real tool names straight from the sources (drift-gate parity). */
function liveToolNames(): Set<string> {
  const toolsDir = join(repoRoot, "src", "modules", "ai", "tools");
  const names = new Set<string>();
  for (const file of readdirSync(toolsDir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const txt = readFileSync(join(toolsDir, file), "utf8");
    for (const m of txt.matchAll(/^ {2,4}([a-z_0-9]+):\s*tool\(/gm)) {
      names.add(m[1]!);
    }
  }
  return names;
}

describe("CODE_MODE_TOOLS allowlist", () => {
  it("every diet tool exists in the live registry", () => {
    const live = liveToolNames();
    const missing = CODE_MODE_TOOLS.filter((t) => !live.has(t));
    expect(
      missing,
      `CODE_MODE_TOOLS names tools that do not exist (agent.ts will fail open to the full set):\n  ${missing.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the diet is a real subset (fewer than the registry, non-trivial)", () => {
    const live = liveToolNames();
    expect(CODE_MODE_TOOLS.length).toBeGreaterThan(10);
    expect(CODE_MODE_TOOLS.length).toBeLessThan(live.size);
  });

  it("the coding core covers the full edit-run-verify loop plus kill and session recall", () => {
    const diet = new Set(CODE_MODE_TOOLS);
    // Locate
    for (const t of ["read_file", "grep", "glob", "list_directory"]) expect(diet.has(t)).toBe(true);
    // Edit + undo + recovery
    for (const t of ["edit", "batch_edit", "write_file", "checkpoint_undo"]) expect(diet.has(t)).toBe(true);
    // Run + verify + stop background processes
    for (const t of ["bash_run", "bash_background", "bash_logs", "bash_list", "bash_kill"]) {
      expect(diet.has(t)).toBe(true);
    }
    // Closed-loop session history (keeps MemoChain / MEMORY.md pointers working in /code)
    for (const t of ["session_search", "session_read"]) expect(diet.has(t)).toBe(true);
  });
});

describe("buildStableSystem code-mode prompt diet", () => {
  const base = buildStableSystem("gpt-5.6-terra", null, undefined, null, null, false);
  const diet = buildStableSystem("gpt-5.6-terra", null, undefined, null, null, true);

  it("the diet drops the tool-dependent sections", () => {
    expect(diet).not.toContain("# Screen access");
    expect(diet).not.toContain("# MCP servers");
    expect(diet).not.toContain("# Tools\nYou have function-calling tools");
    expect(diet).toContain("CODE MODE");
  });

  it("the diet KEEPS the sections the coding core exercises (including # Tool budget)", () => {
    for (const section of [
      "# Environment",
      "# Operating principles",
      "# Tool budget",
      "ANTI-LOOP",
      "DENIED TOOL CALLS",
      "# Editing",
      "# Path resolution",
      "# Shell",
      "# Output style",
    ]) {
      expect(diet).toContain(section);
    }
  });

  it("the full prompt is unchanged when codeMode is off", () => {
    expect(base).toContain("# Tools\nYou have function-calling tools");
    expect(base).toContain("# Screen access");
    expect(base).toContain("# MCP servers");
  });

  it("the diet is strictly smaller than the full prompt", () => {
    expect(diet.length).toBeLessThan(base.length);
    // And by a meaningful margin (the pruned sections are thousands of chars).
    expect(base.length - diet.length).toBeGreaterThan(1500);
  });

  it("agent.ts gates MCP block, X notice, and journal mcpServerCount on codeMode", () => {
    const agentSrc = readFileSync(join(repoRoot, "src/modules/ai/lib/agent.ts"), "utf8");
    expect(agentSrc).toContain("!codeModeApplied && opts.mcpSummary?.length");
    expect(agentSrc).toContain("xUnconfigured && !codeModeApplied");
    expect(agentSrc).toContain("mcpServerCount: codeDietApplied ? 0 : (opts.mcpSummary?.length ?? 0)");
  });

  it("slashCommands handles explicit `/code on` without toggling off", () => {
    const slashSrc = readFileSync(join(repoRoot, "src/modules/ai/lib/slashCommands.ts"), "utf8");
    const codeCase = slashSrc.split('case "code":')[1]?.split('case "memo":')[0] ?? "";
    expect(codeCase).toContain('arg === "on"');
    expect(codeCase).toContain('arg === "off" || arg === "exit"');
  });
});

describe("code-mode prompt/toolset agreement (2026-12-08 review)", () => {
  const diet = buildStableSystem("gpt-5.6-terra", null, undefined, null, null, true);
  const base = buildStableSystem("gpt-5.6-terra", null, undefined, null, null, false);

  it("the diet prompt never names a pruned tool", () => {
    const live = liveToolNames();
    const pruned = [...live].filter((n) => !CODE_MODE_TOOLS.includes(n));
    // `sleep` is the one exception: the kept waiting guidance mentions the
    // WORD only in its prohibition ("NEVER spawn shell sleep commands ...,
    // `sleep`, ...") - the instructive "use the native `sleep` tool"
    // phrasing is asserted absent below. Everything else must not appear.
    const offenders = pruned
      .filter((n) => n !== "sleep")
      .filter((n) => diet.includes(n));
    expect(
      offenders,
      `the code-mode prompt references pruned tools: ${offenders.join(", ")}. ` +
        `The model would be instructed to call tools it does not have. Move ` +
        `the reference into a section the diet cuts (e.g. "# Tools", ` +
        `"# Watches") or add the tool to CODE_MODE_TOOLS.`,
    ).toEqual([]);
    expect(diet).not.toContain("use the native `sleep` tool");
  });

  it("the full prompt is allowed to name every tool (sanity check on the parser)", () => {
    // Guards the previous test against a degenerate liveToolNames(): if the
    // regex ever matched nothing, "no offenders" would be vacuous.
    const live = liveToolNames();
    expect(live.size).toBeGreaterThan(30);
    for (const t of ["sleep", "watch_create", "web_search"]) {
      expect(CODE_MODE_TOOLS).not.toContain(t);
      expect(base).toContain(t);
    }
  });

  it("the diet keeps the mode-safe waiting guidance and cuts the Watches section", () => {
    expect(diet).not.toContain("# Watches");
    expect(diet).not.toContain("watch_create");
    expect(diet).toContain("NEVER spawn shell sleep commands");
    expect(diet).toContain("wait_secs");
    // The full prompt still documents the native sleep tool (in "# Tools")
    // and the watches (their own section); the diet cuts both.
    expect(base).toContain("# Watches");
    expect(base).toContain("bash_kill, sleep");
    expect(diet).not.toContain("bash_kill, sleep");
  });
});
