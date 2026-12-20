/**
 * Pure text-processing utilities for the chat renderer.
 *
 * These are hot-path functions (run per streamed text/reasoning part) —
 * kept free of React so they are trivially unit-testable.
 */

import { wrapAsciiArt } from "./wrapAsciiArt";

export type ContextChip =
  | { kind: "selection"; source: "terminal" | "editor"; lines: number }
  | { kind: "file"; name: string; lines: number }
  /** `#handle` invocation — renders as a `#name` pill. Covers BOTH the
   *  legacy `<snippet>` blocks (pre-2026-11-02 persisted messages) and the
   *  current `<skill>` blocks the composer emits. */
  | { kind: "snippet"; name: string }
  | { kind: "quote"; author: string; lines: number; excerpt: string };

const SELECTION_RE =
  /<selection\s+source="(terminal|editor)">\n?([\s\S]*?)\n?<\/selection>/g;
const FILE_RE =
  /<file\s+name="([^"]+)"[^>]*>\n?([\s\S]*?)\n?<\/file>/g;
const SNIPPET_RE = /<snippet\s+name="([^"]+)">\n?[\s\S]*?\n?<\/snippet>/g;
// SKILL blocks (2026-11-02 skills system): the composer prepends the full
// body ahead of the user's text — the MODEL must receive it (plug-and-play:
// no agent round-trip), but the TRANSCRIPT must not dump it as raw text
// (2026-11-03 report). Same chip as the legacy snippet form.
const SKILL_RE = /<skill\s+name="([^"]+)">\n?[\s\S]*?\n?<\/skill>/g;
// ATTACHMENT blocks (2026-11-16 image-path plumbing): the composer appends a
// machine block telling the MODEL the durable path of an uploaded image. The
// transcript already renders the image itself, so the block is not user text
// and must not leak below the image (2026-11-19 report). No chip — the image
// IS the visual. Tolerates missing/extra attributes.
const ATTACHMENT_RE = /<attachment\b[^>]*>[\s\S]*?<\/attachment>/g;
const QUOTE_RE = /<quote\s+author="([^"]*)">\n?([\s\S]*?)\n?<\/quote>/g;

/** Unescape the attribute-encoding used when the block was written. */
function attrDecode(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** Extract the FIRST <quote> block from arbitrary message text (the group
 *  transcript path — group messages prepend the quote block to the text).
 *  Returns null when there is no quote. `rest` is the text minus the block. */
export function splitQuoteBlock(
  text: string,
): { author: string; quoteText: string; rest: string } | null {
  const m = /<quote\s+author="([^"]*)">\n?([\s\S]*?)\n?<\/quote>/.exec(text);
  if (!m) return null;
  return {
    author: attrDecode(m[1]!),
    quoteText: m[2] ?? "",
    rest: text.replace(m[0], "").trim(),
  };
}

