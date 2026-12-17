/**
 * Closed-loop search and verbatim turn-window reader over project chat sessions.
 *
 * Implements the "deferred compression" retrieval layer for KAI: instead of
 * relying purely on lossy summaries or open-loop top-K injection, the agent
 * can list, search (identifier-aware BM25-like lexical scoring), and read exact
 * turn slices across the current project's persisted sessions and the live
 * uncompacted/folded history of the active session.
 *
 * Pure helpers (`extractTurnText`, `scoreTurn`, `searchSessionsInMemory`,
 * `readSessionWindow`) are exported without Tauri/store side effects so unit
 * tests exercise the exact ranking, slicing, and scoping logic directly.
 */

import type { UIMessage } from "@ai-sdk/react";
import type { WorkspaceEnv } from "@/modules/workspace/env";
import { normalizeWorkspacePath } from "./workspacePath";
import {
  loadAllForRoot,
  loadMessages,
  loadMessagesForRoot,
  type SessionMeta,
} from "./sessions";
import {
  getChat,
  isGhostSession,
  useChatStore,
} from "../store/chatStore";
import {
  grepArchivedSessionTurns,
  readArchivedSessionTurns,
  type ArchivedTurnEntry,
} from "./sessionArchive";

const MAX_SNIPPET_CHARS = 320;
const DEFAULT_MAX_TURN_CHARS = 4_000;
const MAX_TOTAL_READ_CHARS = 24_000;
const MAX_SEARCH_SESSIONS = 40;
/** Aggregate archive-scan budget for ONE search (2026-12-17 bounded search):
 *  split evenly across the target sessions. A project with 40 x 32 MB
 *  archives would otherwise scan >1 GB of JSONL on every `session_search`.
 *  Per-session floor 1 MB, total 96 MB - fast enough to never stall the app. */
const MAX_SEARCH_SCAN_BYTES_TOTAL = 96 * 1024 * 1024;
const MIN_SEARCH_SCAN_BYTES_PER_SESSION = 1024 * 1024;
const MAX_SEARCH_LIMIT = 25;
const MAX_READ_WINDOW = 40;

export type ProjectSessionScope = {
  workspaceRoot: string | null;
  workspaceEnv?: WorkspaceEnv;
  currentSessionId?: string | null;
};

export type SessionSummaryRow = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  current: boolean;
  pinned?: boolean;
};

export type SessionSearchHit = {
  sessionId: string;
  sessionTitle: string;
  turnIndex: number;
  role: string;
  timestamp: string | null;
  score: number;
  snippet: string;
  currentSession: boolean;
};

export type SessionTurnView = {
  turnIndex: number;
  role: string;
  timestamp: string | null;
  text: string;
  tools?: string[];
  truncated?: boolean;
};

export type SessionReadResult = {
  sessionId: string;
  title: string;
  totalTurns: number;
  fromTurn: number;
  toTurn: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  turns: SessionTurnView[];
};

function envMatches(
  a: WorkspaceEnv | undefined,
  b: WorkspaceEnv | undefined,
): boolean {
  const ak = a?.kind ?? "local";
  const bk = b?.kind ?? "local";
  if (ak !== bk) return false;
  if (ak === "wsl" && bk === "wsl") {
    return (
      (a as { distro?: string }).distro === (b as { distro?: string }).distro
    );
  }
  return true;
}

/**
 * Filter a session list to the owning project's workspace root + environment.
 * Mirrors the scoping rule in `sessions.ts saveSessionsList` so a project's
 * agent never reads another open project's transcripts.
 */
export function filterProjectSessions(
  sessions: readonly SessionMeta[],
  scope: ProjectSessionScope,
): SessionMeta[] {
  const targetRoot = normalizeWorkspacePath(scope.workspaceRoot);
  return sessions.filter((s) => {
    if (!s || !s.id) return false;
    if (s.id === scope.currentSessionId) return true;
    if (isGhostSession(s)) return false;
    const sRoot = normalizeWorkspacePath(s.workspaceRoot);
    if (targetRoot == null) return sRoot == null;
    return sRoot === targetRoot && envMatches(s.workspaceEnv, scope.workspaceEnv);
  });
}

