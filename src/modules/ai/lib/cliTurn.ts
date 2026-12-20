import type { InferUIMessageChunk, UIMessage } from "ai";
import { isCliProvider, type ProviderId } from "@/modules/ai/config/providers";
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
      // Assigned right before the abort listener is attached (declared early
      // so settle can detach it). See the STOP PATH block below.
      let onAbort: (() => void) | null = null;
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
      const providerKind: CliProviderKind =
        provider === "claude-cli"
          ? "claude-cli"
          : provider === "antigravity-cli"
            ? "antigravity-cli"
            : "codex-cli";
      // Resume-after-restart: hydrate the persisted conversation ids before
      // the first spawn so a respawned process continues the CLI-side thread.
      if (!driver) await hydrateCliSessionStore();
      const driverOpts: CliSessionDriverOptions = {
        sessionId: deps.sessionId,
        provider: providerKind,
        cwd: deps.cwd,
        model: alias,
        sandbox: deps.sandbox,
        resume: driver ? undefined : getCliConversationIds(deps.sessionId),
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
          // SDK's approval state machine tracks the response.
          const toolCallId = `cli-call-${Date.now().toString(36)}`;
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
        await driver.send(turn.text, turn.images);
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
