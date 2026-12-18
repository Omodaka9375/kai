import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CLI_APPROVAL_TOOL_NAMES, isCliApprovalToolName } from "./cliToolNames";
import { presentationFor } from "../toolPresentations";
import { getToolActionInfo } from "../policy";

/**
 * Subscription-CLI UI polish pins (2026-12-18): the three rough edges found
 * while walking the user-facing flow end to end.
 *
 * 1. Approval cards showed the CLI's raw tool name + a JSON input dump.
 * 2. Settings "Test model" threw "runs through its CLI" on a CLI model.
 * 3. Model picker provider chips overflowed with the long provider labels.
 */

const here = new URL(".", import.meta.url);
const approvalSrc = readFileSync(
  new URL("../../components/AiToolApproval.tsx", here),
  "utf8",
);
const pickerSrc = readFileSync(
  new URL("../../components/ModelPicker.tsx", here),
  "utf8",
);
const modelsSectionSrc = readFileSync(
  new URL("../../../../settings/sections/ModelsSection.tsx", here),
  "utf8",
);

describe("CLI approval cards have friendly presentations", () => {
  it("every CLI tool name resolves to a labeled registry row with a detail summary", () => {
    for (const name of CLI_APPROVAL_TOOL_NAMES) {
      expect(isCliApprovalToolName(name)).toBe(true);
      const p = presentationFor(name);
      expect(p.label, `${name}.label`).toBeTruthy();
      expect(p.summary?.({ detail: "echo hi" }), `${name}.summary`).toBe("echo hi");
    }
  });

  it("approval labels read as actions, not raw tool names", () => {
    expect(presentationFor("Bash").approvalLabel).toContain("Run command");
    expect(presentationFor("Edit").approvalLabel).toContain("Edit file");
    expect(presentationFor("Write").approvalLabel).toContain("Write file");
    expect(presentationFor("WebFetch").approvalLabel).toContain("Fetch URL");
    expect(presentationFor("commandExecution").approvalLabel).toContain("Run command");
    expect(presentationFor("fileChange").approvalLabel).toContain("Edit file");
    expect(presentationFor("permissions").approvalLabel).toContain("permissions");
  });

  it("policy classification agrees: commands are high, network is remote-surface, edits are medium", () => {
    expect(getToolActionInfo("Bash").riskLevel).toBe("high");
    expect(getToolActionInfo("commandExecution").riskLevel).toBe("high");
    expect(getToolActionInfo("Edit").riskLevel).toBe("medium");
    expect(getToolActionInfo("Write").riskLevel).toBe("medium");
    expect(getToolActionInfo("permissions").category).toBe("system");
    expect(presentationFor("Bash").remoteSurface).toBe(false);
    expect(presentationFor("WebFetch").remoteSurface).toBe(true);
    expect(presentationFor("WebSearch").remoteSurface).toBe(true);
  });

  it("the card renders the CLI detail line (not JSON) and analyzes CLI commands", () => {
    expect(approvalSrc).toContain("import { isCliApprovalToolName }");
    expect(approvalSrc).toContain("if (isCliApprovalToolName(toolName)) {");
    expect(approvalSrc).toContain("const detail = typeof input.detail === \"string\" ? input.detail : \"\";");
    // A CLI Bash command gets the same shell analyzer as bash_run.
    expect(approvalSrc).toContain("const cliCommand =");
    expect(approvalSrc).toContain("analyzeShellCommand(cliCommand)");
    // Icons for the CLI tool names.
    expect(approvalSrc).toContain("Bash: TerminalIcon");
    expect(approvalSrc).toContain("Edit: FileEditIcon");
    expect(approvalSrc).toContain("Write: FilePlusIcon");
  });
});

describe("Settings default-model block hides Fit check for CLI models", () => {
  it("guards the Test model button on isCliProvider(provider)", () => {
    expect(modelsSectionSrc).toContain("const cliModel = isCliProvider(m.provider);");
    expect(modelsSectionSrc).toContain("cliModel ? (");
    // The button stays in the else branch (API models keep Test model).
    expect(modelsSectionSrc).toMatch(/onClick=\{onTest\}/);
    expect(modelsSectionSrc).toContain("runs via the CLI");
  });
});

describe("model picker uses short chip labels for CLI providers", () => {
  it("maps claude-cli / codex-cli to compact chip text", () => {
    expect(pickerSrc).toContain('"claude-cli": "Claude CLI"');
    expect(pickerSrc).toContain('"codex-cli": "Codex CLI"');
  });
});