/**
 * Identifier-aware tokenizer matching `chunks.rs` spirit: preserves paths,
 * snake_case, hyphenated IDs, host:port pairs, and word#number pairs so exact
 * symbols, error codes, and ports rank above generic prose overlap.
 */
export function tokenizeSearchText(text: string): string[] {
  const spans: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!.toLowerCase();
    const ok =
      (ch >= "a" && ch <= "z") ||
      (ch >= "0" && ch <= "9") ||
      ch === "_" ||
      ch === "." ||
      ch === "/" ||
      ch === ":" ||
      ch === "-";
    if (ok) {
      cur += ch;
    } else if (cur.length > 0) {
      spans.push(cur);
      cur = "";
    }
  }
  if (cur.length > 0) spans.push(cur);

  const trimPunct = (s: string) => s.replace(/^[._:/-]+|[._:/-]+$/g, "");
  const hasDigit = (s: string) => /[0-9]/.test(s);
  const allDigits = (s: string) => /^[0-9]+$/.test(s);

  const out: string[] = [];
  const stripped: string[] = [];
  for (const raw of spans) {
    const s = trimPunct(raw);
    if (!s) continue;
    if (s.length >= 2 || hasDigit(s)) {
      stripped.push(s);
      out.push(s);
      // Split composite identifiers (paths, snake_case, host:port, kebab-case)
      // so both the full identifier AND its sub-tokens match.
      if (/[_./:-]/.test(s)) {
        for (const piece of s.split(/[_./:-]+/)) {
          if (piece.length >= 2 || hasDigit(piece)) {
            out.push(piece);
          }
        }
      }
    }
  }

  for (let i = 0; i + 1 < stripped.length; i++) {
    const a = stripped[i]!;
    const b = stripped[i + 1]!;
    if (allDigits(a) && !allDigits(b)) out.push(`${b}#${a}`);
    else if (allDigits(b) && !allDigits(a)) out.push(`${a}#${b}`);
  }
  return out;
}

function isIdentToken(tok: string): boolean {
  return /[0-9_./:#-]/.test(tok);
}

/** Extract compact, human-readable text + invoked tool names from a UIMessage. */
export function extractTurnText(
  msg: UIMessage,
  opts?: { includeToolOutputs?: boolean; maxToolChars?: number },
): { text: string; tools: string[]; timestamp: string | null } {
  const includeToolOutputs = opts?.includeToolOutputs ?? true;
  const maxToolChars = opts?.maxToolChars ?? 600;
  const segments: string[] = [];
  const tools: string[] = [];

  const meta = (msg as { metadata?: { createdAt?: unknown } }).metadata;
  let timestamp: string | null = null;
  if (typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt)) {
    timestamp = new Date(meta.createdAt).toISOString();
  } else if (typeof meta?.createdAt === "string" && meta.createdAt.trim()) {
    timestamp = meta.createdAt.trim();
  }

  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const part = rawPart as Record<string, unknown>;
    const type = typeof part.type === "string" ? part.type : "";

    if (type === "text" && typeof part.text === "string") {
      // Strip injected <env> blocks so searches don't false-match boilerplate.
      const cleaned = part.text
        .replace(/<env>[\s\S]*?<\/env>\s*/g, "")
        .trim();
      if (cleaned) segments.push(cleaned);
      continue;
    }

    if (type.startsWith("tool-") || type === "dynamic-tool") {
      const toolName =
        type === "dynamic-tool" && typeof part.toolName === "string"
          ? part.toolName
          : type.slice("tool-".length);
      if (toolName) tools.push(toolName);
      if (!includeToolOutputs) continue;

      const summaryPieces: string[] = [];
      if (part.input != null) {
        const inputStr = compactSerialize(part.input, Math.min(240, maxToolChars));
        if (inputStr) summaryPieces.push(`in=${inputStr}`);
      }
      if (part.output != null) {
        const outStr = compactSerialize(part.output, maxToolChars);
        if (outStr) summaryPieces.push(`out=${outStr}`);
      } else if (typeof part.errorText === "string" && part.errorText.trim()) {
        summaryPieces.push(`err=${part.errorText.trim().slice(0, maxToolChars)}`);
      }
      if (summaryPieces.length > 0) {
        segments.push(`[tool:${toolName || "unknown"} ${summaryPieces.join(" ")}]`);
      }
    }
  }

  return {
    text: segments.join("\n").trim(),
    tools: [...new Set(tools)],
    timestamp,
  };
}

