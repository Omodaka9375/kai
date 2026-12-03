/**
 * Auto-Memory System — persistent project knowledge that survives sessions.
 *
 * Modeled after Claude Code's auto-memory: each project gets
 * `~/.kai/memory/<project-hash>/MEMORY.md` which the agent can read and write.
 * The MOST RECENT 8KB tail is loaded into every session's system prompt —
 * a TAIL window, because the file is append-only: head-loading would pin the
 * agent's view to the OLDEST entries once the file outgrows the cap (new
 * saves appended past the cap were silently invisible forever).
 *
 * LEAN CACHE (2026-12-03 input-spend fix): the prompt load dropped from
 * 25KB/200 lines (~6k tokens EVERY step of every session) to 8KB (~2k
 * tokens). This is safe NOW because entries carry `(session: s-...)`
 * pointers and `session_search` / `session_read` can pull the full verbatim
 * detail on demand — MEMORY.md is the high-frequency CACHE, not the archive
 * (the archive is the transcript store + the transcript JSONL on disk).
 *
 * The agent uses `save_memory` to persist learnings and `read_file` to recall.
 */

import { getKaiStateDir, getLegacyKaiStateDir } from "./kaiPaths";
import { native, type NativeClient } from "./native";
import { workspaceScopeKey } from "@/modules/workspace/env";
import { neutralizeFenceMarkers, neutralizeInjectionMarkers } from "./fence";

const MAX_MEMORY_LOAD_BYTES = 8 * 1024;
const MAX_MEMORY_LOAD_LINES = 80;

/**
 * Fit a memory file into the system-prompt window, keeping the NEWEST content
 * (the file is append-only — recent entries are the valuable ones). Returns
 * the content whole when it fits; otherwise the tail window with a truncation
 * notice naming the on-disk path so the agent can read the full history.
 *
 * Exported for unit tests.
 */
export function capMemoryForPrompt(content: string, filePath: string): string {
  // Cheap fits-first check: both the line count and byte budget satisfied.
  if (
    content.length <= MAX_MEMORY_LOAD_BYTES &&
    (content.match(/\n/g)?.length ?? 0) + 1 <= MAX_MEMORY_LOAD_LINES
  ) {
    return content;
  }

  const lines = content.split("\n");
  // Walk backwards accumulating lines under the BYTE budget only. The line
  // count is a soft preference, not a hard cap: a memory file of many short
  // entries would otherwise trip the line limit while the byte budget still
  // has room — dropping the NEWEST entry, the exact head-loading bug this
  // fixes. Bytes are the real prompt-window constraint.
  let budget = MAX_MEMORY_LOAD_BYTES;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 1;
    if (cost > budget) break;
    budget -= cost;
    start = i;
  }
  // Budget covered the whole file — nothing to truncate (line count alone is
  // not a reason to cut; bytes are the real constraint).
  if (start <= 0) return content;

  // Snap forward to the next entry header so the window begins at an entry
  // start rather than mid-entry (within a small scan distance).
  for (
    let j = start;
    j < Math.min(start + 15, lines.length) && lines[j] !== undefined;
    j++
  ) {
    if (lines[j].startsWith("## ")) {
      start = j;
      break;
    }
  }

  const notice =
    `[kai-memory] Older entries truncated (loaded newest window of ${lines.length - start} lines). ` +
    `Full history: ${filePath} — read_file it when older context is needed.\n\n`;
  return `${notice}${lines.slice(start).join("\n")}`.slice(0, MAX_MEMORY_LOAD_BYTES + notice.length);
}

/**
 * Resolve the memory directory path for a given workspace root.
 * Returns the absolute path to `~/.kai/memory/<hash>/`.
 */
export async function getProjectMemoryDir(
  workspaceRoot: string,
): Promise<string> {
  return getKaiStateDir(workspaceRoot, "memory");
}

/**
 * Ensure the memory directory exists and return its path.
 */
async function ensureMemoryDir(workspaceRoot: string): Promise<string> {
  const dir = await getProjectMemoryDir(workspaceRoot);
  try {
    await native.createDir(dir);
  } catch {
    // Already exists.
  }
  return dir;
}

/**
 * Load the active memory file content for a workspace.
 * Returns the most recent MAX_MEMORY_LOAD_LINES lines (capped at
 * MAX_MEMORY_LOAD_BYTES). When the file fits, it loads whole; when it has
 * outgrown the cap, the TAIL loads (newest entries first-class) with a
 * truncation notice that names the full file path so the agent can read_file
 * the older history when it matters.
 */
