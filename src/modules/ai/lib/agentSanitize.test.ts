/**
 * Regression tests for the two 2026-12-29 request-poisoning fixes, driven
 * against the REAL exported sanitizers in agent.ts (not mirrors):
 *
 *  1. Duplicate tool-call ids: a mid-stream injection used to duplicate the
 *     in-flight assistant message (the SDK pushes instead of replacing when
 *     the last message changed id), so one assistant message with its tool
 *     calls and results existed twice. Local chat templates (nemochonk /
 *     mistral family) reject the whole request with 400 "Duplicate tool call
 *     id in tool results" — reproduced end-to-end against the live endpoint.
 *     sanitizeModelMessages must drop the duplicate copy / duplicate results.
 *
 *  2. Reasoning-only assistant BLOCKS: convertToModelMessages splits a UI
 *     assistant message at every step-start into separate model messages, so
 *     a step that died after only reasoning became `content: null` +
 *     reasoning_content, no text, no tool_calls — the 400 "Assistant message
 *     must have either content or tool_calls, but not none." stripIncomplete-
 *     ToolCalls must drop reasoning-only blocks, not just whole messages.
 */
import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import {
  sanitizeModelMessages,
  stripIncompleteToolCalls,
} from "./agent";

const userMsg = (id: string, text: string): UIMessage =>
  ({ id, role: "user", parts: [{ type: "text", text }] }) as UIMessage;

const toolPart = (id: string, opts: { state?: string; text?: string } = {}) => ({
  type: "tool-read_file",
  toolCallId: id,
  state: opts.state ?? "output-available",
  input: { path: "x" },
  output: { ok: true },
  ...(opts.text ? { text: opts.text } : {}),
});

describe("stripIncompleteToolCalls — reasoning-only blocks (2026-12-29)", () => {
  it("drops a reasoning-only step block inside a longer assistant message", () => {
    const history: UIMessage[] = [
      userMsg("u1", "go"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "thinking about it" },
          { type: "text", text: "first step" },
          toolPart("call_1"),
          // second step died after reasoning only
          { type: "step-start" },
          { type: "reasoning", text: "still thinking, no output" },
        ],
      } as unknown as UIMessage,
    ];
    const out = stripIncompleteToolCalls(history);
    expect(out).toHaveLength(2);
    const parts = out[1]!.parts as Array<{ type?: string; text?: string }>;
    // The reasoning-only block is gone, the earlier step survives.
    expect(parts.some((p) => p.type === "text")).toBe(true);
    expect(parts.some((p) => p.type === "tool-read_file")).toBe(true);
    // Only the FIRST step's reasoning remains (its block had real content).
    const reasoning = parts.filter((p) => p.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]!.text).toBe("thinking about it");
  });

  it("keeps a step whose reasoning precedes visible text or a tool call", () => {
    const history: UIMessage[] = [
      userMsg("u1", "go"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "answer" },
          toolPart("call_1"),
        ],
      } as unknown as UIMessage,
    ];
    const out = stripIncompleteToolCalls(history);
    expect(out).toHaveLength(2);
    const parts = out[1]!.parts as Array<{ type?: string }>;
    expect(parts.filter((p) => p.type === "reasoning")).toHaveLength(1);
    expect(parts.filter((p) => p.type === "step-start")).toHaveLength(1);
  });

  it("drops a message whose ONLY block was reasoning-only", () => {
    const history: UIMessage[] = [
      userMsg("u1", "go"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "only thinking" },
        ],
      } as unknown as UIMessage,
    ];
    const out = stripIncompleteToolCalls(history);
    expect(out).toHaveLength(1);
    expect(out[0]!.role).toBe("user");
  });
});

describe("sanitizeModelMessages — duplicate tool-call ids (2026-12-29)", () => {
  const call = (id: string) => ({
    type: "tool-call" as const,
    toolCallId: id,
    toolName: "read_file",
    input: { path: "x" },
  });
  const result = (id: string, text: string) => ({
    type: "tool-result" as const,
    toolCallId: id,
    toolName: "read_file",
    output: { type: "text" as const, value: text },
  });

  it("drops the duplicate assistant copy and duplicate results", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [call("call_1")] },
      { role: "tool", content: [result("call_1", "first")] },
      // duplicated copy (the SDK push-vs-replace bug) wedged around a message
      { role: "user", content: "injected mid-run" },
      { role: "assistant", content: [call("call_1")] },
      { role: "tool", content: [result("call_1", "second copy")] },
      { role: "user", content: "next" },
    ] as unknown as Parameters<typeof sanitizeModelMessages>[0];

    const out = sanitizeModelMessages(messages);
    const callIds: string[] = [];
    const resultIds: string[] = [];
    for (const m of out) {
      if (!Array.isArray(m.content)) continue;
      for (const p of m.content as Array<{ type?: string; toolCallId?: string }>) {
        if (p.type === "tool-call") callIds.push(p.toolCallId!);
        if (p.type === "tool-result") resultIds.push(p.toolCallId!);
      }
    }
    // No duplicate call / result ids survive.
    expect(new Set(callIds).size).toBe(callIds.length);
    expect(new Set(resultIds).size).toBe(resultIds.length);
    // The injected user message and the trailing user message survive.
    expect(out.filter((m) => m.role === "user")).toHaveLength(3);
    expect(callIds).toHaveLength(1);
    expect(resultIds).toHaveLength(1);
  });

  it("keeps a message that mixes duplicate and fresh calls, dropping only the duplicate call", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [call("call_1")] },
      { role: "tool", content: [result("call_1", "first")] },
      { role: "assistant", content: [call("call_1"), call("call_2")] },
      { role: "tool", content: [result("call_1", "dup"), result("call_2", "fresh")] },
    ] as unknown as Parameters<typeof sanitizeModelMessages>[0];

    const out = sanitizeModelMessages(messages);
    const callIds: string[] = [];
    const resultIds: string[] = [];
    for (const m of out) {
      if (!Array.isArray(m.content)) continue;
      for (const p of m.content as Array<{ type?: string; toolCallId?: string }>) {
        if (p.type === "tool-call") callIds.push(p.toolCallId!);
        if (p.type === "tool-result") resultIds.push(p.toolCallId!);
      }
    }
    expect(callIds.sort()).toEqual(["call_1", "call_2"]);
    expect(resultIds.sort()).toEqual(["call_1", "call_2"]);
  });

  it("leaves a healthy tool-call history untouched", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [call("call_a")] },
      { role: "tool", content: [result("call_a", "ok")] },
      { role: "assistant", content: [call("call_b")] },
      { role: "tool", content: [result("call_b", "ok")] },
    ] as unknown as Parameters<typeof sanitizeModelMessages>[0];
    const out = sanitizeModelMessages(messages);
    expect(out).toHaveLength(5);
  });
});