function compactSerialize(val: unknown, maxChars: number): string {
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
  const single = s.replace(/\s+/g, " ").trim();
  if (!single) return "";
  return single.length > maxChars
    ? `${single.slice(0, maxChars)}…`
    : single;
}

/** Build a centered snippet around the strongest query match in `text`. */
function buildSnippet(
  text: string,
  queryLower: string,
  queryTokens: string[],
  maxChars = MAX_SNIPPET_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const lower = text.toLowerCase();
  let matchPos = lower.indexOf(queryLower);
  if (matchPos < 0) {
    // Prefer identifier tokens first so the snippet lands on the exact symbol.
    const ordered = [...queryTokens].sort(
      (a, b) => Number(isIdentToken(b)) - Number(isIdentToken(a)) || b.length - a.length,
    );
    for (const tok of ordered) {
      const idx = lower.indexOf(tok);
      if (idx >= 0) {
        matchPos = idx;
        break;
      }
    }
  }
  if (matchPos < 0) {
    return `${text.slice(0, maxChars)}…`;
  }
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, matchPos - Math.floor(half * 0.6));
  const end = Math.min(text.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

export function parseDateBound(
  raw: string | undefined,
  endOfDay: boolean,
): number | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  // Date-only YYYY-MM-DD: treat `after` as start of day UTC, `before` as end of day UTC.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(endOfDay ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`);
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * Pure in-memory search over already-loaded session transcripts.
 * Scores each turn with exact-phrase bonus + token coverage + identifier boost
 * + slight recency tie-breaker.
 *
 * `turnIndices` (optional, 2026-12-17 perf fix): when the messages array is a
 * SPARSE subset (bounded archive grep returns only matched entries), the real
 * turn index per entry comes from this parallel array instead of the loop
 * position. Falls back to the array position when absent.
 */
export function searchSessionsInMemory(
  sessions: Array<{
    meta: SessionMeta;
    messages: UIMessage[];
    turnIndices?: number[];
  }>,
  opts: {
    query: string;
    currentSessionId?: string | null;
    role?: "user" | "assistant" | "all";
    limit?: number;
  },
): SessionSearchHit[] {
  const query = opts.query.trim();
  if (!query) return [];
  const queryLower = query.toLowerCase();
  const queryTokens = [...new Set(tokenizeSearchText(query))];
  const identTokens = queryTokens.filter(isIdentToken);
  const limit = Math.max(1, Math.min(opts.limit ?? 10, MAX_SEARCH_LIMIT));
  const roleFilter = opts.role ?? "all";

  const hits: SessionSearchHit[] = [];

  for (const { meta, messages, turnIndices } of sessions) {
    const isCurrent = meta.id === opts.currentSessionId;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const turnIndex = turnIndices?.[i] ?? i;
      if (roleFilter !== "all" && msg.role !== roleFilter) continue;
      const extracted = extractTurnText(msg, { includeToolOutputs: true });
      if (!extracted.text) continue;

      const lower = extracted.text.toLowerCase();
      const exactPhrase = lower.includes(queryLower);

      const docTokens = new Set(tokenizeSearchText(extracted.text));
      let matchedTokens = 0;
      let matchedIdents = 0;
      for (const tok of queryTokens) {
        if (docTokens.has(tok) || lower.includes(tok)) {
          matchedTokens++;
          if (isIdentToken(tok)) matchedIdents++;
        }
      }

      if (!exactPhrase && matchedTokens === 0) continue;
      // Multi-word queries with no phrase match and only 1 weak non-ident hit
      // are usually noise when >=3 query terms exist; still allow if ident hit.
      const coverage =
        queryTokens.length > 0 ? matchedTokens / queryTokens.length : 1;
      if (
        !exactPhrase &&
        queryTokens.length >= 3 &&
        matchedIdents === 0 &&
        coverage < 0.4
      ) {
        continue;
      }

      const identScore =
        identTokens.length > 0 ? matchedIdents / identTokens.length : 0;
      // Length damping keeps giant tool outputs from swamping concise turns.
      const lenNorm = 1 / (1 + Math.log10(1 + extracted.text.length / 800));
      const score =
        (exactPhrase ? 2.0 : 0) +
        coverage * 1.5 +
        identScore * 1.2 +
        lenNorm * 0.25 +
        (isCurrent ? 0.05 : 0);

      hits.push({
        sessionId: meta.id,
        sessionTitle: meta.title,
        turnIndex,
        role: msg.role,
        timestamp: extracted.timestamp,
        score: Math.round(score * 1000) / 1000,
        snippet: buildSnippet(extracted.text, queryLower, queryTokens),
        currentSession: isCurrent,
      });
    }
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (b.currentSession ? 1 : 0) - (a.currentSession ? 1 : 0) ||
      b.turnIndex - a.turnIndex,
  );
  return hits.slice(0, limit);
}

