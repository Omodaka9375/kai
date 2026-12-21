/**
 * DSML (DeepSeek Markup Language) stream middleware.
 *
 * DeepSeek V4 models emit tool calls using a DSML XML format where the
 * namespace prefix varies across providers / prompt templates:
 *
 *   __ variant:      <__tool_calls><__invoke name="edit">...
 *   |DSML| variant:  <|DSML|tool_calls><|DSML|invoke name="edit">...
 *   &#95;&#95;:     <&#95;&#95;tool_calls>... (HTML entities)
 *
 * When routed through providers that don't convert DSML into structured
 * OpenAI-format tool_calls (notably OpenRouter), the stream ends with
 * finishReason: stop and zero tool calls — the agent silently stops
 * mid-thinking.
 *
 * STRATEGY: Instead of trying to enumerate every possible namespace
 * character/encoding, we use **structural** tag matching. Any opening
 * tag `<PREFIXinvoke name="...">` with its matching `</PREFIXinvoke>`
 * closing tag is parsed — regardless of what PREFIX is. Same for
 * `tool_calls` wrappers and `parameter` tags. This catches `__`,
 * `|DSML|`, `&#95;&#95;`, and any future variant without a code change.
 */

import { generateId, type LanguageModelMiddleware } from "ai";

// ── Stream stall watchdog ──────────────────────────────────────────────
// A provider stream that wedges without closing (engine died mid-stream,
// proxy hung, connection half-open) leaves the agent "streaming" forever:
// all visible text is complete but the stream never ends, so the run never
// finishes and Stop is the only exit. Neither native fetch nor the Rust
// proxy applies an idle timeout, so enforce one here — this pump wraps every
// provider request for every provider. Tool execution happens BETWEEN
// provider requests (after this stream closes), so slow tools are unaffected.
//
// First chunk gets a longer budget: reasoning models with buffered thinking
// can legitimately emit nothing for minutes before the first token.
//
// LOCAL endpoints get much larger budgets: engines like LM Studio / llama.cpp
// prefill the ENTIRE prompt before the first token — at high context on
// consumer hardware that alone can take many minutes — and mid-stream the
// engine can be alive but silent for a very long time in three normal ways:
//   1. the server buffers a large TOOL CALL and sends it in one chunk at the
//      end instead of streaming deltas (Ollama and several others do this),
//      so writing a 3000-token edit is minutes of total silence;
//   2. long reasoning blocks that the server does not stream;
//   3. the machine is busy (builds, tests, another compile) and the model
//      crawls to near-zero tokens per second.
// Killing a WORKING engine costs the whole generation — recovery drops the
// partial output and re-prefills the full context, which often stalls again.
// A false negative (a genuinely dead engine lingers longer) only costs time
// the user can cut short with Stop. So local budgets err generous.
const STALL_FIRST_CHUNK_MS = 300_000; // 5 min before any data (cloud)
const STALL_INTER_CHUNK_MS = 120_000; // 2 min between chunks once flowing (cloud)
const STALL_FIRST_CHUNK_LOCAL_MS = 900_000; // 15 min — local prefill headroom
const STALL_INTER_CHUNK_LOCAL_MS = 600_000; // 10 min — buffered tool calls / loaded machine

const STALL_SIGNATURE = "Model stream stalled";

type StallBudgets = { first: number; inter: number; local: boolean };

function stallBudgetsFor(provider: string): StallBudgets {
  // `model.provider` from the SDK is DOTTED — createOpenAICompatible builds
  // it as `${name}.${modelType}`: "openai-compatible.chat", "lmstudio.chat",
  // "deepseek.chat", … The previous strict `===` NEVER matched those, so
  // every local stream silently ran on cloud budgets (2-min inter-chunk kill
  // against an engine that can legitimately pause 3+ min mid-decode, and a
  // 5-min first-token kill against multi-minute local prefill). Compare the
  // first dot-segment instead.
  const head = (provider.split(".")[0] ?? "").trim();
  const local = head === "openai-compatible";
  return local
    ? {
        first: STALL_FIRST_CHUNK_LOCAL_MS,
        inter: STALL_INTER_CHUNK_LOCAL_MS,
        local,
      }
    : { first: STALL_FIRST_CHUNK_MS, inter: STALL_INTER_CHUNK_MS, local };
}

