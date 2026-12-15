/**
 * Input-rewrite backend for the `#rewrite` slash command (2026-12-15).
 *
 * Runs a HEADLESS one-shot `generateText` with the user's selected cloud
 * model — no chat message, no transcript turn, no tools. The result goes
 * straight into the input field via the `composer-set-text` event (the
 * same path the composer_set_text agent tool uses), unsubmitted.
 *
 * This module deliberately has NO dependency on the chat session: the
 * rewrite is not a conversation action, it is a text-editing utility.
 */

import { generateText } from "ai";
import { DEFAULT_MODEL_ID, type ModelId } from "../config";
import { buildConfiguredLanguageModel } from "./agent";
import { getAllKeys } from "./keyring";

const REWRITE_SYSTEM = `You rewrite text for the user's message input field in KAI, a desktop AI terminal. Apply the given instruction to the given text EXACTLY. Keep the user's language. Output ONLY the rewritten text — no preamble, no quotes, no markdown fences, no explanation.`;

export type RewriteResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

export async function runInputRewrite(
  instruction: string,
  text: string,
  opts?: { modelId?: ModelId },
): Promise<RewriteResult> {
  if (!instruction.trim()) return { ok: false, error: "empty instruction" };
  if (!text.trim()) return { ok: false, error: "empty text" };

  const { useChatStore } = await import("../store/chatStore");
  const { usePreferencesStore } = await import("@/modules/settings/preferences");
  const modelId =
    opts?.modelId ?? useChatStore.getState().selectedModelId ?? DEFAULT_MODEL_ID;
  const keys = await getAllKeys();
  const prefs = usePreferencesStore.getState();
  const baseURL = prefs.openaiCompatibleBaseURL || undefined;
  const compatModelId = prefs.openaiCompatibleModelId || undefined;

  let model;
  try {
    model = await buildConfiguredLanguageModel(
      modelId,
      keys,
      baseURL,
      compatModelId,
    );
  } catch (e) {
    return { ok: false, error: `no model available: ${String(e)}` };
  }

  try {
    const result = await generateText({
      model,
      system: REWRITE_SYSTEM,
      prompt: `Instruction: ${instruction}\n\nText:\n${text}`,
      temperature: 0.2,
      maxOutputTokens: 2048,
    });
    const out = (result.text ?? "").trim();
    if (!out) return { ok: false, error: "model returned empty rewrite" };
    return { ok: true, text: out };
  } catch (e) {
    return { ok: false, error: `rewrite failed: ${String(e)}` };
  }
}

/** Parse a #rewrite invocation into (instruction, text). Handles three
 *  shapes: "instr | text", "instr: text" (first colon after two words max),
 *  and bare text = verbatim replacement of whatever is in the field. */
export function parseRewriteInvocation(
  tail: string,
): { instruction: string; text: string } | { verbatim: string } {
  const t = tail.trim();
  if (!t) return { verbatim: "" };
  const pipe = t.indexOf("|");
  if (pipe > 0) {
    const instruction = t.slice(0, pipe).trim();
    const text = t.slice(pipe + 1).trim();
    if (instruction && text) return { instruction, text };
  }
  // "make this formal: <text>" — colon form. Only when the colon is
  // followed by whitespace AND the left side is a short instruction —
  // otherwise a time ("10:30") or ratio inside bare replacement text
  // would be misparsed as an instruction split. 8 words is a heuristic
  // cut between "an instruction" and "prose containing a colon".
  const colon = t.indexOf(":");
  if (
    colon > 0 &&
    colon <= 60 &&
    /\s/.test(t[colon + 1] ?? "")
  ) {
    const instruction = t.slice(0, colon).trim();
    const text = t.slice(colon + 1).trim();
    if (instruction && text && instruction.split(/\s+/).length <= 8) {
      return { instruction, text };
    }
  }
  // Bare tail: it IS the replacement text (verbatim rewrite).
  return { verbatim: t };
}
