import { describe, expect, it } from "vitest";
import {
  buildAllowResponse,
  buildClaudeArgs,
  buildDenyResponse,
  buildUserMessage,
  claudeToolInputDetail,
  claudeToolResultText,
  isApprovalRequest,
  parseClaudeLine,
  assistantText,
  type ClaudeAssistantMessage,
  type ClaudeCanUseToolRequest,
} from "./claudeCli";
import {
  agentMessageDelta,
  approvalSummary,
  buildApprovalResponse,
  buildInitializeParams,
  buildThreadStartParams,
  buildTurnStartParams,
  codexItemDone,
  isApprovalMethod,
  parseCodexLine,
  rpcRequest,
  turnCompletedUsage,
} from "./codexCli";

/**
 * Protocol codec tests (Phase A2/A3, docs/subscription-oauth.md sections
 * 8.1 / 8.2). Pure functions only — no CLI is spawned; these pin the WIRE
 * shapes the CLIs send and expect, because an approval request that we
 * mis-parse or mis-answer either hangs the agent or auto-denies a tool the
 * user would have allowed.
 */

describe("claude code stream-json codec", () => {
  it("spawns in bidirectional stream-json mode with the permission tool on stdio", () => {
    const args = buildClaudeArgs("opus");
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--input-format");
    expect(args).toContain("--verbose");
    expect(args).toContain("--permission-prompt-tool");
    expect(args).toContain("stdio");
    expect(args).not.toContain("--bare"); // bare mode drops the subscription login
    expect(args).toContain("--model");
    expect(args).toContain("opus");
  });

  it("parses a can_use_tool control_request and flags it as an approval", () => {
    const line = JSON.stringify({
      type: "control_request",
      request_id: "req_abc",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "git add -A" },
        decision_reason: "Command not in allowlist",
      },
    });
    const parsed = parseClaudeLine(line);
    expect(isApprovalRequest(parsed)).toBe(true);
    const req = parsed as ClaudeCanUseToolRequest;
    expect(req.request_id).toBe("req_abc");
    expect(req.request.tool_name).toBe("Bash");
    expect((req.request.input as { command: string }).command).toBe("git add -A");
  });

  it("does not flag other control_requests or assistant lines as approvals", () => {
    expect(isApprovalRequest(parseClaudeLine('{"type":"control_request","request":{"subtype":"set_permission_mode"}}'))).toBe(false);
    expect(isApprovalRequest(parseClaudeLine('{"type":"assistant","message":{"content":[]}}'))).toBe(false);
    expect(isApprovalRequest(parseClaudeLine(""))).toBe(false);
    expect(isApprovalRequest(parseClaudeLine("not json"))).toBe(false);
  });

  it("answers allow with the mandatory updatedInput field", () => {
    const out = JSON.parse(buildAllowResponse("req_abc", { command: "git add -A" }));
    expect(out.type).toBe("control_response");
    expect(out.response.subtype).toBe("success");
    expect(out.response.request_id).toBe("req_abc");
    expect(out.response.response.behavior).toBe("allow");
    expect(out.response.response.updatedInput).toEqual({ command: "git add -A" });
  });

  it("answers deny with the mandatory message field", () => {
    const out = JSON.parse(buildDenyResponse("req_abc", "User denied this action"));
    expect(out.type).toBe("control_response");
    expect(out.response.request_id).toBe("req_abc");
    expect(out.response.response.behavior).toBe("deny");
    expect(out.response.response.message).toBe("User denied this action");
    expect(out.response.response.updatedInput).toBeUndefined();
  });

  it("sends a user turn as an NDJSON user message with text content blocks", () => {
    const out = JSON.parse(buildUserMessage("fix the tests"));
    expect(out.type).toBe("user");
    expect(out.message.role).toBe("user");
    expect(out.message.content).toEqual([{ type: "text", text: "fix the tests" }]);
  });

  it("extracts the assistant's prose from a content-block array", () => {
    const msg = {
      type: "assistant",
      message: { id: "m1", content: [
        { type: "text", text: "half " },
        { type: "tool_use", id: "t1", name: "Bash", input: {} },
        { type: "text", text: "done" },
      ] },
    } as unknown as ClaudeAssistantMessage;
    expect(assistantText(msg)).toBe("half done");
  });

  it("streams text deltas from stream_event lines", () => {
    const parsed = parseClaudeLine(
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } }),
    );
    expect(parsed).not.toBeNull();
    const delta = (parsed as { event: { delta?: { text?: string } } }).event.delta;
    expect(delta?.text).toBe("hi");
  });

  it("extracts tool input detail and flattens tool_result content", () => {
    expect(claudeToolInputDetail({ command: "pnpm test" })).toBe("pnpm test");
    expect(claudeToolInputDetail({ file_path: "src/a.ts" })).toBe("src/a.ts");
    expect(claudeToolInputDetail({})).toBeUndefined();
    expect(claudeToolInputDetail("nope")).toBeUndefined();
    expect(claudeToolResultText("plain output")).toBe("plain output");
    expect(
      claudeToolResultText([
        { type: "text", text: "line 1" },
        { type: "text", text: "line 2" },
      ]),
    ).toBe("line 1\nline 2");
  });
});

