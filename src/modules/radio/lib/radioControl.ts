/**
 * Module-level radio controller — the imperative play/stop/state API behind
 * both the status-bar React hook and the agent tools. One shared <audio>
 * element, created lazily; one state snapshot; a tiny subscriber set.
 *
 * Fail-safe contract (same as the hook): every operation degrades to a
 * quiet error status. Nothing here ever throws to its caller.
 */

import {
  RADIO_STATIONS,
  findStation,
  type RadioStatus,
} from "./stations";
import { invoke } from "@tauri-apps/api/core";

export type RadioSnapshot = {
  status: RadioStatus;
  stationId: string | null;
};

let sharedAudio: HTMLAudioElement | null = null;
let snapshot: RadioSnapshot = { status: { state: "stopped" }, stationId: null };
let stationIdRef: string | null = null;
let playbackGeneration = 0;

/** Fresh sessions start at a comfortable level — 100% is blaringly loud. */
const DEFAULT_VOLUME = 0.4;

const listeners = new Set<(s: RadioSnapshot) => void>();

function publish(next: RadioSnapshot) {
  snapshot = next;
  for (const l of listeners) {
    try {
      l(next);
    } catch {
      // A broken subscriber must not break playback for everyone else.
    }
  }
}

export function subscribeRadio(cb: (s: RadioSnapshot) => void): () => void {
  listeners.add(cb);
  // REPLAY the current snapshot to new subscribers. The player is GLOBAL
  // (one <audio> for the whole app) but its subscribers are NOT: each
  // project workspace renders its own status bar + RadioMarquee, and a
  // workspace mounted AFTER playback started (new project, remounted bar,
  // error-boundary recovery) missed the one publish() that announced
  // "playing" — its UI then showed "not playing" forever while the music
  // kept playing (2026-11-09 report). Standard store contract: subscribe
  // delivers the current state, wrapped in the same fail-safe try/catch.
  try {
    cb(snapshot);
  } catch {
    // a broken subscriber must not break the listener set
  }
  return () => {
    listeners.delete(cb);
  };
}

export function getRadioSnapshot(): RadioSnapshot {
  return snapshot;
}

/** Mute/unmute the shared element. Fail-safe: never throws. */
export function radioSetMuted(muted: boolean): void {
  const el = sharedAudio;
  if (!el) return;
  try {
    el.muted = muted;
  } catch {
    // ignore — broken element must not throw to callers
  }
}

export function radioGetMuted(): boolean {
  try {
    return sharedAudio?.muted ?? false;
  } catch {
    return false;
  }
}

/** Set volume 0..1 on the shared element. Fail-safe: never throws. */
export function radioSetVolume(v: number): void {
  const el = sharedAudio;
  if (!el) return;
  try {
    el.volume = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
  } catch {
    // ignore
  }
}

export function radioGetVolume(): number {
  try {
    const v = sharedAudio?.volume;
    return typeof v === "number" && Number.isFinite(v) ? v : DEFAULT_VOLUME;
  } catch {
    return DEFAULT_VOLUME;
  }
}

function getAudioEl(): HTMLAudioElement | null {
  if (typeof window === "undefined") return null; // tests / SSR
  if (!sharedAudio) {
    try {
      sharedAudio = new window.Audio();
      sharedAudio.preload = "none";
      sharedAudio.volume = DEFAULT_VOLUME;
      // NOTE: no crossOrigin. SomaFM's Icecast sends no CORS headers, and a
      // crossOrigin="anonymous" <audio> element makes every stream request
      // a CORS request → instant MEDIA_ERR on EVERY station (the "all streams
      // fail" bug). Plain media requests need no CORS. Nothing reads pixels
      // from this element, so there is nothing to taint anyway.
    } catch {
      return null;
    }
    // Element-level events → snapshot updates. Wrapped: a broken element
    // in some embedded engine must not throw from an event handler.
    const toError = () => {
      const station = findStation(stationIdRef);
      const mediaErr = sharedAudio?.error;
      if (mediaErr) {
        console.warn("[radio] element error event:", mediaErr.code, mediaErr.message);
      }
      const why =
        mediaErr?.code === 2
          ? "network error — SomaFM may be blocked or offline"
          : mediaErr?.code === 4
            ? "stream format/decode error"
            : "stream failed";
      publish({
        status: {
          state: "error",
          station,
          message: `${why} — try another station.`,
        },
        stationId: stationIdRef,
      });
    };
    const toPlaying = () => {
      const station = findStation(stationIdRef);
      if (station) {
        publish({
          status: { state: "playing", station },
          stationId: stationIdRef,
        });
      }
    };
    try {
      sharedAudio.addEventListener("error", toError);
      sharedAudio.addEventListener("playing", toPlaying);
    } catch {
      // ignore
    }
  }
  return sharedAudio;
}

