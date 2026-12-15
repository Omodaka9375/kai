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

  it("splits short instruction: text at a colon followed by space", () => {
    const r = parseRewriteInvocation("make this formal: Deploy notes");
    expect(r).toEqual({ instruction: "make this formal", text: "Deploy notes" });
  });

  it("a time inside bare replacement text is NOT an instruction split", () => {
    const bare = "Deploy at 10:30 tomorrow";
    expect(parseRewriteInvocation(bare)).toEqual({ verbatim: bare });
  });

  it("long prose with a colon is verbatim, not an instruction", () => {
    const bare =
      "Deploy the thing now everyone please also note carefully: 40 units at 10:30";
    expect(parseRewriteInvocation(bare)).toEqual({ verbatim: bare });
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

  it("model failure RESTORES the typed command instead of clearing it", async () => {
    vi.doMock("./inputRewrite", () => ({
      runInputRewrite: async () => ({ ok: false, error: "no key" }),
      parseRewriteInvocation: () => ({
        instruction: "formal",
        text: "deploy notes",
      }),
    }));
    const outcome = await tryRunSlashCommand(
      "#rewrite formal | deploy notes",
    );
    expect(outcome.kind).toBe("handled");
    if (outcome.kind === "handled") {
      // Field must be restored to what the user typed, not wiped.
      expect(outcome.inputText).toBe("#rewrite formal | deploy notes");
      expect(outcome.toast).toContain("Rewrite failed");
    }
    vi.doUnmock("./inputRewrite");
  });
});
