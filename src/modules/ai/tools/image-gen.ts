import { tool } from "ai";
import { z } from "zod";
import { fingerprintBase64 } from "../lib/media/bytes";
import { useChatStore } from "../store/chatStore";
import { generateOpenAIImage } from "../lib/media/openai-image";
import { generateGoogleImages } from "../lib/media/google-image";
import { generateXAIImage } from "../lib/media/xai-image";
import {
  IMAGE_PROVIDERS,
  pickImageProvider,
  type ImageProvider,
} from "../lib/media/providerChoice";
import { spawnMediaTask } from "../lib/media/task";
import { persistGeneratedMedia } from "../lib/media/persist";
import { imageDimensionsFromBase64 } from "../lib/media/bytes";
import {
  createBatchImageJob,
  pollBatchImageJob,
  unsupportedBatchFeatures,
} from "../lib/media/google-batch";
import type { ImageResult } from "../lib/media/types";
import { resolvePath } from "./context";
import { nativeForContext, type ToolContext } from "./context";

const PROVIDER_LABEL: Record<ImageProvider, string> = {
  openai: "OpenAI GPT Image 2.6 Flare",
  google: "Google Nano Banana 3",
  xai: "xAI Grok Imagine",
};

/** Read a file path (relative to cwd) and return its base64. */
async function readFileBase64(
  native: { readFileBytes: (p: string) => Promise<number[] | Uint8Array> },
  path: string,
  cwd: string | null,
): Promise<string> {
  const abs = resolvePath(path, cwd);
  const bytes = await native.readFileBytes(abs);
  // Chunked btoa — large images would blow the call stack.
  let bin = "";
  const CHUNK = 8192;
  const u8 = new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode(...u8.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** Feature-combination refusals the API itself would 400 on — answer with a
 *  clear message before paying for the round-trip. */
function refusedForTask(args: {
  task?: string;
  referenceImage?: string;
  maskImage?: string;
  decompose?: number;
  perception?: string;
  previousInteractionId?: string;
  videoUrl?: string;
}): string | null {
  const { task, referenceImage, maskImage, decompose, perception, previousInteractionId, videoUrl } = args;
  if (task === "upscale" && !referenceImage && !previousInteractionId) {
    return "task 'upscale' needs an image to upscale — pass imagePath (or previousInteractionId to upscale the prior turn).";
  }
  if (maskImage && !referenceImage) {
    return "maskPath needs imagePath (the base image the mask applies to).";
  }
  if (task === "svg_layering" && referenceImage) {
    return "task 'svg_layering' is text-to-SVG only — omit imagePath.";
  }
  if ((decompose || perception) && !referenceImage) {
    return `${decompose ? "decompose" : "perception"} needs an input image — pass imagePath.`;
  }
  if (videoUrl && referenceImage) {
    return "videoUrl and imagePath are mutually exclusive — pick one reference.";
  }
  return null;
}

export function buildImageGenTools(ctx: ToolContext) {
  const native = nativeForContext(ctx);
  return {
    generate_image: tool({
      needsApproval: false,
      description: `Generate an image from a text prompt using AI. Returns the image inline in the conversation.

Providers:
- google: Nano Banana 3 (Gemini): generation/editing, up to 8K, transparent PNG backgrounds, layer decomposition, object segmentation, layered SVG, mask-based editing, direct upscaling
- openai: GPT Image 2.6 Flare (fast generation and native image editing)
- xai: Grok Imagine Image 2.0 (generation and native image editing)

imagePath lets each provider change style or add/remove objects in the supplied
reference image. The provider is optional and key selection is automatic.

The provider is OPTIONAL. Omit it and KAI uses whichever engine the user
has a key for (Google first, then OpenAI, then xAI). Only pass a provider
when the user explicitly names one — never ask, and never assume OpenAI.

ONE GENERATION PER REQUEST. Generate exactly count images (default 1) in a
single call. Do NOT call this tool again for the same prompt to "retry", and
do NOT call it repeatedly to produce several images: set count instead.
Only call it again if the user asks for a NEW, different picture.

NANO BANANA 3 (google) extras — optional, Google-only:
- background: "transparent" returns a true RGBA PNG (icons/stickers, alpha-preserving edits); "opaque" forces opaque.
- maskPath: binary PNG mask (white = editable) applied to imagePath for hard mask-based editing.
- task: "upscale" upscales imagePath only (prompt unused; quality sets 2K/4K/8K), or "svg_layering" returns a layered SVG plus a flattened PNG preview.
- thinking: "minimal" | "medium" (default) | "high" — high helps dense layouts and multi-object scenes.
- decompose: 3-6 — split imagePath into that many full-canvas layers (layer 0 = inpainted background, rest = transparent foreground).
- perception: "instance" | "depth" | "normals" — pixel-aligned RGB analysis map of imagePath (masks / metric depth / 3D surface normals).
- grounding: "web" | "image" | "both" — ground the generation in Google Search (or Image Search) results.
- previousInteractionId: continue editing a stored interaction (returned as interactionId when store is true).
- store: true keeps the interaction so a later call can pass previousInteractionId.
- videoUrl: public video URL used as the multimodal reference (video-to-image poster).`,
      inputSchema: z.object({
        prompt: z
          .string()
          .optional()
          .describe(
            "Detailed description of the image to generate. Be specific about style, composition, lighting, and subject. Not needed for task 'upscale'.",
          ),
        provider: z
          .enum(IMAGE_PROVIDERS)
          .optional()
          .describe(
            "Provider to force. Omit this unless the user explicitly named an engine; KAI picks from the configured API keys otherwise.",
          ),
        size: z
          .string()
          .optional()
          .describe(
            "Image dimensions (e.g. '1024x1024', '1536x1024'). Defaults to 1024x1024.",
          ),
        quality: z
          .string()
          .optional()
          .describe("Quality: 'low', 'medium', 'high', 'max', or 'auto'. Defaults to auto. Google (Nano Banana 3) maps auto/low/medium to 1K, high to 2K, max to 8K, and also accepts an explicit tier ('1K', '2K', '4K', '8K'); xAI maps high to its supported medium tier."),
        count: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe(
            "How many images to produce. Default 1 — the overwhelmingly common case. Only set above 1 when the USER explicitly asked for several variations ('two versions', '4 options').",
          ),
        imagePath: z
          .string()
          .optional()
          .describe(
            "Path to an existing image to EDIT. Google Nano Banana 3, OpenAI GPT Image 2.6 Flare, and xAI Grok Imagine Image 2.0 accept it alongside the prompt. Optional - omit for pure text-to-image.",
          ),
        png: z
          .boolean()
          .optional()
          .describe("Google only: return a lossless PNG instead of JPEG (also makes layer-decomposition layer 0 PNG)."),
        background: z
          .enum(["auto", "opaque", "transparent"])
          .optional()
          .describe("Google only: transparent returns an RGBA PNG; opaque forces an opaque background."),
        maskPath: z
          .string()
          .optional()
          .describe("Google only: path to a binary PNG mask (white = editable area) for hard mask-based editing of imagePath."),
        task: z
          .enum(["upscale", "svg_layering"])
          .optional()
          .describe("Google only: 'upscale' upscales imagePath (no prompt); 'svg_layering' returns a layered SVG plus a PNG preview."),
        thinking: z
          .enum(["minimal", "medium", "high"])
          .optional()
          .describe("Google only: thinking budget. high helps dense layouts and multi-object scenes."),
        decompose: z
          .number()
          .int()
          .min(3)
          .max(6)
          .optional()
          .describe("Google only: split imagePath into this many full-canvas layers (3-6)."),
        perception: z
          .enum(["instance", "depth", "normals"])
          .optional()
          .describe("Google only: pixel-aligned RGB analysis map of imagePath — 'instance' (masks), 'depth' (metric), 'normals' (3D surface)."),
        grounding: z
          .enum(["web", "image", "both"])
          .optional()
          .describe("Google only: ground the generation with Google Search ('web'), Image Search ('image'), or both."),
        previousInteractionId: z
          .string()
          .optional()
          .describe("Google only: a stored interaction id to continue editing (multi-turn)."),
        store: z
          .boolean()
          .optional()
          .describe("Google only: store the interaction so its interactionId can be reused via previousInteractionId."),
        videoUrl: z
          .string()
          .optional()
          .describe("Google only: public video URL (e.g. YouTube) used as the multimodal reference for the image."),
      }),
      execute: async (
        {
          prompt, provider, size, quality, count, imagePath, png, background,
          maskPath, task, thinking, decompose, perception, grounding,
          previousInteractionId, store, videoUrl,
        },
        options,
      ) => {
        const keys = useChatStore.getState().apiKeys;
        const text = prompt ?? "";
        // Exactly one unless the user asked for more. Clamped so a model
        // hallucinating count: 20 cannot run up a bill.
        const wanted = Math.min(4, Math.max(1, Math.round(count ?? 1)));
        const cwd = ctx.getCwd();

        // Read the reference image + optional mask once.
        let referenceImage: string | undefined;
        if (imagePath) {
          try {
            referenceImage = await readFileBase64(native, imagePath, cwd);
          } catch (e) {
            return { error: `could not read image at "${imagePath}" (${String(e).slice(0, 160)})` };
          }
        }
        let maskImage: string | undefined;
        if (maskPath) {
          try {
            maskImage = await readFileBase64(native, maskPath, cwd);
          } catch (e) {
            return { error: `could not read mask at "${maskPath}" (${String(e).slice(0, 160)})` };
          }
        }

        // Decide the ENGINE from the keys, not from what the model guessed.
        // A model naming "openai" with only a Google key configured used to
        // fail outright ("No API key configured for openai").
        const picked = pickImageProvider(keys, provider, {
          needsEditing: referenceImage !== undefined,
        });
        if (!picked.ok) return { error: picked.error };
        const engine = picked.provider;
        const key = keys[engine];
        if (!key) {
          // Unreachable (pickImageProvider only returns providers with a
          // key) — kept as a type narrowing guard.
          return { error: `No API key configured for ${engine}.` };
        }
        const apiKey: string = key;

        // Google-only extras (Nano Banana 3 features).
        const googleOnly = Boolean(
          png || background || maskPath || task || thinking || decompose ||
          perception || grounding || previousInteractionId || store || videoUrl,
        );
        if (googleOnly && engine !== "google") {
          return {
            error: `background/maskPath/task/thinking/decompose/perception/grounding/previousInteractionId/store/videoUrl are Google Nano Banana 3 features — the "${engine}" engine picked has no such option. Add a Google (Gemini) key in Settings → Models, or drop those options.`,
          };
        }
        const refusal = refusedForTask({
          task, referenceImage, maskImage, decompose, perception,
          previousInteractionId, videoUrl,
        });
        if (refusal) return { error: refusal };

        // Same engine + same prompt + same options = the same picture. A
        // retry (the model re-calling because it read "generating" as a
        // failure) attaches to the in-flight job instead of paying for and
        // displaying a second generation.
        const dedupeKey = `image:${engine}:${wanted}:${size ?? ""}:${quality ?? ""}:${png ? "png" : ""}:${background ?? ""}:${task ?? ""}:${thinking ?? ""}:${decompose ?? ""}:${perception ?? ""}:${grounding ?? ""}:${previousInteractionId ?? ""}:${videoUrl ?? ""}:${referenceImage ? fingerprintBase64(referenceImage) : "new"}:${maskImage ? fingerprintBase64(maskImage) : ""}:${text}`;

        spawnMediaTask(
          ctx.getSessionId(),
          options.toolCallId,
          () =>
            // Sequential, not parallel: image endpoints rate-limit hard and a
            // burst of 4 concurrent requests is what produces spurious 429s.
            generateMany(wanted, () =>
              callProvider(engine, apiKey, {
                prompt: text,
                size,
                quality,
                referenceImage,
                maskImage,
                background,
                task,
                thinkingLevel: thinking,
                ...(png ? { png } : {}),
                ...(decompose ? { decomposeLayers: decompose } : {}),
                ...(perception ? { perception } : {}),
                ...(grounding ? { grounding } : {}),
                ...(previousInteractionId ? { previousInteractionId } : {}),
                ...(store ? { storeInteraction: true } : {}),
                ...(videoUrl ? { videoUrl } : {}),
              }),
            ).then(async (results) => {
              // Persist to ~/.kai/media/ — follow-up tools (edit / animate)
              // need a PATH, and the model-bound summary references this
              // file instead of replaying megabytes of base64.
              const savedPaths = await Promise.all(
                results.map((r, i) =>
                  persistGeneratedMedia(native, {
                    kind: "image",
                    prompt: text || "image",
                    mimeType: r.mimeType,
                    base64: r.base64 ?? "",
                    index: i,
                  }),
                ),
              );
              return {
                type: "image" as const,
                provider: results[0]!.provider,
                mimeType: results[0]!.mimeType,
                width: results[0]!.width,
                height: results[0]!.height,
                base64: results[0]!.base64,
                url: results[0]!.url,
                savedPath: savedPaths[0],
                ...(results[0]!.interactionId
                  ? { interactionId: results[0]!.interactionId }
                  : {}),
                // Only present for multi-image requests; MediaMessage renders
                // every entry and falls back to the single fields above.
                images: results.map((r, i) => ({
                  base64: r.base64,
                  url: r.url,
                  mimeType: r.mimeType,
                  width: r.width,
                  height: r.height,
                  savedPath: savedPaths[i],
                })),
                prompt: text,
              };
            }),
          wanted * (task === "svg_layering" || decompose ? 6 : 3) * 60_000,
          dedupeKey,
        );

        return {
          status: "generating",
          kind: "image",
          provider: engine,
          providerLabel: PROVIDER_LABEL[engine],
          count: wanted,
          // Tell the model (and the user) when its request was redirected, so
          // it can narrate "using Google" instead of claiming OpenAI.
          ...(picked.substituted && provider
            ? { note: `${provider} has no API key, so ${engine} was used instead.` }
            : {}),
          // The image lands in this card when the job finishes. Models read
          // the bare placeholder as a failure and call the tool again, which
          // produced duplicate/looping generations.
          next: `The ${wanted === 1 ? "image" : `${wanted} images`} will appear in this card when ready, usually 10-60 seconds. Do NOT call generate_image again for this prompt: wait for the card to update. Only retry if the card reports an error.`,
          prompt: text,
        };
      },
    }),

    generate_image_batch: tool({
      needsApproval: false,
      description: `Create or poll a Nano Banana 3 image batch (Google Batch API — 50% cheaper, asynchronous, up to ~24h turnaround). Use only for large non-urgent image sets (typically 4+ prompts); for one or two images use generate_image.

TWO CALLS:
1. Pass requests: [{prompt, size?, quality?, background?}] (1..16 prompts). Returns {status:"batch_created", batchName, count}. The job runs asynchronously — DO NOT wait in a loop; tell the user it will take minutes to hours.
2. Later, pass batchName (only) to poll. Pending: {status:"batch_pending", state}. Done: the generated images appear as a media card (type:"image") with savedPath per image.

Not supported on the Batch API (generateContent): task upscale/svg_layering, mask edits, dense perception, Search grounding, video references, multi-turn previousInteractionId — use generate_image for those. Requires a Google (Gemini) key.`,
      inputSchema: z.object({
        requests: z
          .array(z.object({
            prompt: z.string(),
            size: z.string().optional(),
            quality: z.string().optional(),
            background: z.enum(["auto", "opaque", "transparent"]).optional(),
          }))
          .min(1)
          .max(16)
          .optional()
          .describe("Prompts for a NEW batch job (1..16). Omit when polling an existing batchName."),
        batchName: z
          .string()
          .optional()
          .describe("Poll an existing batch job by the name returned from a previous call."),
      }),
      execute: async ({ requests, batchName }) => {
        const keys = useChatStore.getState().apiKeys;
        const key = keys.google;
        if (!key) {
          return { error: "No Google API key is configured — batch image generation needs a Google (Gemini) key in Settings → Models." };
        }
        if (batchName) {
          try {
            const status = await pollBatchImageJob(key, batchName);
            if (!status.done) {
              return {
                status: "batch_pending",
                batchName,
                state: status.state,
                next: "The batch is still running. Do NOT poll in a loop — answer the user and call this tool again only when they ask for status.",
              };
            }
            if (status.error || status.state === "JOB_STATE_FAILED" || status.state === "JOB_STATE_CANCELLED" || status.state === "JOB_STATE_EXPIRED") {
              return { error: `Batch ${batchName} finished ${status.state}: ${status.error ?? "no detail"}` };
            }
            if (status.images.length === 0) {
              return { status: "batch_done", batchName, state: status.state, images: 0, note: "The job completed but returned no images." };
            }
            // Persist every image and return a media-shaped output so the chat
            // card renders them like a normal generate_image result.
            const savedPaths = await Promise.all(
              status.images.map((img, i) =>
                persistGeneratedMedia(native, {
                  kind: "image",
                  prompt: "batch-image",
                  mimeType: img.mimeType,
                  base64: img.base64,
                  index: i,
                }),
              ),
            );
            const dims = status.images.map((img) => imageDimensionsFromBase64(img.base64));
            const first = status.images[0]!;
            return {
              type: "image" as const,
              provider: "google",
              mimeType: first.mimeType,
              width: dims[0]?.width ?? 0,
              height: dims[0]?.height ?? 0,
              base64: first.base64,
              savedPath: savedPaths[0],
              images: status.images.map((img, i) => ({
                base64: img.base64,
                mimeType: img.mimeType,
                width: dims[i]?.width ?? 0,
                height: dims[i]?.height ?? 0,
                savedPath: savedPaths[i],
              })),
              prompt: `batch ${batchName}`,
            };
          } catch (e) {
            return { error: String(e) };
          }
        }
        if (!requests || requests.length === 0) {
          return { error: "Pass requests (1..16 prompts) to create a batch, or batchName to poll an existing one." };
        }
        const blocked = unsupportedBatchFeatures({});
        if (blocked) return { error: blocked };
        try {
          const name = await createBatchImageJob(key, requests);
          return {
            status: "batch_created",
            batchName: name,
            count: requests.length,
            next: "The batch is running asynchronously (minutes to hours). Tell the user; poll later by calling generate_image_batch with batchName only.",
          };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),
  } as const;
}

/** Run `gen` `n` times in sequence, stopping at the first failure. Partial
 *  success is deliberately NOT returned: a half-populated grid with no error
 *  reads as "the missing ones are still coming". One call can return several
 *  images (layer decomposition / object segmentation / SVG + preview), so
 *  results are flattened in order. */
async function generateMany(
  n: number,
  gen: () => Promise<ImageResult[]>,
): Promise<ImageResult[]> {
  const out: ImageResult[] = [];
  for (let i = 0; i < n; i++) out.push(...(await gen()));
  return out;
}

async function callProvider(
  provider: ImageProvider,
  key: string,
  opts: {
    prompt: string;
    size?: string;
    quality?: string;
    referenceImage?: string;
    maskImage?: string;
    png?: boolean;
    background?: "auto" | "opaque" | "transparent";
    task?: "upscale" | "svg_layering";
    thinkingLevel?: "minimal" | "medium" | "high";
    decomposeLayers?: number;
    perception?: "instance" | "depth" | "normals";
    grounding?: "web" | "image" | "both";
    previousInteractionId?: string;
    storeInteraction?: boolean;
    videoUrl?: string;
  },
): Promise<ImageResult[]> {
  switch (provider) {
    case "openai":
      return [await generateOpenAIImage(key, opts)];
    case "google":
      return generateGoogleImages(key, opts);
    case "xai":
      return [await generateXAIImage(key, opts)];
  }
}
