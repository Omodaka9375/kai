/** Result from an image generation provider. */
export type ImageResult = {
  /** Remote URL (temporary — download promptly). */
  url?: string;
  /** Base64-encoded image data. */
  base64?: string;
  mimeType: string;
  width: number;
  height: number;
  provider: string;
  /** Local file path if saved to disk. */
  savedPath?: string;
  /** Nano Banana 3: the stored interaction id when storeInteraction was set
   *  (pass it back as previousInteractionId to keep editing the same image). */
  interactionId?: string;
};

/** Result from a video generation provider. */
export type VideoResult = {
  /** Remote URL (temporary — download promptly). */
  url: string;
  /** Base64-encoded video bytes (Omni's URI needs an auth header to fetch,
   * so we download in-process and hand bytes downstream instead). */
  base64?: string;
  mimeType: string;
  durationSeconds: number;
  provider: string;
  thumbnailBase64?: string;
  savedPath?: string;
};

/** Nano Banana 3 background policy (Google only). "transparent" forces a
 * true RGBA PNG (and requires image/png output); "opaque" forces an opaque
 * image even when editing an RGBA input; "auto" lets the model decide. */
export type ImageBackground = "auto" | "opaque" | "transparent";

/** NB3 image_config.task modes: "upscale" = direct upsampling (image-only
 * input, size 2K/4K/8K), "svg_layering" = layered SVG + PNG preview. */
export type ImageTask = "upscale" | "svg_layering";

export type ImageThinkingLevel = "minimal" | "medium" | "high";

/** Normalized image generation interface. */
export type ImageGenerateOpts = {
  prompt: string;
  /** Lossless PNG output instead of JPEG (Nano Banana 3 accepts image/png).
   *  Layer decomposition wants PNG so layer 0 (the inpainted background) is
   *  PNG too rather than a JPEG. */
  png?: boolean;
  size?: string;
  quality?: string;
  /** Base64 of a reference image for editing. */
  referenceImage?: string;
  /** Aborts an in-flight generation (best-effort; poll loops honor it). */
  signal?: AbortSignal;
  /** Nano Banana 3 only: background transparency (transparent → PNG). */
  background?: ImageBackground;
  /** Nano Banana 3 only: binary PNG mask (white = editable) applied to the
   * reference image (hard mask-based editing). */
  maskImage?: string;
  /** Nano Banana 3 only: an explicit image_config.task (upscale / svg_layering). */
  task?: ImageTask;
  /** Nano Banana 3 only: thinking budget. */
  thinkingLevel?: ImageThinkingLevel;
  /** Nano Banana 3: split the reference image into N (3-6) full-canvas
   *  layers in one request. Uses a canonical prompt when prompt is empty. */
  decomposeLayers?: number;
  /** Nano Banana 3: promptable dense visual perception (pixel-aligned RGB
   *  map of the reference image). Uses a canonical prompt when prompt is empty. */
  perception?: "instance" | "depth" | "normals";
  /** Nano Banana 3: Google Search grounding for the generation request. */
  grounding?: "web" | "image" | "both";
  /** Nano Banana 3: continue from a stored interaction (multi-turn editing). */
  previousInteractionId?: string;
  /** Nano Banana 3: store the interaction so the returned interactionId can
   *  be passed back as previousInteractionId for follow-up edits. */
  storeInteraction?: boolean;
  /** Nano Banana 3: video-to-image — a public video URL used as the
   *  multimodal reference for the generated image. */
  videoUrl?: string;
};

/** Normalized video generation interface. */
export type VideoGenerateOpts = {
  prompt: string;
  duration?: number;
  aspectRatio?: string;
  /** Base64 of a reference image to animate. */
  referenceImage?: string;
  /** Aborts an in-flight generation (best-effort; poll loops honor it). */
  signal?: AbortSignal;
};