/** Exported for tests: the budget table for a raw model.provider string. */
export function stallBudgetsForProvider(provider: string): StallBudgets {
  return stallBudgetsFor(provider);
}

/** Human-readable stall error. Reports the budget that actually fired so
 *  the text never claims "2 min" when a longer budget was in effect, and is
 *  endpoint-aware: a LOCAL engine going silent is usually still alive (big
 *  buffered tool call, loaded machine), so "provider down / rate-limiting /
 *  status page" wording is wrong and misleading for it. */
function stallMessage(timeoutMs: number, local: boolean): string {
  const minutes = Math.round(timeoutMs / 60_000);
  if (local) {
    return (
      STALL_SIGNATURE +
      ` — no data for ${minutes} min. ` +
      "A local engine is often still alive while silent: it may be writing a large tool call or a long reasoning block that the server buffers instead of streaming, or crawling because the machine is busy (builds, tests, other jobs). " +
      "Check the engine's own window or logs: if it is still generating, just wait or stop the run; if it is idle, the connection died and a retry will re-open it."
    );
  }
  return (
    STALL_SIGNATURE +
    " — no data for " +
    `${minutes} min. ` +
    "The engine or connection likely died without closing the stream. " +
    "Automatic recovery (compact and/or fresh-connection retry) was attempted " +
    "and did not help — the provider is likely down or rate-limiting. " +
    "Retry re-opens the connection; check the provider status page if it persists."
  );
}

/** Test/export surface for stallMessage — the budget that fired is the
 *  only variable, so a budget-keyed wrapper keeps the test direct. */
export function stallMessageForBudgetMs(
  timeoutMs: number,
  local = false,
): string {
  return stallMessage(timeoutMs, local);
}

/** True when an error (possibly wrapped/re-displayed) is a watchdog stall. */
export function isStallError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String((err as { message?: unknown })?.message ?? "");
  return msg.includes(STALL_SIGNATURE);
}

/** TRANSIENT TRANSPORT DROPS (2026-11-26 group-chat report: "Something went
 *  wrong. error decoding response body"). The Rust proxy streams provider
 *  bytes over reqwest; a mid-stream hiccup (engine reset the connection,
 *  proxy closed early, chunked decode failed) surfaces as reqwest's
 *  "error decoding response body" / "error reading a body from connection"
 *  / hyper's "connection reset" / "connection closed before message
 *  completed". These are the same failure class as a stall - the request
 *  itself is healthy and a fresh connection over the same history usually
 *  succeeds - so chatRuntime routes them into the SAME bounded
 *  compact-or-retry recovery instead of the manual error card. */
const TRANSPORT_DROP_MARKERS = [
  "error decoding response body",
  "error reading a body from connection",
  "connection reset",
  "connection closed before message completed",
];

export function isTransientTransportError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String((err as { message?: unknown })?.message ?? "");
  const lower = msg.toLowerCase();
  return TRANSPORT_DROP_MARKERS.some((m) => lower.includes(m));
}

/** True when an error is a CONTEXT-OVERFLOW rejection: the provider refused
 *  the request because the prompt exceeds the model's window. These deserve
 *  the same automatic compact-and-retry recovery stalls get - without it a
 *  hard-overflowed run surfaces a manual error card while the SAME session
 *  on a fresh start would have been auto-compacted at send time and sailed
 *  through (the 2026-10-31 "restart resumes at 4% but live hits the limit"
 *  report).
 *
 *  Matched shapes (across providers, message text AND structured fields):
 *  - HTTP 400 with a length-related message body (OpenAI/Anthropic/Google
 *    all reject oversized prompts with 400, wording varies per vendor)
 *  - explicit "context length / prompt is too long / maximum context"
 *    phrases in the message
 *  - Anthropic's "prompt is too long" / "request too large" wording
 *  - 413 Request Entity Too Large (some gateways)
 *  Deliberately NOT matched: "maximum output tokens exceeded" style
 *  OUTPUT-length errors - compacting cannot fix those (the OUTPUT is the
 *  problem), and a retry would just fail again. */
