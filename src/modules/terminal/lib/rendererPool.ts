import { detectMonoFontFamily } from "@/lib/fonts";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  SHORTCUTS,
  matchBinding,
  type KeyBinding,
  type ShortcutId,
} from "@/modules/shortcuts/shortcuts";
import { buildTerminalTheme } from "@/styles/terminalTheme";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { describeRenderEnv, logLeaf } from "./leafLog";

/** Open a URL, routing localhost / proxy-eligible links to the preview tab. */
function smartOpenUrl(uri: string): void {
  let isLocal = false;
  try {
    const u = new URL(uri);
    isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  } catch { /* invalid URL — fall through to OS browser */ }
  if (isLocal) {
    // Dispatch a custom event that App.tsx listens for.
    window.dispatchEvent(new CustomEvent<string>("Kai:open-in-preview", { detail: uri }));
  } else {
    void openUrl(uri).catch(console.error);
  }
}

export const POOL_MAX_SIZE = 5;
const FIT_DEBOUNCE_MS = 8;
const PTY_RESIZE_DEBOUNCE_MS = 256;
const SNAPSHOT_SCROLLBACK_CAP = 5_000;

// ── LIVE-OUTPUT PACING (2026-12-06 flood-freeze fix) ────────────────────────
// The Rust PTY flusher pushes bytes every 4ms; writeLiveToSlot used to hand
// every chunk STRAIGHT to term.write(). A flooding child (vitest/cargo test
// suites, `pnpm install` with progress spam) saturated xterm's parser on the
// webview main thread for seconds at a time and the whole UI froze. Now:
//   * a direct write ONLY when nothing is queued and the chunk fits the
//     per-frame budget (keeps typing latency at zero),
//   * anything else joins a bounded backlog drained at a fixed byte budget
//     per animation frame, so input/paint events get their frame slice,
//   * a flood that outruns the backlog cap drops it (keeping the newest tail)
//     and prints a visible truncation notice, like the PTY-side OVERFLOW_NOTICE.
// Note requestAnimationFrame stops firing while the window is hidden, so a
// backlog that built up in the background drains (paced) on the next visible
// frame; while hidden it just accumulates under the same cap.
const LIVE_WRITE_BUDGET_BYTES = 192 * 1024;
const LIVE_BACKLOG_CAP_BYTES = 4 * 1024 * 1024;
const LIVE_OVERFLOW_NOTICE_BYTES = new TextEncoder().encode(
  "\r\n\x1b[7m[kai] high-volume output truncated to keep the app responsive\x1b[27m\r\n",
);

export type SlotAdapter = {
  resolveLeaf(leafId: number): LeafBridge | null;
  evictLeaf(leafId: number): void;
  isLeafFocused(leafId: number): boolean;
  /** True when the leaf produced PTY output within the last few seconds -
   *  an actively RUNNING command (build, dev server, test suite). The
   *  eviction scorer protects such leaves (smooth-switch 2026-10-31):
   *  taking a renderer away from a live build means a serialize + WebGL
   *  teardown AND a re-bind when the user returns - the expensive case
   *  the pool should avoid when any cold leaf can serve instead. */
  leafProducedRecently?: (leafId: number) => boolean;
};

export type LeafBridge = {
  writeToPty(data: string): void;
  resizePty(cols: number, rows: number): void;
};

export type Slot = {
  readonly id: number;
  readonly term: Terminal;
  readonly fitAddon: FitAddon;
  readonly searchAddon: SearchAddon;
  readonly serializeAddon: SerializeAddon;
  readonly host: HTMLDivElement;
  webglAddon: WebglAddon | null;
  webglCanvases: HTMLCanvasElement[];
  currentLeafId: number | null;
  oscDisposers: (() => void)[];
  observer: ResizeObserver | null;
  fitTimer: ReturnType<typeof setTimeout> | null;
  ptyTimer: ReturnType<typeof setTimeout> | null;
  unhideRaf: number | null;
  unhideTimer: ReturnType<typeof setTimeout> | null;
  /** Pending paced-backlog replay slice (see replayBacklog). */
  replayTimer: ReturnType<typeof setTimeout> | null;
  /** Drains the REST of an in-flight paced replay synchronously. Non-null
   *  only while a replay is running; set by replayBacklog (see
   *  writeLiveToSlot for why live output forces it). */
  finishReplay: (() => void) | null;
  /** LIVE-OUTPUT PACING (2026-12-06): queued PTY chunks drained by
   *  drainLiveBacklog at LIVE_WRITE_BUDGET_BYTES per animation frame. */
  liveBacklog: Uint8Array[];
  /** Pending rAF drain ticket for liveBacklog (null when none scheduled). */
  liveRaf: number | null;
  webglRecoveryTimer: ReturnType<typeof setTimeout> | null;
  /** Once-per-bind: the first keystroke forwarded to the PTY is file-logged
   *  (input-path proof — see term.onData in createSlot). */
  sawKeystroke: boolean;
  lastCols: number;
  lastRows: number;
  lastW: number;
  lastH: number;
  lastUsedAt: number;
};

