import { invoke } from "@tauri-apps/api/core";
import type { ImageGenerateOpts } from "./types";
import { aspectRatioForSize } from "./options";

/**
 * Nano Banana 3 image generation through the Gemini Batch API (50% cheaper,
 * asynchronous, ~24h turnaround). Batch runs on generateContent:
 *   POST /v1beta/models/gemini-nano-banana-3:batchGenerateContent
 *        { batch: { display_name, input_config: { requests: { requests: [
 *            { request: { contents: [{parts:[{text}]}], generation_config },
 *              metadata: { key } }, ... ] } } } }
 *   GET  /v1beta/{batchName}  -> { name, state, dest: { inlinedResponses } }
 * Results live at dest.inlinedResponses[i].response.candidates[0].content.parts
 * (inlineData carries the image base64).
 *
 * The Interactions-only NB3 features (svg_layering, upscale task, mask
 * annotations, grounding search_types) are NOT available on this batch
 * endpoint — the caller only exposes the generateContent surface here.
 */

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const MODEL = "gemini-nano-banana-3";
const ASPECT_RATIOS = [
  "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5",
  "5:4", "8:1", "9:16", "16:9", "21:9",
] as const;
const QUALITY_TIERS: Record<string, "1K" | "2K" | "4K"> = {
  low: "1K", medium: "1K", auto: "1K", high: "2K",
  "1k": "1K", "2k": "2K", "4k": "4K",
};
const DONE_STATES = new Set([
  "JOB_STATE_SUCCEEDED",
  "JOB_STATE_FAILED",
  "JOB_STATE_CANCELLED",
  "JOB_STATE_EXPIRED",
]);

export type BatchImageRequest = {
  prompt: string;
  size?: string;
  quality?: string;
  background?: "auto" | "opaque" | "transparent";
};

export type BatchJobStatus = {
  name: string;
  state: string;
  done: boolean;
  total: number;
  /** Per-request results for a SUCCEEDED job: the image base64 + mime. */
  images: Array<{ base64: string; mimeType: string }>;
  error?: string;
};

function buildInlineRequest(req: BatchImageRequest, key: string): Record<string, unknown> {
  const aspectRatio = aspectRatioForSize(req.size, ASPECT_RATIOS);
  const imageSize = QUALITY_TIERS[(req.quality ?? "").toLowerCase()] ?? "1K";
  // Batch runs on generateContent, whose image config is `imageConfig`.
  const imageConfig: Record<string, unknown> = { imageSize };
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
  if (req.background) imageConfig.background = req.background.toUpperCase();
  return {
    request: {
      contents: [{ parts: [{ text: req.prompt }] }],
      generation_config: { responseModalities: ["TEXT", "IMAGE"], imageConfig },
    },
    metadata: { key },
  };
}

/** Create a batch job for N image prompts. Returns the batch resource name
 *  (e.g. "batches/abc123"), which pollBatchImageJob consumes. */
export async function createBatchImageJob(
  apiKey: string,
  requests: BatchImageRequest[],
): Promise<string> {
  if (requests.length === 0) throw new Error("Batch needs at least one request.");
  const body = {
    batch: {
      display_name: `kai-image-batch-${Date.now()}`,
      input_config: {
        requests: {
          requests: requests.map((r, i) => buildInlineRequest(r, `req-${i + 1}`)),
        },
      },
    },
  };
  const resp = await invoke<{ status: number; body: number[] }>("ai_http_request", {
    url: `${BASE}/models/${MODEL}:batchGenerateContent`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: Array.from(new TextEncoder().encode(JSON.stringify(body))),
  });
  const text = new TextDecoder().decode(new Uint8Array(resp.body));
  if (resp.status !== 200) {
    throw new Error(`Batch create failed (${resp.status}): ${text.slice(0, 300)}`);
  }
  const json = JSON.parse(text) as { name?: string; error?: { message?: string } };
  if (!json.name) {
    throw new Error(json.error?.message ?? "Batch create returned no name.");
  }
  return json.name;
}

/** Poll one batch job. A SUCCEEDED job's inline responses are decoded into
 *  the image list; a pending job reports its state, and a failed one its
 *  error. */
export async function pollBatchImageJob(
  apiKey: string,
  batchName: string,
): Promise<BatchJobStatus> {
  const resp = await invoke<{ status: number; body: number[] }>("ai_http_request", {
    url: `${BASE}/${batchName}`,
    method: "GET",
    headers: { "x-goog-api-key": apiKey },
  });
  const text = new TextDecoder().decode(new Uint8Array(resp.body));
  if (resp.status !== 200) {
    throw new Error(`Batch status failed (${resp.status}): ${text.slice(0, 300)}`);
  }
  const json = JSON.parse(text) as {
    name?: string;
    state?: string;
    error?: { message?: string } | string;
    dest?: {
      inlinedResponses?: Array<{
        response?: {
          candidates?: Array<{
            content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string }; inline_data?: { data?: string; mime_type?: string } }> };
          }>;
        };
        error?: unknown;
      }>;
    };
  };
  const state = json.state ?? "UNKNOWN";
  const done = DONE_STATES.has(state);
  const responses = json.dest?.inlinedResponses ?? [];
  const images: Array<{ base64: string; mimeType: string }> = [];
  for (const r of responses) {
    const parts = r.response?.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      const data = part.inlineData ?? part.inline_data;
      if (data?.data) {
        images.push({
          base64: data.data,
          mimeType: (part.inlineData?.mimeType ?? part.inline_data?.mime_type) || "image/png",
        });
      }
    }
  }
  const errMsg = typeof json.error === "string" ? json.error : json.error?.message;
  return {
    name: json.name ?? batchName,
    state,
    done,
    total: responses.length,
    images,
    ...(errMsg ? { error: errMsg } : {}),
  };
}

/** Options a batch request can NOT carry (Interactions-only NB3 features). */
export function unsupportedBatchFeatures(
  opts: Pick<ImageGenerateOpts, "task" | "maskImage" | "perception" | "grounding" | "videoUrl" | "previousInteractionId">,
): string | null {
  if (opts.task) return "the Batch API (generateContent) does not support task 'upscale'/'svg_layering' — use generate_image instead.";
  if (opts.maskImage) return "the Batch API does not support mask-based editing — use generate_image instead.";
  if (opts.perception) return "the Batch API does not support dense perception — use generate_image instead.";
  if (opts.grounding) return "the Batch API does not support Google Search grounding — use generate_image instead.";
  if (opts.videoUrl) return "the Batch API does not support video references — use generate_image instead.";
  if (opts.previousInteractionId) return "the Batch API (generateContent) is stateless — multi-turn chaining needs generate_image.";
  return null;
}