const OVERFLOW_MARKERS = [
  "context length",
  "context window",
  "context size",
  "maximum context",
  "max_tokens exceeds",
  "prompt is too long",
  "prompt too long",
  "too many tokens",
  "request too large",
  "input too long",
  "input length exceeded",
  "exceeds the maximum",
  "exceeds your model",
  "requested tokens exceed",
  "total tokens exceed",
] as const;

export function isContextOverflowError(err: unknown): boolean {
  if (!err) return false;
  const e = err as {
    message?: unknown;
    statusCode?: unknown;
    responseBody?: unknown;
  };
  const msg = typeof e.message === "string" ? e.message : "";
  const lowered = msg.toLowerCase();
  // Structural: 400/413 with a token/length marker anywhere in the body.
  const status =
    typeof e.statusCode === "number"
      ? e.statusCode
      : /"\s*status(code)?\s*"\s*:\s*(400|413)/.test(msg)
        ? 400
        : undefined;
  if (status === 400 || status === 413) {
    const body =
      typeof e.responseBody === "string"
        ? e.responseBody.toLowerCase()
        : lowered;
    if (OVERFLOW_MARKERS.some((m) => body.includes(m))) return true;
  }
  // Text-only matches (some providers wrap the reason in a generic message).
  if (OVERFLOW_MARKERS.some((m) => lowered.includes(m))) return true;
  return false;
}

async function readWithStallWatchdog(
  reader: ReadableStreamDefaultReader<Part>,
  sawAnyChunk: boolean,
  budgets: StallBudgets,
): Promise<ReadableStreamReadResult<Part>> {
  const timeoutMs = sawAnyChunk ? budgets.inter : budgets.first;
  let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(stallMessage(timeoutMs, budgets.local))),
        timeoutMs,
      );
    });
  try {
    // Promise.race keeps a then-handler on `reader.read()`, so a late
    // rejection after the race settles is handled (no unhandledrejection).
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ── Types ──────────────────────────────────────────────────────────────────

type Part = any;

type DsmlToolCall = {
  toolName: string;
  arguments: Record<string, unknown>;
};

// ── Structural DSML parser ─────────────────────────────────────────────────
//
// We don't try to enumerate namespaces. Instead we look for the STRUCTURE:
//
//   <PREFIX tool_calls>          → tool-calls block marker
//   </PREFIX tool_calls>         → tool-calls block closer
//   <PREFIX invoke name="X">     → invoke tag
//   </PREFIX invoke>             → invoke closer
//   <PREFIX parameter name="K" string="B">V</PREFIX parameter>
//
// Where PREFIX is 1-20 non-whitespace, non-`>` characters.

// 2026-12-20 leak report (DeepSeek FIRST-PARTY ｜DSML｜ variant): the real
// DeepSeek V4 format is <｜DSML｜ calls> / <｜DSML｜ invoke name="..."> /
// <｜DSML｜ parameter ...> — full-width bar prefix, a SPACE between prefix
// and tag name, and `calls` (not `tool_calls`). The original strict
// regexes (<PREFIXtool_calls>, no space, `tool_calls` only) never matched
// that variant, so the raw DSML streamed into the transcript as visible
// text ("tool calls leak out") and no synthetic tool call was injected —
// the run wedged, stranding any pending approval card. Grammar now allows
// optional whitespace between prefix and tag name, `calls` OR
// `tool_calls` wrappers, regex-escaped prefixes in closers (| is special,
// ｜ is not), and an optional string= attribute.
const TAG_PREFIX = "[^\\s>]{1,24}";
// GLM/Z.ai (2026-12-21 leak): the bare-tag variant has NO namespace prefix
// at all and encodes each argument as a PAIR of tags instead of <parameter>:
//   <function=read_file><arg_key>path</arg_key><arg_value>...</arg_value>
//   <arg_key>limit</arg_key><arg_value>45</arg_value><end_Of_Function_Call>
// The bare-tag opening < alone also matches TAG_PREFIX as a 1-char prefix
// (the regex is permissive), which let the "missing <" report reach us as
// plain text — the shape above is what parseGlmBareTagCalls below handles.
// The opening "<" can be dropped by the provider/transcript (the 2026-12-21
// leak arrived as `read_file<arg_key>...` with no `<function=` at all), so the
// bare-tag opener tolerates a missing "<" when followed by <arg_key> or an
// end marker. Group 1 is the tool name.
const GLM_FUNCTION_RE = new RegExp(
  `<function\\s*=\\s*([^>\\s]+)>|^(\\w+)\\s*(?=<arg_key>|<end_Of_Function_Call>|<\\/function>)`,
  "gm",
);
const GLM_ARG_PAIR_RE = new RegExp(
  `<arg_key>\\s*([^<]+?)\\s*</arg_key>\\s*<arg_value>\\s*([\\s\\S]*?)\\s*</arg_value>`,
  "g",
);
const GLM_END_RE = /<\/function>|<end_Of_Function_Call>/i;
const TOOL_CALLS_OPEN_RE = new RegExp(`<(${TAG_PREFIX})\\s*(?:tool_)?calls\\s*>`, "g");
const INVOKE_OPEN_RE = new RegExp(`<(${TAG_PREFIX})\\s*invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>`, "gs");
const PARAM_RE = new RegExp(
  `<(${TAG_PREFIX})\\s*parameter\\s+name\\s*=\\s*"([^"]+)"(?:\\s+string\\s*=\\s*"(true|false)")?\\s*>([\\s\\S]*?)<\\/\\1\\s*parameter\\s*>`,
  "gs",
);

/**
 * Given a namespace prefix like "__" or "｜DSML｜", find its closing tag
 * (</PREFIX tag>, with optional whitespace inside) in text from startPos.
 * The prefix is regex-escaped - "|" and "." are regex metacharacters.
 */
function findClosingTag(
  text: string,
  prefix: string,
  tag: string,
  startPos: number,
): { start: number; end: number } | null {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`</${esc(prefix)}\\s*${esc(tag)}\\s*>`);
  const m = re.exec(text.slice(startPos));
  return m ? { start: startPos + m.index, end: startPos + m.index + m[0].length } : null;
}