const slots: Slot[] = [];
let recyclerEl: HTMLDivElement | null = null;
let adapter: SlotAdapter | null = null;

export function configureRendererPool(a: SlotAdapter): void {
  adapter = a;
}

export function forEachSlot(fn: (slot: Slot) => void): void {
  for (const s of slots) fn(s);
}

export function poolSize(): number {
  return slots.length;
}

function getRecycler(): HTMLDivElement {
  if (recyclerEl && recyclerEl.isConnected) return recyclerEl;
  const el = document.createElement("div");
  el.setAttribute("data-Kai-recycler", "");
  el.style.cssText =
    "position:fixed;left:-99999px;top:-99999px;width:1024px;height:768px;overflow:hidden;pointer-events:none;contain:strict;";
  document.body.appendChild(el);
  recyclerEl = el;
  return el;
}

function termOptions() {
  const prefs = usePreferencesStore.getState();
  return {
    fontFamily: detectMonoFontFamily(),
    fontSize: Math.max(4, Math.round(prefs.terminalFontSize * prefs.zoomLevel)),
    theme: buildTerminalTheme(),
    cursorBlink: false,
    cursorStyle: "bar" as const,
    cursorInactiveStyle: "outline" as const,
    scrollback: prefs.terminalScrollback,
    allowProposedApi: true,
  };
}

function createSlot(): Slot {
  const term = new Terminal(termOptions());
  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  const serializeAddon = new SerializeAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(serializeAddon);
  term.loadAddon(
    new WebLinksAddon((_e, uri) => smartOpenUrl(uri)),
  );

  const host = document.createElement("div");
  host.style.cssText = "width:100%;height:100%;";
  host.setAttribute("data-Kai-slot", String(slots.length));
  getRecycler().appendChild(host);
  term.open(host);

  const slot: Slot = {
    id: slots.length,
    term,
    fitAddon,
    searchAddon,
    serializeAddon,
    host,
    webglAddon: null,
    webglCanvases: [],
    currentLeafId: null,
    oscDisposers: [],
    observer: null,
    fitTimer: null,
    ptyTimer: null,
    unhideRaf: null,
    unhideTimer: null,
    replayTimer: null,
    finishReplay: null,
    liveBacklog: [],
    liveRaf: null,
    webglRecoveryTimer: null,
    sawKeystroke: false,
    lastCols: term.cols,
    lastRows: term.rows,
    lastW: 0,
    lastH: 0,
    lastUsedAt: 0,
  };

  attachWebgl(slot);

  term.attachCustomKeyEventHandler((event) => {
    const leafId = slot.currentLeafId;
    if (leafId === null) return false;
    const bridge = adapter?.resolveLeaf(leafId);
    if (!bridge) return true;
    if (isCtrlBackspace(event)) {
      event.preventDefault();
      if (event.type === "keydown") bridge.writeToPty("\x17");
      return false;
    }
    if (isShiftEnter(event)) {
      event.preventDefault();
      if (event.type === "keydown") bridge.writeToPty("\x1b\r");
      return false;
    }
    return true;
  });

  term.onData((data) => {
    const leafId = slot.currentLeafId;
    if (leafId === null) return;
    // Once-per-bind input-path proof. If a blank pane logs this, keys reach
    // xterm AND the slot→PTY bridge (the wedge is purely visual). If a blank
    // pane NEVER logs it, input is blocked upstream — focus/pointer-events —
    // which is a different bug than "renderer paints nothing".
    if (!slot.sawKeystroke) {
      slot.sawKeystroke = true;
      logLeaf(leafId, `first keystroke forwarded to PTY (${data.length}B)`);
    }
    adapter?.resolveLeaf(leafId)?.writeToPty(data);
  });

  slots.push(slot);
  return slot;
}

type PickResult = { slot: Slot; previousLeafId: number | null };

function isAltScreen(s: Slot): boolean {
  try {
    return s.term.buffer.active.type === "alternate";
  } catch {
    return false;
  }
}

