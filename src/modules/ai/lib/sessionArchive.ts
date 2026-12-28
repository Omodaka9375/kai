/**
 * Client for the append-only, unclipped verbatim transcript archive
 * (`src-tauri/src/modules/session_archive.rs`).
 *
 * Every finalized session persist mirrors its turns here (fire-and-forget,
 * debounced by message fingerprint per session) so turns evicted by the 512 KB
 * LazyStore cap or clipped by MemoChain's 2,000-char chunk cap remain
 * retrievable verbatim via `session_search` and `session_read`.
 */

import type { UIMessage } from "@ai-sdk/react";
import { invoke } from "@tauri-apps/api/core";
import { djb2 } from "./hash";

export type ArchivedTurnEntry = {
  id: string;
  role: string;
  text: string;
  tools: string[];
  timestamp: string | null;
  fingerprint: string;
};

/** Per-session sent fingerprint cache so repeat persists only send new or
 *  updated messages across IPC. */
const sentFingerprints = new Map<string, Map<string, string>>();

/** Extract full, unclipped text + tool names from one UIMessage for the
 *  verbatim archive (unlike `extractTurnText` in sessionLog.ts, we do NOT
 *  clip tool outputs to 600 chars — we keep generous unclipped payloads up
 *  to a per-part safety ceiling so giant base64 blobs still cannot bloat disk). */
const MAX_ARCHIVE_TOOL_PART_CHARS = 16_000;

function compactArchivePart(val: unknown): string {
  if (val == null) return "";
  let s: string;
  if (typeof val === "string") {
    s = val;
  } else {
    try {
      s = JSON.stringify(val);
    } catch {
      return "";
    }
  }
  const trimmed = s.trim();
  if (!trimmed) return "";
  if (trimmed.length > MAX_ARCHIVE_TOOL_PART_CHARS) {
    return `${trimmed.slice(0, MAX_ARCHIVE_TOOL_PART_CHARS)}…[${trimmed.length - MAX_ARCHIVE_TOOL_PART_CHARS} chars elided]`;
  }
  return trimmed;
}

export function buildArchiveEntry(msg: UIMessage, index: number): ArchivedTurnEntry | null {
  if (!msg || typeof msg !== "object") return null;
  const id = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : `turn-${index}`;
  const role = typeof msg.role === "string" ? msg.role : "unknown";

  // STREAMING-SKIP (2026-12-03 freeze): never archive a message that is
  // still in flight. Persist flushes fire every ~300ms during a run, and the
  // old code archived the partial message each flush - its fingerprint
  // changed as parts streamed, so ONE growing assistant message was appended
  // 100-200+ times (~33 MB of duplicates per archive). Skipping the whole
  // message while any part is unresolved means the archive only ever sees
  // settled turns; the finalized version lands on the first idle flush.
  // The guard ALSO covers `state === "streaming"` (text/reasoning parts): a
  // streaming reply's parts are `streaming` (NOT `input-streaming`), so a run
  // that streams text for minutes used to pass this guard and archive its
  // growing message on EVERY ~300ms persist flush - 112 copies of one
  // assistant message (~32 MB exactly at the archive cap) in the real
  // 2026-12-28 transcript. One growing turn must never be archived.
  const earlyParts = Array.isArray(msg.parts) ? msg.parts : [];
  for (const rawPart of earlyParts) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const st = (rawPart as { state?: string }).state;
    if (st === "streaming" || st === "input-streaming" || st === "approval-requested") return null;
  }

  const meta = (msg as { metadata?: { createdAt?: unknown } }).metadata;
  let timestamp: string | null = null;
  if (typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt)) {
    timestamp = new Date(meta.createdAt).toISOString();
  } else if (typeof meta?.createdAt === "string" && meta.createdAt.trim()) {
    timestamp = meta.createdAt.trim();
  }

  const segments: string[] = [];
  const tools: string[] = [];
  const parts = Array.isArray(msg.parts) ? msg.parts : [];

  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const part = rawPart as Record<string, unknown>;
    const type = typeof part.type === "string" ? part.type : "";

    if (type === "text" && typeof part.text === "string") {
      const cleaned = part.text.replace(/<env>[\s\S]*?<\/env>\s*/g, "").trim();
      if (cleaned) segments.push(cleaned);
      continue;
    }

    if (type.startsWith("tool-") || type === "dynamic-tool") {
      const toolName =
        type === "dynamic-tool" && typeof part.toolName === "string"
          ? part.toolName
          : type.slice("tool-".length);
      if (toolName) tools.push(toolName);
      if (part.state === "input-streaming") continue;

      const pieces: string[] = [];
      if (part.input != null) {
        const s = compactArchivePart(part.input);
        if (s) pieces.push(`in=${s}`);
      }
      if (part.output != null) {
        const s = compactArchivePart(part.output);
        if (s) pieces.push(`out=${s}`);
      } else if (typeof part.errorText === "string" && part.errorText.trim()) {
        pieces.push(`err=${part.errorText.trim().slice(0, 2000)}`);
      }
      if (pieces.length > 0) {
        segments.push(`[tool:${toolName || "unknown"} ${pieces.join(" ")}]`);
      }
    }
  }

  const text = segments.join("\n").trim();
  if (!text) return null;
  const dedupTools = [...new Set(tools)];
  const fingerprint = `${role}:${text.length}:${djb2(text).toString(36)}`;
  return {
    id,
    role,
    text,
    tools: dedupTools,
    timestamp,
    fingerprint,
  };
}