export async function loadProjectMemory(
  workspaceRoot: string,
): Promise<string | null> {
  const dir = await getProjectMemoryDir(workspaceRoot);
  const path = `${dir}/MEMORY.md`;
  const read = async (p: string): Promise<string | null> => {
    try {
      const r = await native.readFile(p);
      if (r.kind !== "text") return null;
      // Memory is loaded into the trusted system prompt. Neutralize any fence /
      // DSML markers an earlier poisoned tool result may have written, so a
      // hostile MEMORY.md cannot forge a trust boundary or become a synthetic
      // tool call.
      return neutralizeInjectionMarkers(neutralizeFenceMarkers(capMemoryForPrompt(r.content, p)));
    } catch {
      return null;
    }
  };

  const primary = await read(path);
  if (primary !== null) return primary;

  // Fallback: memory written before case-insensitive keying lives under a
  // case-preserving hash. Read it there so existing knowledge isn't orphaned.
  const legacyDir = await getLegacyKaiStateDir(workspaceRoot, "memory");
  if (legacyDir === dir) return null;
  return read(`${legacyDir}/MEMORY.md`);
}

/**
 * Append an entry to the memory file. Creates the file if it doesn't exist.
 * Each entry is timestamped with the session ID for traceability.
 *
 * `injectionExposed` (memory-provenance guard): when true, the entry is
 * stamped `(injection-exposed session)` in its header. The write path sets
 * this when the saving session had fetched remote content — so a human
 * skimming MEMORY.md, and the model reading it in future sessions, can see
 * the entry was written while untrusted web/MCP content was in flight and
 * weigh it accordingly. See `provenance.ts`.
 */
export async function appendToMemory(
  workspaceRoot: string,
  entry: string,
  sessionId?: string,
  injectionExposed = false,
): Promise<void> {
  const dir = await ensureMemoryDir(workspaceRoot);
  const path = `${dir}/MEMORY.md`;

  const timestamp = new Date().toISOString();
  const suffix =
    (sessionId ? ` (session: ${sessionId})` : "") +
    (injectionExposed ? " (injection-exposed session)" : "");
  const header = `## ${timestamp}${suffix}`;

  // Neutralize injection markers before persisting — this entry will be loaded
  // into the trusted system prompt on every future session, so it must not
  // carry forgeable fence markers or DSML tool-call markup.
  const sanitized = neutralizeInjectionMarkers(
    neutralizeFenceMarkers(entry.trim()),
  );

  const block = `\n\n${header}\n${sanitized}\n`;

  try {
    // Read existing content or start fresh.
    let existing = "";
    let read = false;
    try {
      const r = await native.readFile(path);
      if (r.kind === "text") {
        existing = r.content;
        read = true;
      }
    } catch {
      // Canonical file missing — fall through to a potential legacy file.
    }

    // Migrate: if the canonical (lowercased-key) file is absent but a legacy
    // case-preserving one exists, adopt its content so recent + legacy entries
    // continue under one key going forward.
    if (!read) {
      const legacyDir = await getLegacyKaiStateDir(workspaceRoot, "memory");
      if (legacyDir !== dir) {
        try {
          const lr = await native.readFile(`${legacyDir}/MEMORY.md`);
          if (lr.kind === "text") {
            existing = lr.content;
            read = true;
          }
        } catch {
          // no legacy file either
        }
      }
      if (!read) {
        existing = `# Kai Memory — auto-generated project knowledge\n\nThis file is written by the AI agent across sessions. Edit freely.\n`;
      }
    }

    const content = existing + block;
    await native.writeFile(path, content);
    // The transport caches memory per workspace for 60s — a fresh save must be
    // visible to the very next request, not after TTL expiry.
    invalidateMemoryCache();
  } catch (e) {
    console.debug("auto-memory: failed to write", path, e);
  }
}

// ── Cache ─────────────────────────────────────────────────────────────

type MemoryCacheEntry = { content: string | null; mtime: number };
const memoryCache = new Map<string, MemoryCacheEntry>();
const MEMORY_CACHE_TTL_MS = 60_000; // 1 minute

/**
 * Load project memory with caching. Public-facing API used by transport.ts.
 */
export async function loadProjectMemoryCached(
  workspaceRoot: string | null,
  client: NativeClient = native,
): Promise<string | null> {
  if (!workspaceRoot) return null;
  const cacheKey = `${workspaceScopeKey(client.env)}:${workspaceRoot}`;
  const cached = memoryCache.get(cacheKey);
  if (cached && Date.now() - cached.mtime < MEMORY_CACHE_TTL_MS) {
    return cached.content;
  }
  try {
    const content = await loadProjectMemory(workspaceRoot);
    memoryCache.set(cacheKey, { content, mtime: Date.now() });
    return content;
  } catch {
    memoryCache.set(cacheKey, { content: null, mtime: Date.now() });
    return null;
  }
}

/**
 * Invalidate the memory cache (useful after memory writes).
 */
export function invalidateMemoryCache(): void {
  memoryCache.clear();
}