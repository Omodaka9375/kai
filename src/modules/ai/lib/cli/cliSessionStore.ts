import { LazyStore } from "@tauri-apps/plugin-store";

/**
 * CLI conversation identity per KAI session (v1 limit #4, 2026-12-18:
 * resume-after-restart).
 *
 * A subscription-CLI driver owns ONE long-lived CLI process per KAI session,
 * so the CLI remembers its own history while KAI runs. When KAI restarts (or
 * the CLI process dies and is respawned), that in-memory driver is gone -
 * without a persisted id the new process would start a FRESH CLI
 * conversation and the agent would forget the thread.
 *
 * We persist the CLI-side conversation id per KAI session:
 *  - Claude: the `session_id` from `system` init / `result` -> spawn with
 *    `--resume <session_id>`.
 *  - Codex: the `thread.id` from thread/start (`thread/started`) ->
 *    `thread/resume { threadId }`.
 *
 * Stored as `kai-cli-sessions.json` { "cli:<sessionId>": { claudeSessionId?,
 * codexThreadId? } }, mirroring the per-session key style of
 * sessionPreferences (incremental single-key writes, debounced).
 */

export interface CliConversationIds {
  claudeSessionId?: string;
  codexThreadId?: string;
  antigravitySessionId?: string;
}

const store = new LazyStore("kai-cli-sessions.json", { defaults: {}, autoSave: 200 });
const PREFIX = "cli:";
const ids = new Map<string, CliConversationIds>();
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flush(): void {
  if (dirty.size === 0) return;
  const batch = Array.from(dirty);
  dirty.clear();
  for (const id of batch) {
    const val = ids.get(id);
    try {
      void store.set(`${PREFIX}${id}`, val ?? {}).catch(() => undefined);
    } catch {
      // Persistence is best-effort: a failed write only loses resume-after-
      // restart for this session, never the live turn.
    }
  }
}

function schedule(id: string): void {
  dirty.add(id);
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, 250);
}

let hydration: Promise<void> | null = null;
let hydrated = false;

export function hydrateCliSessionStore(): Promise<void> {
  hydration ??= (async () => {
    try {
      if (typeof store.entries !== "function") return;
      const entries = await store.entries();
      for (const [k, value] of entries) {
        if (!k.startsWith(PREFIX)) continue;
        const id = k.slice(PREFIX.length);
        if (value && typeof value === "object" && Object.keys(value as object).length > 0) {
          ids.set(id, value as CliConversationIds);
        }
      }
      hydrated = true;
    } catch {
      // ignore hydration errors - resume simply starts fresh
    }
  })();
  return hydration;
}

export function isCliSessionStoreHydrated(): boolean {
  return hydrated;
}

export function getCliConversationIds(sessionId: string): CliConversationIds {
  return ids.get(sessionId) ?? {};
}

export function rememberCliConversationId(
  sessionId: string,
  patch: CliConversationIds,
): void {
  const current = ids.get(sessionId) ?? {};
  let changed = false;
  const next: CliConversationIds = { ...current };
  for (const key of ["claudeSessionId", "codexThreadId"] as const) {
    const v = patch[key];
    if (v && next[key] !== v) {
      next[key] = v;
      changed = true;
    }
  }
  if (!changed) return;
  ids.set(sessionId, next);
  schedule(sessionId);
}

export function clearCliConversationIds(sessionId: string): void {
  if (!ids.delete(sessionId)) return;
  schedule(sessionId);
}

/** Test hook. */
export function __resetCliSessionStoreForTests(): void {
  ids.clear();
  dirty.clear();
  hydrated = false;
  hydration = null;
}
