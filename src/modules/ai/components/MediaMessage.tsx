import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { MediaLightbox } from "./MediaLightbox";
import { saveMediaViaDialog } from "../lib/media/save";
import { native } from "../lib/native";
import Image02Icon from "@hugeicons/core-free-icons/Image02Icon";
import Download04Icon from "@hugeicons/core-free-icons/Download04Icon";
import { HugeiconsIcon } from "@hugeicons/react";

import { useT } from "@/modules/theme/locales";
type ImageEntry = {
  base64?: string;
  url?: string;
  mimeType: string;
  width: number;
  height: number;
  /** Persisted copies strip giant base64 (base64Removed) — this is the
   *  durable file the card re-loads bytes from after a restart. */
  savedPath?: string;
  base64Removed?: boolean;
};

type ImageOutput = {
  type: "image";
  base64?: string;
  url?: string;
  mimeType: string;
  width: number;
  height: number;
  provider: string;
  prompt: string;
  /** Present when the user asked for more than one image. The single fields
   *  above mirror entry 0 so single-image consumers stay unchanged. */
  images?: ImageEntry[];
  savedPath?: string;
  base64Removed?: boolean;
};

type VideoEntry = {
  url: string;
  base64?: string;
  mimeType: string;
  durationSeconds: number;
  thumbnailBase64?: string;
  savedPath?: string;
  base64Removed?: boolean;
};

type VideoOutput = {
  type: "video";
  url: string;
  /** Inline bytes — Omni's URI needs an auth header, so bytes are the only
   *  thing a bare <video src> can play. */
  base64?: string;
  mimeType: string;
  durationSeconds: number;
  provider: string;
  thumbnailBase64?: string;
  prompt: string;
  /** Present when the user asked for more than one video. The single fields
   *  above mirror entry 0. */
  videos?: VideoEntry[];
  savedPath?: string;
  base64Removed?: boolean;
};

type Props = {
  output: ImageOutput | VideoOutput;
};

/** Detect if a tool output contains generated media. */
export function isMediaOutput(
  output: unknown,
): output is ImageOutput | VideoOutput {
  if (!output || typeof output !== "object") return false;
  const o = output as Record<string, unknown>;
  return o.type === "image" || o.type === "video";
}

/** A media-generation job that is still running in the background. */
export type MediaGeneratingOutput = {
  status: "generating";
  kind: "image" | "video";
  provider: string;
  /** Human label for the engine that was ACTUALLY picked — set when the
   *  requested provider had no key and KAI substituted another one. */
  providerLabel?: string;
  prompt: string;
};

/** SAVED-PATH FALLBACK (2026-12-03): persisted sessions strip giant base64
 *  (the 51MB store froze the app) — such entries carry savedPath instead.
 *  Rehydrate the bytes from disk into a blob URL (CSP media-src allows blob:)
 *  so old media cards keep rendering after a restart. */