function pickSlotFor(leafId: number): PickResult {
  const free = slots.find((s) => s.currentLeafId === null);
  if (free) return { slot: free, previousLeafId: null };
  if (slots.length < POOL_MAX_SIZE)
    return { slot: createSlot(), previousLeafId: null };

  let best: Slot | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const s of slots) {
    if (s.currentLeafId === leafId) return { slot: s, previousLeafId: null };
    const focused =
      s.currentLeafId !== null &&
      (adapter?.isLeafFocused(s.currentLeafId) ?? false);
    // Activity protection (smooth-switch): a slot whose leaf is RUNNING a
    // command is the expensive eviction (serialize + teardown + re-bind on
    // return). Same weight class as alt-screen: still evictable when the
    // pool is all-hot, but never picked while a cold leaf exists.
    const hot =
      s.currentLeafId !== null &&
      (adapter?.leafProducedRecently?.(s.currentLeafId) ?? false);
    const score =
      (isAltScreen(s) ? 100 : 0) +
      (hot ? 100 : 0) +
      (focused ? 10 : 0) +
      s.lastUsedAt / 1e12;
    if (score < bestScore) {
      bestScore = score;
      best = s;
    }
  }
  const chosen = best!;
  // Notify the adapter so it can snapshot/unbind the evicted leaf,
  // then destroy the slot to release GPU/DOM/event resources.
  if (chosen.currentLeafId !== null) {
    adapter?.evictLeaf(chosen.currentLeafId);
  }
  destroySlot(chosen);
  // Create a fresh terminal — recycling a disposed Terminal is not safe.
  return { slot: createSlot(), previousLeafId: null };
}

export type AcquireParams = {
  leafId: number;
  container: HTMLDivElement;
  snapshot: string | null;
  /** Yields ring chunks with their REMAINING byte count (paced replay -
   *  see bindSlot). The iterator is one-shot: consuming or abandoning it
   *  spends the ring. */
  drainRing: () => Generator<{ bytes: Uint8Array; remaining: number }>;
  shellExited: boolean;
  searchQuery: string | null;
  cols: number;
  rows: number;
  onScopeChange: (cols: number, rows: number) => void;
  registerOsc: (term: Terminal) => (() => void)[];
  onSearchReady: (addon: SearchAddon) => void;
};

export function acquireSlot(params: AcquireParams): Slot {
  const existing = slots.find((s) => s.currentLeafId === params.leafId);
  if (existing) {
    rewireSlot(existing, params);
    return existing;
  }

  const pick = pickSlotFor(params.leafId);
  if (
    pick.slot.currentLeafId !== null &&
    pick.slot.currentLeafId !== params.leafId
  ) {
    detachSlotFromLeaf(pick.slot);
  }
  bindSlot(pick.slot, params);
  return pick.slot;
}

/** Per-frame byte budget for the paced backlog replay. ~32KB keeps a
 *  well-filled frame under 16ms on modest hardware; the fuse guarantees
 *  completion regardless. */
const REPLAY_CHUNK_BYTES = 32 * 1024;
/** Hard cap on total replay wall time: past this, finish in one write. */
const REPLAY_FUSE_MS = 2_000;

/** Stream the dormant ring's backlog into a freshly bound slot in
 *  per-frame slices. See bindSlot's replay comment for the why.
 *
 *  `onDone` fires exactly once, AFTER the last backlog byte reached xterm —
 *  and never at all when the slot was re-bound mid-replay (the new bind owns
 *  the pane and writes its own epilogue). The cursor-show lives there: it
 *  must not land in the middle of the drain, or the caret is painted on an
 *  intermediate history line for the rest of the replay. */
function replayBacklog(
  slot: Slot,
  p: AcquireParams,
  onDone: () => void,
): void {
  const iter = p.drainRing();
  const startedAt = performance.now();

  /** Finish the backlog NOW, synchronously, then close the replay. */
  const finish = (): void => {
    if (slot.finishReplay !== finish) return; // already done / cancelled
    // A rebound slot belongs to a different leaf's buffer: never pour this
    // leaf's remaining history into it, and never run its epilogue.
    if (slot.currentLeafId !== p.leafId) {
      slot.finishReplay = null;
      return;
    }
    slot.finishReplay = null;
    if (slot.replayTimer) clearTimeout(slot.replayTimer);
    slot.replayTimer = null;
    try {
      let next = iter.next();
      while (!next.done) {
        slot.term.write(next.value.bytes);
        next = iter.next();
      }
    } catch (e) {
      console.warn("[Kai-pool] backlog replay failed:", e);
    }
    onDone();
  };
  slot.finishReplay = finish;

  const writeSlice = (): void => {
    if (slot.currentLeafId !== p.leafId) {
      // Slot re-bound to another leaf mid-replay: abandon the iterator (the
      // ring's finally resets it; the rest of THIS backlog is spent - a
      // re-bind replays from the snapshot, not a half-drained ring).
      if (slot.finishReplay === finish) slot.finishReplay = null;
      iter.return?.(undefined as never);
      return;
    }
    let written = 0;
    try {
      while (written < REPLAY_CHUNK_BYTES) {
        const next = iter.next();
        if (next.done) {
          if (slot.finishReplay === finish) slot.finishReplay = null;
          onDone();
          return;
        }
        slot.term.write(next.value.bytes);
        written += next.value.bytes.length;
      }
    } catch (e) {
      console.warn("[Kai-pool] backlog replay failed:", e);
      if (slot.finishReplay === finish) slot.finishReplay = null;
      onDone();
      return;
    }
    if (performance.now() - startedAt > REPLAY_FUSE_MS) {
      // Fuse: stop pacing, finish synchronously so the backlog can never
      // dribble forever.
      finish();
      return;
    }
    // Continue next frame. setTimeout, not rAF: rAF is throttled while the
    // OS window is hidden, and a paced drain must keep making progress.
    slot.replayTimer = setTimeout(() => {
      slot.replayTimer = null;
      writeSlice();
    }, 0);
  };
  writeSlice();
}