/** Pure slice renderer for `session_read`. */
export function readSessionWindow(
  meta: SessionMeta,
  messages: UIMessage[],
  opts?: {
    fromTurn?: number;
    toTurn?: number;
    includeTools?: boolean;
    maxCharsPerTurn?: number;
  },
): SessionReadResult {
  const total = messages.length;
  if (total === 0) {
    return {
      sessionId: meta.id,
      title: meta.title,
      totalTurns: 0,
      fromTurn: 0,
      toTurn: -1,
      hasMoreBefore: false,
      hasMoreAfter: false,
      turns: [],
    };
  }

  const rawFrom = opts?.fromTurn ?? Math.max(0, total - 10);
  const fromTurn = Math.max(0, Math.min(rawFrom, total - 1));
  const rawTo = opts?.toTurn ?? Math.min(total - 1, fromTurn + 9);
  const clampedTo = Math.max(
    fromTurn,
    Math.min(rawTo, total - 1, fromTurn + MAX_READ_WINDOW - 1),
  );
  const maxTurnChars = Math.max(
    200,
    Math.min(opts?.maxCharsPerTurn ?? DEFAULT_MAX_TURN_CHARS, 12_000),
  );
  const includeTools = opts?.includeTools ?? true;

  const turns: SessionTurnView[] = [];
  let totalChars = 0;
  let actualTo = fromTurn - 1;

  for (let i = fromTurn; i <= clampedTo; i++) {
    const msg = messages[i]!;
    const extracted = extractTurnText(msg, {
      includeToolOutputs: includeTools,
      maxToolChars: Math.min(1_200, maxTurnChars),
    });
    let text = extracted.text;
    let truncated = false;
    if (text.length > maxTurnChars) {
      text = `${text.slice(0, maxTurnChars)}\n[…truncated ${text.length - maxTurnChars} chars]`;
      truncated = true;
    }
    if (turns.length > 0 && totalChars + text.length > MAX_TOTAL_READ_CHARS) {
      break;
    }
    totalChars += text.length;
    actualTo = i;
    turns.push({
      turnIndex: i,
      role: msg.role,
      timestamp: extracted.timestamp,
      text,
      ...(extracted.tools.length > 0 ? { tools: extracted.tools } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  return {
    sessionId: meta.id,
    title: meta.title,
    totalTurns: total,
    fromTurn,
    toTurn: actualTo,
    hasMoreBefore: fromTurn > 0,
    hasMoreAfter: actualTo < total - 1,
    turns,
  };
}

// ── Live store-backed entry points ────────────────────────────────────────

/**
 * Load all session metas for the given project scope, merging the in-memory
 * Zustand list with the project's persisted store file so background/cold
 * sessions on disk are never missed.
 */
export async function listProjectSessionMetas(
  scope: ProjectSessionScope,
): Promise<SessionMeta[]> {
  const byId = new Map<string, SessionMeta>();

  // 1. Persisted store for this project root (captures older sessions not yet
  //    merged into memory if the project wasn't foreground-hydrated).
  if (scope.workspaceRoot) {
    const persisted = await loadAllForRoot(
      scope.workspaceRoot,
      scope.workspaceEnv ?? { kind: "local" },
    ).catch(() => null);
    if (persisted) {
      for (const s of persisted.sessions) {
        if (s?.id) byId.set(s.id, s);
      }
    }
  }

  // 2. Live in-memory store wins on recency (updatedAt, title, lastMessageCount).
  for (const s of useChatStore.getState().sessions) {
    if (s?.id) byId.set(s.id, s);
  }

  const filtered = filterProjectSessions([...byId.values()], scope);
  filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return filtered;
}

/** Convert an archived JSONL entry into a UIMessage-compatible turn so search
 *  and window reads treat archived and live/store turns uniformly. */
function archivedEntryToUiMessage(entry: ArchivedTurnEntry): UIMessage {
  return {
    id: entry.id,
    role: entry.role,
    parts: [{ type: "text", text: entry.text }],
    ...(entry.timestamp ? { metadata: { createdAt: entry.timestamp } } : {}),
  } as unknown as UIMessage;
}

/**
 * Merge archived turns (unclipped older history that may have been trimmed
 * past LazyStore's 512 KB cap) with the live/persisted hot tail, preserving
 * chronological order and preferring the live/store copy when both hold the
 * same message id.
 */
export function mergeArchivedAndHotMessages(
  archived: readonly ArchivedTurnEntry[],
  hot: readonly UIMessage[],
): UIMessage[] {
  if (archived.length === 0) return [...hot];
  if (hot.length === 0) return archived.map(archivedEntryToUiMessage);

  const hotById = new Map<string, UIMessage>();
  for (const m of hot) {
    if (m?.id) hotById.set(m.id, m);
  }

  const seen = new Set<string>();
  const out: UIMessage[] = [];
  for (const entry of archived) {
    if (!entry?.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const liveOrHot = hotById.get(entry.id);
    out.push(liveOrHot ?? archivedEntryToUiMessage(entry));
  }
  for (const m of hot) {
    if (m?.id && seen.has(m.id)) continue;
    if (m?.id) seen.add(m.id);
    out.push(m);
  }
  return out;
}

/**
 * Load ONLY the hot tail (live in-memory chat or the persisted LazyStore
 * window) for a session - the bounded-scan companion to
 * `loadProjectSessionMessages`. Never reads the transcript archive (the Rust
 * grep covers that side without pulling the whole file across IPC).
 */
async function loadHotMessagesOnly(
  meta: SessionMeta,
  scope: ProjectSessionScope,
): Promise<UIMessage[]> {
  const live = getChat(meta.id);
  if (live && live.messages.length > 0) return live.messages;
  const root = meta.workspaceRoot ?? scope.workspaceRoot;
  const env = meta.workspaceEnv ?? scope.workspaceEnv ?? { kind: "local" };
  const loaded = root
    ? await loadMessagesForRoot(root, meta.id, env).catch(() => null)
    : await loadMessages(meta.id).catch(() => null);
  return loaded ?? [];
}

/**
 * Load full verbatim messages for one session within the project scope.
 * Merges the unclipped append-only archive (`~/.kai/sessions/transcripts/`)
 * with the live in-memory `Chat` (or persisted LazyStore tail), so turns
 * evicted past the 512 KB store cap remain searchable and readable verbatim.
 */
async function loadProjectSessionMessages(
  meta: SessionMeta,
  scope: ProjectSessionScope,
): Promise<UIMessage[]> {
  const archivedPromise = readArchivedSessionTurns(meta.id);
  const live = getChat(meta.id);
  let hot: UIMessage[];
  if (live && live.messages.length > 0) {
    hot = live.messages;
  } else {
    const root = meta.workspaceRoot ?? scope.workspaceRoot;
    const env = meta.workspaceEnv ?? scope.workspaceEnv ?? { kind: "local" };
    const loaded = root
      ? await loadMessagesForRoot(root, meta.id, env).catch(() => null)
      : await loadMessages(meta.id).catch(() => null);
    hot = loaded ?? [];
  }
  const archived = await archivedPromise;
  return mergeArchivedAndHotMessages(archived, hot);
}

/** List sessions for the owning project with turn counts and optional date filters. */
export async function listProjectSessions(
  scope: ProjectSessionScope,
  opts?: { after?: string; before?: string; limit?: number },
): Promise<SessionSummaryRow[]> {
  const afterMs = parseDateBound(opts?.after, false);
  const beforeMs = parseDateBound(opts?.before, true);
  const limit = Math.max(1, Math.min(opts?.limit ?? 20, 50));

  const metas = await listProjectSessionMetas(scope);
  const out: SessionSummaryRow[] = [];
  for (const s of metas) {
    const ts = s.updatedAt || s.createdAt || 0;
    if (afterMs != null && ts < afterMs) continue;
    if (beforeMs != null && ts > beforeMs) continue;
    const live = getChat(s.id);
    const turnCount = live ? live.messages.length : (s.lastMessageCount ?? 0);
    out.push({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnCount,
      current: s.id === scope.currentSessionId,
      ...(s.pinned ? { pinned: true } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Search across one session or all sessions in the owning project. */
export async function searchProjectSessions(
  scope: ProjectSessionScope,
  opts: {
    query: string;
    sessionId?: string;
    after?: string;
    before?: string;
    role?: "user" | "assistant" | "all";
    limit?: number;
  },
): Promise<{
  query: string;
  sessionsSearched: number;
  hitCount: number;
  hits: SessionSearchHit[];
  /** True when some archive scan hit its byte/hit budget (2026-12-17 bounded
   *  search) - results may miss matches deeper in the biggest archives. */
  truncated?: boolean;
  error?: string;
}> {
  const query = opts.query.trim();
  if (!query) {
    return {
      query: "",
      sessionsSearched: 0,
      hitCount: 0,
      hits: [],
      error: "query must not be empty",
    };
  }

  const afterMs = parseDateBound(opts.after, false);
  const beforeMs = parseDateBound(opts.before, true);
  const allMetas = await listProjectSessionMetas(scope);

  let targets: SessionMeta[];
  if (opts.sessionId) {
    const found = allMetas.find((s) => s.id === opts.sessionId);
    if (!found) {
      return {
        query,
        sessionsSearched: 0,
        hitCount: 0,
        hits: [],
        error: `session not found in this project: ${opts.sessionId}`,
      };
    }
    targets = [found];
  } else {
    targets = allMetas
      .filter((s) => {
        const ts = s.updatedAt || s.createdAt || 0;
        if (afterMs != null && ts < afterMs) return false;
        if (beforeMs != null && ts > beforeMs) return false;
        return true;
      })
      .slice(0, MAX_SEARCH_SESSIONS);
  }

  // BOUNDED SEARCH (2026-12-17 perf fix): previously every target session's
  // WHOLE archive (up to 32 MB each) was pulled across IPC and tokenized in
  // the webview - a project with a few big archives froze the whole app per
  // search. Now: the CURRENT session keeps the full in-memory path (its chat
  // is already in memory), and any other session is prefiltered in Rust
  // (`session_archive_grep`) so only the matching entries (plus its hot tail)
  // ever reach JS. Only if the Rust grep is unavailable (unit tests, older
  // backend) do we fall back to the old full-load path.
  const queryTokens = [...new Set(tokenizeSearchText(query))];
  const loaded: Array<{
    meta: SessionMeta;
    messages: UIMessage[];
    turnIndices?: number[];
  }> = [];
  const missingIds: string[] = [];
  let truncated = false;

  // Aggregate scan budget split across targets (see MAX_SEARCH_SCAN_BYTES_*).
  const perSessionScanBudget = Math.max(
    MIN_SEARCH_SCAN_BYTES_PER_SESSION,
    Math.floor(MAX_SEARCH_SCAN_BYTES_TOTAL / Math.max(1, targets.length)),
  );

  await Promise.all(
    targets.map(async (meta) => {
      try {
        // Hot tail only (live chat or the persisted LazyStore window) - the
        // archive side is covered by the bounded Rust grep.
        const hot = await loadHotMessagesOnly(meta, scope);
        const grep = await grepArchivedSessionTurns(
          meta.id,
          queryTokens,
          perSessionScanBudget,
        );
        if (!grep) {
          missingIds.push(meta.id);
          return;
        }
        if (grep.truncated) truncated = true;
        // Sparse merge: grep hits carry their real turnIndex (archive `order`
        // position); hot tail turns that are not in the hits follow in order.
        const hitIds = new Set(grep.hits.map((h) => h.entry.id));
        const orderIdx = new Map(grep.order.map((id, i) => [id, i]));
        const messages: UIMessage[] = [];
        const turnIndices: number[] = [];
        for (const h of grep.hits) {
          const hotCopy = hot.find((m) => m.id === h.entry.id);
          messages.push(hotCopy ?? archivedEntryToUiMessage(h.entry));
          turnIndices.push(h.seq);
        }
        let nextIdx = grep.order.length;
        for (let i = 0; i < hot.length; i++) {
          const m = hot[i]!;
          if (m?.id && hitIds.has(m.id)) continue;
          messages.push(m);
          // A hot turn already known to the archive keeps its archive order
          // index; brand-new turns append after the scanned order.
          const known = m?.id ? orderIdx.get(m.id) : undefined;
          turnIndices.push(known ?? nextIdx++);
        }
        if (messages.length > 0) loaded.push({ meta, messages, turnIndices });
      } catch {
        missingIds.push(meta.id);
      }
    }),
  );

  // Fallback path for any session the bounded grep could not serve (no IPC).
  for (const meta of targets) {
    if (!missingIds.includes(meta.id)) continue;
    const messages = await loadProjectSessionMessages(meta, scope);
    if (messages.length > 0) loaded.push({ meta, messages });
  }

  const hits = searchSessionsInMemory(loaded, {
    query,
    currentSessionId: scope.currentSessionId,
    role: opts.role,
    limit: opts.limit,
  });

  return {
    query,
    sessionsSearched: targets.length,
    hitCount: hits.length,
    hits,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Read a verbatim turn range from a session belonging to the owning project. */
export async function readProjectSession(
  scope: ProjectSessionScope,
  opts: {
    sessionId?: string;
    fromTurn?: number;
    toTurn?: number;
    includeTools?: boolean;
    maxCharsPerTurn?: number;
  },
): Promise<SessionReadResult | { error: string }> {
  const targetId = opts.sessionId?.trim() || scope.currentSessionId || "";
  if (!targetId) {
    return { error: "no sessionId provided and no active session available" };
  }

  const allMetas = await listProjectSessionMetas(scope);
  const meta = allMetas.find((s) => s.id === targetId);
  if (!meta) {
    return { error: `session not found in this project: ${targetId}` };
  }

  const messages = await loadProjectSessionMessages(meta, scope);
  return readSessionWindow(meta, messages, {
    fromTurn: opts.fromTurn,
    toTurn: opts.toTurn,
    includeTools: opts.includeTools,
    maxCharsPerTurn: opts.maxCharsPerTurn,
  });
}
