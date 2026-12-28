import type { UIMessage } from "@ai-sdk/react";
import { LazyStore } from "@tauri-apps/plugin-store";
import { invoke } from "@tauri-apps/api/core";
import { normalizeWorkspacePath } from "./workspacePath";
import { workspaceScopeKey, type WorkspaceEnv } from "@/modules/workspace/env";
import { splitQuoteBlock } from "./chatText";
import { archiveSessionMessages, clearSessionArchive } from "./sessionArchive";

export type SessionMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  parentId?: string;
  forkMessageIndex?: number;
  workspaceRoot?: string | null;
  /** Execution environment (local/WSL distro) for full project identity. */
  workspaceEnv?: WorkspaceEnv;
  /** Last observed message count, used to bump `updatedAt` only on real growth. */
  lastMessageCount?: number;
  /** Auto-approve mode the user chose for this session; persisted so a
   *  relaunch doesn't silently reset "Allow" back to "Ask". */
  autoApprove?: "off" | "all";
  /** User-pinned: the session stacks at the top of the picker (most recent
   *  first within the pinned stack) until unpinned. Persisted. */
  pinned?: boolean;
};

const STORE_PATH = "kai-sessions.json";
const BACKUP_STORE_PATH = "kai-sessions.backup.json";
const KEY_SESSIONS = "sessions";
const KEY_ACTIVE = "activeId";
const MIGRATION_MARKER = "__migrated_to_projects__";
/** Legacy key — message blobs used to live inside the shared store. Kept only
 *  for the one-time read-migration to per-session files. */
const messagesKey = (id: string) => `messages:${id}`;

// PER-SESSION MESSAGE FILES (2026-12-24 freeze fix).
//
// Message blobs used to be `messages:<id>` keys inside the project's shared
// JSON store. tauri-plugin-store rewrites the WHOLE file on every save(), and
// a project with 50 sessions reached 20-53 MB: every ~300 ms streaming flush
// from a background Workspaces project re-serialized the entire map on the IPC
// worker (0.35 s measured for 53 MB vs a 300 ms debounce -> permanently busy),
// so the app stalled with parallel runs.
//
// Now ONE file per session, written by Rust `session_messages_*` (atomic temp
// + rename). The shared store keeps only the session meta list + activeId
// (a few KB), and a message write touches exactly one session's bytes.
// Cross-scope re-routing is no longer needed for messages: the file is keyed
// by session id alone.
const FILE_KEYS = "session_messages";

