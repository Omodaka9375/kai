/**
 * SomaFM radio — chill-mood background music in the status bar.
 *
 * Design constraints (user-mandated):
 *  - Feature is opt-in via General settings; the status-bar UI only mounts
 *    when enabled, so a disabled radio costs nothing.
 *  - EVERY operation is fail-safe: network errors, missing metadata, and
 *    even a broken <audio> element degrade to a quiet "radio unavailable"
 *    state — never an unhandled rejection, never a crash, never a blocker
 *    for app startup or shutdown.
 */

export type RadioStation = {
  /** Stable id (SomaFM channel key). */
  id: string;
  /** Display name. */
  name: string;
  /** Genre / mood descriptor for the picker. */
  genre: string;
  /** Direct Icecast stream URL. */
  streamUrl: string;
};

/**
 * Curated station registry — SomaFM's listener-supported channels.
 * Direct Icecast stream URLs (SomaFM rotates ice1/ice2/ice4/ice6 hosts — the
 * current live pattern is ice6/<id>-128-aac, resolved from
 * https://api.somafm.com/<id>.pls).
 *
 * AAC, not MP3 (2027-01-02): Chromium 161 / Edge WebView2 159.0.4402.72+ has
 * a regression (crbug 599011115) — the FFmpeg demuxer no longer has an MP3
 * decoder so avformat_find_stream_info reads ~60 s of audio before
 * `loadedmetadata` fires. Every MP3 station sat in "connecting" for a minute
 * on 12+ instances of the stream. AAC still decodes there: `loadedmetadata`
 * fires after ~2 s. The old bagel channel 404s on every mount and was
 * dropped. Re-verify from channels.json / the .pls files if these fail.
 */
export const RADIO_STATIONS: RadioStation[] = [
  {
    id: "groovesalad",
    name: "Groove Salad",
    genre: "Ambient / downtempo",
    streamUrl: "https://ice6.somafm.com/groovesalad-128-aac",
  },
  {
    id: "defcon",
    name: "DEF CON Radio",
    genre: "Hacker / chill",
    streamUrl: "https://ice6.somafm.com/defcon-128-aac",
  },
  {
    id: "dronezone",
    name: "Drone Zone",
    genre: "Ambient drone",
    streamUrl: "https://ice6.somafm.com/dronezone-128-aac",
  },
  {
    id: "spacestation",
    name: "Space Station Soma",
    genre: "Space ambient / lounge",
    streamUrl: "https://ice6.somafm.com/spacestation-128-aac",
  },
  {
    id: "lush",
    name: "Lush",
    genre: "Vocal chill",
    streamUrl: "https://ice6.somafm.com/lush-128-aac",
  },
  {
    id: "indiepop",
    name: "Indie Pop Rocks!",
    genre: "Indie pop",
    streamUrl: "https://ice6.somafm.com/indiepop-128-aac",
  },
  {
    id: "secretagent",
    name: "Secret Agent",
    genre: "Lounge / spy jazz",
    streamUrl: "https://ice6.somafm.com/secretagent-128-aac",
  },
  {
    id: "fluid",
    name: "Fluid",
    genre: "Instrumental hip-hop",
    streamUrl: "https://ice6.somafm.com/fluid-128-aac",
  },
  {
    id: "sonicuniverse",
    name: "Sonic Universe",
    genre: "Jazz / eclectic",
    streamUrl: "https://ice6.somafm.com/sonicuniverse-128-aac",
  },
  {
    id: "bootliquor",
    name: "Boot Liquor",
    genre: "Americana",
    streamUrl: "https://ice6.somafm.com/bootliquor-128-aac",
  },
  {
    id: "thetrip",
    name: "The Trip",
    genre: "Progressive house",
    streamUrl: "https://ice6.somafm.com/thetrip-128-aac",
  },
];

export function findStation(id: string | null | undefined): RadioStation | null {
  if (!id) return null;
  return RADIO_STATIONS.find((s) => s.id === id) ?? null;
}

/** Player states the UI can render without caring why. */
export type RadioStatus =
  | { state: "stopped" }
  | { state: "connecting"; station: RadioStation }
  | { state: "playing"; station: RadioStation }
  | { state: "error"; station: RadioStation | null; message: string };