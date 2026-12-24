import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 2026-12-24 freeze regression guard — session messages live in PER-SESSION
 * files, not inside the shared `kai-sessions-<hash>.json` store.
 *
 * Why: tauri-plugin-store rewrites the WHOLE store file on every save(), and a
 * project with 50 sessions reached 20-53 MB (measured 0.35 s per write vs a
 * 300 ms debounce). Streaming in several Workspaces projects at once kept the
 * IPC workers permanently busy and KAI stalled ("not responding").
 *
 * The contract these pins protect:
 *  - message blobs go through the Rust `session_messages_*` commands;
 *  - no code writes a `messages:<id>` key into a store anymore;
 *  - cross-scope message re-routing is gone (the file is keyed by session id);
 *  - Rust keeps a hard whisper-cli timeout so a hung decode cannot leak.
 */

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const SESSIONS = read("./sessions.ts");
const VOICE = read("../../../../src-tauri/src/modules/voice.rs");
const RUST_MSG = read(
  "../../../../src-tauri/src/modules/session_messages.rs",
);
const RECORDING = read(
  "../hooks/useWhisperRecording.ts",
);

describe("session messages live in per-session files", () => {
  it("writes/reads blobs through the session_messages_* commands", () => {
    expect(SESSIONS).toContain('const FILE_KEYS = "session_messages"');
    expect(SESSIONS).toContain("${FILE_KEYS}_read");
    expect(SESSIONS).toContain("${FILE_KEYS}_write");
    expect(SESSIONS).toContain("${FILE_KEYS}_delete");
  });

  it("no longer writes a messages:<id> key into the store", () => {
    // `messagesKey` may only be READ / DELETE for the one-time legacy
    // migration — never `store.set(messagesKey(...))`.
    expect(SESSIONS).not.toMatch(/\.set\(\s*messagesKey\(/);
    expect(SESSIONS).not.toMatch(/scoped\.set\(\s*messagesKey\(/);
  });

  it("has no cross-scope save() of a message blob (the 53 MB rewrite)", () => {
    // The old path: scopedStore(...).set(messagesKey(id)).save() on every
    // background flush. Per-session files key by session id, so that is gone.
    expect(SESSIONS).not.toContain("await s.save()");
    const start = SESSIONS.indexOf("async function writePreparedMessages");
    expect(start).toBeGreaterThan(-1);
    const body = SESSIONS.slice(start, start + 900);
    expect(body).not.toContain("scopedStore");
    expect(body).not.toContain("save()");
    expect(body).toContain("queueBlobWrite");
  });

  it("serializes blob writes per session (overlapping flushes cannot race)", () => {
    expect(SESSIONS).toContain("const writeChains = new Map<string, Promise<void>>();");
    expect(SESSIONS).toContain("function queueBlobWrite");
    expect(RUST_MSG).toContain("WRITE_LOCKS");
    expect(RUST_MSG).toContain("TMP_SEQ");
    // The blob temp name must be unique per write — a shared `<id>.json.tmp`
    // is what caused `rename ... os error 2` on 2026-12-24. The ONE remaining
    // fixed-name temp is the boot sweep's store rewrite (single-threaded, runs
    // before the webview loads).
    expect(RUST_MSG).toContain("TMP_SEQ.fetch_add");
    const fixedTemps = RUST_MSG.split('with_extension("json.tmp")').length - 1;
    expect(fixedTemps).toBe(1);
  });

  it("still keeps the empty-overwrite guard (both homes)", () => {
    expect(SESSIONS).toContain("refuseEmptyOverwrite");
    expect(SESSIONS).toContain("const hadContent = Array.isArray(existing) && existing.length > 0;");
    expect(SESSIONS).toContain("if (!hadContent) return false;");
  });

  it("Rust module pins the atomic write, the size cap and the boot sweep", () => {
    expect(RUST_MSG).toContain("MAX_BLOB_BYTES");
    expect(RUST_MSG).toContain("rename");
    expect(RUST_MSG).toContain("session_messages_read");
    expect(RUST_MSG).toContain("session_messages_write");
    expect(RUST_MSG).toContain("session_messages_delete");
    expect(RUST_MSG).toContain("pub fn sweep_legacy_store_blobs");
    // The sweep runs at boot before the webview loads.
    const LIB = read("../../../../src-tauri/src/lib.rs");
    expect(LIB).toContain("sweep_legacy_store_blobs");
    expect(LIB).toContain("session_messages::session_messages_read");
  });

  it("legacy store files with messages: keys are migrated, not dropped", () => {
    expect(RUST_MSG).toContain('starts_with("messages:")');
    expect(RUST_MSG).toContain("if already || write_core(&local, id, &json).is_ok()");
  });
});

describe("whisper-cli has a hard timeout (no leaked child / temp WAV)", () => {
  it("kills the child at the deadline instead of waiting forever", () => {
    expect(VOICE).toContain("WHISPER_TIMEOUT_SECS");
    expect(VOICE).toContain("child.kill()");
    expect(VOICE).toContain("try_wait()");
    expect(VOICE).not.toMatch(/wait_with_output\(\)\s*\n?\s*\.map_err\(\|e\| format!\("whisper-cli run/);
  });

  it("drains both pipes on reader threads so a full stderr cannot deadlock", () => {
    expect(VOICE).toContain("out_thread.join()");
    expect(VOICE).toContain("err_thread.join()");
  });

  it("the timeout sits below the frontend's 120 s so the kill fires first", () => {
    const m = /WHISPER_TIMEOUT_SECS:\s*u64\s*=\s*(\d+)/.exec(VOICE);
    expect(m).toBeTruthy();
    expect(Number(m![1])).toBeLessThan(120);
  });

  it("removes the temp WAV on every exit path", () => {
    // remove_file(&tmp_wav) must be OUTSIDE the inner closure so an early
    // error return still cleans up.
    const idx = VOICE.indexOf("std::fs::remove_file(&tmp_wav)");
    expect(idx).toBeGreaterThan(-1);
    expect(VOICE.slice(idx - 200, idx)).toContain("})();");
  });

  it("caps one local recording so a huge WAV cannot reach whisper.cpp", () => {
    expect(RECORDING).toContain("LOCAL_RECORDING_CAP_S");
    expect(RECORDING).toContain("LOCAL_RECORDING_CAP_SAMPLES");
    expect(RECORDING).toContain("stopLocalRef.current?.()");
  });
});
