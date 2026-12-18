import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateGoogleImage, generateGoogleImages } from "./google-image";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const { invoke } = await import("@tauri-apps/api/core");
const mockedInvoke = vi.mocked(invoke);

function response(body: unknown, status = 200) {
  return { status, headers: {}, body: Array.from(new TextEncoder().encode(JSON.stringify(body))) };
}

function sentBody(): Record<string, unknown> {
  const args = mockedInvoke.mock.calls[0]![1] as { body: number[] };
  return JSON.parse(new TextDecoder().decode(new Uint8Array(args.body))) as Record<string, unknown>;
}

function imageStep(mime = "image/png", data = "aW1hZ2U=") {
  return {
    steps: [{ type: "model_output", content: [{ type: "image", data, mime_type: mime }] }],
  };
}

describe("Nano Banana 3 features (google-image)", () => {
  beforeEach(() => mockedInvoke.mockReset());

  it("transparent background requests an RGBA PNG and sends response_format.background", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "a sticker", background: "transparent" });
    const body = sentBody();
    expect(body.model).toBe("gemini-nano-banana-3");
    expect(body.response_format).toMatchObject({
      type: "image",
      mime_type: "image/png",
      background: "transparent",
    });
  });

  it("opaque background keeps JPEG and sends background:'opaque'", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep("image/jpeg")));
    await generateGoogleImage("k", { prompt: "a photo", background: "opaque", referenceImage: "aW1hZ2U=" });
    expect(sentBody().response_format).toMatchObject({
      mime_type: "image/jpeg",
      background: "opaque",
    });
  });

  it("maskPath tags the base image and the mask with their reference_type annotations", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImages("k", {
      prompt: "replace the mug",
      referenceImage: "aW1hZ2U=",
      maskImage: "bWFzaw==",
    });
    const body = sentBody();
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(3);
    expect(input[0]).toMatchObject({
      type: "image",
      data: "aW1hZ2U=",
      annotations: [{ type: "image_metadata", reference_type: "base_image" }],
    });
    expect(input[1]).toMatchObject({
      type: "image",
      data: "bWFzaw==",
      mime_type: "image/png",
      annotations: [{ type: "image_metadata", reference_type: "mask" }],
    });
    expect(input[2]).toMatchObject({ type: "text", text: "replace the mug" });
    expect(body.response_format).toMatchObject({ mime_type: "image/png" });
  });

  it("maskPath without a base image refuses before calling the API", async () => {
    await expect(
      generateGoogleImages("k", { prompt: "x", maskImage: "bWFzaw==" }),
    ).rejects.toThrow(/base image/i);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("task 'upscale' sends image-only input (no text), task, and omits aspect_ratio", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", {
      prompt: "should be ignored",
      referenceImage: "aW1hZ2U=",
      task: "upscale",
      quality: "4K",
      size: "1920x1080",
    });
    const body = sentBody();
    expect(body.generation_config).toEqual({ image_config: { task: "upscale" } });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(1);
    expect(input[0]).toMatchObject({ type: "image" });
    expect((body.response_format as Record<string, unknown>).aspect_ratio).toBeUndefined();
    expect((body.response_format as Record<string, unknown>).image_size).toBe("4K");
  });

  it("task 'upscale' defaults to 2K and maps quality max -> 8K", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "", referenceImage: "aW1hZ2U=", task: "upscale" });
    expect((sentBody().response_format as Record<string, unknown>).image_size).toBe("2K");
    mockedInvoke.mockReset();
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "", referenceImage: "aW1hZ2U=", task: "upscale", quality: "max" });
    expect((sentBody().response_format as Record<string, unknown>).image_size).toBe("8K");
  });

  it("task 'upscale' without an image refuses before calling the API", async () => {
    await expect(generateGoogleImages("k", { prompt: "x", task: "upscale" })).rejects.toThrow(/upsampling/i);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("task 'svg_layering' sends response_modalities, task, and no mime_type", async () => {
    mockedInvoke.mockResolvedValue(response({
      steps: [{
        type: "model_output",
        content: [
          { type: "image", data: "cG5n", mime_type: "image/png" },
          { type: "image", data: "c3Zn", mime_type: "image/svg+xml" },
        ],
      }],
    }));
    const results = await generateGoogleImages("k", { prompt: "a poster", task: "svg_layering", thinkingLevel: "high" });
    const body = sentBody();
    expect(body.response_modalities).toEqual(["text", "image"]);
    expect(body.generation_config).toEqual({
      image_config: { task: "svg_layering" },
      thinking_level: "high",
    });
    expect((body.response_format as Record<string, unknown>).mime_type).toBeUndefined();
    // Preview PNG comes first, layered SVG last.
    expect(results.map((r) => r.mimeType)).toEqual(["image/png", "image/svg+xml"]);
  });

  it("returns every image from a multi-image response (layer decomposition / multi-object)", async () => {
    mockedInvoke.mockResolvedValue(response({
      steps: [{
        type: "model_output",
        content: [
          { type: "image", data: "bGF5ZXIw", mime_type: "image/png" },
          { type: "image", data: "bGF5ZXIx", mime_type: "image/png" },
          { type: "image", data: "bGF5ZXIy", mime_type: "image/png" },
        ],
      }],
    }));
    const results = await generateGoogleImages("k", { prompt: "decompose", referenceImage: "aW1hZ2U=" });
    expect(results).toHaveLength(3);
    expect(results.map((r) => r.base64)).toEqual(["bGF5ZXIw", "bGF5ZXIx", "bGF5ZXIy"]);
  });

  it("png flag forces lossless PNG output", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "x", png: true });
    expect((sentBody().response_format as Record<string, unknown>).mime_type).toBe("image/png");
  });

  it("thinking level rides generation_config.thinking_level", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "x", thinkingLevel: "minimal" });
    expect(sentBody().generation_config).toEqual({ thinking_level: "minimal" });
  });

  it("decomposeLayers builds the canonical layer prompt and defaults to high thinking + PNG", async () => {
    mockedInvoke.mockResolvedValue(response({
      steps: [{
        type: "model_output",
        content: [
          { type: "image", data: "bGF5ZXIw", mime_type: "image/png" },
          { type: "image", data: "bGF5ZXIx", mime_type: "image/png" },
          { type: "image", data: "bGF5ZXIy", mime_type: "image/png" },
        ],
      }],
    }));
    const results = await generateGoogleImages("k", {
      prompt: "",
      referenceImage: "aW1hZ2U=",
      decomposeLayers: 3,
    });
    const body = sentBody();
    const input = body.input as Array<{ type: string; text?: string }>;
    const text = input.find((p) => p.type === "text")?.text ?? "";
    expect(text).toContain("Decompose this image into 3 separate full-canvas");
    expect(text).toContain("(1) the clean, fully inpainted background");
    expect(text).toContain("(3) a distinct foreground element");
    expect(body.generation_config).toEqual({ thinking_level: "high" });
    expect((body.response_format as Record<string, unknown>).mime_type).toBe("image/png");
    expect(results).toHaveLength(3);
  });

  it("perception sends a canonical prompt for each map kind and PNG output", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    for (const kind of ["instance", "depth", "normals"] as const) {
      mockedInvoke.mockClear();
      await generateGoogleImage("k", { prompt: "", referenceImage: "aW1hZ2U=", perception: kind });
      const body = sentBody();
      const input = body.input as Array<{ type: string; text?: string }>;
      const text = input.find((p) => p.type === "text")?.text ?? "";
      expect(text.length).toBeGreaterThan(20);
      expect((body.response_format as Record<string, unknown>).mime_type).toBe("image/png");
      expect(body.generation_config).toEqual({ thinking_level: "high" });
    }
  });

  it("grounding web sends plain google_search; both sends search_types", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "weather chart", grounding: "web" });
    expect(sentBody().tools).toEqual([{ type: "google_search" }]);
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "weather chart", grounding: "both" });
    expect(sentBody().tools).toEqual([{ type: "google_search", search_types: ["web_search", "image_search"] }]);
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", { prompt: "weather chart", grounding: "image" });
    expect(sentBody().tools).toEqual([{ type: "google_search", search_types: ["image_search"] }]);
  });

  it("storeInteraction stores the interaction and returns its interactionId", async () => {
    mockedInvoke.mockResolvedValue(response({
      id: "int_abc123",
      steps: [{ type: "model_output", content: [{ type: "image", data: "aW1hZ2U=", mime_type: "image/png" }] }],
    }));
    const results = await generateGoogleImages("k", { prompt: "x", storeInteraction: true });
    expect(sentBody().store).toBe(true);
    expect(results[0]!.interactionId).toBe("int_abc123");
  });

  it("previousInteractionId continues from a stored interaction", async () => {
    mockedInvoke.mockResolvedValue(response({
      id: "int_next",
      steps: [{ type: "model_output", content: [{ type: "image", data: "aW1hZ2U=", mime_type: "image/png" }] }],
    }));
    await generateGoogleImage("k", { prompt: "make it blue", previousInteractionId: "int_abc123" });
    const body = sentBody();
    expect(body.previous_interaction_id).toBe("int_abc123");
    expect(body.store).toBe(true);
  });

  it("videoUrl sends a video input part (video-to-image)", async () => {
    mockedInvoke.mockResolvedValue(response(imageStep()));
    await generateGoogleImage("k", {
      prompt: "poster of this video",
      videoUrl: "https://www.youtube.com/watch?v=UTdfxFyOQTI",
    });
    const input = sentBody().input as Array<{ type: string; uri?: string; mime_type?: string }>;
    expect(input[0]).toMatchObject({
      type: "video",
      uri: "https://www.youtube.com/watch?v=UTdfxFyOQTI",
      mime_type: "video/mp4",
    });
  });

  it("refuses deploy/combine combos the API would 400 on", async () => {
    await expect(
      generateGoogleImages("k", { prompt: "x", perception: "depth" }),
    ).rejects.toThrow(/need an input image/i);
    await expect(
      generateGoogleImages("k", { prompt: "x", referenceImage: "aW1hZ2U=", decomposeLayers: 3, task: "upscale" }),
    ).rejects.toThrow(/cannot be combined/i);
    await expect(
      generateGoogleImages("k", { prompt: "x", task: "svg_layering", previousInteractionId: "int_1" }),
    ).rejects.toThrow(/single-turn/i);
    await expect(
      generateGoogleImages("k", { prompt: "x", videoUrl: "https://youtu.be/x", referenceImage: "aW1hZ2U=" }),
    ).rejects.toThrow(/either videoUrl or imagePath/i);
  });
});
