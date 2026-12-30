import type { InferUIMessageChunk, UIMessage } from "ai";
import {
  ACP_CLI_PROVIDERS,
  isAcpCliProvider,
  isCliProvider,
  type ProviderId,
} from "@/modules/ai/config/providers";
import { acpSessionIdFor } from "./cli/cliSessionStore";
import { appendUsageRows, buildUsageRow } from "./usageLedger";
import {
  CliSessionDriver,
  type CliProviderKind,
  type CliSessionDriverOptions,
  type CliToolActivity,
} from "./cli/cliSessionDriver";
import { newCliApprovalId, registerCliApproval } from "./cli/cliApprovals";
import {
  cliImageFromPart,
  type CliImageInput,
  type CliMessagePartLike,
} from "./cli/cliInput";
import {
  clearCliConversationIds,
  getCliConversationIds,
  hydrateCliSessionStore,
  rememberCliConversationId,
} from "./cli/cliSessionStore";

/**
 * CLI turn stream (Phase A5, docs/subscription-oauth.md section 8.5).
 *
 * When the selected model belongs to a subscription-CLI provider
 * (claude-cli / codex-cli), the turn does NOT run through streamText: KAI
 * spawns the official CLI with the user's subscription login and bridges
 * its protocol into the same UI-message chunk shape the AI SDK transport
 * expects (start -> text deltas -> approval cards -> finish). The CLI's own
 * tools execute the work.
 *
 * Completed CLI tool calls are emitted as NATIVE chunks (tool-input-available
 * + tool-output-available pairs, toolCallId `cli-done-...`) so the transcript
 * shows a done activity row per tool the CLI executed.
 *
 * Approval cards are emitted as NATIVE chunks (tool-input-available +
 * tool-approval-request): the SDK builds a normal `tool-<name>` part in
 * state approval-requested, AiToolApproval renders it, and clicks land in
 * chatStore.respondToApproval whose CLI branch answers the CLI protocol.
 * The SDK records the response (card flips to approval-responded) and MAY
 * fire a continuation request; the transport's in-flight guard turns that
 * into a no-op while the CLI turn is still running.
 *
 * Driver ownership: ONE driver per KAI session, kept in `cliDrivers` so the
 * conversation keeps its CLI-side history (the CLI remembers the thread).
 * `stopCliTurn` (Stop button / session teardown) interrupts and kills.
 */

type CliChunk = InferUIMessageChunk<UIMessage>;

const cliDrivers = new Map<string, CliSessionDriver>();

/** The CLI's model alias for a KAI model entry (claude-opus-cli -> opus). */
export function cliModelAlias(modelId: string): string | null {
  if (modelId.startsWith("claude-") && modelId.endsWith("-cli")) {
    const tier = modelId.slice("claude-".length, -"-cli".length);
    if (tier === "opus" || tier === "sonnet" || tier === "haiku") return tier;
    return null;
  }
  if (modelId.startsWith("codex-cli-")) {
    return `gpt-6.3-${modelId.slice("codex-cli-".length)}`;
  }
  // antigravity-cli-helium-high -> "helium-high" (configId + thought_level).
  if (modelId.startsWith("antigravity-cli-")) {
    return modelId.slice("antigravity-cli-".length);
  }
  // ACP subscription CLIs (T3 parity 2026-12-28): the KAI model id is the
  // provider prefix + the CLI alias (opencode-cli-auto -> "auto"). Without
  // this the run exits BEFORE the driver spawns (runCliTurnStream returns
  // null on a null alias) and transport falls through to buildLanguageModel,
  // which throws for every CLI provider - the five new CLIs never ran.
  for (const provider of ACP_CLI_PROVIDERS) {
    const prefix = `${provider}-`;
    if (modelId.startsWith(prefix)) return modelId.slice(prefix.length) || null;
  }
  return null;
}

/** True when `provider` is a subscription-CLI provider (turn = CLI run). */
export function isCliProviderTurn(provider: ProviderId): boolean {
  return isCliProvider(provider);
}