/** Extract tool calls from raw model text containing DSML fragments. */
export function parseDsmlToolCalls(text: string): DsmlToolCall[] {
  const calls: DsmlToolCall[] = [];

  // Step 1: Find all <PREFIXtool_calls> blocks.
  TOOL_CALLS_OPEN_RE.lastIndex = 0;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = TOOL_CALLS_OPEN_RE.exec(text)) !== null) {
    const prefix = blockMatch[1];
    const blockStart = blockMatch.index + blockMatch[0].length;
    const closer = findClosingTag(text, prefix, "calls", blockStart);
    // Older emitters close with </PREFIX tool_calls>; try both tag names.
    const blockCloser =
      closer ?? findClosingTag(text, prefix, "tool_calls", blockStart);
    if (!blockCloser) continue;

    const block = text.slice(blockStart, blockCloser.start);
    parseInvokesInBlock(block, prefix, calls);

    // Advance past this block.
    TOOL_CALLS_OPEN_RE.lastIndex = blockCloser.end;
  }

  // Step 2: If no tool_calls wrapper found, look for bare invoke tags.
  if (calls.length === 0) {
    INVOKE_OPEN_RE.lastIndex = 0;
    let invokeMatch: RegExpExecArray | null;
    while ((invokeMatch = INVOKE_OPEN_RE.exec(text)) !== null) {
      const prefix = invokeMatch[1];
      const toolName = invokeMatch[2];
      const bodyStart = invokeMatch.index + invokeMatch[0].length;
      const bodyEnd = findClosingTag(text, prefix, "invoke", bodyStart);
      if (!bodyEnd) continue;

      const paramsBody = text.slice(bodyStart, bodyEnd.start);
      const args = parseParams(paramsBody, prefix);
      calls.push({ toolName, arguments: args });
    }
  }

  // Step 3: GLM bare-tag variant (<function=name>...<arg_key>/<arg_value>).
  if (calls.length === 0) {
    calls.push(...parseGlmBareTagCalls(text));
  }

  return calls;
}

