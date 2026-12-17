import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { imageDimensionsFromBase64 } from "./bytes";
import { aspectRatioForSize } from "./options";
import type { ImageGenerateOpts, ImageResult } from "./types";

const imageDataSchema = z.object({
  mimeType: z.string().optional(),
  mime_type: z.string().optional(),
  data: z.string().optional(),
});
const responseSchema = z.object({
  candidates: z.array(z.object({
    finishReason: z.string().optional(),
    content: z.object({
      parts: z.array(z.object({
        inlineData: imageDataSchema.optional(),
        inline_data: imageDataSchema.optional(),
        text: z.string().optional(),
      }).passthrough()).optional(),
    }).passthrough().optional(),
  }).passthrough()).optional(),
  promptFeedback: z.object({
    blockReason: z.string().optional(),
    blockReasonMessage: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();
const interactionResponseSchema = z.object({
  steps: z.array(z.object({
    type: z.string().optional(),
    content: z.array(z.object({
      type: z.string().optional(),
      mimeType: z.string().optional(),
      mime_type: z.string().optional(),
      data: z.string().optional(),
      text: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough()).optional(),
}).passthrough();

// Google's current high-efficiency image generation and editing model.
// gemini-nano-banana-2.1 is the previous generation; the image guide
// recommends this Nano Banana 3 successor for all new projects (1K-8K,
// alpha transparency, layer decomposition, 14 aspect ratios).
const MODEL = "gemini-nano-banana-3";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
// The 14 ratios Nano Banana 3 accepts (official aspect-ratio table).
const ASPECT_RATIOS = [
  "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5",
  "5:4", "8:1", "9:16", "16:9", "21:9",
] as const;

/** Quality -> resolution tier. Keeps existing cost points: auto/low/
 *  medium = 1K (~$0.034), high = 2K (~$0.050); "max" = 8K (~$0.34) is the
 *  new top tier, and an explicit tier string passes straight through so 4K
 *  (~$0.11) is reachable too. */
const QUALITY_TIERS: Record<string, "1K" | "2K" | "4K" | "8K"> = {
  low: "1K", medium: "1K", auto: "1K", high: "2K", max: "8K",
  "1k": "1K", "2k": "2K", "4k": "4K", "8k": "8K",
};

/** Direct upsampling accepts only 2K/4K/8K (no 1K); the default is 2K. */
function upscaleTier(quality: string | undefined): "2K" | "4K" | "8K" {
  const q = (quality ?? "").toLowerCase();
  if (q === "max" || q === "8k") return "8K";
  if (q === "high" || q === "4k") return "4K";
  return "2K";
}

/** Sniff image/jpeg|png|webp|gif from magic bytes (base64-decoded head).
 *  Gemini needs the true mime_type; text/unknown gets rejected. */
export function sniffImageMime(b64: string): string {
  let head: Uint8Array;
  try {
    const bin = atob(b64.slice(0, 32));
    head = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) head[i] = bin.charCodeAt(i);
  } catch {
    return "image/png";
  }
  if (head[0] === 0xff && head[1] === 0xd8) return "image/jpeg";
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e) return "image/png";
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return "image/gif";
  if (head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42) return "image/webp";
  return "image/png";
}

function imageResult(base64: string, mimeType?: string): ImageResult {
  const dimensions = imageDimensionsFromBase64(base64);
  return {
    base64,
    mimeType: mimeType || "image/png",
    ...dimensions,
    provider: "google",
  };
}

/** One interaction can return several images (multi-object segmentation,
 *  layer decomposition, SVG + preview). Preview/PNG images first, SVG last,
 *  so the chat card's primary slot shows a raster image when both exist. */
function orderForTask(results: ImageResult[], task?: ImageGenerateOpts["task"]): ImageResult[] {
  if (task !== "svg_layering") return results;
  const raster = results.filter((r) => !r.mimeType.includes("svg"));
  const svg = results.filter((r) => r.mimeType.includes("svg"));
  return [...raster, ...svg];
}

/** Generate or edit an image (or several: layer decomposition / object
 *  segmentation / SVG layering return multiple blocks) through Google's
 *  Interactions API with the Nano Banana 3 feature set. */
export async function generateGoogleImages(
  apiKey: string,
  opts: ImageGenerateOpts,
): Promise<ImageResult[]> {
  if (opts.signal?.aborted) throw new Error("Generation cancelled.");

  const task = opts.task;
  const masking = Boolean(opts.maskImage);
  if (masking && !opts.referenceImage) {
    throw new Error("Mask-based editing needs a base image alongside the mask.");
  }
  if (task === "upscale" && !opts.referenceImage) {
    throw new Error("Direct upsampling needs an input image.");
  }

  const aspectRatio = aspectRatioForSize(opts.size, ASPECT_RATIOS);
  const imageSize =
    task === "upscale"
      ? upscaleTier(opts.quality)
      : QUALITY_TIERS[(opts.quality ?? "").toLowerCase()] ?? "1K";

  // Output mime: PNG is REQUIRED for alpha transparency and mask editing,
  // and recommended for upscale and layer decomposition (so layer 0 is PNG
  // too). svg_layering returns the SVG + a flattened preview with no
  // mime_type set (per Google's sample). Everything else stays JPEG.
  const wantsPng =
    Boolean(opts.png) ||
    opts.background === "transparent" ||
    masking ||
    task === "upscale";
  const responseMime =
    task === "svg_layering" ? undefined : wantsPng ? "image/png" : "image/jpeg";

  const responseFormat: Record<string, unknown> = { type: "image" };
  if (responseMime) responseFormat.mime_type = responseMime;
  responseFormat.image_size = imageSize;
  // Direct upsampling preserves each input's aspect ratio and 400s if
  // aspect_ratio is supplied — omit it.
  if (task !== "upscale" && aspectRatio) responseFormat.aspect_ratio = aspectRatio;
  if (opts.background) responseFormat.background = opts.background;

  const imageParts: Array<Record<string, unknown>> = [];
  if (masking) {
    imageParts.push({
      type: "image",
      data: opts.referenceImage,
      mime_type: sniffImageMime(opts.referenceImage!),
      annotations: [{ type: "image_metadata", reference_type: "base_image" }],
    });
    imageParts.push({
      type: "image",
      data: opts.maskImage,
      mime_type: "image/png",
      annotations: [{ type: "image_metadata", reference_type: "mask" }],
    });
  } else if (opts.referenceImage) {
    imageParts.push({
      type: "image",
      data: opts.referenceImage,
      mime_type: sniffImageMime(opts.referenceImage),
    });
  }

  // Direct upsampling accepts IMAGE-ONLY input — any text returns 400.
  const input =
    task === "upscale"
      ? imageParts
      : [...imageParts, { type: "text", text: opts.prompt }];

  const generationConfig: Record<string, unknown> = {};
  if (task) generationConfig.image_config = { task };
  if (opts.thinkingLevel) generationConfig.thinking_level = opts.thinkingLevel;

  const body: Record<string, unknown> = {
    model: MODEL,
    input,
    response_format: responseFormat,
    store: false,
    background: false,
    stream: false,
  };
  if (Object.keys(generationConfig).length > 0) body.generation_config = generationConfig;
  if (task === "svg_layering") body.response_modalities = ["text", "image"];

  const resp = await invoke<{
    status: number;
    headers: Record<string, string>;
    body: number[];
  }>("ai_http_request", {
    url: ENDPOINT,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
      "Api-Revision": "2026-05-20",
    },
    body: Array.from(new TextEncoder().encode(JSON.stringify(body))),
  });

  const text = new TextDecoder().decode(new Uint8Array(resp.body));
  if (resp.status !== 200) {
    throw new Error(`Google image generation failed (${resp.status}): ${text.slice(0, 300)}`);
  }
  const raw = JSON.parse(text) as unknown;
  const parsed = interactionResponseSchema.safeParse(raw);
  if (parsed.success) {
    const parts = (parsed.data.steps ?? []).flatMap((step) => step.content ?? []);
    const imagePartsOut = parts.filter((part) => part.type === "image" && part.data);
    if (imagePartsOut.length > 0) {
      const results = imagePartsOut.map((part) =>
        imageResult(part.data!, part.mimeType ?? part.mime_type),
      );
      return orderForTask(results, task);
    }
  }

  // Compatibility with the previous generateContent response shape. This
  // also preserves useful parsing if a proxy returns the older resource.
  const legacy = responseSchema.safeParse(raw);
  if (!legacy.success) throw new Error("Google returned an unexpected image response shape.");
  const json = legacy.data;
  const parts = json.candidates?.flatMap((candidate) => candidate.content?.parts ?? []) ?? [];
  const legacyImages = parts
    .map((part) => part.inlineData ?? part.inline_data)
    .filter((data): data is { data: string; mimeType?: string; mime_type?: string } => Boolean(data?.data));
  if (legacyImages.length === 0) {
    const reason = json.promptFeedback?.blockReasonMessage ??
      json.promptFeedback?.blockReason ??
      json.candidates?.map((candidate) => candidate.finishReason).filter(Boolean).join(", ");
    const textReply = parts.map((part) => part.text).filter(Boolean).join(" ");
    throw new Error(`Google returned no image data${reason ? `: ${reason}` : ""}${textReply ? ` (${textReply.slice(0, 240)})` : ""}`);
  }
  const results = legacyImages.map((img) => imageResult(img.data, img.mimeType ?? img.mime_type));
  return orderForTask(results, task);
}

/** Single-image convenience wrapper (keeps the Telegram assistant and other
 *  single-result callers unchanged). */
export async function generateGoogleImage(
  apiKey: string,
  opts: ImageGenerateOpts,
): Promise<ImageResult> {
  const results = await generateGoogleImages(apiKey, opts);
  return results[0]!;
}
