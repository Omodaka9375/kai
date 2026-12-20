import { describe, expect, it } from "vitest";
import {
  acpNotify,
  acpPermissionLabel,
  acpRequest,
  acpResponse,
  acpToolCallOutput,
  acpToolCallStart,
  antigravityConfigFor,
  parseAcpLine,
} from "./antigravityCli";
import { cliModelAlias } from "../cliTurn";
import { isCliApprovalToolName } from "./cliToolNames";

describe("antigravityCli ACP wire helpers", () => {
  it("builds JSON-RPC request / notification / response lines", () => {
    expect(JSON.parse(acpRequest(1, "initialize", { protocolVersion: 1 }))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });
    expect(JSON.parse(acpRequest(2, "ping"))).toEqual({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect(JSON.parse(acpNotify("session/cancel", { sessionId: "s" }))).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "s" },
    });
    expect(JSON.parse(acpResponse(7, { outcome: { outcome: "selected", optionId: "a" } }))).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { outcome: { outcome: "selected", optionId: "a" } },
    });
  });

  it("parseAcpLine accepts JSON-RPC messages and rejects junk", () => {
    expect(parseAcpLine('{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
    expect(parseAcpLine("not json")).toBeNull();
    expect(parseAcpLine('{"id":1}')).toBeNull();
    expect(parseAcpLine("")).toBeNull();
  });

  it("maps KAI model ids to agy configId + thought_level", () => {
    expect(cliModelAlias("antigravity-cli-helium-high")).toBe("helium-high");
    expect(antigravityConfigFor("antigravity-cli-helium-high")).toEqual({
      model: "gemini-helium",
      thoughtLevel: "high",
    });
    expect(antigravityConfigFor("antigravity-cli-helium-xhigh")?.thoughtLevel).toBe("high");
    expect(antigravityConfigFor("antigravity-cli-helium-low")?.thoughtLevel).toBe("low");
    expect(antigravityConfigFor("antigravity-cli-hydrogen-medium")).toEqual({
      model: "gemini-4-hydrogen",
      thoughtLevel: "medium",
    });
    expect(antigravityConfigFor("google/gemini-3-pro")).toBeNull();
  });

  it("labels permissions from live agy 1.6.1 rawInput fields (Path / CommandLine)", () => {
    const base = { sessionId: "s", options: [] };
    const edit = acpPermissionLabel({
      ...base,
      toolCall: { toolCallId: "1", kind: "edit", title: "Write to shape.txt", rawInput: { Path: "C:\\work\\shape.txt", Content: "ok", Overwrite: true } },
    });
    expect(edit).toEqual({ label: "Edit file", detail: "C:\\work\\shape.txt" });
    const exec = acpPermissionLabel({
      ...base,
      toolCall: { toolCallId: "2", kind: "execute", title: "Run command", rawInput: { CommandLine: "echo done" } },
    });
    expect(exec).toEqual({ label: "Run command", detail: "echo done" });
  });

  it("labels tool_call starts from live agy field shapes", () => {
    expect(
      acpToolCallStart({
        toolCallId: "c1",
        kind: "edit",
        title: "Write to shape.txt",
        locations: [{ path: "C:\\work\\shape.txt" }],
        rawInput: { Path: "C:\\work\\shape.txt", Content: "ok", Overwrite: true },
      }),
    ).toEqual({ toolName: "agy-edit", label: "Edit file", detail: "C:\\work\\shape.txt" });
    expect(
      acpToolCallStart({ toolCallId: "c2", kind: "execute", title: "Run command", rawInput: { CommandLine: "echo done" } }),
    ).toEqual({ toolName: "agy-execute", label: "Run command", detail: "echo done" });
    expect(acpToolCallStart({ toolCallId: "c3", kind: "search", title: "Search web" })).toEqual({
      toolName: "agy-search",
      label: "Search",
      detail: "Search web",
    });
  });

  it("extracts capped output from tool_call_update payloads", () => {
    expect(acpToolCallOutput({ rawOutput: { output: "done" } })).toBe("done");
    expect(acpToolCallOutput({ content: [{ content: { type: "text", text: "hi" } }] })).toBe("hi");
    expect(acpToolCallOutput({})).toBeUndefined();
  });

  it("registers agy-<kind> approval tool names", () => {
    for (const name of ["agy-edit", "agy-execute", "agy-read", "agy-fetch", "agy-search", "agy-tool"]) {
      expect(isCliApprovalToolName(name)).toBe(true);
    }
    expect(isCliApprovalToolName("bash_run")).toBe(false);
  });
});