/**
 * Write LIVE PTY output into a bound slot.
 *
 * Live bytes must never interleave with an in-flight paced replay. The
 * replay appends PRE-BIND HISTORY (`npm run dev` spam from while the tab was
 * dormant) on top of output the user is already watching, so the visible
 * line jumps backwards and the cursor is left blinking ABOVE the last
 * printed line until the backlog finishes. Flushing the replay first keeps
 * live bytes strictly last.
 */
export function writeLiveToSlot(slot: Slot, bytes: Uint8Array): void {
  if (slot.finishReplay) slot.finishReplay();
  if (bytes.length === 0) return;
  // Idle fast path: a chunk that fits the whole per-frame budget with nothing
  // queued goes straight through - typing and normal command output keep
  // zero added latency. Everything heavier joins the paced backlog.
  if (
    slot.liveRaf === null &&
    slot.liveBacklog.length === 0 &&
    bytes.length <= LIVE_WRITE_BUDGET_BYTES
  ) {
    slot.term.write(bytes);
    return;
  }
  let incoming: Uint8Array = bytes;
  let total = incoming.length;
  for (const c of slot.liveBacklog) total += c.length;
  if (total > LIVE_BACKLOG_CAP_BYTES) {
    // Flood: keep the newest tail that fits plus a visible notice, drop the
    // rest. Same contract as the Rust reader's MAX_PENDING overflow notice.
    const room = LIVE_BACKLOG_CAP_BYTES - LIVE_OVERFLOW_NOTICE_BYTES.length;
    if (incoming.length > room) incoming = incoming.subarray(incoming.length - room);
    slot.liveBacklog.length = 0;
    slot.liveBacklog.push(LIVE_OVERFLOW_NOTICE_BYTES.subarray(0));
    total = LIVE_OVERFLOW_NOTICE_BYTES.length + incoming.length;
  }
  slot.liveBacklog.push(incoming);
  scheduleLiveDrain(slot);
}

/** Schedule at most ONE rAF drain per slot; the drain reschedules itself
 *  while the backlog is non-empty (drainLiveBacklow keeps ordering). */
function scheduleLiveDrain(slot: Slot): void {
  if (slot.liveRaf !== null) return;
  slot.liveRaf = requestAnimationFrame(() => {
    slot.liveRaf = null;
    drainLiveBacklog(slot);
  });
}

/** Write queued live bytes at a fixed byte budget per frame. Order is
 *  preserved (FIFO, head split mid-chunk when needed). */
function drainLiveBacklog(slot: Slot): void {
  let budget = LIVE_WRITE_BUDGET_BYTES;
  while (budget > 0 && slot.liveBacklog.length > 0) {
    const chunk = slot.liveBacklog[0]!;
    if (chunk.length <= budget) {
      slot.liveBacklog.shift();
      slot.term.write(chunk);
      budget -= chunk.length;
    } else {
      slot.liveBacklog[0] = chunk.subarray(budget);
      slot.term.write(chunk.subarray(0, budget));
      budget = 0;
    }
  }
  if (slot.liveBacklog.length > 0) scheduleLiveDrain(slot);
}