/** Short single-line excerpt for quote previews. */
export function quoteExcerpt(text: string, max = 120): string {
  const firstLine = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

function countLines(s: string): number {
  if (!s) return 0;
  const trimmed = s.replace(/\n+$/, "");
  if (!trimmed) return 0;
  return trimmed.split("\n").length;
}

export function stripUserContextBlocks(text: string): {
  text: string;
  chips: ContextChip[];
} {
  const chips: ContextChip[] = [];
  let out = text;
  out = out.replace(QUOTE_RE, (_m, author: string, body: string) => {
    chips.push({
      kind: "quote",
      author: attrDecode(author),
      lines: countLines(body),
      excerpt: quoteExcerpt(body),
    });
    return "";
  });
  out = out.replace(SELECTION_RE, (_m, source: string, body: string) => {
    chips.push({
      kind: "selection",
      source: source === "editor" ? "editor" : "terminal",
      lines: countLines(body),
    });
    return "";
  });
  out = out.replace(FILE_RE, (_m, name: string, body: string) => {
    chips.push({ kind: "file", name, lines: countLines(body) });
    return "";
  });
  out = out.replace(SNIPPET_RE, (_m, name: string) => {
    chips.push({ kind: "snippet", name });
    return "";
  });
  out = out.replace(SKILL_RE, (_m, name: string) => {
    chips.push({ kind: "snippet", name });
    return "";
  });
  out = out.replace(ATTACHMENT_RE, "");
  return { text: out.trim(), chips };
}

/** Build a `<quote>` wire block. The author attribute is escaped so a name
 *  containing `"` can't break out of the attribute. */
export function buildQuoteBlock(author: string, quoteText: string): string {
  const safe = author.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<quote author="${safe}">\n${quoteText}\n</quote>`;
}

// Only actual thinking markers are stripped. An earlier `\\n{2}\\s*`
// alternative treated EVERY Markdown paragraph boundary as a marker and
// concatenated adjacent paragraphs ("One\\n\\nTwo" → "OneTwo").
const THINKING_BOUNDARY_RE = /<\/?(?:thinking|thought|reasoning)>|<\|\/?(?:thinking|thought|reasoning)\|?>/gi;

/**
 * Strip orphaned thinking markers from visible text. These can leak when
 * the model emits a closing tag like `</thinking>` or `<|/thinking|>` or
 * an AI SDK `` / `` marker without a matching opening tag
 * (the opening was consumed upstream by the AI SDK's reasoning detector).
 */
function stripThinkingMarkers(text: string): string {
  return text.replace(THINKING_BOUNDARY_RE, "").trimStart();
}

// Module-level regex (2026-11-24 perf fix): previously recompiled with
// `new RegExp(...)` on every call while streaming. Resetting `lastIndex = 0`
// on entry keeps sharing one instance safe and avoids per-flush allocation.
const THINKING_SPLIT_RE = new RegExp(
  "<thinking>([\\s\\S]*?)<\\/thinking>" +
    "|<\\|thinking\\|>([\\s\\S]*?)<\\|\\/thinking\\|>" +
    "|\\n{2}</think>([\\s\\S]*?)\\n{2}",
  "gi",
);

export function splitThinkingBlocks(
  text: string,
): { thinking: boolean; text: string }[] {
  const out: { thinking: boolean; text: string }[] = [];

  // Unified regex that matches XML-style <thinking>...</thinking>,
  // pipe-delimited <|thinking|>...</|thinking|>, and AI SDK thought
  // protocol </think>... (Vercel AI SDK v6 format).
  THINKING_SPLIT_RE.lastIndex = 0;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = THINKING_SPLIT_RE.exec(text)) !== null) {
    if (m.index > last) out.push({ thinking: false, text: stripThinkingMarkers(text.slice(last, m.index)) });
    // Group 1 = XML, group 2 = pipe-delimited, group 3 = AI SDK protocol
    const inner = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (inner) out.push({ thinking: true, text: inner });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    const cleaned = stripThinkingMarkers(text.slice(last));
    if (cleaned.trim()) out.push({ thinking: false, text: cleaned });
  }
  return out;
}

/** Strip leaked model thinking/channel tokens and raw tool call syntax. */
/** Remove a partial trailing token like `<|cha` or `<foo` at the very end of
 *  a still-streaming text. Linear scan (no regex) — the previous `$`-anchored
 *  global regexes were O(braces·len) on content with many `<`/`|` chars.
 *  Requires at least one alphanumeric so we don't eat legitimate symbols
 *  like `<-` or `|->`. */
function stripTrailingPartialTag(s: string): string {
  const n = s.length;
  if (n === 0) return s;
  let j = n;
  while (j > 0) {
    const c = s.charCodeAt(j - 1);
    const isRunChar =
      (c >= 48 && c <= 57) || // 0-9
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      c === 95 || // _
      c === 45; // -
    if (!isRunChar) break;
    j--;
  }
  if (j === n || j === 0) return s;
  // First char after the tag marker must be alphanumeric or underscore
  // (not `-`/`_`-only), matching the original `[a-z_0-9]` requirement.
  const first = s.charCodeAt(j);
  const isFirstAlnum =
    (first >= 48 && first <= 57) ||
    (first >= 65 && first <= 90) ||
    (first >= 97 && first <= 122) ||
    first === 95;
  if (!isFirstAlnum) return s;
  const prev = s[j - 1];
  if (prev === "|" && j >= 2 && s[j - 2] === "<") return s.slice(0, j - 2);
  if (prev === "|" || prev === "<") return s.slice(0, j - 1);
  return s;
}

export function stripLeakedTokens(text: string): string {
  let cleaned = text;

  // Every replace is guarded by a cheap indexOf on its trigger token, so the
  // regexes never scan content that can't match them. This is critical for
  // streaming: `stripLeakedTokens` runs on the WHOLE accumulated text on
  // every streamed token (both text and reasoning parts). The unguarded JSON
  // regex below is O(braces·len) — when a model "thinks" about code/JSON the
  // text is full of `{`, so each token triggered a quadratic scan and froze
  // the app until the reasoning finished.

  // Raw leaked JSON tool-call payloads containing <|"|> delimiters — runs
  // FIRST because the payload regex needs the delimiter to still be present
  // (the later <|"|> cleanup below would otherwise consume it).
  if (cleaned.includes('<|"|>')) {
    cleaned = cleaned.replace(
      /(?:^|,)?\s*\{[\s\S]*?(?:new_string|old_string|path|proposedContent|proposed_content)\s*:\s*<\|"\|>[\s\S]*?\}(?:\s*,?)?/gi,
      "",
    );
  }

  if (cleaned.includes("<|")) {
    cleaned = cleaned
      .replace(/<\|channel\|?>[\s\S]*?<\|?channel\|>/gi, "")
      .replace(/<\|(?:start|end)_of_thought\|>/gi, "")
      .replace(/<\|thinking\|>[\s\S]*?<\| \/thinking\|>/gi, "")
      .replace(/<\|thinking\|>[\s\S]*?<\|?\/thinking\|>/gi, "")
      .replace(/<\|im_(?:start|end)\|>[^\n]*/g, "")
      // Raw tool call syntax leaked by Gemma 4 and similar models.
      .replace(/<\|?tool_call_?[a-z_]*(?::|\|?>)?/gi, "")
      .replace(/<\|?\/tool_call_?[a-z_]*(?:\|?>)?/gi, "")
      .replace(/<\|"\|>/g, "");
  }
  // Strip XML-style <thinking>…</thinking> blocks (complete or dangling open
  // tag). Only strip a dangling <thinking> if NO closing </thinking> follows.
  if (cleaned.includes("<thinking")) {
    cleaned = cleaned
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
      .replace(/<thinking>(?![\s\S]*<\/thinking>)[\s\S]*$/gi, "");
  }
  // Stray reasoning markers: models emit a closing </thought> / </reasoning>
  // with NO opening tag (the opener was consumed upstream as a reasoning
  // part). Untreated it leaks into the transcript as visible text
  // (2026-12-20 report: a bare </thought> under the reply).
  if (cleaned.includes("</thought") || cleaned.includes("</reasoning") ||
      cleaned.includes("<thought>") || cleaned.includes("<reasoning>")) {
    cleaned = cleaned
      .replace(/<(thought|reasoning)>[\s\S]*?<\/\1>/gi, "")
      .replace(/<\/?(?:thought|reasoning)>/gi, "");
  }
  // NOTE: an earlier "Strip AI SDK thought protocol markers" branch here
  // ran `cleaned.replace(/\n{2}[\s\S]*?\n{2}/gi, "")` on ANY text containing
  // "</" — deleting whole paragraphs between blank lines whenever a reply
  // held a closing HTML/XML tag (e.g. </div> in a code sample). It silently
  // ate content and could swallow a ``` fence line, unbalancing fences so
  // the rest of the message rendered as raw unstyled text. Removed — no
  // legitimate thought marker exists that this implements.
  if (
    cleaned.includes("call:") ||
    cleaned.includes("<tool_call") ||
    cleaned.includes("</tool_call")
  ) {
    cleaned = cleaned
      .replace(/call:[a-z_]+\{[^}]*\}(?:<[^>]*>)?/gi, "")
      .replace(/<tool_call>?/gi, "")
      .replace(/<\/tool_call>?/gi, "");
  }
  // Strip any trailing partial or incomplete tags/tokens at the very end of
  // the text stream (linear scan).
  cleaned = stripTrailingPartialTag(cleaned);

  // Convert LaTeX math arrow symbols to standard Unicode arrows
  cleaned = cleaned
    .replace(/\$?\\(rightarrow|to)\$?/gi, "→")
    .replace(/\$?\\(leftarrow|gets)\$?/gi, "←")
    .replace(/\$?\\(Rightarrow)\$?/gi, "⇒")
    .replace(/\$?\\(Leftarrow)\$?/gi, "⇐")
    .replace(/\$?\\(leftrightarrow)\$?/gi, "↔")
    .replace(/\$?\\(Leftrightarrow)\$?/gi, "⇔");

  // Wrap ASCII / box-drawing diagrams in code fences so markdown
  // renderers preserve the line breaks.
  cleaned = wrapAsciiArt(cleaned);

  return cleaned.trim();
}

/**
 * Markdown whose only content is horizontal-rule lines (`---`, `***`, `___`)
 * and whitespace. Some models emit a bare `---` separator as their whole
 * "text" part; Streamdown renders that as an empty `<hr />` bubble. Treat it
 * as nothing so the chat never shows an empty message block.
 */
export function isBlankMarkdown(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const hr = /^\s*(?:[-*_]\s*){3,}\s*$/;
  return lines.every((line) => line.trim() === "" || hr.test(line));
}
