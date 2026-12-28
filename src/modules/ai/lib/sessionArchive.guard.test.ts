import type { UIMessage } from "@ai-sdk/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(
  async (_cmd: string, _args?: { sessionId?: string; entriesJson?: string }) => 0,
);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: { sessionId?: string; entriesJson?: string }) =>
    invokeMock(cmd, args),
}));

import { archiveSessionMessages, buildArchiveEntry, setSessionBusyProbe } from "./sessionArchive";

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

// 2026-12-28 freeze: an agent turn is ONE assistant message that keeps
// growing across steps (settled parts, no `streaming` state), so every ~300ms
// persist flush archived a fresh full copy — 13 copies of a 300 KB message in
// one observed turn. The newest assistant message must be held back while the
// run is busy and archived once after it settles.
describe("archive tail hold", () => {
  afterEach(() => {
    setSessionBusyProbe(() => false);
    vi.useRealTimers();
    invokeMock.mockClear();
  });

  const msg = (id: string, text: string, role: "user" | "assistant" = "assistant") =>
    ({
      id,
      role,
      parts: [{ type: "text", text, state: "done" }],
    }) as unknown as UIMessage;

  const appended = () =>
    invokeMock.mock.calls.filter((c) => c[0] === "session_archive_append");

  const entriesOf = (call: { 1?: { entriesJson?: string } } | undefined) =>
    JSON.parse(String(call?.[1]?.entriesJson ?? "[]")) as { id: string; text: string }[];

  it("holds the newest assistant message while the run is busy", () => {
    vi.useFakeTimers();
    setSessionBusyProbe(() => true);
    const sid = "s-tail-busy";
    const messages = [msg("u1", "hi", "user"), msg("a1", "part one")];
    for (let i = 0; i < 5; i++) {
      messages[1] = msg("a1", `part one ${i}`);
      archiveSessionMessages(sid, messages);
    }
    // The user turn went through; the growing assistant tail never did.
    const sent = appended();
    expect(sent.length).toBe(1);
    expect(entriesOf(sent[0]).map((e) => e.id)).toEqual(["u1"]);
  });

  it("flushes the held tail once the run goes idle", () => {
    vi.useFakeTimers();
    let busy = true;
    setSessionBusyProbe(() => busy);
    const sid = "s-tail-idle";
    const messages = [msg("u2", "hi", "user"), msg("a2", "final answer")];
    archiveSessionMessages(sid, messages);
    expect(appended().length).toBe(1); // user turn only

    busy = false;
    vi.advanceTimersByTime(2000);
    const sent = appended();
    expect(sent.length).toBe(2);
    const payload = entriesOf(sent[1]);
    expect(payload[0]?.id).toBe("a2");
    expect(payload[0]?.text).toContain("final answer");
  });

  it("a sent fresher copy cancels the stale held snapshot", () => {
    vi.useFakeTimers();
    let busy = true;
    setSessionBusyProbe(() => busy);
    const sid = "s-tail-supersede";
    const messages = [msg("u3", "hi", "user"), msg("a3", "v1")];
    archiveSessionMessages(sid, messages); // a3 held as "v1"
    expect(appended().length).toBe(1);

    // Run ends, tail "v1" is flushed... but a newer version gets sent first
    // (e.g. a later flush runs after idle). The stale snapshot must not land
    // on top of the fresher one.
    busy = false;
    archiveSessionMessages(sid, [msg("u3", "hi", "user"), msg("a3", "v2 final")]);
    const afterFresh = appended().length;
    expect(afterFresh).toBe(2);
    vi.advanceTimersByTime(3000);
    expect(appended().length).toBe(afterFresh);
  });
});