function bindSlot(slot: Slot, p: AcquireParams): void {
  slot.currentLeafId = p.leafId;
  slot.lastUsedAt = performance.now();
  slot.sawKeystroke = false;

  cancelPendingUnhide(slot);
  if (slot.replayTimer) clearTimeout(slot.replayTimer);
  slot.replayTimer = null;
  slot.finishReplay = null;
  slot.host.style.visibility = "hidden";

  try {
    if (slot.host.parentNode !== p.container) {
      p.container.appendChild(slot.host);
    }

    slot.term.options.disableStdin = p.shellExited;
    slot.term.clear();
    slot.term.reset();

    if (
      p.cols > 0 &&
      p.rows > 0 &&
      (slot.term.cols !== p.cols || slot.term.rows !== p.rows)
    ) {
      slot.term.resize(p.cols, p.rows);
    }

    if (p.snapshot) {
      try {
        slot.term.write(p.snapshot);
      } catch (e) {
        console.warn("[Kai] snapshot replay failed:", e);
      }
    }
    // ── PACED BACKLOG REPLAY (2026-10-31 smooth-switch fix) ────────────
    // The old single-shot drainRing write replayed up to 256KB of output
    // accumulated while the project was hidden in ONE synchronous pass -
    // xterm parse + WebGL render of a whole build log before the first
    // frame - exactly the "switching into a busy project freezes for a
    // beat" jank. The snapshot above already restored the visible state;
    // the backlog is history, so it streams in CHUNK_BYTES-per-frame slices
    // with a hard completion fuse. The pane is live and interactive from
    // the first frame; new PTY output goes through writeLiveToSlot, which
    // flushes the rest of this replay first so live bytes are never
    // interleaved into the middle of old history.
    replayBacklog(slot, p, () => {
      // Backlog fully drained: only now is the cursor at the true end of
      // the buffer. Writing the show-cursor EARLIER (the pre-fix order)
      // left the caret painted on an intermediate history line until the
      // drain finished - the "cursor blinks before the last printed line"
      // symptom on a busy hidden project.
      //
      // Skip it in the ALTERNATE buffer: a full-screen app (vim, less, htop,
      // fzf) owns the cursor and deliberately hides it (`\x1b[?25l`). Forcing
      // it visible there made the caret blink over the app's own layout.
      if (isAltScreen(slot)) return;
      try {
        slot.term.write("\x1b[?25h");
      } catch (e) {
        console.debug("[Kai-pool] cursor-show write failed:", e);
      }
    });

    for (const d of slot.oscDisposers) {
      try {
        d();
      } catch (e) {
        console.debug("[Kai-pool] osc disposer failed:", e);
      }
    }
    slot.oscDisposers = p.registerOsc(slot.term);

    setupResizeObserver(slot, p);
    slot.fitAddon.fit();
    slot.lastCols = slot.term.cols;
    slot.lastRows = slot.term.rows;
    slot.lastW = p.container.clientWidth;
    slot.lastH = p.container.clientHeight;
    if (slot.lastCols !== p.cols || slot.lastRows !== p.rows) {
      p.onScopeChange(slot.lastCols, slot.lastRows);
      // Keep ConPTY in sync with the fitted viewport immediately. The PTY is
      // spawned at a default size (80x24); if we only update the session cache
      // here and wait for a later ResizeObserver change, ConPTY keeps rendering
      // at the wrong dimensions — its repaints and `clear` then target the wrong
      // row range, which shows up as artifacts overwriting past lines and a
      // `clear` that doesn't clear the bottom of the pane.
      adapter?.resolveLeaf(p.leafId)?.resizePty(slot.lastCols, slot.lastRows);
    }

    if (p.searchQuery) {
      try {
        slot.searchAddon.findNext(p.searchQuery);
      } catch (e) {
        console.debug("[Kai-pool] search replay failed:", e);
      }
    }

    applyCursorBlinkOnSlot(slot, adapter?.isLeafFocused(p.leafId) ?? false);
  } catch (e) {
    // A throw anywhere between the visibility:hidden above and the unhide
    // below used to leave the host permanently hidden: a slot that still
    // streamed output and accepted typing, but rendered NOTHING (blank
    // pane, live shell — seen on project reopen). Worse, the throw escaped
    // as an unhandled promise rejection (the font-gate `.then(bind)` had no
    // catch), so it never appeared in any log. Roll the slot back to a
    // clean detached state and rethrow — the session bind-retry loop and
    // watchdog handle recovery.
    console.error("[Kai-pool] bindSlot failed — rolling back slot:", e);
    detachSlotFromLeaf(slot);
    throw e;
  }

  // Reached on every success path (the catch path restored visibility via
  // detachSlotFromLeaf) — the unhide can no longer be skipped.
  scheduleUnhide(slot);

  p.onSearchReady(slot.searchAddon);
}

// Unhiding must not depend on rAF alone: while the OS window is hidden
// (packaged boots start hidden until first paint) Chromium does not run the
// rAF loop, and pending callbacks can sit queued indefinitely on WebView2 —
// leaving the slot permanently `visibility:hidden`: a bound, streaming,
// yet blank terminal pane. A short timer guarantees the unhide.
const UNHIDE_FALLBACK_MS = 400;