/** Parse GLM bare-tag tool calls (Z.ai / OpenRouter GLM):
 *    <function=read_file><arg_key>path</arg_key><arg_value>D:/x</arg_value>
 *    <arg_key>limit</arg_key><arg_value>45</arg_value><end_Of_Function_Call>
 * Values decode as JSON when possible (45 -> number, true -> boolean),
 * otherwise stay strings; an unterminated call still parses up to the end
 * of the text (the stream may have truncated it). */
function parseGlmBareTagCalls(text: string): DsmlToolCall[] {
  const out: DsmlToolCall[] = [];
  GLM_FUNCTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GLM_FUNCTION_RE.exec(text)) !== null) {
    const toolName = (m[1] ?? m[2] ?? "").trim();
    if (!toolName) continue;
    const bodyStart = m.index + m[0].length;
    const rest = text.slice(bodyStart);
    const endMatch = GLM_END_RE.exec(rest);
    const body = endMatch ? rest.slice(0, endMatch.index) : rest;
    const args: Record<string, unknown> = {};
    GLM_ARG_PAIR_RE.lastIndex = 0;
    let pair: RegExpExecArray | null;
    while ((pair = GLM_ARG_PAIR_RE.exec(body)) !== null) {
      const key = pair[1].trim();
      const raw = pair[2].trim();
      if (!key) continue;
      // GLM has no string="true" attribute like DSML, so disambiguate by
      // key shape: bare integers decode only for numeric-shaped keys
      // (limit/offset/max_*/font_size/...) — an etag like if_none_match
      // must stay a string or it silently becomes a number.
      try {
        const parsed = JSON.parse(raw);
        args[key] =
          typeof parsed === "number" &&
          !/^(limit|offset|max_|min_|top_|count|size|width|height|depth|level|page|num_|font_size|scrollback|zoom|timeout|duration|.*_size)$/i.test(key)
            ? raw
            : parsed;
      } catch {
        args[key] = raw;
      }
    }
    out.push({ toolName, arguments: args });
    if (endMatch) GLM_FUNCTION_RE.lastIndex = bodyStart + endMatch.index + endMatch[0].length;
  }
  return out;
}

function parseInvokesInBlock(
  block: string,
  prefix: string,
  out: DsmlToolCall[],
): void {
  INVOKE_OPEN_RE.lastIndex = 0;
  let invokeMatch: RegExpExecArray | null;

  while ((invokeMatch = INVOKE_OPEN_RE.exec(block)) !== null) {
    const invokePrefix = invokeMatch[1];
    if (invokePrefix !== prefix) continue;

    const toolName = invokeMatch[2];
    const bodyStart = invokeMatch.index + invokeMatch[0].length;
    const bodyEnd = findClosingTag(block, prefix, "invoke", bodyStart);
    if (!bodyEnd) continue;

    const paramsBody = block.slice(bodyStart, bodyEnd.start);
    const args = parseParams(paramsBody, prefix);
    out.push({ toolName, arguments: args });
  }
}

function parseParams(paramsBody: string, prefix: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};

  PARAM_RE.lastIndex = 0;
  let paramMatch: RegExpExecArray | null;

  while ((paramMatch = PARAM_RE.exec(paramsBody)) !== null) {
    const pfx = paramMatch[1];
    if (pfx !== prefix) continue;

    const key = paramMatch[2];
    const isString = paramMatch[3] === "true";
    const rawValue = paramMatch[4];

    if (isString) {
      args[key] = rawValue;
    } else {
      try {
        args[key] = JSON.parse(rawValue);
      } catch {
        args[key] = rawValue;
      }
    }
  }

  return args;
}

/** Quick check: does text contain DSML tool-call markup? */
export function hasDsml(text: string): boolean {
  TOOL_CALLS_OPEN_RE.lastIndex = 0;
  if (TOOL_CALLS_OPEN_RE.test(text)) return true;
  if (new RegExp(`</${TAG_PREFIX}\\s*invoke\\s*>`).test(text)) return true;
  if (new RegExp(`<${TAG_PREFIX}\\s*invoke\\s+name\\s*=\\s*"`).test(text)) return true;
  // GLM bare-tag variant: <function=name> ... <arg_key>...</arg_key>
  return GLM_FUNCTION_RE.test(text) || /<arg_key>/.test(text);
}

