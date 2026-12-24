import { describe, expect, it } from "vitest";
import {
  getLocalCompatEndpointForModel,
  getModel,
  isKnownModelId,
  localEndpointModelId,
  localCompatEndpointModelInfos,
  registerLocalEndpoints,
  type LocalCompatEndpoint,
} from "./models";

const eps: readonly LocalCompatEndpoint[] = [
  { id: "ep1", name: "LM Studio", baseURL: "http://127.0.0.1:1234/v1", modelId: "qwen3-32b" },
  { id: "ep2", name: "vLLM on sparky", baseURL: "http://sparky.local:8000/v1", modelId: "glm-5.3" },
];

describe("local compat endpoints registry", () => {
  it("registers endpoints and resolves their picker ids", () => {
    registerLocalEndpoints(eps);
    expect(localCompatEndpointModelInfos().map((m) => m.id)).toEqual([
      "local-ep1",
      "local-ep2",
    ]);
    expect(getLocalCompatEndpointForModel("local-ep1")?.baseURL).toBe(
      "http://127.0.0.1:1234/v1",
    );
  });

  it("getModel resolves a local-* id to the openai-compatible provider", () => {
    registerLocalEndpoints(eps);
    const m = getModel(localEndpointModelId("ep2") as never);
    expect(m.provider).toBe("openai-compatible");
    expect(m.label).toBe("vLLM on sparky");
  });

  it("isKnownModelId accepts local-* entries", () => {
    registerLocalEndpoints(eps);
    expect(isKnownModelId("local-ep1")).toBe(true);
    expect(isKnownModelId("local-nope")).toBe(false);
  });

  it("registerLocalEndpoints is a full replace (removals do not linger)", () => {
    registerLocalEndpoints(eps);
    registerLocalEndpoints([eps[0]]);
    expect(isKnownModelId("local-ep2")).toBe(false);
    expect(isKnownModelId("local-ep1")).toBe(true);
  });

  it("empty and malformed rows are dropped by the caller-side id shape", () => {
    // id "" can never resolve: local- prefix + empty slice would collide with
    // the bare "local-" string; registry skips empty ids via callers passing
    // sanitized lists. The lookup for the bare prefix must not throw.
    registerLocalEndpoints([]);
    expect(getLocalCompatEndpointForModel("local-")).toBeUndefined();
  });
});