function scheduleUnhide(slot: Slot): void {
  let finished = false;
  const leafId = slot.currentLeafId;
  const finish = (source: "raf" | "timer") => {
    if (finished) return;
    finished = true;
    slot.unhideRaf = null;
    slot.unhideTimer = null;
    slot.host.style.visibility = "";
    // Forced repaint on reveal — the prime blank-pane suspect. The webgl
    // context and its atlases can be created while this host is BOTH
    // offscreen in the recycler (createSlot attaches it at left:-99999px)
    // AND visibility:hidden (bindSlot above) — WebView2 sometimes paints
    // NOTHING on the first on-screen frame, streaming into a live-but-blank
    // surface even though the buffer, layout and DOM are all correct. That is
    // exactly what the render probe shows on a wedge (canvas sized, topAt=IN,
    // hiddenAncestor=none — yet the user sees blank). Re-run the render pass
    // now that the host is visible; if the addon is gone (context lost before
    // it ever painted, or the load threw) re-attach it so the DOM renderer
    // isn't silently the only path. Cheap: a no-op when the surface is
    // already clean.
    try {
      slot.term.refresh(0, Math.max(0, slot.term.rows - 1));
    } catch (e) {
      console.debug("[Kai-pool] reveal refresh failed:", e);
    }
    if (usePreferencesStore.getState().terminalWebglEnabled && !slot.webglAddon) {
      attachWebgl(slot);
    }
    // The blank-pane smoking gun, now in the FILE log (was console-only, so
    // we could never tell rAF-reveal from timer-reveal from no-reveal in a
    // packaged repro). source names who fired it; the host's own computed
    // visibility is what describeRenderEnv(s.container) could NOT see (the
    // host is a CHILD of the container, and bindSlot hides exactly this
    // element).
    if (leafId !== null) {
      const hr = slot.host.getBoundingClientRect();
      // Buffer state: separates "bytes never parsed into the buffer" (wrong
      // slot / parser wedge) from "buffer has text, screen shows nothing"
      // (renderer). cursorY=0,cursorX=0 + empty text at reveal means the
      // prompt hasn't parsed yet — the first-output line is the pairing.
      const b = slot.term.buffer.active;
      const lineText = (bb: typeof b) =>
        (bb.getLine(bb.cursorY)?.translateToString(true) ?? "")
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trimEnd()
          .slice(-48);
      // Focus + pointer-events: "can't type" with a healthy-looking DOM is
      // either the xterm element not focused (clicks can't fix it if
      // pointer-events:none) or input blocked elsewhere. elementFromPoint
      // hit-tests pointer-events:auto elements only, so the topAt probe
      // cannot see a pointer-events:none blocker — measure directly.
      const pe = (el: Element | null) =>
        el ? getComputedStyle(el).pointerEvents : "?";
      logLeaf(
        leafId,
        `slot unhidden via ${source} hostInline="${slot.host.style.visibility || "cleared"}" ` +
          `hostComputed="${getComputedStyle(slot.host).visibility}" ` +
          `hostRect=${Math.round(hr.width)}x${Math.round(hr.height)} ` +
          `peHost=${pe(slot.host)} peParent=${pe(slot.host.parentElement)} ` +
          `xtermFocus=${slot.term.element?.classList.contains("xterm-focus") ?? "?"} ` +
          `bufCursor=${b.cursorX},${b.cursorY} bufLine="${lineText(b)}" ` +
          describeRenderEnv(slot.host),
      );
      // Re-check after the shell has had time to emit its prompt. bufLine at
      // reveal is routinely empty 1ms after the first bytes — only a delayed
      // look separates "the prompt never parsed into this buffer" (wrong-slot
      // / IPC-feed wedge: RENDER can't be blamed) from "buffer full, screen
      // empty" (renderer wedge).
      setTimeout(() => {
        if (slot.currentLeafId !== leafId) return; // rebound/evicted since
        const bb = slot.term.buffer.active;
        logLeaf(
          leafId,
          `reveal+1s bufCursor=${bb.cursorX},${bb.cursorY} bufLine="${lineText(bb)}" ` +
            `xtermFocus=${slot.term.element?.classList.contains("xterm-focus") ?? "?"} ` +
            describeRenderEnv(slot.host),
        );
      }, 1000);
    }
    if (leafId !== null && adapter?.isLeafFocused(leafId)) {
      slot.term.focus();
    }
  };
  slot.unhideRaf = requestAnimationFrame(() => {
    slot.unhideRaf = requestAnimationFrame(() => finish("raf"));
  });
  slot.unhideTimer = setTimeout(() => finish("timer"), UNHIDE_FALLBACK_MS);
}

function cancelPendingUnhide(slot: Slot): void {
  if (slot.unhideRaf !== null) {
    cancelAnimationFrame(slot.unhideRaf);
    slot.unhideRaf = null;
  }
  if (slot.unhideTimer !== null) {
    clearTimeout(slot.unhideTimer);
    slot.unhideTimer = null;
  }
}

function rewireSlot(slot: Slot, p: AcquireParams): void {
  slot.lastUsedAt = performance.now();
  if (slot.host.parentNode !== p.container) {
    p.container.appendChild(slot.host);
  }
  setupResizeObserver(slot, p);
  slot.fitAddon.fit();
  slot.lastW = p.container.clientWidth;
  slot.lastH = p.container.clientHeight;
  if (slot.term.cols !== p.cols || slot.term.rows !== p.rows) {
    p.onScopeChange(slot.term.cols, slot.term.rows);
    adapter?.resolveLeaf(p.leafId)?.resizePty(slot.term.cols, slot.term.rows);
  }
  p.onSearchReady(slot.searchAddon);
}

