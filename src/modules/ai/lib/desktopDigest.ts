/**
 * Quiet-when-visible desktop notifications (2026-10-31).
 *
 * HISTORY: OS popups were removed (2026-10-29) because parallel projects
 * spammed a toast per event. They are back, GATED — the rules from the
 * user's ask:
 *
 *  1. VISIBLE WINDOW = NEVER toast. The rail dot + panel already have the
 *     user's attention. Visibility is read AT FIRE TIME from the window
 *     API (isVisible + isMinimized), never from a cached event - so a
 *     re-shown window can never be told about something it already shows.
 *  2. HIDDEN (minimized / closed-to-tray) = toast only for the three
 *     classes that matter: APPROVAL needed, ERROR settled, run
 *     COMPLETELY finished (busy -> idle transition - a whole-run end,
 *     never a mid-run tool step).
 *  3. NO SPAM: events coalesce behind the settle fuse into ONE multi-line
 *     toast (five projects finishing at once = "5 KAI updates", not five
 *     toasts). Same (project, kind) pair collapses to one line. The
 *     pair re-arms after each drain so a LATER second run is a new item.
 *  4. Re-show during the fuse window drops the queue - the UI
 *     surfaces everything the moment the window comes back.
 *  5. Approvals drain immediately (latency matters there); done/error
 *     wait out the settle fuse.
 *  6. INTERMEDIARY RUNS NEVER PING (2026-12-01): a "finished" toast is
 *     only for a run that STAYED settled. The settle fuse is long
 *     (SETTLE_FUSE_MS) and a busy transition RETRACTS that project's
 *     queued done/error items — an agent that immediately continues
 *     (approval round, steering queue, auto-continue, retry) started a
 *     new run, and the earlier settle would have read "job finished"
 *     for what was only a step. Approvals are never retracted — they
 *     need attention regardless of what the agent does next.
 *
 * The queue is module-scoped and ephemeral BY DESIGN: durable surfaces
 * (rail dots, session history, Telegram pings) persist everything; the
 * toast is a courtesy for the hidden window. A missed toast is
 * recoverable from the rail.
 */

export type DigestKind = "approval" | "error" | "done";

export type DigestItem = {
  project: string;
  kind: DigestKind;
  detail: string;
};

/**
 * Settle fuse for done/error items (ms). LONG on purpose (2026-12-01): the
 * 2s window let staggered back-to-back runs toast one-per-run, and a run
 * that settles only to immediately continue (the common auto-approve /
 * steering / retry loop) still pinged "finished" per step. 12s covers a
 * step boundary; the busy retraction below covers the rest.
 */
const SETTLE_FUSE_MS = 12_000;
/** Hard cap - a pathological loop must not balloon the queue. */
const DIGEST_CAP = 50;

let queue: DigestItem[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/** Window API seam - overridden in tests, absent in plain web. */
export const digestWindowApi: {
  isVisible: () => Promise<boolean>;
  isMinimized: () => Promise<boolean>;
  notify: (title: string, body: string) => Promise<void>;
} = {
  isVisible: async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow().isVisible();
  },
  isMinimized: async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow().isMinimized();
  },
  notify: async (title, body) => {
    const mod = await import("@tauri-apps/plugin-notification");
    if (await mod.isPermissionGranted()) {
      mod.sendNotification({ title, body });
    }
  },
};

/** Fire the toast for everything queued. Async on purpose (visibility read). */
export async function drainDigest(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (queue.length === 0) {
    return;
  }
  const items = queue;
  queue = [];
  // Re-arm: a LATER second run of the same (project, kind) is a new item.
  // (Within one queue the seen-map below collapses duplicates to counts.)
  // GLOBAL MUTE first (Settings -> General -> Notifications): user asked for
  // NO toasts, even when hidden. Checked BEFORE the window API so a muted
  // user pays zero Tauri IPC round-trips per drain; the rail dot + panel
  // still carry the signal.
  try {
    const { usePreferencesStore } = await import("@/modules/settings/preferences");
    if (usePreferencesStore.getState().notificationsMuted) return;
  } catch {
    /* preferences unavailable - fall through and toast as before */
  }
  // THE GATE - read at fire time. Window visible again = drop everything:
  // the UI shows it, a toast would be a duplicate.
  try {
    if (
      (await digestWindowApi.isVisible()) &&
      !(await digestWindowApi.isMinimized())
    ) {
      return;
    }
  } catch {
    return; // window API unavailable (tests/plain web) - fail quiet
  }
  // Collapse same (project, kind) into counted lines.
  const lines: string[] = [];
  const seen = new Map<string, number>();
  for (const it of items) {
    const key = `${it.project}|${it.kind}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n === 1) {
      lines.push(formatLine(it));
    } else {
      lines[lines.length - 1] = formatLine(it, n);
    }
  }
  const title =
    items.length === 1 ? lines[0]!.split("\n")[0]! : `${items.length} KAI updates`;
  try {
    await digestWindowApi.notify(title, lines.slice(0, 6).join("\n"));
  } catch {
    /* notification denied/unavailable - fail quiet */
  }
}

function formatLine(it: DigestItem, count?: number): string {
  const label =
    it.kind === "approval"
      ? "needs your approval"
      : it.kind === "error"
        ? "stopped on an error"
        : "finished";
  const suffix = count && count > 1 ? ` (x${count})` : "";
  return `${it.project} ${label}${suffix}${it.detail ? ` - ${it.detail}` : ""}`;
}

/** Offer an event into the digest. The ONLY enqueue path. */
export function offerToDigest(item: DigestItem): void {
  queue.push(item);
  if (queue.length > DIGEST_CAP) queue.splice(0, queue.length - DIGEST_CAP);
  // Fuse (re)computed over the WHOLE queue every offer: approvals keep
  // their 0ms latency — a settle item already fusing must never delay an
  // approval that lands behind it (the old first-item-wins timer did).
  // Settle items (done/error) ride the long fuse so a busy retraction can
  // still cancel them (rule 6).
  const delay = queue.some((q) => q.kind === "approval") ? 0 : SETTLE_FUSE_MS;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void drainDigest();
  }, delay);
}

/**
 * Busy-transition retraction (2026-12-01 rule 6): the agent started ANOTHER
 * run before the settle fuse fired — the queued "finished"/"error" toast
 * for that project would be a lie (the task continues). Drop the project's
 * queued settle items; approvals stay queued (they need attention whenever
 * they surfaced). Empties the timer when nothing is left.
 */
export function retractDigestSettled(project: string): void {
  if (queue.length === 0) return;
  queue = queue.filter(
    (q) => !(q.project === project && (q.kind === "done" || q.kind === "error")),
  );
  if (queue.length === 0 && timer) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Test seam: reset module state. */
export function resetDigestForTests(): void {
  queue = [];
  if (timer) clearTimeout(timer);
  timer = null;
}