describe("codex app-server codec", () => {
  it("sends JSON-RPC 2.0 requests with incrementing ids", () => {
    const a = JSON.parse(rpcRequest(1, "initialize", buildInitializeParams()));
    expect(a.jsonrpc).toBe("2.0");
    expect(a.id).toBe(1);
    expect(a.method).toBe("initialize");
    // Documented handshake shape: clientInfo + capabilities (NOT the old
    // clientCapabilities key) - the server rejects later requests without it.
    expect(a.params.capabilities.experimentalApi).toBe(true);
    expect(a.params.clientInfo.name).toBe("kai");
    expect(a.params.clientCapabilities).toBeUndefined();
  });

  it("starts a thread that routes every risky action back to KAI", () => {
    const params = buildThreadStartParams("D:/Code/2026/KAI", "workspaceWrite", "gpt-6.2-sol");
    expect(params.cwd).toBe("D:/Code/2026/KAI");
    expect(params.sandbox).toBe("workspaceWrite");
    // The subscription plan must be enforced through OUR cards, not auto-review.
    expect(params.approvalsReviewer).toBe("user");
    expect(params.approvalPolicy).toBe("untrusted");
    expect(params.model).toBe("gpt-6.2-sol");
  });

  it("sends a turn as a text input item on the thread", () => {
    const params = buildTurnStartParams("th_1", "hello");
    expect(params.threadId).toBe("th_1");
    expect(params.input).toEqual([{ type: "text", text: "hello" }]);
  });

  it("parses approval server requests and classifies them", () => {
    const line = parseCodexLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "th", turnId: "tu", itemId: "it", command: "rm -rf build", cwd: "D:/x", reason: "not allowlisted" },
      }),
    );
    expect(line?.kind).toBe("serverRequest");
    expect(isApprovalMethod(line?.method)).toBe(true);
    const summary = approvalSummary(line!);
    expect(summary.kind).toBe("commandExecution");
    expect(summary.command).toBe("rm -rf build");
    expect(summary.cwd).toBe("D:/x");
  });

  it("recognizes file-change approvals and their grant root", () => {
    const line = parseCodexLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "9",
        method: "item/fileChange/requestApproval",
        params: { threadId: "th", turnId: "tu", itemId: "it", grantRoot: "D:/proj" },
      }),
    );
    expect(isApprovalMethod(line?.method)).toBe(true);
    const summary = approvalSummary(line!);
    expect(summary.kind).toBe("fileChange");
    expect(summary.grantRoot).toBe("D:/proj");
  });

  it("distinguishes notifications from server requests by the id field", () => {
    expect(parseCodexLine('{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"x"}}')?.kind).toBe("notification");
    expect(parseCodexLine('{"jsonrpc":"2.0","id":3,"method":"item/tool/requestUserInput"}')?.kind).toBe("serverRequest");
    expect(parseCodexLine("")).toBeNull();
    expect(parseCodexLine("garbage")).toBeNull();
  });

  it("answers an approval with a decision object in the JSON-RPC result", () => {
    const out = JSON.parse(buildApprovalResponse(7, "acceptForSession"));
    expect(out.jsonrpc).toBe("2.0");
    expect(out.id).toBe(7);
    expect(out.result.decision).toBe("acceptForSession");
    const deny = JSON.parse(buildApprovalResponse("9", "decline"));
    expect(deny.id).toBe("9");
    expect(deny.result.decision).toBe("decline");
  });

  it("builds activity rows from item/completed, null for agent text", () => {
    const cmd = parseCodexLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { id: "i1", type: "commandExecution", command: "pnpm test", status: "completed", aggregatedOutput: "ok" } },
      }),
    );
    expect(codexItemDone(cmd!)).toEqual({
      toolCallId: "i1",
      toolName: "commandExecution",
      label: "Run command",
      detail: "pnpm test",
      isError: false,
      output: "ok",
    });
    const edit = parseCodexLine(
      JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "i2", type: "fileChange", path: "src/a.ts", status: "completed" } } }),
    );
    expect(codexItemDone(edit!)?.label).toBe("Edit file");
    const text = parseCodexLine(
      JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "i3", type: "agentMessage", text: "hi" } } }),
    );
    expect(codexItemDone(text!)).toBeNull();
  });

  it("extracts agent text deltas and turn usage from notifications", () => {
    const deltaLine = parseCodexLine('{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"hi "}}');
    expect(agentMessageDelta(deltaLine!)).toBe("hi ");
    expect(agentMessageDelta(parseCodexLine('{"jsonrpc":"2.0","method":"turn/completed","params":{}}')!)).toBeNull();
    const done = parseCodexLine('{"jsonrpc":"2.0","method":"turn/completed","params":{"usage":{"inputTokens":10,"outputTokens":5}}}');
    expect(turnCompletedUsage(done!)?.inputTokens).toBe(10);
  });
});