function setupResizeObserver(slot: Slot, p: AcquireParams): void {
  slot.observer?.disconnect();
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;

  const container = p.container;
  const flushPty = () => {
    slot.ptyTimer = null;
    if (slot.currentLeafId !== p.leafId) return;
    if (slot.term.cols === slot.lastCols && slot.term.rows === slot.lastRows)
      return;
    slot.lastCols = slot.term.cols;
    slot.lastRows = slot.term.rows;
    const bridge = adapter?.resolveLeaf(p.leafId);
    bridge?.resizePty(slot.term.cols, slot.term.rows);
    p.onScopeChange(slot.lastCols, slot.lastRows);
  };

  slot.observer = new ResizeObserver(() => {
    if (slot.fitTimer) clearTimeout(slot.fitTimer);
    slot.fitTimer = setTimeout(() => {
      slot.fitTimer = null;
      if (slot.currentLeafId !== p.leafId) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === slot.lastW && h === slot.lastH) return;
      slot.lastW = w;
      slot.lastH = h;
      slot.fitAddon.fit();
      if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
      slot.ptyTimer = setTimeout(flushPty, PTY_RESIZE_DEBOUNCE_MS);
    }, FIT_DEBOUNCE_MS);
  });
  slot.observer.observe(container);
}

export type SerializeOutput = {
  snapshot: string | null;
  cols: number;
  rows: number;
};

export function releaseSlot(leafId: number): SerializeOutput | null {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return null;
  const out = serializeSlot(slot);
  detachSlotFromLeaf(slot);
  return out;
}

function serializeSlot(slot: Slot): SerializeOutput {
  let snapshot: string | null = null;
  try {
    const cap = Math.min(
      SNAPSHOT_SCROLLBACK_CAP,
      usePreferencesStore.getState().terminalScrollback,
    );
    snapshot = slot.serializeAddon.serialize({ scrollback: cap });
  } catch (e) {
    console.warn("[Kai] serialize failed:", e);
  }
  return { snapshot, cols: slot.term.cols, rows: slot.term.rows };
}

function detachSlotFromLeaf(slot: Slot): void {
  for (const d of slot.oscDisposers) {
    try {
      d();
    } catch (e) { console.debug("[Kai-pool] osc disposer failed:", e); }
  }
  slot.oscDisposers = [];

  slot.observer?.disconnect();
  slot.observer = null;
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;
  // A mid-flight paced replay stops with the unbind: the writeSlice guard
  // also checks currentLeafId, but clearing the timer prevents a straggler
  // slice from firing at all after the slot moves on.
  if (slot.replayTimer) clearTimeout(slot.replayTimer);
  slot.replayTimer = null;
  // Drop the drain handle too: a live write arriving after the unbind must
  // not flush a replay that belongs to the previous leaf's buffer.
  slot.finishReplay = null;
  // LIVE-OUTPUT PACING: cancel any pending drain and drop the backlog - a
  // queued flood must never leak into the next leaf that binds this slot
  // (the snapshot/replay path carries the visible state instead).
  if (slot.liveRaf !== null) cancelAnimationFrame(slot.liveRaf);
  slot.liveRaf = null;
  slot.liveBacklog.length = 0;

  cancelPendingUnhide(slot);
  slot.host.style.visibility = "";

  if (slot.host.parentNode !== getRecycler()) {
    getRecycler().appendChild(slot.host);
  }

  if (slot.webglRecoveryTimer) {
    clearTimeout(slot.webglRecoveryTimer);
    slot.webglRecoveryTimer = null;
  }

  slot.currentLeafId = null;
  slot.lastUsedAt = performance.now();
}

/** Fully destroy a slot, releasing all GPU, DOM, and event-listener resources. */
function destroySlot(slot: Slot): void {
  detachSlotFromLeaf(slot);
  disposeSlotWebgl(slot);
  try {
    slot.term.dispose();
  } catch (e) {
    console.warn("[Kai-pool] terminal dispose failed:", e);
  }
  // Remove host from wherever it's attached, then drop it.
  if (slot.host.parentNode) {
    slot.host.parentNode.removeChild(slot.host);
  }
  const idx = slots.indexOf(slot);
  if (idx !== -1) slots.splice(idx, 1);
}

const WEBGL_RECOVERY_DELAY_MS = 250;