/** Busy probe, INJECTED from chatStore at module init (chatStore -> sessions
 *  -> sessionArchive is the existing import direction; importing the store
 *  here would close the cycle). Returns true while the session's agent run is
 *  still active. Default: never busy (unit tests / non-store callers). */
let sessionBusyProbe: (sessionId: string) => boolean = () => false;

export function setSessionBusyProbe(probe: (sessionId: string) => boolean): void {
  sessionBusyProbe = probe;
}

/** Settle window for the newest message before it is archived. */
const TAIL_SETTLE_MS = 1500;

/** The newest message per session, held back while the run is busy. */
const pendingTails = new Map<string, ArchivedTurnEntry>();
const tailTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Push one delta batch (optimistically marked, reverted on IPC failure). */
function sendArchiveDelta(
  sessionId: string,
  sessionSent: Map<string, string>,
  delta: ArchivedTurnEntry[],
): void {
  // Optimistically mark sent; revert on IPC failure so the next flush retries.
  const prevValues = new Map<string, string | undefined>();
  for (const e of delta) {
    prevValues.set(e.id, sessionSent.get(e.id));
    sessionSent.set(e.id, e.fingerprint);
  }

  try {
    const req = invoke<number>("session_archive_append", {
      sessionId,
      entriesJson: JSON.stringify(delta),
    });
    if (req && typeof req.catch === "function") {
      void req.catch(() => {
        const current = sentFingerprints.get(sessionId);
        if (!current) return;
        for (const [id, prev] of prevValues) {
          if (prev === undefined) current.delete(id);
          else current.set(id, prev);
        }
      });
    }
  } catch {
    // Non-Tauri test environments where invoke throws synchronously.
  }
}

/** Arm (or re-arm) the timer that archives the held tail once the run settles. */
function armTailFlush(sessionId: string): void {
  const existing = tailTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    tailTimers.delete(sessionId);
    const tail = pendingTails.get(sessionId);
    // Still busy: keep holding and look again after another settle window.
    // The run's final persist flush also lands after idle and re-arms this.
    if (sessionBusyProbe(sessionId)) {
      armTailFlush(sessionId);
      return;
    }
    pendingTails.delete(sessionId);
    if (!tail) return;
    let sent = sentFingerprints.get(sessionId);
    if (!sent) {
      sent = new Map<string, string>();
      sentFingerprints.set(sessionId, sent);
    }
    if (sent.get(tail.id) === tail.fingerprint) return;
    sendArchiveDelta(sessionId, sent, [tail]);
  }, TAIL_SETTLE_MS);
  // Do not keep a Node/vitest process alive for a held tail.
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }
  tailTimers.set(sessionId, timer);
}

/** Fire-and-forget append of any new or updated messages to the Rust
 *  append-only transcript archive. Never throws; silently skips when running
 *  outside Tauri (e.g. unit tests without IPC). */
