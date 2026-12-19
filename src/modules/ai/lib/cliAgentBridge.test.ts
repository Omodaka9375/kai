import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * CLI-agent bridge contract (Phase A1 of the subscription-CLI plan, see
 * docs/subscription-oauth.md section 8).
 *
 * Provider CLIs (claude-cli, codex-cli) are spawned by a Rust command so the
 * webview can talk to them over stdio: stdout lines out via a Tauri channel,
 * protocol lines in via `cli_agent_write`. These source pins lock the
 * security-critical contract: command registration, env scrubbing (an
 * inherited API key would bill the API instead of the user's subscription),
 * and cleanup (children must not outlive KAI).
 */

const here = new URL(".", import.meta.url);
const rust = readFileSync(new URL("../../../../src-tauri/src/modules/cli_agent.rs", here), "utf8");
const lib = readFileSync(new URL("../../../../src-tauri/src/lib.rs", here), "utf8");
const mod = readFileSync(new URL("../../../../src-tauri/src/modules/mod.rs", here), "utf8");
const native = readFileSync(new URL("./native.ts", here), "utf8");

describe("CLI agent bridge (Rust cli_agent module)", () => {
  it("is a registered module and exposes the three commands", () => {
    expect(mod).toContain("pub mod cli_agent;");
    for (const fn of ["cli_agent_spawn", "cli_agent_write", "cli_agent_kill"]) {
      expect(rust).toContain(`pub fn ${fn}(`);
      expect(lib).toContain(`cli_agent::${fn},`);
    }
    expect(lib).toContain(".manage(cli_agent::CliAgentState::default())");
  });

  it("kills every live CLI child on app exit", () => {
    expect(lib).toContain("cli_agent::kill_all(&state)");
    expect(rust).toContain("pub fn kill_all(");
  });

  it("scrubs every API-key / alternate-provider env var the CLIs would bill with", () => {
    // Subscription safety: a CLI that sees these bills the API, not the plan.
    for (const key of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ]) {
      expect(rust).toContain(`"${key}"`);
    }
    expect(rust).toContain("cmd.env_remove(key)");
  });

  it("spawns plain stdio pipes (protocol streams, not a PTY) and kills the tree", () => {
    expect(rust).toContain("Stdio::piped()");
    expect(rust).not.toContain("portable_pty");
    // Windows tree cleanup uses the shell KillJob; Unix uses the process group.
    expect(rust).toContain("KillJob::assign(pid)");
    expect(rust).toContain("process_group(0)");
  });

  it("maps exactly the two CLI provider ids and refuses others", () => {
    expect(rust).toContain('"claude-cli" => Ok("claude")');
    expect(rust).toContain('"codex-cli" => Ok("codex")');
    expect(rust).toContain("unknown CLI provider");
  });

  it("caps one protocol line and reports truncation", () => {
    expect(rust).toContain("MAX_LINE_BYTES");
    expect(rust).toContain("truncated");
  });

  it("resolves CLIs in well-known Unix install dirs a GUI launch misses", () => {
    // macOS launchd hands apps a minimal PATH, so `claude` in Homebrew /
    // ~/.local/bin is found by the Settings probe (`$SHELL -lc`) but not by
    // a raw PATH lookup - the user saw Installed + then "not installed" in
    // chat. Spawn must search the same places and give the child the
    // augmented PATH (npm shims need node from the same bin dir).
    expect(rust).toContain("fn unix_extra_search_dirs");
    expect(rust).toContain('"/opt/homebrew/bin"');
    expect(rust).toContain('".local/bin"');
    expect(rust).toContain("fn augmented_path");
    expect(rust).toContain('cmd.env("PATH", path)');
  });
});

describe("CLI agent bridge (TS native bindings)", () => {
  it("exposes spawn/write/kill with a Channel for events", () => {
    expect(native).toContain('invoke<number>("cli_agent_spawn"');
    expect(native).toContain('invoke<void>("cli_agent_write"');
    expect(native).toContain('invoke<void>("cli_agent_kill"');
    expect(native).toContain("export type CliAgentEvent");
    expect(native).toMatch(/cliAgentSpawn: \(\s*provider: string,\s*cwd: string \| null,\s*args: string\[\],\s*onEvent: Channel<CliAgentEvent>/);
  });
});
