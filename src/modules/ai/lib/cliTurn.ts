import type { InferUIMessageChunk, UIMessage } from "ai";
import { isCliProvider, type ProviderId } from "@/modules/ai/config/providers";
import { appendUsageRows, buildUsageRow } from "./usageLedger";
import {
  CliSessionDriver,
  type CliProviderKind,
  type CliSessionDriverOptions,
} from "./cli/cliSessionDriver";
import { newCliApprovalId, registerCliApproval } from "./cli/cliApprovals";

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
  return null;
}

/** True when `provider` is a subscription-CLI provider (turn = CLI run). */
export function isCliProviderTurn(provider: ProviderId): boolean {
  return isCliProvider(provider);
}

/** Extract the newest user text from the UI messages (what we forward). */
function newestUserText(messages: UIMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    let text = "";
    for (const p of m.parts ?? []) {
      if (p.type === "text" && typeof p.text === "string") text += p.text;
    }
    if (text.trim()) return text;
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
  const prompt = newestUserText(messages);
  if (!alias || !prompt) return null;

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
      const settle = (finishReason: "stop" | "error") => {
        if (finished) return;
        finished = true;
        flush = null;
        if (textStarted) pending.push({ type: "text-end", id: textId } as CliChunk);
        pending.push({ type: "finish-step" } as CliChunk);
        pending.push({ type: "finish", finishReason } as CliChunk);
        drain();
        open = false;
        controller.close();
      };

      // Find or create the session's driver; bind this turn's sinks.
      let driver = cliDrivers.get(deps.sessionId) ?? null;
      const providerKind: CliProviderKind =
        provider === "claude-cli" ? "claude-cli" : "codex-cli";
      const driverOpts: CliSessionDriverOptions = {
        sessionId: deps.sessionId,
        provider: providerKind,
        cwd: deps.cwd,
        model: alias,
        sandbox: deps.sandbox,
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
        });
        driver.bindApprovalEmitter(driverOpts.emitApproval);
      }

      deps.abortSignal?.addEventListener(
        "abort",
        () => {
          void driver?.stop().finally(() => settle("stop"));
        },
        { once: true },
      );

      try {
        await driver.send(prompt);
      } catch (err) {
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