function attachWebgl(slot: Slot): void {
  if (slot.webglAddon || !slot.term.element) return;
  if (!usePreferencesStore.getState().terminalWebglEnabled) return;
  const elem = slot.term.element;
  const before = new Set<HTMLCanvasElement>(
    elem.querySelectorAll<HTMLCanvasElement>("canvas"),
  );
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      const cur = slot.webglAddon;
      if (cur === webgl) {
        slot.webglAddon = null;
        slot.webglCanvases = [];
      }
      try {
        webgl.dispose();
      } catch (e) { console.debug("[Kai-webgl] context-loss dispose failed:", e); }
      // Recovery: WebKit may transiently lose contexts on sleep/wake or GPU
      // reset; without re-attach the slot would silently fall back to DOM
      // forever. Defer past WebKit's reset window before retrying.
      if (slot.webglRecoveryTimer) clearTimeout(slot.webglRecoveryTimer);
      slot.webglRecoveryTimer = setTimeout(() => {
        slot.webglRecoveryTimer = null;
        if (slot.webglAddon) return;
        if (!usePreferencesStore.getState().terminalWebglEnabled) return;
        attachWebgl(slot);
      }, WEBGL_RECOVERY_DELAY_MS);
    });
    slot.term.loadAddon(webgl);
    const after = elem.querySelectorAll<HTMLCanvasElement>("canvas");
    const added: HTMLCanvasElement[] = [];
    for (const c of after) if (!before.has(c)) added.push(c);
    slot.webglAddon = webgl;
    slot.webglCanvases = added;
  } catch (e) {
    console.warn("[Kai-webgl] unavailable:", e);
  }
}

function disposeSlotWebgl(slot: Slot): void {
  if (!slot.webglAddon) return;
  const addon = slot.webglAddon;
  for (const canvas of slot.webglCanvases) releaseCanvasContext(canvas);
  slot.webglCanvases = [];
  try {
    addon.dispose();
  } catch (e) {
    console.warn("[Kai-webgl] dispose failed:", e);
  }
  try {
    const r = (
      addon as unknown as { _renderer?: Record<string, unknown> | null }
    )._renderer;
    if (r) {
      r._canvas = null;
      r._gl = null;
      r._charAtlas = null;
      r._atlas = null;
    }
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderer = null;
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderService = null;
  } catch (e) { console.debug("[Kai-webgl] renderer cleanup failed:", e); }
  slot.webglAddon = null;
}

function releaseCanvasContext(canvas: HTMLCanvasElement): void {
  let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
  } catch (e) { console.debug("[Kai-webgl] getContext(webgl2) failed:", e); }
  if (!gl) {
    try {
      gl = canvas.getContext("webgl") as WebGLRenderingContext | null;
    } catch (e) { console.debug("[Kai-webgl] getContext(webgl) failed:", e); }
  }
  if (gl) {
    try {
      const ext = gl.getExtension("WEBGL_lose_context");
      if (ext && !gl.isContextLost()) ext.loseContext();
    } catch (e) { console.debug("[Kai-webgl] loseContext failed:", e); }
  }
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch (e) { console.debug("[Kai-webgl] canvas reset failed:", e); }
}

export function applyWebglPreference(enabled: boolean): void {
  for (const slot of slots) {
    if (enabled && !slot.webglAddon) attachWebgl(slot);
    else if (!enabled && slot.webglAddon) disposeSlotWebgl(slot);
  }
}

export function applyFontSize(size: number): void {
  for (const slot of slots) {
    if (slot.term.options.fontSize === size) continue;
    slot.term.options.fontSize = size;
    slot.fitAddon.fit();
    if (slot.currentLeafId !== null) {
      slot.lastCols = slot.term.cols;
      slot.lastRows = slot.term.rows;
      const bridge = adapter?.resolveLeaf(slot.currentLeafId);
      bridge?.resizePty(slot.term.cols, slot.term.rows);
    }
  }
}

export function applyScrollback(value: number): void {
  for (const slot of slots) {
    if (slot.term.options.scrollback === value) continue;
    slot.term.options.scrollback = value;
  }
}

export function applyTheme(): void {
  const theme = buildTerminalTheme();
  for (const slot of slots) {
    slot.term.options.theme = theme;
  }
}

export function focusSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  slot?.term.focus();
}

export function setSlotFocused(leafId: number, focused: boolean): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  applyCursorBlinkOnSlot(slot, focused);
}

function applyCursorBlinkOnSlot(slot: Slot, focused: boolean): void {
  const desired = focused;
  if (slot.term.options.cursorBlink === desired) return;
  slot.term.options.cursorBlink = desired;
}

export function getSlotForLeaf(leafId: number): Slot | null {
  return slots.find((s) => s.currentLeafId === leafId) ?? null;
}

/**
 * Resolve a terminal convenience chord against the user's shortcut overrides.
 * Returns the bindings for `id` ([] = cleared/disabled, so the key passes
 * through to the shell untouched).
 */
function terminalBindings(id: ShortcutId): KeyBinding[] {
  const s = SHORTCUTS.find((x) => x.id === id);
  if (!s) return [];
  return usePreferencesStore.getState().shortcuts?.[id] ?? s.defaultBindings;
}

function isCtrlBackspace(e: KeyboardEvent): boolean {
  return terminalBindings("terminal.ctrlBackspace").some((b) =>
    matchBinding(e, b, "terminal.ctrlBackspace"),
  );
}

function isShiftEnter(e: KeyboardEvent): boolean {
  return terminalBindings("terminal.shiftEnter").some((b) =>
    matchBinding(e, b, "terminal.shiftEnter"),
  );
}
