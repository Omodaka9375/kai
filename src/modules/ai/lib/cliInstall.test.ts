import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({ native: { runCommand: vi.fn() } }));

import { native } from "./native";
import {
  cliInstallState,
  ensureCliInstallProbed,
  isCliProviderId,
  probeCliInstalled,
  resetCliInstallCache,
} from "./cliInstall";

const runCommand = vi.mocked(native.runCommand);

describe("CLI install probe", () => {
  beforeEach(() => {
    resetCliInstallCache();
    runCommand.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it("recognizes only CLI providers", () => {
    expect(isCliProviderId("claude-cli")).toBe(true);
    expect(isCliProviderId("codex-cli")).toBe(true);
    expect(isCliProviderId("antigravity-cli")).toBe(true);
    expect(isCliProviderId("openai")).toBe(false);
    expect(isCliProviderId("openai-compatible")).toBe(false);
  });

  it("unknown before probe, installed after a successful version probe", async () => {
    expect(cliInstallState("claude-cli")).toBe("unknown");
    runCommand.mockResolvedValueOnce({
      stdout: "2.0.0\n",
      stderr: "",
      exit_code: 0,
    } as never);
    expect(await probeCliInstalled("claude-cli")).toBe(true);
    expect(cliInstallState("claude-cli")).toBe("installed");
    expect(runCommand).toHaveBeenCalledWith("claude --version", null, 10);
  });

  it("non-zero exit or empty output counts as missing", async () => {
    runCommand.mockResolvedValueOnce({ stdout: "", stderr: "", exit_code: 1 } as never);
    expect(await probeCliInstalled("codex-cli")).toBe(false);
    expect(cliInstallState("codex-cli")).toBe("missing");
  });

  it("spawn failure counts as missing and caches", async () => {
    runCommand.mockRejectedValueOnce(new Error("not found"));
    expect(await probeCliInstalled("antigravity-cli")).toBe(false);
    expect(cliInstallState("antigravity-cli")).toBe("missing");
    // ensure probes only the still-uncached providers (claude, codex + the
    // five new ACP CLIs), antigravity is cached from the rejected probe.
    runCommand.mockResolvedValue({ stdout: "1", stderr: "", exit_code: 0 } as never);
    await ensureCliInstallProbed();
    expect(runCommand).toHaveBeenCalledTimes(8);
    // Second ensure hits the cache entirely.
    await ensureCliInstallProbed();
    expect(runCommand).toHaveBeenCalledTimes(8);
  });

  it("ensureCliInstallProbed covers exactly the CLI providers", async () => {
    runCommand.mockResolvedValue({
      stdout: "1.0.0",
      stderr: "",
      exit_code: 0,
    } as never);
    const map = await ensureCliInstallProbed();
    expect([...map.keys()].sort()).toEqual([
      "antigravity-cli",
      "claude-cli",
      "codex-cli",
      "copilot-cli",
      "kiro-cli",
      "muse-cli",
      "opencode-cli",
      "pi-cli",
    ]);
    expect(runCommand).toHaveBeenCalledTimes(8);
    // Second call hits cache.
    await ensureCliInstallProbed();
    expect(runCommand).toHaveBeenCalledTimes(8);
  });

  it("concurrent ensureCliInstallProbed callers share ONE probe round", async () => {
    // 2026-12-28 boot stall: every mounted project's ModelDropdown probed on
    // mount with no single-flight, so 12 pickers x 8 CLIs = 96 PowerShell
    // spawns saturated the async IPC runtime and stalled session hydration.
    runCommand.mockResolvedValue({
      stdout: "1.0.0",
      stderr: "",
      exit_code: 0,
    } as never);
    await Promise.all([
      ensureCliInstallProbed(),
      ensureCliInstallProbed(),
      ensureCliInstallProbed(),
    ]);
    expect(runCommand).toHaveBeenCalledTimes(8);
  });

  it("probeCliInstalled returns false for non-CLI providers without probing", async () => {
    expect(await probeCliInstalled("openai")).toBe(false);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("ModelPicker gates CLI models on install state", () => {
  const pickerSrc = readFileSync(
    new URL("../components/ModelPicker.tsx", import.meta.url),
    "utf8",
  );
  it("probes install state on OPEN (not mount) and partitions on hasKeyForWithCli", () => {
    expect(pickerSrc).toContain("ensureCliInstallProbed()");
    // No mount-time probe: the effect is gated on the dropdown's open state.
    expect(pickerSrc).toContain("if (!menuOpen) return;");
    expect(pickerSrc).toContain("open={menuOpen} onOpenChange={setMenuOpen}");
    expect(pickerSrc).toContain("hasKeyForWithCli(p.id) ? configured : unconfigured");
    expect(pickerSrc).toContain("return cliInstall[id] === true;");
  });
  it("onPick opens settings when a CLI model is not installed", () => {
    expect(pickerSrc).toContain("if (!hasKeyForWithCli(m.provider)) {");
  });
});

describe("SearchableModelPicker gates CLI models on install state", () => {
  const pickerSrc = readFileSync(
    new URL("../../../settings/components/SearchableModelPicker.tsx", import.meta.url),
    "utf8",
  );
  it("probes on open and disables missing CLIs", () => {
    expect(pickerSrc).toContain("ensureCliInstallProbed()");
    expect(pickerSrc).toContain("isCliProviderId(provider)");
    expect(pickerSrc).toContain('"CLI not installed"');
  });
});