// ── Stream-level tool-call injection ───────────────────────────────────────

function emitToolCallEvents(
  controller: ReadableStreamDefaultController<Part>,
  toolCallId: string,
  toolName: string,
  inputJson: string,
) {
  controller.enqueue({
    type: "tool-input-start",
    id: toolCallId,
    toolName,
    dynamic: false,
    providerExecuted: false,
  });
  controller.enqueue({
    type: "tool-input-delta",
    id: toolCallId,
    delta: inputJson,
  });
  controller.enqueue({
    type: "tool-input-end",
    id: toolCallId,
  });
}

function tryInjectDsml(
  controller: ReadableStreamDefaultController<Part>,
  reasonBuf: string[],
  textBuf: string[],
  provider: string,
): boolean {
  const fullText = [...reasonBuf, ...textBuf].join("");

  // Decode HTML-escaped DSML (e.g. &lt;__invoke...&gt;)
  const decoded = fullText
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

  if (!hasDsml(decoded)) return false;

  const toolCalls = parseDsmlToolCalls(decoded);
  if (toolCalls.length === 0) return false;

  console.debug(
    "[kai] dsmlMiddleware: injecting %d synthetic tool call(s) for provider=%s",
    toolCalls.length,
    provider,
  );

  for (const tc of toolCalls) {
    emitToolCallEvents(
      controller,
      generateId(),
      tc.toolName,
      JSON.stringify(tc.arguments),
    );
  }

  return true;
}

// ── Middleware ─────────────────────────────────────────────────────────────

export function createDsmlMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",

    wrapStream: (async ({ doStream, model }: any) => {
      const provider: string = (model as { provider?: string }).provider ?? "";

      const result: { stream: ReadableStream<Part>; [k: string]: unknown } =
        await doStream();
      const original = result.stream;

      let sawToolCall = false;
      const reasonBuf: string[] = [];
      const textBuf: string[] = [];
      let finishPart: Part | null = null;

      const transformed = new ReadableStream<Part>({
        async start(controller) {
          const reader = original.getReader();
          const budgets = stallBudgetsFor(provider);
          let sawAnyChunk = false;
          try {
            while (true) {
              const { done, value } = await readWithStallWatchdog(
                reader,
                sawAnyChunk,
                budgets,
              );
              if (done) {
                if (!sawToolCall) {
                  tryInjectDsml(controller, reasonBuf, textBuf, provider);
                }
                if (finishPart) controller.enqueue(finishPart);
                controller.close();
                return;
              }
              sawAnyChunk = true;

              if (value?.type === "tool-call" || value?.type === "tool-input-start") {
                sawToolCall = true;
                controller.enqueue(value);
                continue;
              }

              if (value?.type === "reasoning-delta") {
                reasonBuf.push(String(value.delta ?? ""));
                controller.enqueue(value);
                continue;
              }
              if (value?.type === "text-delta") {
                textBuf.push(String(value.delta ?? ""));
                controller.enqueue(value);
                continue;
              }
              if (
                (value?.type === "text" || value?.type === "reasoning") &&
                typeof (value as { text?: unknown }).text === "string"
              ) {
                textBuf.push(String((value as { text: string }).text));
                controller.enqueue(value);
                continue;
              }

              if (value?.type === "finish" || value?.type === "error") {
                finishPart = value;
                if (!sawToolCall) {
                  tryInjectDsml(controller, reasonBuf, textBuf, provider);
                }
                controller.enqueue(value);
                controller.close();
                return;
              }

              controller.enqueue(value);
            }
          } catch (err) {
              // Release the underlying HTTP stream so the socket doesn't
              // linger (a wedged provider will never close it itself).
              void reader.cancel().catch(() => undefined);
              controller.error(err);
            }
        },
      });

      return { ...result, stream: transformed };
    }) as LanguageModelMiddleware["wrapStream"],
  };
}