/** Play a station by id (or name, matched case-insensitively). Fail-safe. */
export function radioPlay(id: string): RadioSnapshot {
  void radioPlayAsync(id);
  return snapshot;
}

/**
 * Start the direct stream synchronously so the click keeps user activation.
 * If WebView2 rejects that stream, retry once through the local proxy.
 */
async function radioPlayAsync(id: string): Promise<void> {
  const station = findStation(id) ?? fuzzyStation(id);
  if (!station) {
    publish({
      status: {
        state: "error",
        station: null,
        message: `Unknown station "${id}" — see station list.`,
      },
      stationId: stationIdRef,
    });
    return;
  }
  const el = getAudioEl();
  if (!el) {
    publish({
      status: { state: "error", station, message: "Audio unavailable." },
      stationId: station.id,
    });
    return;
  }
  const generation = ++playbackGeneration;
  stationIdRef = station.id;
  publish({
    status: { state: "connecting", station },
    stationId: station.id,
  });

  let usingProxy = false;
  let active = true;
  const stopWatching = () => {
    active = false;
  };
  el.addEventListener("emptied", stopWatching, { once: true });
  el.addEventListener("loadstart", stopWatching, { once: true });

  const startProxy = () => {
    if (!active || usingProxy || playbackGeneration !== generation) return;
    usingProxy = true;
    void invoke<number>("radio_proxy_start", { url: station.streamUrl })
      .then((port) => {
        if (
          !active ||
          usingProxy === false ||
          playbackGeneration !== generation ||
          typeof port !== "number" ||
          port <= 0
        ) {
          return;
        }
        // Do not call load(): setting src is enough and avoids interrupting
        // the play() request with a second load request in WebView2.
        el.src = `http://127.0.0.1:${port}/stream`;
        return el.play();
      })
      .catch((err: unknown) => {
        console.warn("[radio] proxy playback failed:", String(err));
        if (active && playbackGeneration === generation) {
          publish({
            status: {
              state: "error",
              station,
              message: `Stream unavailable (${String(err)})`,
            },
            stationId: station.id,
          });
        }
      });
  };

  el.addEventListener("error", startProxy, { once: true });
  el.src = station.streamUrl;
  el.load();
  const p = el.play();
  if (p && typeof p.then === "function") {
    p.then(() => {
      if (playbackGeneration === generation) {
        publish({
          status: { state: "playing", station },
          stationId: station.id,
        });
      }
    }).catch((err: unknown) => {
      if (playbackGeneration !== generation) return;
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        publish({
          status: {
            state: "error",
            station,
            message: "Click play once to allow audio.",
          },
          stationId: station.id,
        });
        return;
      }
      startProxy();
    });
  }
}

/** Stop playback and tear down the stream connection. Fail-safe. */
export function radioStop(): RadioSnapshot {
  playbackGeneration += 1;
  stationIdRef = null;
  // Tear down the Rust-side proxy too (kills the upstream connection).
  try {
    // .catch, not try/catch: invoke() is async — a rejection (tests, plain
    // web) would escape the try as an unhandled rejection.
    invoke("radio_proxy_stop").catch(() => {
      // not under Tauri — fine
    });
  } catch {
    // not under Tauri — fine
  }
  const el = sharedAudio;
  if (el) {
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      // cleanup must never throw (also runs on unmount paths)
    }
  }
  publish({ status: { state: "stopped" }, stationId: null });
  return snapshot;
}

/** Pause on app close — beforeunload path, wrapped. */
export function radioShutdown(): void {
  playbackGeneration += 1;
  try {
    sharedAudio?.pause();
  } catch {
    // ignore
  }
}

/**
 * Now-playing metadata for a station (SomaFM's public song JSON via the
 * Rust `radio_now_playing` command). Fail-safe: returns null on any
 * failure (offline, not under Tauri, shape change) — the marquee falls
 * back to the station name. songs[0] is the CURRENT track.
 */
export async function radioFetchNowPlaying(
  id: string,
): Promise<{ artist: string | null; title: string | null } | null> {
  try {
    const data = await invoke<{
      songs?: Array<{ artist?: string; title?: string }>;
    }>("radio_now_playing", { stationId: id });
    const current = data?.songs?.[0];
    if (!current) return null;
    return {
      artist: typeof current.artist === "string" ? current.artist : null,
      title: typeof current.title === "string" ? current.title : null,
    };
  } catch {
    return null;
  }
}

/** Case-insensitive name/id/genre match so "groove salad" or "ambient" resolve. */
function fuzzyStation(query: string): ReturnType<typeof findStation> {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  for (const s of RADIO_STATIONS) {
    if (
      s.name.toLowerCase() === q ||
      s.id.toLowerCase() === q ||
      s.name.toLowerCase().includes(q) ||
      q.includes(s.id.toLowerCase()) ||
      s.genre.toLowerCase().includes(q)
    ) {
      return s;
    }
  }
  return null;
}