function useSavedPathSrc(
  savedPath: string | undefined,
  base64Removed: boolean,
  mimeType: string,
): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!base64Removed || !savedPath) return;
    let alive = true;
    let url: string | null = null;
    native
      .readFileBytes(savedPath)
      .then((bytes) => {
        if (!alive) return;
        const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => {
        // File moved/deleted — the card's placeholder text explains it.
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [savedPath, base64Removed, mimeType]);
  return src;
}

/** Detect if a tool output is an in-progress background generation. */
export function isGeneratingMedia(
  output: unknown,
): output is MediaGeneratingOutput {
  if (!output || typeof output !== "object") return false;
  const o = output as Record<string, unknown>;
  return (
    o.status === "generating" &&
    (o.kind === "image" || o.kind === "video") &&
    typeof o.provider === "string"
  );
}

/** A single video frame. Stripped persisted entries render from the
 *  parent-resolved fallback (entry 0) or their own savedPath re-load. */
function SavedPathVideo({
  entry,
  fallback,
}: {
  entry: VideoEntry;
  fallback: string | null;
}) {
  const tr = useT();
  const own = useSavedPathSrc(entry.savedPath, Boolean(entry.base64Removed), entry.mimeType);
  const direct = entrySrc(entry);
  const src = direct !== "" ? direct : fallback ?? own;
  if (!src) {
    return (
      <div className="flex h-40 items-center justify-center rounded-md bg-muted/40 px-2 text-center text-[10.5px] text-muted-foreground">
        {tr("Video saved to")}{" "}{entry.savedPath ?? "disk"} {tr("— bytes not in history")}{" "}</div>
    );
  }
  return (
    <video
      src={src}
      controls
      className="max-h-80 w-full rounded-md"
      poster={
        entry.thumbnailBase64
          ? `data:image/jpeg;base64,${entry.thumbnailBase64}`
          : undefined
      }
    />
  );
}

/** Inline image or video in the chat conversation. */
function entrySrc(entry: { base64?: string; mimeType: string; url?: string }): string {
  return entry.base64
    ? `data:${entry.mimeType};base64,${entry.base64}`
    : entry.url ?? "";
}

export const MediaMessage = memo(function MediaMessage({ output }: Props) {
  const tr = useT();
  const [lightbox, setLightbox] = useState(false);
  // Which image the lightbox opened (multi-image cards). -1 = closed.
  const [lightboxIndex, setLightboxIndex] = useState(-1);

  // Every image to render: the `images` array when the request asked for
  // several, else the single fields. base64-stripped persisted entries stay
  // in the list — useSavedPathSrc re-loads them from ~/.kai/media/.
  const imageEntries = useMemo<ImageEntry[]>(() => {
    if (output.type !== "image") return [];
    const all = output.images ?? [output];
    return all.filter((e) => entrySrc(e) !== "" || (e.base64Removed && e.savedPath));
  }, [output]);

  // Video: prefer inline bytes — Omni's URI needs an auth header to fetch,
  // which a bare <video src> cannot send. base64-stripped persisted entries
  // render via useSavedPathSrc once the bytes load from ~/.kai/media/.
  const videoEntries = useMemo<VideoEntry[]>(() => {
    if (output.type !== "video") return [];
    return output.videos ?? [output];
  }, [output]);

  // FIRST-ENTRY FALLBACK (multi renders below): when the primary entry's
  // bytes were stripped from the persisted copy, re-load them from disk.
  const primary = output.type === "image" ? imageEntries[0] : videoEntries[0];
  const savedPathFallback = useSavedPathSrc(
    primary?.savedPath ?? output.savedPath,
    Boolean(primary?.base64Removed ?? output.base64Removed),
    output.mimeType,
  );

  const src = useMemo(() => {
    if (output.type === "image") {
      if (imageEntries.length === 0) return "";
      return entrySrc(imageEntries[0]!) || (savedPathFallback ?? "");
    }
    if (videoEntries.length === 0) return "";
    return entrySrc(videoEntries[0]!) || (savedPathFallback ?? "");
  }, [output, imageEntries, videoEntries, savedPathFallback]);

  if (!src) return null;
  const multi = output.type === "image"
    ? imageEntries.length > 1
    : videoEntries.length > 1;
  const count = output.type === "image" ? imageEntries.length : videoEntries.length;

  // The provider id is engine-level ("google"), but images and videos use
  // DIFFERENT Google engines — Nano Banana 3 vs Gemini Omni Flash. Label by
  // media kind so a video card stops claiming it came from the image model.
  const providerLabel = {
    openai: "GPT Image 2.6 Flare",
    google: output.type === "video" ? "Gemini Omni Flash" : "Nano Banana 3",
    xai: output.type === "video" ? "Grok Imagine Video 1.5 Lite" : "Grok Imagine Image 2.0",
    veo: "Gemini Omni Flash",
  }[output.provider] ?? output.provider;

  // Native save dialog -> fs_write_file_bytes. The old <a download> click
  // was a silent no-op under the Tauri webview (no download manager), so
  // the Save button did nothing. Cancellation is not an error.
  const download = useCallback(
    async (entry?: ImageEntry) => {
      try {
        await saveMediaViaDialog({
          src: entry ? entrySrc(entry) : src,
          prompt: output.prompt,
          kind: output.type,
        });
      } catch (err) {
        console.error("[kai] media save failed:", err);
      }
    },
    [src, output.prompt, output.type],
  );

  return (
    <>
      <div className="group/media flex flex-col gap-1.5 rounded-lg border border-border/40 bg-card/60 p-2">
        <div className="relative overflow-hidden rounded-md">
          {output.type === "image" ? (
            multi ? (
              // One request that asked for several images renders them as a
              // grid inside ONE card, so the user sees a single result set
              // rather than N cards that look like N separate generations.
              <div className="grid grid-cols-2 gap-1.5">
                {imageEntries.map((entry, i) => (
                  <img
                    key={`${i}-${entry.mimeType}`}
                    src={entrySrc(entry)}
                    alt={`${output.prompt} (${i + 1})`}
                    className="max-h-52 w-full cursor-pointer rounded-md object-contain transition-transform hover:scale-[1.01]"
                    onClick={() => setLightboxIndex(i)}
                    draggable={false}
                  />
                ))}
              </div>
            ) : (
              <img
                src={src}
                alt={output.prompt}
                className="max-h-80 w-full cursor-pointer rounded-md object-contain transition-transform hover:scale-[1.01]"
                onClick={() => setLightbox(true)}
                draggable={false}
              />
            )
          ) : (
            <div className={multi ? "grid grid-cols-2 gap-1.5" : undefined}>
              {videoEntries.map((entry, i) => (
                <SavedPathVideo
                  key={`${i}-${entry.mimeType}`}
                  entry={entry}
                  fallback={i === 0 ? savedPathFallback : null}
                />
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 px-1">
          <HugeiconsIcon
            icon={Image02Icon}
            size={12}
            strokeWidth={1.75}
            className="shrink-0 text-muted-foreground"
          />
          <span className="flex-1 truncate text-[10.5px] text-muted-foreground">
            {providerLabel}
            {output.type === "image"
              ? // display_image cards carry no known dimensions (0x0) -
                // omit the suffix rather than showing a bogus "0x0".
                output.width > 0 && output.height > 0
                ? ` · ${output.width}×${output.height}`
                : ""
              : output.durationSeconds > 0
                ? ` · ${output.durationSeconds}s`
                : ""}
            {multi ? ` · ${count} ${output.type === "image" ? "images" : "videos"}` : ""}
          </span>
          <button
            type="button"
            onClick={() => void download()}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-muted/60 hover:text-foreground group-hover/media:opacity-100"
            title={tr("Download")}
          >
            <HugeiconsIcon icon={Download04Icon} size={10} strokeWidth={2} />
            {tr("Save")}{" "}</button>
          {output.type === "image" && (
            <button
              type="button"
              onClick={() => setLightbox(true)}
              className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-muted/60 hover:text-foreground group-hover/media:opacity-100"
            >
              {tr("Enlarge")}{" "}</button>
          )}
        </div>
      </div>
      {output.type === "image" && multi
        ? lightboxIndex >= 0 && imageEntries[lightboxIndex] && (
            <MediaLightbox
              src={entrySrc(imageEntries[lightboxIndex]!)}
              alt={output.prompt}
              kind="image"
              onClose={() => setLightboxIndex(-1)}
            />
          )
        : lightbox && (
            <MediaLightbox
              src={src}
              alt={output.prompt}
              kind={output.type}
              onClose={() => setLightbox(false)}
            />
          )}
    </>
  );
});
