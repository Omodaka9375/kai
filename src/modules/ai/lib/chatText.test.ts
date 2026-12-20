import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  stripLeakedTokens,
  isBlankMarkdown,
  splitThinkingBlocks,
  stripUserContextBlocks,
  buildQuoteBlock,
  splitQuoteBlock,
  quoteExcerpt,
} from "./chatText";

describe("stripLeakedTokens", () => {
  it("passes plain paragraphs through unchanged", () => {
    const s = "One.\n\nTwo.\n\nThree with a </div> in prose? No — only in fences.";
    expect(stripLeakedTokens(s)).toBe(s);
  });

  it("regression: closing HTML tags in code do not delete paragraphs", () => {
    // The old "</"-triggered \n{2}...\n{2} branch deleted the second
    // paragraph entirely whenever any "</" appeared. Byte-for-byte pass.
    const s = [
      "Here is the component:",
      "",
      "```tsx",
      "export const A = () => <div></div>;",
      "```",
      "",
      "And this closing sentence must survive.",
    ].join("\n");
    expect(stripLeakedTokens(s)).toBe(s);
  });

  it("regression: fences stay balanced when the text contains </tag>", () => {
    const s = [
      "Intro paragraph.",
      "",
      "```html",
      "<ul><li>x</li></ul>",
      "```",
      "",
      "Trailing paragraph.",
    ].join("\n");
    const out = stripLeakedTokens(s);
    const fenceCount = (out.match(/^\s{0,3}```/gm) ?? []).length;
    // Every fence needs a partner or the rest of the message renders as
    // raw unstyled text outside the bubble.
    expect(fenceCount % 2).toBe(0);
    expect(out).toContain("Trailing paragraph.");
  });

  it("keeps a blockquoted multiline shell command in one balanced fence", () => {
    const s = [
      "> ```bash",
      "> set -o pipefail",
      "> docker run --rm --env-file /srv/config.env \\",
      ">   image:87fd42ea6 \\",
      ">   node /app/verify.js \\",
      ">   2>&1 | tee /srv/report.txt",
      "> ```",
      "> Evidence remains prose.",
    ].join("\n");
    expect(stripLeakedTokens(s)).toBe(s);
  });

  it("strips <thinking> blocks but keeps surrounding prose", () => {
    const s = "Before.<thinking>secret</thinking>After.";
    expect(stripLeakedTokens(s)).toBe("Before.After.");
  });

  it("strips a dangling <thinking> tail", () => {
    const s = "Visible.<thinking>half-eaten";
    expect(stripLeakedTokens(s)).toBe("Visible.");
  });

  it("strips <|channel|> protocol wrappers", () => {
    const s = "<|channel|>junk<|channel|>real text";
    expect(stripLeakedTokens(s)).toContain("real text");
  });

  it("strips a stray </thought> closing tag (2026-12-20 leak)", () => {
    const s = "TL;DR: main pushed.\n\n</thought>";
    expect(stripLeakedTokens(s)).toBe("TL;DR: main pushed.");
  });

  it("strips <thought> blocks and stray </reasoning> markers", () => {
    expect(stripLeakedTokens("Before.<thought>secret</thought>After.")).toBe("Before.After.");
    expect(stripLeakedTokens("Answer.</reasoning>")).toBe("Answer.");
  });
});

describe("splitThinkingBlocks", () => {
  it("preserves Markdown paragraph boundaries around thinking blocks", () => {
    const parts = splitThinkingBlocks("<thinking>x</thinking>One\n\nTwo");
    expect(parts.filter((p) => !p.thinking).map((p) => p.text).join(""))
      .toContain("One\n\nTwo");
    expect(parts.filter((p) => !p.thinking).map((p) => p.text).join(""))
      .not.toBe("OneTwo");
  });
});

describe("isBlankMarkdown", () => {
  it("treats hr-only text as blank", () => {
    expect(isBlankMarkdown("---\n***\n___")).toBe(true);
  });

  it("treats real content as not blank", () => {
    expect(isBlankMarkdown("---\nhello\n")).toBe(false);
  });
});

describe("quote blocks", () => {
  it("buildQuoteBlock round-trips through stripUserContextBlocks as a quote chip", () => {
    const block = buildQuoteBlock("Reviewer", "earlier said\nmulti line");
    const { text, chips } = stripUserContextBlocks(`${block}\n\nWhat did you mean?`);
    expect(text).toBe("What did you mean?");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({
      kind: "quote",
      author: "Reviewer",
      lines: 2,
    });
  });

  it("escapes quotes and ampersands in the author attribute", () => {
    const block = buildQuoteBlock('Weird "Name" & Co', "text");
    expect(block).toContain('author="Weird &quot;Name&quot; &amp; Co"');
    const { chips } = stripUserContextBlocks(block);
    expect(chips[0]).toMatchObject({ kind: "quote", author: 'Weird "Name" & Co' });
  });

  it("splitQuoteBlock extracts author + text for the group transcript renderer", () => {
    const block = buildQuoteBlock("Alpha", "quoted body");
    const parsed = splitQuoteBlock(`${block}\n\nMy reply`);
    expect(parsed).not.toBeNull();
    expect(parsed!.author).toBe("Alpha");
    expect(parsed!.quoteText).toBe("quoted body");
    expect(parsed!.rest).toBe("My reply");
  });

  it("splitQuoteBlock returns null for plain group text", () => {
    expect(splitQuoteBlock("just a message")).toBeNull();
  });

  it("quoteExcerpt clips to one line and max length", () => {
    expect(quoteExcerpt("first\nsecond")).toBe("first");
    const long = "x".repeat(140);
    expect(quoteExcerpt(long)).toHaveLength(121); // 120 + ellipsis
    expect(quoteExcerpt(long).endsWith("…")).toBe(true);
  });
});


describe("skill blocks render as chips, not pasted bodies (2026-11-03 report)", () => {
  // The composer prepends the full SKILL body as a <skill name="…"> block so
  // the model gets the instructions with zero round-trips. The transcript
  // renderer must collapse it to a #handle chip — the 2026-11-02 skills
  // refactor renamed the legacy <snippet> wire block to <skill> and this
  // strip arm was missed, so the whole body pasted into the conversation.
  it("collapses a <skill> block into a #handle chip and keeps the user text", () => {
    const msg =
      '<skill name="deploy-status">\nCheck the CI pipeline.\nStep 2...\n</skill>\n\nwhy did it fail?';
    const { text, chips } = stripUserContextBlocks(msg);
    expect(text).toBe("why did it fail?");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ kind: "snippet", name: "deploy-status" });
  });

  it("handles multiple <skill> blocks and mixed legacy <snippet> blocks", () => {
    const msg =
      '<skill name="a">body a</skill>\n\n<skill name="b">body b</skill>\n\n' +
      '<snippet name="legacy">old form</snippet>\n\nrun them';
    const { text, chips } = stripUserContextBlocks(msg);
    expect(text).toBe("run them");
    expect(chips).toHaveLength(3);
    expect(chips.map((c) => ("name" in c ? c.name : "?"))).toEqual([
      "legacy",
      "a",
      "b",
    ]);
  });

  it("renders the skill chip through chipLabel as #handle (wiring pin)", () => {
    const source = readFileSync(
      new URL("./chatText.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('const SKILL_RE = /<skill\\s+name="([^"]+)">');
    expect(source).toContain("out = out.replace(SKILL_RE, (_m, name: string) => {");
  });
});

describe("attachment blocks do not leak below uploaded images (2026-11-19 report)", () => {
  // The composer (UPLOADED-IMAGE PATH BLOCKS, 2026-11-16) appends a machine
  // block telling the model the durable path of each uploaded image. The
  // transcript renders the image itself, so the block must vanish from the
  // user's visible text — no chip, no raw markup.
  it("strips the attachment block and keeps the user's own text", () => {
    const msg =
      'what is in this picture?\n\n<attachment name="cat.png" savedAt="C:/Users/me/.kai/media/cat.png">The attached image cat.png is also saved at the file path above - pass that path to tools that need a file. Do not ask the user to re-provide the image.</attachment>';
    const { text, chips } = stripUserContextBlocks(msg);
    expect(text).toBe("what is in this picture?");
    expect(chips).toHaveLength(0);
  });

  it("strips the block even when it is the ONLY content (image-only message)", () => {
    const msg =
      '<attachment name="shot.png" savedAt="/home/u/.kai/media/shot.png">path plumbing text</attachment>';
    const { text, chips } = stripUserContextBlocks(msg);
    expect(text).toBe("");
    expect(chips).toHaveLength(0);
  });

  it("does not chip or mangle text that merely mentions the word attachment", () => {
    const { text, chips } = stripUserContextBlocks("look at the attachment please");
    expect(text).toBe("look at the attachment please");
    expect(chips).toHaveLength(0);
  });
});