async function readBlobFile(id: string): Promise<unknown[] | null> {
  try {
    const raw = await invoke<string | null>(`${FILE_KEYS}_read`, {
      sessionId: id,
    });
    if (typeof raw !== "string" || raw.length === 0) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeBlobFile(id: string, toStore: unknown[]): Promise<void> {
  await invoke(`${FILE_KEYS}_write`, {
    sessionId: id,
    json: JSON.stringify(toStore),
  });
}

/** Serialize blob writes per session: overlapping flushes (debounce + hydrate +
 *  merge) used to race inside Rust and, BEFORE the fix, even collided on one
 *  shared temp name ("rename ... os error 2"). The chain also preserves order:
 *  the LAST flush always wins, never an older one that landed late. */
const writeChains = new Map<string, Promise<void>>();

function queueBlobWrite(id: string, toStore: unknown[]): Promise<void> {
  const prev = writeChains.get(id) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => writeBlobFile(id, toStore))
    // A failed persist must not become an unhandled rejection (that is how
    // the 2026-12-24 temp-name race surfaced in the UI). Log it instead; the
    // in-memory chat keeps the messages and the next flush retries.
    .catch((e) => {
      console.error(`[saveMessages] persist failed for ${id}:`, e);
    });
  writeChains.set(id, next);
  // Drop the chain entry when it settles idle so the map cannot grow forever.
  void next.finally(() => {
    if (writeChains.get(id) === next) writeChains.delete(id);
  });
  return next;
}

async function deleteBlobFile(id: string): Promise<void> {
  try {
    await invoke(`${FILE_KEYS}_delete`, { sessionId: id });
  } catch {
    // best effort
  }
}

/** Session ids whose legacy in-store blob has already been migrated in this
 *  process (so the delete is done once, not on every flush). */
const legacyMigrated = new Set<string>();

/** Read a legacy `messages:<id>` blob out of a shared store and MIGRATE it to
 *  the per-session file (then drop the key). Returns null when absent. */
async function takeLegacyBlob(
  target: LazyStore,
  id: string,
): Promise<unknown[] | null> {
  let raw: unknown = null;
  try {
    raw = await target.get<unknown>(messagesKey(id));
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  // SLIM BEFORE MIGRATING (2026-12-28): a legacy blob holding multi-MB media
  // base64 (three sessions, 9-19 MB each, in this project's 43 MB store) was
  // written RAW to the per-session file, which exceeds the Rust 8 MB cap -
  // the write failed, the legacy key stayed, and the shared store was
  // rewritten at 43 MB on every save. Strip the dead media weight first so
  // the migrated file is small and the legacy key can finally be dropped.
  slimLoadedMessages(raw, id);
  try {
    await writeBlobFile(id, raw);
  } catch {
    // Keep the legacy copy if the migration write failed.
    return raw;
  }
  legacyMigrated.add(id);
  try {
    await target.delete(messagesKey(id));
  } catch {
    // harmless: the legacy key is ignored once the file exists
  }
  return raw;
}

// The active store. Swapped by `setSessionsScope` to a per-project file so two
// projects never write one file (see setSessionsScope).
// concurrent KAI instances on different projects never clobber each other's
// chat history — the store writes the whole JSON file on every save(), so a
// shared file makes parallel sessions a last-writer-wins data race.
let store = new LazyStore(STORE_PATH, { defaults: {}, autoSave: 200 });
let currentScopePath: string = STORE_PATH;

// STORE CACHE (2026-12-05 freeze): one LazyStore per scoped file. Every
// cross-scope read/write used to construct `new LazyStore(path)` per call —
// with several Workspaces projects streaming, that read+JSON.parsed the
// ENTIRE session file (multi-MB here) on every ~300ms persist flush per
// project, all on the webview main thread. LazyStore re-reads the file at
// construction; caching one instance per path amortizes that to once per
// file per boot. `setSessionsScope` drops the cache entry it takes over so a
// stale cached instance can never race the active `store` (both classes are
// thin frontends over the same on-disk file, but the swap contract stays
// explicit: the ACTIVE scope is always the module `store`, never a cache
// entry — `writePreparedMessages` bypasses the cache for the active scope).
const scopedStoreCache = new Map<string, LazyStore>();
function scopedStore(path: string): LazyStore {
  let s = scopedStoreCache.get(path);
  if (!s) {
    s = new LazyStore(path, { defaults: {}, autoSave: 200 });
    scopedStoreCache.set(path, s);
  }
  return s;
}

/** Stable 64-bit FNV-1a (base36) of a workspace path — compact, filename-safe. */
function projectKey(root: string | null | undefined, env?: WorkspaceEnv): string | null {
  const scope = env?.kind === "wsl" ? `${workspaceScopeKey(env)}:` : "";
  const n = normalizeWorkspacePath(scope ? `${scope}${root}` : root);
  if (!n) return null;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < n.length; i++) {
    h ^= BigInt(n.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(36);
}

export function scopedPath(root: string | null | undefined, env?: WorkspaceEnv): string {
  const key = projectKey(root, env);
  return key ? `kai-sessions-${key}.json` : STORE_PATH;
}

/**
 * Group sessions by normalized workspace identity. Returns a map from a stable
 * key (the FNV-1a project key for non-null roots, `""` for global/unscoped) to
 * the sessions in that bucket. Exported for migration testing.
 */
export function partitionSessionsByWorkspace(
  sessions: SessionMeta[],
): Map<string, SessionMeta[]> {
  const groups = new Map<string, SessionMeta[]>();
  for (const s of sessions) {
    const key = projectKey(s.workspaceRoot, s.workspaceEnv) ?? "";
    const arr = groups.get(key);
    if (arr) arr.push(s);
    else groups.set(key, [s]);
  }
  return groups;
}

/**
 * The root the sessions store is currently scoped to (as passed to
 * setSessionsScope — unnormalized), or null when scoped to the legacy
 * global file. Lets callers detect a mid-flight re-scope without poking
 * module internals.
 */
export function sessionsScopeOwner(): string | null {
  return STORE_PATH === currentScopePath ? null : scopeOwnerRoot;
}

/** The store FILE path (e.g. `kai-sessions-<hash>.json`) currently scoped,
 *  or the legacy global file name. Lets callers compare against a target
 *  root's scoped path (via scopedPath) without touching module internals. */
export function sessionsScopeFile(): string {
  return currentScopePath;
}
/**
 * Point all subsequent session reads/writes at the store for `root`.
 * No-op if already scoped to that path. Called before hydration on boot and on
 * workspace switch. Flushes any pending autoSave before swapping so a debounced
 * write for the previous project isn't dropped.
 */
let scopeOwnerRoot: string | null = null;
let scopeOwnerEnv: WorkspaceEnv | undefined;
export function sessionsScopeEnv(): WorkspaceEnv | undefined {
  return scopeOwnerEnv;
}
export async function setSessionsScope(
  root: string | null | undefined,
  env?: WorkspaceEnv,
): Promise<void> {
  const path = scopedPath(root, env);
  if (path === currentScopePath) return;
  try {
    await store.save();
  } catch {
    // store may never have been written; ignore.
  }
  currentScopePath = path;
  scopeOwnerRoot = root ?? null;
  scopeOwnerEnv = env;
  // The new active scope is now owned by the module `store`; drop any
  // cached LazyStore for it so a later cross-scope write cannot keep a
  // second instance alive against the active one.
  scopedStoreCache.delete(path);
  store = new LazyStore(path, { defaults: {}, autoSave: 200 });
}

/** One-time migration helper — runs once per process, idempotent via marker. */
let migrationPromise: Promise<void> | null = null;

export function ensureMigratedOnce(): Promise<void> {
  if (!migrationPromise) migrationPromise = migrateLegacyToProjects();
  return migrationPromise;
}

/**
 * Split the legacy single-file `kai-sessions.json` (mixed workspaces) into
 * per-project files. Sessions with no workspaceRoot stay in the legacy/global
 * file. Runs once; guarded by a marker inside the legacy store so it never
 * re-runs. The legacy file is trimmed in place, so a full logical backup is
 * written to `kai-sessions.backup.json` first.
 */
async function migrateLegacyToProjects(): Promise<void> {
  const legacy = new LazyStore(STORE_PATH, { defaults: {} });
  const already = await legacy.get<boolean>(MIGRATION_MARKER).catch(() => false);
  if (already) return;

  const sessions =
    (await legacy.get<SessionMeta[]>(KEY_SESSIONS).catch(() => null)) ?? [];
  const activeId =
    (await legacy.get<string | null>(KEY_ACTIVE).catch(() => null)) ?? null;

  if (sessions.length === 0) {
    await legacy.set(MIGRATION_MARKER, true);
    await legacy.save().catch(() => {});
    return;
  }

  // Group non-global sessions by project key.
  const groups = partitionSessionsByWorkspace(sessions);

  // Best-effort rollback snapshot before any trimming. Copying the whole
  // logical store means a failed/partial migration can be manually recovered.
  const backup = new LazyStore(BACKUP_STORE_PATH, { defaults: {} });
  await backup.set(KEY_SESSIONS, sessions);
  if (activeId != null) await backup.set(KEY_ACTIVE, activeId);

  for (const [key, members] of groups) {
    if (!key) continue; // "" = global/unscoped sessions stay in the legacy file
    const target = new LazyStore(`kai-sessions-${key}.json`, {
      defaults: {},
      autoSave: 200,
    });
    const existing =
      (await target.get<SessionMeta[]>(KEY_SESSIONS).catch(() => null)) ?? [];
    const existingIds = new Set(existing.map((x) => x.id));
    const merged = [
      ...existing,
      ...members.filter((m) => !existingIds.has(m.id)),
    ];
    await target.set(KEY_SESSIONS, merged);
    for (const m of members) {
      const msgs = await legacy.get<unknown>(messagesKey(m.id)).catch(() => null);
      if (Array.isArray(msgs)) {
        // Messages now live in per-session files, not in the scoped store.
        await writeBlobFile(m.id, msgs).catch(() => {});
      }
    }
    // Preserve the last-active session within its migrated project.
    if (activeId && members.some((m) => m.id === activeId)) {
      await target.set(KEY_ACTIVE, activeId);
    }
    await target.save().catch(() => {});
  }
  // Also snapshot messages for global (unscoped) sessions, which stay in the
  // legacy file but are still worth backing up.
  for (const [key, members] of groups) {
    if (key) continue;
    for (const m of members) {
      const msgs = await legacy.get<unknown>(messagesKey(m.id)).catch(() => null);
      if (Array.isArray(msgs)) await writeBlobFile(m.id, msgs).catch(() => {});
    }
  }
  await backup.save().catch(() => {});

  // Trim the legacy file to global (unscoped) sessions only.
  const remaining = sessions.filter((s) => !projectKey(s.workspaceRoot));
  await legacy.set(KEY_SESSIONS, remaining);
  if (activeId && !remaining.some((s) => s.id === activeId)) {
    await legacy.set(KEY_ACTIVE, null);
  }
  await legacy.set(MIGRATION_MARKER, true);
  await legacy.save().catch(() => {});
}

export type LoadedSessions = {
  sessions: SessionMeta[];
  activeId: string | null;
};

const MAX_MESSAGES_JSON_BYTES = 512 * 1024;

export async function loadAll(): Promise<LoadedSessions> {
  // Two targeted get()s instead of entries() — entries() deserializes the
  // entire store including every messages:<id> blob, which grows to
  // multiple MB across projects and freezes the webview.
  let sessions: SessionMeta[] = [];
  let activeId: string | null = null;
  try {
    const [raw, rawActive] = await Promise.all([
      store.get<SessionMeta[]>(KEY_SESSIONS),
      store.get<string | null>(KEY_ACTIVE),
    ]);
    sessions = raw ?? [];
    activeId = rawActive ?? null;
  } catch (err) {
    console.error(
      "[loadAll] Corrupted store data — resetting sessions:",
      err,
    );
    // Corrupted JSON or mismatched schema. Return empty state so the app
    // can boot cleanly instead of crashing the React tree.
  }
  // Validate that activeId exists in the session list. If the store was
  // partially written, activeId may reference a deleted session.
  if (activeId && !sessions.some((s) => s.id === activeId)) {
    console.warn(
      "[loadAll] activeId references unknown session — clearing:",
      activeId,
    );
    activeId = null;
  }
  return { sessions, activeId };
}

export async function loadAllForRoot(root: string | null | undefined, env?: WorkspaceEnv): Promise<LoadedSessions> {
  if (scopedPath(root, env) === currentScopePath) return loadAll();
  const scoped = scopedStore(scopedPath(root, env));
  const sessions = (await scoped.get<SessionMeta[]>(KEY_SESSIONS).catch(() => [])) ?? [];
  let activeId = (await scoped.get<string | null>(KEY_ACTIVE).catch(() => null)) ?? null;
  if (activeId && !sessions.some((s) => s.id === activeId)) activeId = null;
  return { sessions, activeId };
}

export async function loadMessagesForRoot(root: string | null | undefined, id: string, env?: WorkspaceEnv): Promise<UIMessage[] | null> {
  // Message blobs are keyed by session id alone (per-session files), so the
  // root only matters for the one-time legacy fallback below.
  return loadMessagesForRootUnscoped(scopedPath(root, env), id);
}

async function loadMessagesForRootUnscoped(path: string, id: string): Promise<UIMessage[] | null> {
  if (path === currentScopePath) return loadMessages(id);
  const fromFile = await readBlobFile(id);
  const raw = fromFile ?? (await takeLegacyBlob(scopedStore(path), id));
  if (!raw) return null;
  // LEGACY BLOAT SLIM + LOAD CAP (2026-12-03 freeze): this cross-scope path
  // served by hydrateSessions(root, runtime) in Workspaces multi-project mode
  // previously returned the RAW blob. A session persisted before the media
  // base64 strip (the 3000-tool-call video run) bloated its scoped store file
  // to ~54 MB; hydrating that project parsed + rendered the whole thing on the
  // main thread and froze KAI on every launch. loadMessages (same-scope path)
  // already slimmed on load; this path must not differ. Keep the most recent
  // messages only - matching the persist-side MAX_MESSAGES_JSON_BYTES trim.
  slimLoadedMessages(raw, id);
  return raw as UIMessage[];
}

export async function saveSessionsListForRoot(root: string | null | undefined, sessions: SessionMeta[], env?: WorkspaceEnv): Promise<void> {
  if (scopedPath(root, env) === currentScopePath) return saveSessionsList(sessions);
  const scoped = scopedStore(scopedPath(root, env));
  const owner = normalizeWorkspacePath(root);
  const own = sessions.filter((s) =>
    normalizeWorkspacePath(s.workspaceRoot) === owner &&
    (s.workspaceEnv?.kind ?? "local") === (env?.kind ?? "local") &&
    (s.workspaceEnv?.kind !== "wsl" || s.workspaceEnv.distro === (env?.kind === "wsl" ? env.distro : "")),
  );
  // DEBOUNCED SAVE (2026-12-24): `set` arms plugin-store's autoSave debounce
  // (200 ms). The old explicit `save()` forced an immediate full-file rewrite
  // on every background-project meta change; with message blobs moved to
  // per-session files (see FILE_KEYS above) the shared store is a few KB, and
  // a burst of meta writes now coalesces into one write.
  await scoped.set(KEY_SESSIONS, own);
}

export async function saveActiveIdForRoot(root: string | null | undefined, id: string | null, env?: WorkspaceEnv): Promise<void> {
  if (scopedPath(root, env) === currentScopePath) return saveActiveId(id);
  const scoped = scopedStore(scopedPath(root, env));
  await scoped.set(KEY_ACTIVE, id);
}

export async function loadMessages(id: string): Promise<UIMessage[] | null> {
  try {
    const raw = (await readBlobFile(id)) ?? (await takeLegacyBlob(store, id));
    if (!raw) return null;
    // Basic shape validation: must be an array of objects with a `role` field.
    if (!Array.isArray(raw)) {
      console.warn("[loadMessages] Corrupted — not an array:", id);
      return null;
    }
    if (raw.length > 0 && typeof raw[0] !== "object") {
      console.warn("[loadMessages] Corrupted — items are not objects:", id);
      return null;
    }
    // Mark messages that predate per-message timestamps (metadata.createdAt)
    // so the stamping pass in persistMessages never back-stamps them with
    // fake "now" times. legacyNoTs rides along in metadata harmlessly.
    for (const m of raw) {
      if (m == null || typeof m !== "object") continue;
      const msg = m as { metadata?: { createdAt?: unknown; legacyNoTs?: boolean } };
      if (msg.metadata?.createdAt != null) continue;
      msg.metadata = { ...(msg.metadata as object | undefined), legacyNoTs: true };
    }
    // LEGACY BLOAT SLIM + LOAD CAP (2026-12-03 freeze): see slimLoadedMessages.
    slimLoadedMessages(raw, id);
    return raw as UIMessage[];
  } catch (err) {
    console.error("[loadMessages] Failed to load — resetting:", id, err);
    return null;
  }
}

/**
 * Persist the sessions META LIST — PROJECT-SCOPED, not global.
 *
 * The in-memory `sessions` list is deliberately GLOBAL across projects
 * (merge-in-memory hydration; SessionPicker filters for display). But the
 * per-project store FILE must only contain its own project's metas — writing
 * the global list into the scoped file was the cross-contamination bug:
 * every newSession/deleteSession/rename in ANY project copied ~all other
 * projects' session metas into whichever file was scoped, and loadAll() then
 * restored a polluted activeId (a foreign session whose message blob wasn't
 * in the file → "session doesn't load / looks corrupted").
 *
 * Filter to the CURRENT SCOPE OWNER's sessions before writing. Callers
 * passing a hand-built local list still work (its entries are by
 * construction for this project). Unscoped sessions (null root) stay in the
 * legacy global file.
 */
export async function saveSessionsList(sessions: SessionMeta[]): Promise<void> {
  const owner = normalizeWorkspacePath(sessionsScopeOwner());
  const scoped = sessions.filter((s) => {
    if (!s) return false;
    const r = normalizeWorkspacePath(s.workspaceRoot);
    // Legacy global file keeps unscoped sessions; a project file keeps only
    // its own root's sessions.
    if (owner == null) return r == null;
    const env = sessionsScopeEnv();
    return r === owner &&
      (s.workspaceEnv?.kind ?? "local") === (env?.kind ?? "local") &&
      (env?.kind !== "wsl" || s.workspaceEnv?.kind === "wsl" && s.workspaceEnv.distro === env.distro);
  });
  await store.set(KEY_SESSIONS, scoped);
}

export async function saveActiveId(id: string | null): Promise<void> {
  // Scope invariant: a project file's `activeId` must reference a session
  // that lives in THAT file. Writing a foreign id here was the second half
  // of the cross-contamination bug — loadAll() then restored an active
  // session whose message blob isn't in the file ("last session doesn't
  // load / looks corrupted"). Look up the id's own root from the in-memory
  // GLOBAL list (chatStore keeps all metas) and route the write to the id's
  // OWN project file; null stays in the current scope (legacy/global).
  if (id != null) {
    const { getSessionsMetaById } = await import("../store/chatStore");
    const meta = getSessionsMetaById(id);
    const r = normalizeWorkspacePath(meta?.workspaceRoot);
    const owner = normalizeWorkspacePath(sessionsScopeOwner());
    const ownerEnv = sessionsScopeEnv();
    const sameEnv = (meta?.workspaceEnv?.kind ?? "local") === (ownerEnv?.kind ?? "local") &&
      (ownerEnv?.kind !== "wsl" || meta?.workspaceEnv?.kind === "wsl" && meta.workspaceEnv.distro === ownerEnv.distro);
    if (r != null && owner != null && (r !== owner || !sameEnv)) {
      // Foreign id — write it to its own project file instead.
      const s = scopedStore(scopedPath(meta?.workspaceRoot, meta?.workspaceEnv));
      await s.set(KEY_ACTIVE, id);
      // set() arms plugin-store's 200 ms autoSave debounce; no forced save.
      return;
    }
  }
  await store.set(KEY_ACTIVE, id);
}

/**
 * Strip large inline data (image data-URLs) from file parts before persisting.
 * Operates on plain JSON objects (after JSON round-trip), not UIMessage types.
 */
function stripInlineImagesInPlace(items: unknown[]): void {
  const DATA_URL_RE = /^data:[^;]+;base64,/;
  for (const m of items) {
    if (m == null || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    if (msg.role !== "user") continue;
    if (!Array.isArray(msg.parts)) continue;
    for (const p of msg.parts) {
      if (p == null || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      if (part.type === "file" && typeof part.url === "string" && DATA_URL_RE.test(part.url)) {
        part.url = `data:${part.mediaType ?? "image/png"};base64,`;
      }
    }
  }
}

/** Elide huge opaque tool-call payloads (e.g. display_image base64_data)
 *  from the persisted copy. The tool already ran — the payload is dead
 *  weight that would otherwise dominate the 512KB per-session store cap
 *  and force history trimming. Keeps a short head for context. */
const TOOL_INPUT_ELIDE_KEEP = 120;

/** Base64 strings in tool OUTPUTS larger than this are dead weight on disk:
 *  generated media is persisted to ~/.kai/media/ at generation time, so the
 *  savedPath is the durable copy. Below this (thumbnails, tiny icons) stays. */
const MEDIA_BASE64_STRIP_MIN_CHARS = 256 * 1024;

/** MEDIA PAYLOAD STRIP (2026-12-03 freeze report): a generate_video result
 *  carried ~9MB of base64 twice (top-level mirror + videos[] entry) in the
 *  persisted transcript; three such sessions blew the store file to 51MB,
 *  and EVERY later persist re-serialized it on the main thread — the UI
 *  froze mid-agent-run (Stop button dead) and boot hung on the same file.
 *
 *  For tool outputs of media shape (type: image|video) WITH a savedPath,
 *  replace giant base64 fields (top-level and images[]/videos[] entries)
 *  with `base64Removed: true`. When there is NO savedPath (the disk persist
 *  failed) the base64 is the ONLY copy — keep it, whatever the size. The
 *  live in-memory chat keeps its base64 (the card renders as it happens);
 *  only the persisted/loaded copy is slimmed, and MediaMessage renders from
 *  savedPath after a restart. */
function stripMediaBase64InPlace(items: unknown[]): void {
  const stripEntry = (entry: Record<string, unknown>): void => {
    const b64 = entry.base64;
    if (
      typeof b64 === "string" &&
      b64.length > MEDIA_BASE64_STRIP_MIN_CHARS &&
      typeof entry.savedPath === "string" &&
      entry.savedPath.length > 0
    ) {
      entry.base64Removed = true;
      entry.base64Chars = b64.length;
      delete entry.base64;
    }
  };
  for (const m of items) {
    if (m == null || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    if (!Array.isArray(msg.parts)) continue;
    for (const p of msg.parts) {
      if (p == null || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      const type = typeof part.type === "string" ? part.type : "";
      if (!type.startsWith("tool-")) continue;
      const output = part.output;
      if (!output || typeof output !== "object") continue;
      const rec = output as Record<string, unknown>;
      if (rec.type !== "image" && rec.type !== "video") continue;
      stripEntry(rec);
      for (const key of ["images", "videos"] as const) {
        const arr = rec[key];
        if (!Array.isArray(arr)) continue;
        for (const e of arr) {
          if (e && typeof e === "object") stripEntry(e as Record<string, unknown>);
        }
      }
    }
  }
}

/** LOAD-SIDE SLIM + CAP (2026-12-03 Workspaces freeze): shared by
 *  loadMessages and loadMessagesForRoot. Sessions persisted before the media
 *  base64 strip can carry tens of MB (the 3000-tool-call video run bloated a
 *  scoped store file to ~54 MB); hydrating them froze the webview on every
 *  launch. Strip the dead media weight in place, elide bulky tool inputs,
 *  and cap the loaded message count (persist-side MAX_MESSAGES_JSON_BYTES
 *  keeps ~the newest turns; the load cap mirrors that so a legacy blob can
 *  never hydrate wholesale even after stripping). */
const MAX_LOADED_MESSAGES = 800;
function slimLoadedMessages(raw: unknown[], id: string): void {
  stripMediaBase64InPlace(raw);
  elideScreenCaptureOutputsInPlace(raw);
  elideBulkyToolInputsInPlace(raw);
  if (raw.length > MAX_LOADED_MESSAGES) {
    console.warn(
      `[loadMessages] ${id}: capping ${raw.length} legacy messages to newest ${MAX_LOADED_MESSAGES}`,
    );
    raw.splice(0, raw.length - MAX_LOADED_MESSAGES);
  }
}

/** look_at_screen's OUTPUT carries a screenshot dataUrl for the transcript
 *  thumbnail - same dead weight on disk (a 4K JPEG is ~300KB of base64).
 *  Persisted sessions drop the payload and keep a marker; the thumbnail is
 *  live-session-only, exactly like inline user images. */
function elideScreenCaptureOutputsInPlace(items: unknown[]): void {
  for (const m of items) {
    if (m == null || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    // Tool results live on the message that follows the assistant tool call;
    // scan every message's parts regardless of role.
    if (!Array.isArray(msg.parts)) continue;
    for (const p of msg.parts) {
      if (p == null || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      const type = typeof part.type === "string" ? part.type : "";
      if (!type.startsWith("tool-") || part.state === "input-streaming") continue;
      const output = part.output;
      if (!output || typeof output !== "object") continue;
      const rec = output as { image?: { dataUrl?: unknown; dataUrlRemoved?: boolean } };
      if (typeof rec.image?.dataUrl !== "string") continue;
      if (!/^[A-Za-z0-9+/=\r\n]+$/.test(rec.image.dataUrl.slice(0, 256))) continue;
      rec.image = { dataUrlRemoved: true };
    }
  }
}

function elideBulkyToolInputsInPlace(items: unknown[]): void {
  for (const m of items) {
    if (m == null || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    if (msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (const p of msg.parts) {
      if (p == null || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      const type = typeof part.type === "string" ? part.type : "";
      if (!type.startsWith("tool-")) continue;
      const input = part.input;
      if (!input || typeof input !== "object") continue;
      const rec = input as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        if (
          typeof v === "string" &&
          v.length > 4_096 &&
          /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))
        ) {
          rec[k] =
            v.slice(0, TOOL_INPUT_ELIDE_KEEP) +
            ` [...elided ${v.length - TOOL_INPUT_ELIDE_KEEP} chars]`;
        }
      }
    }
  }
}

export async function saveMessages(
  id: string,
  messages: UIMessage[],
): Promise<void> {
  // Mirror full unclipped turns to the append-only archive BEFORE the 512 KB
  // LazyStore cap trims older turns (fire-and-forget, deduplicated per id).
  archiveSessionMessages(id, messages);
  const toStore = prepareMessagesForStore(messages);
  if (!toStore) return;
  if (await refuseEmptyOverwrite(store, id, toStore)) return;
  await writePreparedMessages(currentScopePath, id, toStore);
}

/**
 * Persist a session's message blob into the store file for an EXPLICIT
 * workspace root, regardless of which file the module is currently scoped
 * to. The cross-scope re-route for late/lingering writes after a project
 * switch: the write belongs to the session's OWN project file, so it must
 * land there (dropping it would silently lose the outgoing project's
 * message tail). No-op when the target is the current scope (fast path).
 */
export async function saveMessagesForRoot(
  root: string | null | undefined,
  id: string,
  messages: UIMessage[],
  env?: WorkspaceEnv,
): Promise<void> {
  archiveSessionMessages(id, messages);
  const toStore = prepareMessagesForStore(messages);
  if (!toStore) return;
  const scoped = scopedStore(scopedPath(root, env));
  if (await refuseEmptyOverwrite(scoped, id, toStore)) return;
  await writePreparedMessages(scopedPath(root, env), id, toStore);
}

/** EMPTY-OVERWRITE GUARD (2026-11-02 review, MUST): a persist of an EMPTY
 *  message array must never replace an existing non-empty blob. The
 *  clobber path it blocks: a Chat constructed without seeded history (e.g.
 *  a background AgentRunBridge binding a never-visited session via
 *  resolveBackgroundProjectSession) fires its mount persist with [] and
 *  would wipe the session's real disk history. Deliberate wipes (reset /
 *  delete paths) write through other helpers, not through saveMessages*.
 *  Returns true when the write was refused. */
async function refuseEmptyOverwrite(
  target: LazyStore,
  id: string,
  toStore: unknown[],
): Promise<boolean> {
  if (toStore.length > 0) return false;
  // Check BOTH homes: the per-session file (current) and the legacy in-store
  // key (a session persisted by an older build, not yet migrated on read).
  const fromFile = await readBlobFile(id);
  const existing =
    fromFile && fromFile.length > 0
      ? fromFile
      : await target.get<unknown>(messagesKey(id)).catch(() => null);
  const hadContent = Array.isArray(existing) && existing.length > 0;
  if (!hadContent) return false; // nothing to protect
  console.warn(
    `[saveMessages] refusing to overwrite ${existing!.length} persisted messages for session ${id} with an empty array (unseeded-chat clobber guard)`,
  );
  return true;
}

/** JSON round-trip + image/tool-payload elision + size-trim + validity
 *  check. Returns the prepared array, or null when the messages are not
 *  persistable (unserializable / invalid JSON). Shared by saveMessages and
 *  saveMessagesForRoot. */
/**
 * Prepared-message cache: the original UIMessage object -> its store-ready
 * clone + exact JSON string. Per-flush cost during a stream drops from
 * 3-4 FULL-ARRAY serialization passes (the old JSON.parse(JSON.stringify)
 * + size-guard stringify + verify parse - the main-thread freeze behind
 * "switching projects lags while an agent is thinking", 2026-11-06) to
 * cloning ONE message: history objects are stable, so each is prepared
 * exactly once per object identity. The LAST message is always prepared
 * fresh - a streaming run rebuilds it per flush, and a stale cached clone
 * would freeze the persisted tail.
 */
type PreparedEntry = { stored: unknown; json: string };
const preparedCache = new WeakMap<object, PreparedEntry>();

function prepareOne(m: UIMessage, cacheable: boolean): PreparedEntry | null {
  const key = m as unknown as object;
  if (cacheable && m != null && typeof m === "object") {
    const hit = preparedCache.get(key);
    if (hit) return hit;
  }
  // Deep-clone via JSON round-trip to strip any non-serializable values
  // (undefined, BigInt, Symbol, functions, circular refs) that would
  // produce corrupted or unreadable store data.
  let stored: unknown;
  try {
    stored = JSON.parse(JSON.stringify(m));
  } catch (err) {
    console.error(
      "[saveMessages] Message contains non-serializable data - skipping persist:",
      err,
    );
    return null;
  }
  // Strip image data-URLs and bulky tool payloads to keep the store file
  // compact. All four walk per-message parts, so a 1-element array works.
  const single = [stored];
  stripInlineImagesInPlace(single);
  elideBulkyToolInputsInPlace(single);
  elideScreenCaptureOutputsInPlace(single);
  stripMediaBase64InPlace(single);
  let json: string;
  try {
    json = JSON.stringify(stored);
  } catch (err) {
    console.error(
      "[saveMessages] Message failed to stringify - skipping persist:",
      err,
    );
    return null;
  }
  const entry: PreparedEntry = { stored, json };
  if (cacheable && m != null && typeof m === "object") preparedCache.set(key, entry);
  return entry;
}

/** TEST SEAM (behavioral coverage in sessions.test.ts): the per-message
 *  prepare cache is the switch-lag fix - it must prepare identical output
 *  to a full JSON round-trip while touching each historical message once. */
export function __prepareMessagesForStore(
  messages: UIMessage[],
): unknown[] | null {
  return prepareMessagesForStore(messages);
}

function prepareMessagesForStore(messages: UIMessage[]): unknown[] | null {
  const entries: PreparedEntry[] = [];
  const last = messages.length - 1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const entry = prepareOne(m, i !== last);
    if (!entry) return null;
    entries.push(entry);
  }

  // Guard against unbounded growth - if the serialized JSON exceeds
  // MAX_MESSAGES_JSON_BYTES, trim to the most recent messages. Without
  // this, a single session can balloon the store file to multiple MB
  // and cause the same freeze on the next launch. The array JSON is
  // assembled from cached per-message strings - exact, no re-stringify.
  const jsonLen = (n: number) => {
    let sum = n + 1; // '[' + ']' + (n-1) commas
    for (let i = entries.length - n; i < entries.length; i++) {
      sum += entries[i]!.json.length;
    }
    return sum;
  };
  let out: unknown[] = entries.map((e) => e.stored);
  if (jsonLen(entries.length) > MAX_MESSAGES_JSON_BYTES) {
    // Keep the most recent messages that fit under the cap.
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonLen(mid) <= MAX_MESSAGES_JSON_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    out = out.slice(-lo || -1);
  }
  return out;
}

/** Write a prepared message blob. `path` is accepted for call-site
 *  compatibility only: since 2026-12-24 the blob is a PER-SESSION FILE keyed
 *  by session id alone, so a background project's write neither rewrites nor
 *  re-routes a shared multi-MB store file. */
async function writePreparedMessages(
  path: string,
  id: string,
  toStore: unknown[],
): Promise<void> {
  void path;
  await queueBlobWrite(id, toStore);
}

export async function deleteSessionData(id: string): Promise<void> {
  clearSessionArchive(id);
  legacyMigrated.delete(id);
  await deleteBlobFile(id);
  // Legacy in-store key (older builds) — also removed if it is still there.
  try {
    await store.delete(messagesKey(id));
  } catch {
    // a store that was never loaded has nothing to delete
  }
}

export function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Fork a session at a specific message index.
 * Creates a new session with messages from the source up to (and including) atMessageIndex.
 */
export async function forkSession(
  sourceId: string,
  atMessageIndex: number,
): Promise<{ newId: string; messages: UIMessage[] }> {
  const source = await loadMessages(sourceId);
  if (!source) throw new Error("source session not found");
  if (atMessageIndex < 0 || atMessageIndex >= source.length) {
    throw new Error(`invalid message index: ${atMessageIndex}`);
  }
  const forkedMessages = source.slice(0, atMessageIndex + 1);
  const newId = newSessionId();
  await saveMessages(newId, forkedMessages);
  return { newId, messages: forkedMessages };
}

export function deriveTitle(messages: UIMessage[]): string {
  let quoteFallback: string | null = null;
  for (const m of messages) {
    if (m.role !== "user") continue;
    for (const p of m.parts) {
      if (p.type !== "text") continue;
      const raw = (p as { text: string }).text;
      const quoted = splitQuoteBlock(raw);
      if (!quoteFallback && quoted?.quoteText.trim()) {
        quoteFallback = quoted.quoteText.trim().split("\n")[0];
      }
      // Skills (2026-11-02): the composer prepends `<skill name="…">` blocks
      // ahead of the user's text, so the first line would otherwise be the
      // literal opening tag. Strip the whole block (same shape as
      // chatText.ts SKILL_RE) before deriving the title.
      const text = raw
        .replace(/<terminal-context[\s\S]*?<\/terminal-context>\s*/g, "")
        .replace(/<selection[\s\S]*?<\/selection>\s*/g, "")
        .replace(/<file[\s\S]*?<\/file>\s*/g, "")
        .replace(/<snippet[\s\S]*?<\/snippet>\s*/g, "")
        .replace(/<skill\s+name="[^"]+">[\s\S]*?<\/skill>\s*/g, "")
        .replace(/<quote[\s\S]*?<\/quote>\s*/g, "")
        .replace(/<Kai-command[^>]*\/>\s*/g, "")
        .trim();
      if (!text) continue;
      const first = text.split("\n")[0].trim();
      return first.length > 40 ? `${first.slice(0, 40)}…` : first;
    }
  }
  if (quoteFallback) {
    return quoteFallback.length > 40
      ? `${quoteFallback.slice(0, 40)}…`
      : quoteFallback;
  }
  return "New chat";
}