/** Extract the newest user turn from the UI messages: prose + image
 *  attachments (v1 limit #2: images ride as CLI-native blocks). A message
 *  with only images (no text) still counts as a turn. */
export function newestUserTurn(messages: UIMessage[]): { text: string; images: CliImageInput[] } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    let text = "";
    const images: CliImageInput[] = [];
    for (const p of m.parts ?? []) {
      if (p.type === "text" && typeof p.text === "string") text += p.text;
      else {
        const img = cliImageFromPart(p as CliMessagePartLike);
        if (img) images.push(img);
      }
    }
    if (text.trim() || images.length > 0) return { text, images };
  }
  return null;
}

/** True while this session's CLI driver has a turn in flight. */
export function cliTurnInFlight(sessionId: string): boolean {
  return cliDrivers.get(sessionId)?.isRunning ?? false;
}

/** Minimal no-op stream for SDK continuation requests while the CLI turn
 *  is still running: the SDK fires one after a card is responded, but the
 *  CLI continues on its own once the permission response is sent - starting
 *  a new turn would re-send the same prompt to the CLI. */
export function cliNoopStream(): ReadableStream<CliChunk> {
  const chunks: CliChunk[] = [
    { type: "start", messageId: `cli-noop-${Date.now().toString(36)}` },
    { type: "start-step" },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" },
  ];
  let i = 0;
  return new ReadableStream<CliChunk>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

/** A plain assistant-text stream used when a CLI turn is blocked before any
 *  process spawns (e.g. untrusted project, v1 limit #3). Same shape as the
 *  noop stream + one text block so the user sees WHY nothing ran. */
export function cliMessageStream(message: string): ReadableStream<CliChunk> {
  const id = `cli-msg-${Date.now().toString(36)}`;
  const chunks: CliChunk[] = [
    { type: "start", messageId: id },
    { type: "start-step" },
    { type: "text-start", id },
    { type: "text-delta", id, delta: message },
    { type: "text-end", id },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" },
  ];
  let i = 0;
  return new ReadableStream<CliChunk>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

/** User-facing refusal text for an untrusted project (v1 limit #3). */
export const CLI_UNTRUSTED_PROJECT_MESSAGE =
  "Subscription CLI turns need a trusted project: the Claude/Codex CLI loads the " +
  "project's own hooks and config (`.mcp.json`, `.codex/`) even before any approval " +
  "card can fire, so an untrusted repository must not be handed to it. " +
  "Trust this project first (Trust button on the banner), or use an API model for this chat.";

/** Character budget for the handoff preamble (T3's default: 16000 tokens). */
export const CLI_HANDOFF_CHAR_CAP = 48_000;

/**
 * CONTEXT HANDOFF for a provider switch into a subscription CLI (T3 parity,
 * 2026-12-28).
 *
 * A CLI driver keeps its OWN conversation thread. When a KAI session that was
 * running an API model switches to a CLI provider, the CLI thread starts
 * EMPTY - the model would see only the newest user turn and lose the whole
 * conversation. T3 transfers a budgeted selection of history in that case
 * ("portable handoffs").
 *
 * This builds that preamble from the UI messages: the original request, the
 * most recent turns (user + assistant prose), newest first, up to the cap.
 * Tool calls / reasoning are skipped (raw tool state means nothing to the CLI
 * unless it made them). Returns null when there is nothing to carry.
 */
export function buildCliHandoffContext(
  messages: UIMessage[],
  cap = CLI_HANDOFF_CHAR_CAP,
): string | null {
  const turns: Array<{ role: string; text: string }> = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = (m.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) turns.push({ role: m.role, text });
  }
  // The newest user turn IS the prompt the CLI receives; drop it from the
  // history block unless it's the only turn.
  if (turns.length === 0) return null;
  const cutoff = turns.length - 1;
  const history = cutoff > 0 ? turns.slice(0, cutoff) : turns;

  // Budgeted selection: keep the FIRST turn (the original request) and then
  // as many of the newest turns as fit in the cap.
  const budget = Math.max(2000, cap);
  const head = history[0]!;
  const picked: Array<{ role: string; text: string }> = [head];
  let used = head.text.length;
  const tail: Array<{ role: string; text: string }> = [];
  for (let i = history.length - 1; i >= 1; i--) {
    const t = history[i]!;
    if (used + t.text.length + 64 > budget) break;
    tail.unshift(t);
    used += t.text.length + 64;
  }
  for (const t of tail) picked.push(t);
  if (picked.length === 0) return null;
  const omitted = history.length - picked.length;

  const lines = picked.map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text}`);
  const omittedNote =
    omitted > 0
      ? `\n\n[${omitted} earlier message${omitted === 1 ? "" : "s"} omitted to fit the handoff budget. Ask the user to repeat anything critical.]`
      : "";
  return [
    "<prior-conversation>",
    "This conversation was continued from another model. Here is the relevant history from before the switch; continue from it.",
    "",
    ...lines,
    omittedNote,
    "</prior-conversation>",
    "",
  ].join("\n");
}

export interface CliTurnDeps {
  sessionId: string;
  cwd: string;
  /** Codex sandbox policy from KAI's sandbox settings. */
  sandbox: "readOnly" | "workspaceWrite";
  /** Ask/Allow gate - bound by the caller to effectiveSessionAutoApprove. */
  shouldAutoApprove: () => boolean;
  abortSignal?: AbortSignal;
}

/**
 * Run one CLI turn and stream it as UI-message chunks. The stream stays open
 * until the CLI reports its turn finished (or the abort signal fires), so
 * approval cards appended mid-stream keep the run "busy" in the UI exactly
 * like a BYOK tool wait.
 */
export async function runCliTurnStream(
  modelId: string,
  provider: ProviderId,
  messages: UIMessage[],
  deps: CliTurnDeps,
): Promise<ReadableStream<CliChunk> | null> {
  const alias = cliModelAlias(modelId);
  const turn = newestUserTurn(messages);
  if (!alias || !turn) return null;

  // Per-turn queue for chunks emitted outside the text flow (approval cards).
  const pending: CliChunk[] = [];
  let flush: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const emit: (chunk: CliChunk) => void = (chunk) => {
    pending.push(chunk);
    flush?.();
  };

  const stream = new ReadableStream<CliChunk>({
    async start(controller) {
      let open = true;
      const drain = () => {
        if (!open) return;
        while (pending.length > 0) controller.enqueue(pending.shift() as CliChunk);
      };
      flush = drain;

      const textId = `cli-txt-${Date.now().toString(36)}`;
      let textStarted = false;
      let finished = false;

      const ensureTextStart = () => {
        if (!textStarted) {
          textStarted = true;
          pending.unshift(
            { type: "text-start", id: textId } as CliChunk,
          );
        }
      };
      const settle = (finishReason: "stop" | "error") => {
        if (finished) return;
        finished = true;
        flush = null;
        if (onAbort) deps.abortSignal?.removeEventListener("abort", onAbort);
        if (textStarted) pending.push({ type: "text-end", id: textId } as CliChunk);
        pending.push({ type: "finish-step" } as CliChunk);
        pending.push({ type: "finish", finishReason } as CliChunk);
        drain();
        open = false;
        controller.close();
      };

      // Find or create the session's driver; bind this turn's sinks. A driver
      // whose process exited/stopped must NOT be reused: its send() would
      // throw, and the resume ids will rebuild the CLI thread on a fresh one.
      let driver = cliDrivers.get(deps.sessionId) ?? null;
      if (driver && !driver.isAlive) {
        cliDrivers.delete(deps.sessionId);
        driver = null;
      }
      const providerKind = (isCliProvider(provider) ? provider : "codex-cli") as CliProviderKind;
      // MID-THREAD MODEL SWITCH (T3 parity, 2026-12-28): the driver is pinned
      // to the provider + model it was spawned with. A switch to a DIFFERENT
      // provider must replace the process (one process = one provider); a
      // switch to another model on the same provider goes through setModel -
      // Codex applies it per turn (no respawn), Claude/Antigravity pin the
      // model at spawn so they respawn with the persisted conversation id
      // (--resume / session/load) to keep the CLI-side thread.
      if (driver && driver.providerKind !== providerKind) {
        cliDrivers.delete(deps.sessionId);
        await driver.stop().catch(() => undefined);
        driver = null;
      } else if (driver && alias && driver.currentModel !== alias) {
        if (!driver.setModel(alias)) {
          cliDrivers.delete(deps.sessionId);
          await driver.stop().catch(() => undefined);
          driver = null;
        }
      }
      // Resume-after-restart: hydrate the persisted conversation ids before
      // the first spawn so a respawned process continues the CLI-side thread.
      if (!driver) await hydrateCliSessionStore();
      // CONTEXT HANDOFF (T3 parity, 2026-12-28): a fresh CLI thread (no
      // persisted conversation id for this provider) means the KAI session
      // was on another model/provider before. The CLI would only see this
      // turn - carry a budgeted history block in the prompt so it continues
      // the conversation. A resumed thread already has the history: no block.
      const resume = driver ? undefined : getCliConversationIds(deps.sessionId);
      const hasCliThread =
        (providerKind === "claude-cli" && !!resume?.claudeSessionId) ||
        (providerKind === "codex-cli" && !!resume?.codexThreadId) ||
        // Any ACP CLI (antigravity + opencode/copilot/kiro/pi/muse): the
        // persisted id is per provider (2026-12-28 review fix).
        (isAcpCliProvider(providerKind) && !!acpSessionIdFor(resume, providerKind));
      // SWITCH-BACK HANDOFF (2026-12-30 review): a persisted id for THIS
      // provider does not mean its thread is current - another provider may
      // have run in between (the ids are never invalidated on switch). A
      // resumed thread that missed those turns would silently lose them, so
      // only treat the thread as live when no OTHER provider has an id.
      const otherProviderHasThread = !!resume
        ? (providerKind !== "claude-cli" && !!resume.claudeSessionId) ||
          (providerKind !== "codex-cli" && !!resume.codexThreadId) ||
          ACP_CLI_PROVIDERS.some(
            (p) => p !== providerKind && !!acpSessionIdFor(resume, p),
          )
        : false;
      const handoff =
        !driver && (!hasCliThread || otherProviderHasThread)
          ? buildCliHandoffContext(messages)
          : null;
      const driverOpts: CliSessionDriverOptions = {
        sessionId: deps.sessionId,
        provider: providerKind,
        cwd: deps.cwd,
        model: alias,
        sandbox: deps.sandbox,
        resume,
        onConversationId: (patch) => rememberCliConversationId(deps.sessionId, patch),
        shouldAutoApprove: deps.shouldAutoApprove,
        handleText: (delta) => {
          if (finished) return;
          ensureTextStart();
          emit({ type: "text-delta", id: textId, delta } as CliChunk);
        },
        handleTurnEnd: (info) => {
          // A6: ledger row for the CLI turn. Tokens are real (the plan usage
          // is what users want to see); costUsd lands null (unpriced model)
          // and isSubscriptionCliRow keeps it out of spentUsd/unpriced counts
          // — the CostTracker shows these rows as "included in plan".
          try {
            appendUsageRows([
              buildUsageRow({
                sessionId: deps.sessionId,
                modelId,
                provider,
                usage: {
                  inputTokens: info.usage?.inputTokens ?? 0,
                  outputTokens: info.usage?.outputTokens ?? 0,
                  cachedInputTokens: 0,
                  reasoningTokens: 0,
                },
                fold: null,
              }),
            ]);
          } catch {
            // Ledger append is fire-and-forget by contract; never kill the
            // turn over accounting.
          }
          settle("stop");
        },
        handleError: (message) => {
          ensureTextStart();
          emit({ type: "text-delta", id: textId, delta: `\n\n${message}` } as CliChunk);
          settle("error");
        },
        handleToolActivity: (activity: CliToolActivity) => {
          if (finished) return;
          // Completed CLI tool row: NATIVE tool-input + tool-output pair so
          // the transcript renders a done activity row (AiToolApproval only
          // shows pending; completed parts render via the tool display).
          const toolCallId = `cli-done-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          const input = {
            label: activity.label,
            detail: activity.detail,
            ...(activity.output ? { output: activity.output } : {}),
          };
          emit({ type: "tool-input-available", toolCallId, toolName: activity.toolName, input } as CliChunk);
          emit({ type: "tool-output-available", toolCallId, output: activity.output ?? { state: activity.isError ? "error" : "done" } } as CliChunk);
        },
        emitApproval: (info) => {
          if (finished) return;
          const approvalId = newCliApprovalId();
          // Card as a NATIVE tool part so AiToolApproval renders it and the
          // SDK's approval state machine tracks the response. The toolCallId
          // must be unique per request: parallel permission requests in one
          // tick would otherwise collide on the millisecond timestamp.
          const toolCallId = `cli-call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          emit({ type: "tool-input-available", toolCallId, toolName: info.toolName ?? "cli", input: { label: info.label, detail: info.detail } } as CliChunk);
          emit({ type: "tool-approval-request", approvalId, toolCallId } as CliChunk);
          registerCliApproval({
            sessionId: deps.sessionId,
            approvalId,
            label: info.label,
            detail: info.detail,
            toolName: info.toolName,
            respond: info.respond,
          });
        },
      };

      if (!driver) {
        driver = await CliSessionDriver.start(driverOpts);
        cliDrivers.set(deps.sessionId, driver);
      } else {
        driver.bindSinks({
          handleText: driverOpts.handleText,
          handleTurnEnd: driverOpts.handleTurnEnd,
          handleError: driverOpts.handleError,
          handleToolActivity: driverOpts.handleToolActivity,
        });
        driver.bindApprovalEmitter(driverOpts.emitApproval);
      }

      // STOP PATH (v1 limit #5): the run's abort signal fires on the Stop
      // button AND when the NEXT run's registerRunController aborts this
      // one - so this handler MUST be detached at settle, or a later turn
      // would kill the shared driver it no longer owns. stopCliTurn (not
      // driver.stop) evicts the driver from the map so the next turn
      // respawns it (resuming the persisted conversation id).
      onAbort = (): void => {
        void stopCliTurn(deps.sessionId).finally(() => settle("stop"));
      };
      deps.abortSignal?.addEventListener("abort", onAbort, { once: true });

      // Stop pressed while spawn/send was in flight: the abort event already
      // fired, so the listener above will never run - check the state.
      if (deps.abortSignal?.aborted) {
        void stopCliTurn(deps.sessionId).finally(() => settle("stop"));
        return;
      }

      try {
        // The handoff preamble rides AHEAD of the user's own prompt (T3 sends
        // it as part of the first prompt; the new prompt itself is never
        // shortened to make history fit).
        await driver.send(handoff ? `${handoff}${turn.text}` : turn.text, turn.images);
      } catch (err) {
        // A dead driver at send time is the signature of a bad persisted
        // resume id (claude rejects an unknown --resume session id and exits
        // immediately; codex fails thread/resume). Drop the stored id so the
        // NEXT turn starts a fresh CLI conversation instead of looping on the
        // same broken resume forever.
        if (driver && !driver.isAlive) clearCliConversationIds(deps.sessionId);
        ensureTextStart();
        emit({
          type: "text-delta",
          id: textId,
          delta: String(err instanceof Error ? err.message : err),
        } as CliChunk);
        settle("error");
      }
    },
    cancel() {
      flush = null;
      // Detach the abort listener (kill() reuses it) and stop the turn.
      if (onAbort) deps.abortSignal?.removeEventListener("abort", onAbort);
      void stopCliTurn(deps.sessionId);
    },
  });

  return stream;
}

/** Stop the session's CLI driver (Stop button / session teardown). */
export async function stopCliTurn(sessionId: string): Promise<void> {
  const driver = cliDrivers.get(sessionId);
  if (!driver) return;
  cliDrivers.delete(sessionId);
  await driver.stop().catch(() => undefined);
}

/** Test hook. */
export function __resetCliDriversForTests(): void {
  cliDrivers.clear();
}
