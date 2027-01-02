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

/**
 * Pre-warmed proxy ports, keyed by station stream URL (2027-01-02).
 *
 * WHY: WebView2's media loader rejects live icecast responses, so playback
 * MUST go through the local Rust proxy. But `invoke("radio_proxy_start")`
 * is async and waiting for it in the click handler loses the user
 * activation that play() needs. The old flow therefore tried the DIRECT
 * stream first and retried via the proxy on error - which stalled for
 * minutes (WebView2 hangs on the bad response before giving up).
 *
 * Fix: the Rust side keeps one idle loopback listener per station URL
 * (idempotent start). We warm them ALL at startup; by the time the user
 * clicks, the port is cached and we point <audio> at the loopback URL
 * synchronously - no direct attempt, no error flash, instant playback.
 */
const proxyPorts = new Map<string, number>();
const proxyWarmPending = new Map<string, Promise<number | null>>();

function warmProxy(url: string): Promise<number | null> {
  const cached = proxyPorts.get(url);
  if (cached) return Promise.resolve(cached);
  const pending = proxyWarmPending.get(url);
  if (pending) return pending;
  const p = invoke<number>("radio_proxy_start", { url })
    .then((port) => {
      if (typeof port === "number" && port > 0) {
        proxyPorts.set(url, port);
        return port;
      }
      return null;
    })
    .catch(() => {
      // Not under Tauri (tests / plain web) - the direct fallback path
      // still works there.
      return null;
    })
    .finally(() => {
      proxyWarmPending.delete(url);
    });
  proxyWarmPending.set(url, p);
  return p;
}

/** Warm every station's proxy listener. Cheap and idempotent; call at
 *  feature mount so the first click already has a cached loopback port. */
export function radioWarmProxies(): void {
  for (const s of RADIO_STATIONS) void warmProxy(s.streamUrl);
}

export type RadioSnapshot = {
  status: RadioStatus;
  stationId: string | null;
};

let sharedAudio: HTMLAudioElement | null = null;
let snapshot: RadioSnapshot = { status: { state: "stopped" }, stationId: null };
let stationIdRef: string | null = null;
let playbackGeneration = 0;
/**
 * True while a play attempt is mid-flight (direct → possible proxy retry).
 * The element-level error handler must NOT publish the raw "stream
 * format/decode error" during that window: WebView2 rejects the direct
 * icecast response by design, and the proxy retry that follows is the
 * REAL answer. Publishing early shows the user an error the flow is
 * already recovering from. Cleared on success ("playing"), on a terminal
 * failure (proxy rejection, autoplay block), and on stop.
 */
let attemptInFlight = false;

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
      // Mid-attempt: the proxy retry owns the outcome now (see
      // attemptInFlight). Publishing here would flash the raw direct-
      // stream refusal (which WebView2 raises BY DESIGN on icecast)
      // as a user-facing error while recovery is already running.
      if (attemptInFlight) return;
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
      attemptInFlight = false;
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
 * Play a station through the local loopback proxy.
 *
 * WebView2's media loader rejects live icecast responses, so the direct
 * stream URL is never used when the pre-warmed proxy port is known: the
 * click goes straight to http://127.0.0.1:<port>/stream synchronously
 * (keeps user activation) - no direct attempt, no error flash. Only when
 * no proxy exists (tests / plain web) does it fall back to the direct URL.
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

  const fail = (message: string) => {
    attemptInFlight = false;
    if (playbackGeneration !== generation) return;
    publish({
      status: { state: "error", station, message },
      stationId: station.id,
    });
  };

  const playFromSrc = (src: string) => {
    attemptInFlight = true;
    el.src = src;
    el.load();
    const p = el.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        if (playbackGeneration === generation) {
          attemptInFlight = false;
          publish({
            status: { state: "playing", station },
            stationId: station.id,
          });
        }
      }).catch((err: unknown) => {
        if (playbackGeneration !== generation) return;
        if (err instanceof DOMException && err.name === "NotAllowedError") {
          fail("Click play once to allow audio.");
          return;
        }
        console.warn("[radio] playback failed:", String(err));
        fail("Stream unavailable — try another station.");
      });
    }
  };

  // Warm/cached loopback port: the normal path. A pre-warmed port resolves
  // synchronously; on a cold cache the invoke round-trip is milliseconds.
  const port =
    proxyPorts.get(station.streamUrl) ?? (await warmProxy(station.streamUrl));
  if (playbackGeneration !== generation) return;
  if (port) {
    playFromSrc(`http://127.0.0.1:${port}/stream`);
    return;
  }
  // No proxy (not under Tauri - tests / plain web): direct stream.
  playFromSrc(station.streamUrl);
}

/** Stop playback. Fail-safe. The warmed proxy listeners stay alive (they
 *  hold no upstream connection while idle and are reused on next play). */
export function radioStop(): RadioSnapshot {
  playbackGeneration += 1;
  attemptInFlight = false;
  stationIdRef = null;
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

/** Pause on app close — beforeunload path, wrapped. Tears down every
 *  proxy listener (they are per-station now, not one global proxy). */
export function radioShutdown(): void {
  playbackGeneration += 1;
  attemptInFlight = false;
  proxyPorts.clear();
  try {
    // .catch, not try/catch: invoke() is async — a rejection (tests, plain
    // web) would escape the try as an unhandled rejection.
    invoke("radio_proxy_stop").catch(() => {
      // not under Tauri — fine
    });
  } catch {
    // not under Tauri — fine
  }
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
