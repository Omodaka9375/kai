import { PROVIDER_IMAGE_TYPES } from "@/modules/ai/extraction";

/**
 * User-turn content for subscription-CLI turns (v1 limit #2, 2026-12-18).
 *
 * Both CLIs accept images in a user message:
 *  - Claude: content blocks `{ type: "image", source: { type: "base64",
 *    media_type, data } }` (pure base64, NO data: prefix).
 *  - Codex:  turn/start `input: [{ type: "image", url: "data:image/png;base64,..." }]`
 *    (the app-server v2 UserInput `image` variant; `localImage` takes a path
 *    and is for files on disk we don't have).
 *
 * The UI stores attachments as `file` parts `{ mediaType, url: dataUrl, data }`;
 * cliImageFromPart normalizes either shape into one CliImageInput and drops
 * anything a CLI would reject (non-images, exotic media types, post-restart
 * stubs whose payload was stripped).
 */

export interface CliImageInput {
  /** Provider-safe media type (`image/png` | `image/jpeg` | `image/webp` | `image/gif`). */
  mediaType: string;
  /** Raw base64 bytes, no `data:` prefix. */
  data: string;
  /** Full `data:<mediaType>;base64,<data>` URL (codex's image.url). */
  dataUrl: string;
}

/** Turn content sent to the CLI: prose + optional image attachments. */
export interface CliTurnInput {
  text: string;
  images: CliImageInput[];
}

/** Loose shape of a UI message part (file parts carry url OR data). */
export interface CliMessagePartLike {
  type?: string;
  mediaType?: unknown;
  url?: unknown;
  data?: unknown;
}

const DATA_URL_RE = /^data:([^;,]+);base64,([\s\S]*)$/;

/** Normalize one UI image `file` part into a CLI image input, or null when
 *  the part is not a usable provider-safe image (see module doc). */
export function cliImageFromPart(part: CliMessagePartLike): CliImageInput | null {
  if (part.type !== "file") return null;
  const mt = typeof part.mediaType === "string" ? part.mediaType : null;
  if (!mt || !PROVIDER_IMAGE_TYPES.has(mt)) return null;
  const raw =
    typeof part.url === "string" && part.url.length > 0
      ? part.url
      : typeof part.data === "string" && part.data.length > 0
        ? part.data
        : null;
  if (!raw) return null;
  let base64: string;
  if (raw.startsWith("data:")) {
    const m = DATA_URL_RE.exec(raw);
    // Post-restart stripped stub (`data:image/png;base64,` with no payload) -> skip.
    if (!m || m[2].length === 0) return null;
    base64 = m[2];
  } else {
    base64 = raw;
  }
  return { mediaType: mt, data: base64, dataUrl: `data:${mt};base64,${base64}` };
}