export function archiveSessionMessages(
  sessionId: string,
  messages: readonly UIMessage[],
): void {
  if (!sessionId || !Array.isArray(messages) || messages.length === 0) return;

  let sessionSent = sentFingerprints.get(sessionId);
  if (!sessionSent) {
    sessionSent = new Map<string, string>();
    sentFingerprints.set(sessionId, sessionSent);
  }

  const delta: ArchivedTurnEntry[] = [];
  let heldTail: ArchivedTurnEntry | null = null;
  for (let i = 0; i < messages.length; i++) {
    const entry = buildArchiveEntry(messages[i]!, i);
    if (!entry) continue;
    // TAIL HOLD (2026-12-28 freeze): an agent turn is ONE assistant message
    // that keeps growing across steps (settled parts, no `streaming` state),
    // so the state-based skip above never fires and every ~300 ms flush
    // appended a fresh full copy — 13 copies of a 300 KB message = 4 MB per
    // turn, each requiring a quadratic scrub in Rust. The newest assistant
    // message is therefore held back while the run is busy and archived ONCE
    // after it settles (or the moment a newer message makes it non-tail).
    if (i === messages.length - 1 && entry.role === "assistant" && sessionBusyProbe(sessionId)) {
      heldTail = entry;
      continue;
    }
    if (sessionSent.get(entry.id) === entry.fingerprint) continue;
    delta.push(entry);
  }
  if (delta.length > 0) sendArchiveDelta(sessionId, sessionSent, delta);
  // A sent entry supersedes any held snapshot of the SAME message: without
  // this, the settle timer would later append its older (shorter) copy on top
  // of the fresher one that just went out.
  const held = pendingTails.get(sessionId);
  if (held && delta.some((e) => e.id === held.id)) {
    pendingTails.delete(sessionId);
    const t = tailTimers.get(sessionId);
    if (t) clearTimeout(t);
    tailTimers.delete(sessionId);
  }
  if (heldTail) {
    pendingTails.set(sessionId, heldTail);
    armTailFlush(sessionId);
  }
}

/** Read all archived turns for a session (returns [] if unavailable or empty). */
export async function readArchivedSessionTurns(
  sessionId: string,
): Promise<ArchivedTurnEntry[]> {
  if (!sessionId) return [];
  try {
    const rows = await invoke<ArchivedTurnEntry[]>("session_archive_read", {
      sessionId,
    });
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** Bounded archive search result (Rust `session_archive_grep`). Only the
 *  matched latest-version entries cross IPC plus the deduped id order. */
export type ArchivedGrepResult = {
  hits: Array<{ seq: number; entry: ArchivedTurnEntry }>;
  order: string[];
  totalBytes: number;
  scannedBytes: number;
  truncated: boolean;
};

/**
 * Bounded search over one session's transcript archive WITHOUT pulling the
 * whole file across IPC (2026-12-17 perf fix). The Rust side scans the JSONL
 * (byte-budgeted via maxBytes, 0 = unlimited), keeps only the latest version
 * per message id, and returns just the entries whose latest text contains
 * ANY of the terms. Returns null when the IPC is unavailable (unit tests,
 * non-Tauri) so the caller can fall back to the unbounded read path.
 */
export async function grepArchivedSessionTurns(
  sessionId: string,
  terms: string[],
  maxBytes = 0,
): Promise<ArchivedGrepResult | null> {
  if (!sessionId || !Array.isArray(terms) || terms.length === 0) return null;
  try {
    const res = await invoke<ArchivedGrepResult>("session_archive_grep", {
      sessionId,
      terms,
      maxBytes,
    });
    if (!res || !Array.isArray(res.hits) || !Array.isArray(res.order)) {
      return null;
    }
    return res;
  } catch {
    return null;
  }
}

/** Delete a session's archive (call on session deletion). */
export function clearSessionArchive(sessionId: string): void {
  if (!sessionId) return;
  sentFingerprints.delete(sessionId);
  pendingTails.delete(sessionId);
  const pendingTimer = tailTimers.get(sessionId);
  if (pendingTimer) clearTimeout(pendingTimer);
  tailTimers.delete(sessionId);
  try {
    const req = invoke("session_archive_clear", { sessionId });
    if (req && typeof req.catch === "function") {
      void req.catch(() => {});
    }
  } catch {
    // Non-Tauri test environments.
  }
}
