import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBatchImageJob,
  pollBatchImageJob,
  unsupportedBatchFeatures,
} from "./google-batch";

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

describe("Nano Banana 3 batch API (google-batch)", () => {
  beforeEach(() => mockedInvoke.mockReset());

  it("creates an inline batch on the generateContent batch endpoint", async () => {
    mockedInvoke.mockResolvedValue(response({ name: "batches/abc123" }));
    const name = await createBatchImageJob("k", [
      { prompt: "a cat", size: "1024x1024", quality: "high" },
      { prompt: "a dog", background: "transparent" },
    ]);
    expect(name).toBe("batches/abc123");
    const call = mockedInvoke.mock.calls[0]![1] as { url: string; method: string };
    expect(call.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:batchGenerateContent",
    );
    const body = sentBody() as {
      batch: { input_config: { requests: { requests: Array<Record<string, unknown>> } } };
    };
    const reqs = body.batch.input_config.requests.requests;
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({
      request: {
        contents: [{ parts: [{ text: "a cat" }] }],
        generation_config: { imageConfig: { imageSize: "2K", aspectRatio: "1:1" } },
      },
      metadata: { key: "req-1" },
    });
    expect(reqs[1]).toMatchObject({
      request: {
        contents: [{ parts: [{ text: "a dog" }] }],
        generation_config: { imageConfig: { background: "TRANSPARENT" } },
      },
      metadata: { key: "req-2" },
    });
  });

  it("reports a pending job by state", async () => {
    mockedInvoke.mockResolvedValue(response({ name: "batches/abc123", state: "JOB_STATE_RUNNING" }));
    const status = await pollBatchImageJob("k", "batches/abc123");
    expect(status.done).toBe(false);
    expect(status.state).toBe("JOB_STATE_RUNNING");
    const call = mockedInvoke.mock.calls[0]![1] as { url: string; method: string };
    expect(call.method).toBe("GET");
    expect(call.url).toContain("/batches/abc123");
  });

  it("decodes inline image responses when the job SUCCEEDED", async () => {
    mockedInvoke.mockResolvedValue(response({
      state: "JOB_STATE_SUCCEEDED",
      dest: {
        inlinedResponses: [
          { response: { candidates: [{ content: { parts: [{ inlineData: { data: "aW1nMQ==", mimeType: "image/png" } }] } }] } },
          { response: { candidates: [{ content: { parts: [{ inlineData: { data: "aW1nMg==", mimeType: "image/png" } }] } }] } },
        ],
      },
    }));
    const status = await pollBatchImageJob("k", "batches/abc123");
    expect(status.done).toBe(true);
    expect(status.images.map((i) => i.base64)).toEqual(["aW1nMQ==", "aW1nMg=="]);
    expect(status.total).toBe(2);
  });

  it("reports a failed job's state + error", async () => {
    mockedInvoke.mockResolvedValue(response({
      state: "JOB_STATE_FAILED",
      error: { message: "quota exceeded" },
    }));
    const status = await pollBatchImageJob("k", "batches/abc123");
    expect(status.done).toBe(true);
    expect(status.state).toBe("JOB_STATE_FAILED");
    expect(status.error).toBe("quota exceeded");
  });

  it("names the unsupported Interactions-only features", () => {
    expect(unsupportedBatchFeatures({ task: "upscale" })).toMatch(/upscale/);
    expect(unsupportedBatchFeatures({ maskImage: "x" })).toMatch(/mask/i);
    expect(unsupportedBatchFeatures({ perception: "depth" })).toMatch(/perception/i);
    expect(unsupportedBatchFeatures({ grounding: "web" })).toMatch(/grounding/i);
    expect(unsupportedBatchFeatures({ videoUrl: "https://youtu.be/x" })).toMatch(/video/i);
    expect(unsupportedBatchFeatures({ previousInteractionId: "int_1" })).toMatch(/stateless|multi-turn/i);
    expect(unsupportedBatchFeatures({})).toBeNull();
  });

  it("refuses an empty request list", async () => {
    await expect(createBatchImageJob("k", [])).rejects.toThrow(/at least one/i);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});
