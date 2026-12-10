import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { estimateContextTokens } from "./contextTokens";

function mediaMessage(base64: string): UIMessage {
  return {
    id: "m1",
    role: "assistant",
    parts: [
      {
        type: "tool-generate_video",
        toolCallId: "call-1",
        state: "output-available",
        input: { prompt: "a field" },
        output: {
          type: "video",
          provider: "google",
          base64,
          durationSeconds: 8,
          savedPath: "C:/media/field.mp4",
        },
      } as unknown as UIMessage["parts"][number],
    ],
  };
}

describe("media-aware context estimate", () => {
  it("counts a generated-media summary, not raw preview bytes", () => {
    const base64 = "A".repeat(5_000_000);
    const messages = [mediaMessage(base64)];
    expect(estimateContextTokens(messages)).toBeLessThan(1_000);
    expect(JSON.stringify(messages)).toContain(base64);
  });

  it("leaves ordinary tool output accounting unchanged", () => {
    const messages = [{
      id: "m1",
      role: "assistant",
      parts: [{ type: "tool-grep", input: { pattern: "abc" }, output: { result: "1234" } }],
    } as unknown as UIMessage];
    const part = messages[0]!.parts[0] as { input: unknown; output: unknown };
    const chars = JSON.stringify(part.input).length + JSON.stringify(part.output).length;
    expect(estimateContextTokens(messages)).toBe(Math.ceil(chars / 4));
  });

  // TAIL CACHE (2026-12-10 menu-lag fix): the last message used to be
  // re-stringified on EVERY call; CardContextRing re-estimates on a 1s tick
  // per open project. The cached tail must still track streaming flushes
  // (new object) and in-place part growth (lastPart identity / text length).
  it("caches the settled tail but recomputes on a streaming flush or in-place growth", () => {
    const tail = {
      id: "m1",
      role: "assistant",
      parts: [{ type: "text", text: "hello" }],
    } as unknown as UIMessage;
    const messages = [tail];
    const settled = estimateContextTokens(messages);
    // Same tail object, unchanged: served from the cache, same value.
    expect(estimateContextTokens(messages)).toBe(settled);

    // Streaming flush: the SDK replaces the tail with a fresh object.
    const flushed = { ...tail, parts: [{ type: "text", text: "hello world" }] } as unknown as UIMessage;
    expect(estimateContextTokens([flushed])).toBeGreaterThan(settled);

    // Hypothetical in-place growth: same tail object, same last part
    // identity is impossible to fake cheaply, so grow the text via a new
    // part object appended to the SAME message - the lastPart identity
    // check must force a recompute, never a stale count.
    const inPlace = tail as unknown as { parts: Array<{ type: string; text: string }> };
    inPlace.parts = [{ type: "text", text: "hello".repeat(100) }];
    expect(estimateContextTokens(messages)).toBeGreaterThan(settled);
  });
});
