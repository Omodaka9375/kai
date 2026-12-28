import type { UIMessage } from "@ai-sdk/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => 0) }));

import { buildArchiveEntry } from "./sessionArchive";

/** 2026-12-28 freeze: a run that is still streaming text had parts with
 *  `state: "streaming"` (not "input-streaming"), so the archive guard let it
 *  through and the growing message was appended on EVERY ~300ms persist flush
 *  (observed: one assistant message appended 300x = 32 MB archive until the
 *  cap silently froze appends). Streaming parts must never be archived. */
describe("buildArchiveEntry streaming skip", () => {
  it("skips an assistant message with a streaming text part", () => {
    const msg = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "partial...", state: "streaming" },
      ],
    } as unknown as UIMessage;
    expect(buildArchiveEntry(msg, 0)).toBeNull();
  });

  it("skips an assistant message with a streaming reasoning part", () => {
    const msg = {
      id: "m2",
      role: "assistant",
      parts: [{ type: "reasoning", text: "thinking...", state: "streaming" }],
    } as unknown as UIMessage;
    expect(buildArchiveEntry(msg, 0)).toBeNull();
  });

  it("archives a finalized assistant message", () => {
    const msg = {
      id: "m3",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "done", state: "done" },
      ],
    } as unknown as UIMessage;
    const entry = buildArchiveEntry(msg, 0);
    expect(entry).not.toBeNull();
    expect(entry?.text).toContain("done");
  });
});
