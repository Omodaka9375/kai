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
  id: z.string().optional(),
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

/** Canonical layer-decomposition prompt (NB3 splits into 3-6 full-canvas
 *  layers: layer 0 = inpainted background, 1..N = transparent foreground
 *  elements at their original position). */
function layerDecompositionPrompt(text: string, layers: number): string {
  const n = Math.min(6, Math.max(3, Math.round(layers)));
  const items = [
    "(1) the clean, fully inpainted background with all foreground subjects removed",
    ...Array.from({ length: n - 1 }, (_, i) => {
      const idx = i + 2;
      return `(${idx}) a distinct foreground element isolated at its exact original position and size on a transparent background`;
    }),
  ];
  return (
    `Decompose this image into ${n} separate full-canvas registered layers, ` +
    "keeping every element at its EXACT original pixel coordinates and scale " +
    "(do not re-center, enlarge, or crop any layer): " +
    items.join(", ") +
    (text.trim() ? `. Focus: ${text.trim()}.` : ".")
  );
}

/** Canonical dense-perception prompts (NB3 pixel-aligned RGB maps). */
const PERCEPTION_PROMPTS: Record<"instance" | "depth" | "normals", string> = {
  instance:
    "Segment each object in a distinct solid color, the other pixels will be solid black. No gradients, no borders, just solid colors.",
  depth:
    "Produce a metric depth map of this image using a continuous rainbow gradient: black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Blend depth smoothly without original colors, textures, or shadows.",
  normals:
    "Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128). Blend smoothly across curves while stripping away all lighting, shadows, and textures.",
};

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
  const perception = opts.perception;
  const decomposeLayers = opts.decomposeLayers;
  if (masking && !opts.referenceImage) {
    throw new Error("Mask-based editing needs a base image alongside the mask.");
  }
  if (task === "upscale" && !opts.referenceImage && !opts.previousInteractionId) {
    throw new Error("Direct upsampling needs an input image.");
  }
  if ((perception || decomposeLayers) && !opts.referenceImage) {
    throw new Error("perception/decomposeLayers need an input image (imagePath).");
  }
  if (opts.videoUrl && opts.referenceImage) {
    throw new Error("Use either videoUrl or imagePath, not both.");
  }
  if (task === "svg_layering" && opts.previousInteractionId) {
    throw new Error("task 'svg_layering' is single-turn only — it cannot chain previousInteractionId.");
  }
  if (decomposeLayers && (task || masking || perception)) {
    throw new Error("decomposeLayers cannot be combined with task/mask/perception.");
  }
  if (perception && (task || masking)) {
    throw new Error("perception cannot be combined with task/mask.");
  }

  const aspectRatio = aspectRatioForSize(opts.size, ASPECT_RATIOS);
  const imageSize =
    task === "upscale"
      ? upscaleTier(opts.quality)
      : QUALITY_TIERS[(opts.quality ?? "").toLowerCase()] ?? "1K";

  // Output mime: PNG is REQUIRED for alpha transparency and mask editing,
  // and recommended for upscale and layer decomposition (so layer 0 is PNG
  // too) and dense-perception maps (avoid JPEG artifacts). svg_layering
  // returns the SVG + a flattened preview with no mime_type set. Everything
  // else stays JPEG.
  const wantsPng =
    Boolean(opts.png) ||
    Boolean(perception) ||
    Boolean(decomposeLayers) ||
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
  const textPart = (() => {
    if (task === "upscale") return null;
    if (perception) return { type: "text", text: opts.prompt.trim() || PERCEPTION_PROMPTS[perception] };
    if (decomposeLayers) {
      return { type: "text", text: layerDecompositionPrompt(opts.prompt, decomposeLayers) };
    }
    return { type: "text", text: opts.prompt };
  })();
  const videoPart = opts.videoUrl
    ? { type: "video", uri: opts.videoUrl, mime_type: "video/mp4" }
    : null;
  const input = [
    ...(videoPart ? [videoPart] : []),
    ...imageParts,
    ...(textPart ? [textPart] : []),
  ];

  const generationConfig: Record<string, unknown> = {};
  if (task) generationConfig.image_config = { task };
  // Dense perception and layer decomposition want deep spatial reasoning —
  // default them to high unless the caller asked otherwise.
  const thinkingLevel =
    opts.thinkingLevel ?? (perception || decomposeLayers ? "high" : undefined);
  if (thinkingLevel) generationConfig.thinking_level = thinkingLevel;

  // Grounding: Google Search (web), Image Search, or both. Plain web
  // grounding is just {type:"google_search"} (Google's own sample); Image
  // Search names search_types explicitly.
  const tools = opts.grounding
    ? [{
        type: "google_search",
        ...(opts.grounding === "both"
          ? { search_types: ["web_search", "image_search"] }
          : opts.grounding === "image"
            ? { search_types: ["image_search"] }
            : {}),
      }]
    : undefined;

  const body: Record<string, unknown> = {
    model: MODEL,
    ...(input.length > 0 ? { input } : {}),
    response_format: responseFormat,
    // Stored interactions are ONLY needed for multi-turn chaining (a
    // previousInteractionId follow-up or a caller that wants the id back).
    store: Boolean(opts.storeInteraction || opts.previousInteractionId),
    background: false,
    stream: false,
  };
  if (opts.previousInteractionId) body.previous_interaction_id = opts.previousInteractionId;
  if (Object.keys(generationConfig).length > 0) body.generation_config = generationConfig;
  if (task === "svg_layering") body.response_modalities = ["text", "image"];
  if (tools) body.tools = tools;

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
  const interactionId = (raw as { id?: unknown } | null)?.id;
  const withId = (results: ImageResult[]): ImageResult[] => {
    if (typeof interactionId !== "string" || !interactionId) return results;
    return results.map((r, i) => (i === 0 ? { ...r, interactionId } : r));
  };
  const parsed = interactionResponseSchema.safeParse(raw);
  if (parsed.success) {
    const parts = (parsed.data.steps ?? []).flatMap((step) => step.content ?? []);
    const imagePartsOut = parts.filter((part) => part.type === "image" && part.data);
    if (imagePartsOut.length > 0) {
      const results = imagePartsOut.map((part) =>
        imageResult(part.data!, part.mimeType ?? part.mime_type),
      );
      return withId(orderForTask(results, task));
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
  return withId(orderForTask(results, task));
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
