import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cliImageFromPart } from "./cliInput";
import { buildClaudeArgs, buildUserMessage } from "./claudeCli";
import {
  buildThreadResumeParams,
  buildTurnStartParams,
} from "./codexCli";
import {
  __resetCliSessionStoreForTests,
  getCliConversationIds,
  rememberCliConversationId,
} from "./cliSessionStore";

/**
 * v1 limits #2-#5 (docs/subscription-oauth.md section 8.7/8.8, 2026-12-18):
 *  - #2 image attachments ride as native CLI content (Claude base64 image
 *    blocks, Codex UserInput `image` data URLs);
 *  - #3 untrusted projects never reach a CLI process;
 *  - #4 resume-after-restart via claude --resume / codex thread/resume;
 *  - #5 Stop path detaches its abort listener and evicts the driver.
 */

const here = new URL(".", import.meta.url);
const transportSource = readFileSync(new URL("../transport.ts", here), "utf8");
const cliTurnSource = readFileSync(new URL("../cliTurn.ts", here), "utf8");

describe("CLI image attachments (v1 limit #2)", () => {
  it("normalizes a UI image file part into raw base64 + data URL", () => {
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const img = cliImageFromPart({
      type: "file",
      mediaType: "image/png",
      url: `data:image/png;base64,${png}`,
    });
    expect(img).toEqual({
      mediaType: "image/png",
      data: png,
      dataUrl: `data:image/png;base64,${png}`,
    });
  });

  it("accepts a bare `data` payload (assistant/legacy shape)", () => {
    const img = cliImageFromPart({ type: "file", mediaType: "image/jpeg", data: "QUJD" });
    expect(img?.data).toBe("QUJD");
    expect(img?.dataUrl).toBe("data:image/jpeg;base64,QUJD");
  });

  it("drops non-images, exotic media types and stripped post-restart stubs", () => {
    expect(cliImageFromPart({ type: "text", text: "x" } as never)).toBeNull();
    // avif would 400 the CLI request (same poison gate as API providers).
    expect(
      cliImageFromPart({ type: "file", mediaType: "image/avif", url: "data:image/avif;base64,AAAA" }),
    ).toBeNull();
    // Post-restart stub: data: URL with an empty payload.
    expect(
      cliImageFromPart({ type: "file", mediaType: "image/png", url: "data:image/png;base64," }),
    ).toBeNull();
    expect(cliImageFromPart({ type: "file", mediaType: "image/png" })).toBeNull();
  });

  it("Claude user message carries base64 image blocks before/after text", () => {
    const out = JSON.parse(
      buildUserMessage("what is this?", [
        { mediaType: "image/png", data: "QUJD", dataUrl: "data:image/png;base64,QUJD" },
      ]),
    );
    expect(out.type).toBe("user");
    expect(out.message.content).toEqual([
      { type: "text", text: "what is this?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ]);
  });

  it("Claude image-only turn omits the empty text block; text-only turn unchanged", () => {
    const only = JSON.parse(
      buildUserMessage("", [{ mediaType: "image/jpeg", data: "QUJD", dataUrl: "data:image/jpeg;base64,QUJD" }]),
    );
    expect(only.message.content).toHaveLength(1);
    expect(only.message.content[0].type).toBe("image");
    const plain = JSON.parse(buildUserMessage("hi"));
    expect(plain.message.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("Codex turn/start input carries text + image data-URL items", () => {
    const params = buildTurnStartParams("th_1", "look", [
      { mediaType: "image/png", data: "QUJD", dataUrl: "data:image/png;base64,QUJD" },
    ]);
    expect(params.input).toEqual([
      { type: "text", text: "look" },
      { type: "image", url: "data:image/png;base64,QUJD" },
    ]);
    // No images -> exactly the old text-only shape.
    expect(buildTurnStartParams("th_1", "hello").input).toEqual([{ type: "text", text: "hello" }]);
  });

  it("cliTurn extracts images from the newest user message (images-only counts)", () => {
    expect(cliTurnSource).toContain("export function newestUserTurn");
    expect(cliTurnSource).toContain("cliImageFromPart");
    // 2026-12-28: the handoff preamble (provider switch with no CLI thread)
    // rides ahead of the user's own prompt.
    expect(cliTurnSource).toContain(
      "await driver.send(handoff ? `${handoff}${turn.text}` : turn.text, turn.images);",
    );
  });
});

describe("untrusted project gate (v1 limit #3)", () => {
  it("refuses a CLI turn on an untrusted project before any spawn", () => {
    const gate = transportSource.indexOf("UNTRUSTED-PROJECT GATE");
    const branch = transportSource.indexOf("isWorkspaceTrusted(cliTrustProject)");
    expect(gate).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(gate);
    expect(transportSource).toContain("return cliMessageStream(CLI_UNTRUSTED_PROJECT_MESSAGE)");
    // The refusal must come BEFORE the CLI spawn/stream call.
    expect(transportSource.indexOf("runCliTurnStream(modelId")).toBeGreaterThan(branch);
  });

  it("the refusal message explains the trust exit", () => {
    expect(cliTurnSource).toContain("CLI_UNTRUSTED_PROJECT_MESSAGE");
    expect(cliTurnSource).toContain("Trust this project");
  });
});

describe("resume-after-restart (v1 limit #4)", () => {
  it("Claude spawns with --resume when a session id is known", () => {
    const args = buildClaudeArgs("sonnet", "550e8400-e29b-41d4-a716-446655440000");
    const i = args.indexOf("--resume");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("550e8400-e29b-41d4-a716-446655440000");
    // No resume id -> no flag (fresh conversation).
    expect(buildClaudeArgs("sonnet")).not.toContain("--resume");
  });

  it("Codex resumes the stored thread via thread/resume params", () => {
    expect(buildThreadResumeParams("thr_123")).toEqual({ threadId: "thr_123" });
  });

  it("remembers claude session ids and codex thread ids per KAI session", () => {
    __resetCliSessionStoreForTests();
    rememberCliConversationId("s-1", { claudeSessionId: "c-abc" });
    rememberCliConversationId("s-1", { codexThreadId: "thr_9" });
    expect(getCliConversationIds("s-1")).toEqual({
      claudeSessionId: "c-abc",
      codexThreadId: "thr_9",
    });
    // Second report of the same id is a no-op (no infinite dirty churn).
    rememberCliConversationId("s-1", { claudeSessionId: "c-abc" });
    expect(getCliConversationIds("s-1").claudeSessionId).toBe("c-abc");
    expect(getCliConversationIds("other")).toEqual({});
    __resetCliSessionStoreForTests();
  });

  it("cliTurn hydrates + passes persisted ids + records new ones", () => {
    expect(cliTurnSource).toContain("await hydrateCliSessionStore()");
    expect(cliTurnSource).toContain("const resume = driver ? undefined : getCliConversationIds(deps.sessionId);");
    expect(cliTurnSource).toContain("        resume,");
    expect(cliTurnSource).toContain("onConversationId: (patch) => rememberCliConversationId(deps.sessionId, patch)");
  });

  it("a failed resume id is dropped so the next turn starts fresh", () => {
    // claude exits on an unknown --resume id; without this the dead id would
    // replay on every later turn.
    expect(cliTurnSource).toContain("clearCliConversationIds(deps.sessionId)");
    expect(cliTurnSource).toContain("driver && !driver.isAlive");
  });
});

describe("Stop path (v1 limit #5)", () => {
  it("abort handler stops via stopCliTurn (evicts the driver) and detaches at settle", () => {
    expect(cliTurnSource).toContain("let onAbort: (() => void) | null = null;");
    expect(cliTurnSource).toContain("removeEventListener(\"abort\", onAbort)");
    expect(cliTurnSource).toContain("void stopCliTurn(deps.sessionId).finally(() => settle(\"stop\"))");
    // Already-aborted signal (Stop during spawn) is honoured.
    expect(cliTurnSource).toContain("deps.abortSignal?.aborted");
  });

  it("a dead driver is reaped before reuse (never a silent no-op send)", () => {
    expect(cliTurnSource).toContain("if (driver && !driver.isAlive) {");
    expect(cliTurnSource).toContain("cliDrivers.delete(deps.sessionId);");
  });
});

// 2026-12-28 T3 parity: mid-thread model switching for subscription CLIs.
// A switch to another MODEL on the same provider goes through setModel
// (Codex applies it on turn/start - no respawn); a switch to a DIFFERENT
// provider (or a model the driver pins at spawn: Claude/Antigravity) replaces
// the process and resumes the CLI-side conversation id.
describe("CLI mid-thread model switching", () => {
  it("Codex carries the model on turn/start and thread/resume", () => {
    const turn = buildTurnStartParams("t-1", "hello", [], "gpt-6.3-astra");
    expect(turn.model).toBe("gpt-6.3-astra");
    expect(turn.threadId).toBe("t-1");
    // No model -> the param is omitted (server uses the thread's own).
    expect("model" in buildTurnStartParams("t-1", "hello")).toBe(false);
    expect(buildThreadResumeParams("t-1", "gpt-6.3-astra").model).toBe("gpt-6.3-astra");
    expect("model" in buildThreadResumeParams("t-1")).toBe(false);
  });

  it("driver exposes its provider + pinned model and switches in place for codex", () => {
    const driver = readFileSync(new URL("./cliSessionDriver.ts", here), "utf8");
    expect(driver).toContain("get providerKind(): CliProviderKind");
    expect(driver).toContain("get currentModel(): string | undefined");
    expect(driver).toContain("setModel(model: string | undefined): boolean");
    expect(driver).toContain("this.codex.setModel(model);");
  });

  it("cliTurn replaces the driver on provider switch and on pinned-model switch", () => {
    expect(cliTurnSource).toContain("if (driver && driver.providerKind !== providerKind) {");
    expect(cliTurnSource).toContain("} else if (driver && alias && driver.currentModel !== alias) {");
    expect(cliTurnSource).toContain("if (!driver.setModel(alias)) {");
    // A replaced driver is stopped and the next spawn resumes the persisted
    // conversation id (resume: driver ? undefined : getCliConversationIds(...)).
    expect(cliTurnSource).toContain("await driver.stop().catch(() => undefined);");
  });
});
