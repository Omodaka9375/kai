import { describe, expect, it, vi } from "vitest";
import { parseRewriteInvocation } from "./inputRewrite";
import { tryRunSlashCommand } from "./slashCommands";

describe("parseRewriteInvocation", () => {
  it("splits instruction | text at the first pipe", () => {
    const r = parseRewriteInvocation("make this formal | Deploy notes go here");
    expect(r).toEqual({
      instruction: "make this formal",
      text: "Deploy notes go here",
    });
  });

  it("splits instruction: text at a colon with a short left side", () => {
    const r = parseRewriteInvocation("make this formal: Deploy notes");
    expect(r).toEqual({ instruction: "make this formal", text: "Deploy notes" });
  });

  it("treats a long colon-containing text as verbatim replacement", () => {
    const long =
      "This is a full paragraph of replacement text that happens to contain: a colon deep inside it so it must not be treated as an instruction";
    expect(parseRewriteInvocation(long)).toEqual({ verbatim: long });
  });

  it("bare tail is the verbatim replacement", () => {
    expect(parseRewriteInvocation("new text")).toEqual({ verbatim: "new text" });
  });

  it("empty tail is an empty verbatim", () => {
    expect(parseRewriteInvocation("   ")).toEqual({ verbatim: "" });
  });
});

describe("tryRunSlashCommand #rewrite", () => {
  it("verbatim tail returns handled with inputText (no model call)", async () => {
    const rewrite = vi.fn();
    vi.doMock("./inputRewrite", () => ({
      runInputRewrite: rewrite,
      parseRewriteInvocation: (t: string) => ({ verbatim: t.trim() }),
    }));
    const outcome = await tryRunSlashCommand("#rewrite plain new text");
    expect(outcome).toEqual({
      kind: "handled",
      inputText: "plain new text",
      toast: expect.any(String),
    });
    expect(rewrite).not.toHaveBeenCalled();
    vi.doUnmock("./inputRewrite");
  });
});
