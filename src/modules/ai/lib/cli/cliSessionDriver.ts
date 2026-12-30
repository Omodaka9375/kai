import {
  ClaudeCliSession,
  type ClaudeCanUseToolRequest,
  type ClaudeResult,
  type ClaudeToolDone,
} from "./claudeCli";
import {
  CodexCliSession,
  type CodexDecision,
  type CodexItemDone,
  type ParsedCodexLine,
} from "./codexCli";
import {
  AntigravityCliSession,
  acpPermissionLabel,
  type AcpPermissionRequest,
  type AntigravityDecision,
  type AntigravityToolDone,
} from "./antigravityCli";
import {
  cancelPendingCliApprovals,
  registerCliApproval,
} from "./cliApprovals";
import { isAcpCliProvider } from "@/modules/ai/config";
import type { CliImageInput } from "./cliInput";
import { acpSessionIdFor, type CliConversationIds } from "./cliSessionStore";

/**
 * Per-KAI-session driver for a subscription CLI run (Phase A4,
 * docs/subscription-oauth.md section 8.3/8.5).
 *
 * Owns the process (A1 bridge), the protocol adapter (A2/A3), and the
 * user-facing pieces:
 *  - approval requests become `cli-approval` message parts rendered by the
 *    NORMAL approval card UI; clicks land in chatStore.respondToApproval,
 *    which routes through cliApprovals back to the CLI protocol.
 *  - agent text streams into the assistant message via a `handleText` sink
 *    supplied by the AI window (chat part updates).
 *  - Ask/Allow semantics: the caller passes `shouldAutoApprove` (bound to
 *    effectiveSessionAutoApprove + trust gate). Allow answers the CLI
 *    immediately; Ask always cards.
 *
 * Not a LanguageModel: CLI turns do not run through streamText. KAI tools,
 * MemoChain, diff tabs and autoVerify do not apply (the CLI has its own).
 */

export type CliProviderKind =
  | "claude-cli"
  | "codex-cli"
  | "antigravity-cli"
  | "opencode-cli"
  | "copilot-cli"
  | "kiro-cli"
  | "pi-cli"
  | "muse-cli";

/** Short human label for a CLI provider (approval card suffix). */
const CLI_PROVIDER_LABELS: Record<CliProviderKind, string> = {
  "claude-cli": "Claude Code",
  "codex-cli": "Codex",
  "antigravity-cli": "Antigravity",
  "opencode-cli": "OpenCode",
  "copilot-cli": "GitHub Copilot",
  "kiro-cli": "Kiro",
  "pi-cli": "Pi",
  "muse-cli": "Muse",
};

export interface CliSessionDriverOptions {
  sessionId: string;
  provider: CliProviderKind;
  cwd: string;
  /** Model alias/id for the CLI (opus/sonnet/... or gpt-6.x-...). */
  model?: string;
  /** Codex sandbox mapping; ignored for Claude (cards cover it). */
  sandbox?: "readOnly" | "workspaceWrite";
  /** Persisted CLI conversation ids (resume after restart, v1 limit #4):
   *  claude `--resume <session_id>` / codex `thread/resume` so a respawned
   *  process continues the existing conversation instead of a fresh one. */
  resume?: CliConversationIds;
  /** Reported when the CLI assigns/announces its conversation id (claude
   *  init/result session_id, codex thread/started thread id) so the caller
   *  can persist it for a later resume. */
  onConversationId?: (patch: CliConversationIds) => void;
  /** Allow mode: auto-accept CLI permission requests. Ask = always card. */
  shouldAutoApprove: () => boolean;
  /** Agent prose sink (appends into the live assistant message). */
  handleText: (delta: string) => void;
  /** Turn finished (result / turn completed) with usage, cost optional. */
  handleTurnEnd: (info: { usage?: CliUsage; costUsd?: number; isError?: boolean; denialCount?: number }) => void;
  /** Driver-level error surfaced as the message error text. */
  handleError: (message: string) => void;
  /** Completed tool calls (CLI executed them) -> transcript activity rows. */
  handleToolActivity?: (activity: CliToolActivity) => void;
  /** Emits an approval card (Ask mode). The implementation (cliTurn) renders
   *  the card as a native tool part via chunk emission and registers the
   *  card id in cliApprovals; the CLI protocol responder is `respond`. */
  emitApproval: (info: {
    label: string;
    detail?: string;
    toolName?: string;
    respond: (approved: boolean, reason?: string) => void;
  }) => void;
}

export interface CliUsage {
  inputTokens?: number;
  outputTokens?: number;
}

/** A completed CLI tool call, for a transcript activity row (the CLI executed
 *  it itself; approval cards already cover the permission moment). */
export interface CliToolActivity {
  toolCallId: string;
  /** Provider-native tool name (Bash, commandExecution, agy-edit, ...). */
  toolName: string;
  /** Human label (Run command / Edit file / ...). */
  label: string;
  /** One-line detail: command, file path, url, ... */
  detail?: string;
  isError?: boolean;
  /** Short output excerpt when the CLI reports one (capped by the adapter). */
  output?: string;
}

/** Card label for a Claude tool name. */
function claudeToolLabel(toolName: string): string {
  switch (toolName) {
    case "Bash":
      return "Run command";
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return "Edit file";
    case "WebFetch":
      return "Fetch URL";
    default:
      return `Use ${toolName}`;
  }
}

/** One-line human summary of a Claude tool input. */
function claudeInputDetail(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  if (typeof obj["command"] === "string") return obj["command"];
  if (typeof obj["file_path"] === "string") return obj["file_path"];
  if (typeof obj["path"] === "string") return obj["path"];
  if (typeof obj["url"] === "string") return obj["url"];
  if (typeof obj["pattern"] === "string") return obj["pattern"];
  return undefined;
}

function codexToolLabel(kind: "commandExecution" | "fileChange" | "permissions"): string {
  switch (kind) {
    case "commandExecution":
      return "Run command";
    case "fileChange":
      return "Edit file";
    default:
      return "Grant permission";
  }
}

export class CliSessionDriver {
  private claude: ClaudeCliSession | null = null;
  private codex: CodexCliSession | null = null;
  private antigravity: AntigravityCliSession | null = null;
  private running = false;
  /** Current-turn sinks (re-bound by cliTurn per turn); defaults to the
   *  constructor opts so a driver used directly still works. */
  private sinks: Pick<CliSessionDriverOptions, "handleText" | "handleTurnEnd" | "handleError" | "handleToolActivity">;
  /** Current-turn approval emitter (re-bound with the sinks). */
  private emitApproval: CliSessionDriverOptions["emitApproval"];

  private constructor(private readonly opts: CliSessionDriverOptions) {
    this.sinks = {
      handleText: opts.handleText,
      handleTurnEnd: opts.handleTurnEnd,
      handleError: opts.handleError,
      handleToolActivity: opts.handleToolActivity,
    };
    this.emitApproval = opts.emitApproval;
  }

  static async start(opts: CliSessionDriverOptions): Promise<CliSessionDriver> {
    const driver = new CliSessionDriver(opts);
    if (opts.provider === "claude-cli") {
      driver.claude = await ClaudeCliSession.start(
        opts.cwd,
        {
          onText: (delta) => driver.sinks.handleText(delta),
          onToolDone: (done: ClaudeToolDone) =>
            driver.sinks.handleToolActivity?.({
              toolCallId: done.toolCallId,
              toolName: done.toolName,
              label: done.toolName,
              detail: done.detail,
              isError: done.isError,
              output: done.output,
            }),
          onApproval: (req, respond) =>
            driver.cardApproval(req, (approved: boolean, note?: string) =>
              respond(approved, note),
            ),
          onResult: (result) => driver.finishClaude(result),
          onInit: (init) => {
            if (init.session_id) opts.onConversationId?.({ claudeSessionId: init.session_id });
          },
          onStderr: () => undefined,
          onExit: (code) => {
            if (driver.running) {
              driver.running = false;
              cancelPendingCliApprovals(opts.sessionId);
              driver.sinks.handleError(`claude exited unexpectedly (code ${code ?? "unknown"}).`);
            }
          },
        },
        opts.model,
        opts.resume?.claudeSessionId,
      );
    } else if (isAcpCliProvider(opts.provider)) {
      driver.antigravity = new AntigravityCliSession({
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        provider: opts.provider,
        model: opts.model ?? "",
        resumeSessionId: acpSessionIdFor(opts.resume, opts.provider),
        shouldAutoApprove: opts.shouldAutoApprove,
        handlers: {
          onTextDelta: (delta) => driver.sinks.handleText(delta),
          onThought: () => undefined, // thought deltas not surfaced (same as codex)
          onToolDone: (done: AntigravityToolDone) =>
            driver.sinks.handleToolActivity?.({
              toolCallId: done.toolCallId,
              toolName: done.toolName,
              label: done.label,
              detail: done.detail,
              isError: done.isError,
              output: done.output,
            }),
          onPermission: (req, respond) => driver.antigravityCardApproval(req, respond),
          onSessionStarted: (id) =>
            opts.onConversationId?.({ acpSessionIds: { [opts.provider]: id } }),
          onTurnEnd: (result) => {
            driver.running = false;
            driver.sinks.handleTurnEnd({
              usage: {
                inputTokens: result.usage?.inputTokens,
                outputTokens: result.usage?.outputTokens,
              },
              isError: result.stopReason === "refusal" || result.stopReason === "error",
              denialCount: result.denialCount,
            });
          },
          onError: (message) => {
            // Clear the running flag before settling: handleError settles the
            // stream but does not reset `running`, and cliTurnInFlight() would
            // then stay true forever (every later message silently no-ops).
            driver.running = false;
            driver.sinks.handleError(message);
          },
        },
      });
      await driver.antigravity.start();
    } else {
      driver.codex = await CodexCliSession.start(
        opts.cwd,
        opts.sandbox ?? "workspaceWrite",
        {
          onText: (delta) => driver.sinks.handleText(delta),
          onItemCompleted: (done: CodexItemDone) =>
            driver.sinks.handleToolActivity?.({
              toolCallId: done.toolCallId,
              toolName: done.toolName,
              label: done.label,
              detail: done.detail,
              isError: done.isError,
              output: done.output,
            }),
          onApproval: (line, summary, respond) =>
            driver.cardApproval({ line, summary, respond } as const),
          onTurnCompleted: (usage) =>
            driver.sinks.handleTurnEnd({
              usage: {
                inputTokens: usage?.inputTokens,
                outputTokens: usage?.outputTokens,
              },
            }),
          onTurnFailed: (message) => driver.sinks.handleError(message ?? "codex turn failed"),
          onApprovalResolved: () => undefined, // card flips handled by the UI path
          onThreadStarted: (threadId) =>
            opts.onConversationId?.({ codexThreadId: threadId }),
          onStderr: () => undefined,
          onExit: (code) => {
            if (driver.running) {
              driver.running = false;
              cancelPendingCliApprovals(opts.sessionId);
              driver.sinks.handleError(`codex exited unexpectedly (code ${code ?? "unknown"}).`);
            }
          },
        },
        opts.model,
        opts.resume?.codexThreadId,
      );
    }
    return driver;
  }

  /** Send the next user turn (the CLI keeps its own history). Throws when
   *  the driver has no live process - a silent no-op would hang the UI as
   *  a busy turn that never produces output. */
  async send(text: string, images: CliImageInput[] = []): Promise<void> {
    if (this.claude?.isAlive) {
      this.running = true;
      await this.claude.send(text, images);
      return;
    }
    if (this.codex?.isAlive) {
      this.running = true;
      await this.codex.send(text, images);
      return;
    }
    if (this.antigravity && !this.antigravity.isDead) {
      this.running = true;
      await this.antigravity.sendTurn(text, images);
      return;
    }
    throw new Error("CLI driver has no live process (stopped or exited)");
  }

  /** Stop: interrupt the turn and deny any pending cards for this session. */
  async stop(): Promise<void> {
    this.running = false;
    cancelPendingCliApprovals(this.opts.sessionId);
    if (this.codex) await this.codex.interrupt().catch(() => undefined);
    if (this.antigravity) await this.antigravity.cancel().catch(() => undefined);
    await this.kill();
  }

  /** Kill the process without touching pending cards (session teardown). */
  async kill(): Promise<void> {
    this.running = false;
    if (this.claude) await this.claude.stop();
    if (this.codex) await this.codex.stop();
    if (this.antigravity) await this.antigravity.kill();
    this.claude = null;
    this.codex = null;
    this.antigravity = null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Provider this driver's process was spawned for. A KAI session that
   *  switches to a CLI model on a DIFFERENT provider must replace the driver
   *  (one process = one provider). */
  get providerKind(): CliProviderKind {
    return this.opts.provider;
  }

  /** Model alias this driver was spawned with. */
  get currentModel(): string | undefined {
    return this.opts.model;
  }

  /** Mid-thread model switch without a respawn (T3 parity, 2026-12-28).
   *  Codex applies the model on turn/start, so it can switch in place.
   *  Claude / Antigravity pin the model at spawn - caller must respawn with
   *  the persisted conversation id (`--resume` / session/load) instead.
   *  Returns true when the switch was applied in place. */
  setModel(model: string | undefined): boolean {
    if (this.codex) {
      this.codex.setModel(model);
      this.opts.model = model;
      return true;
    }
    return false;
  }

  /** True while the underlying CLI process is alive (a driver whose process
   *  exited/stopped stays in the pool only until the next turn reaps it). */
  get isAlive(): boolean {
    return (
      (this.claude?.isAlive ?? false) ||
      (this.codex?.isAlive ?? false) ||
      (this.antigravity !== null && !this.antigravity.isDead)
    );
  }

  /**
   * Re-bind the text/turn-end/error sinks for the CURRENT turn (the stream
   * owns them; approval sink stays on the driver). Called by cliTurn before
   * each send so a fresh chunk stream receives the deltas.
   */
  bindSinks(sinks: Pick<CliSessionDriverOptions, "handleText" | "handleTurnEnd" | "handleError" | "handleToolActivity">): void {
    this.sinks = sinks;
  }

  /** Re-bind the approval emitter for the current turn (paired with
   *  bindSinks when a live driver gets a new chunk stream). */
  bindApprovalEmitter(emit: CliSessionDriverOptions["emitApproval"]): void {
    this.emitApproval = emit;
  }

  /** Antigravity ACP permission -> KAI approval card (same sink as claude/codex). */
  private antigravityCardApproval(req: AcpPermissionRequest, respond: (decision: AntigravityDecision) => void): void {
    const { label, detail } = acpPermissionLabel(req);
    const providerLabel = CLI_PROVIDER_LABELS[this.opts.provider];
    // The `agy-<kind>` tool name is the internal key the approval renderer
    // (cliToolNames.ts / tool.tsx icons) matches on - keep it stable.
    const toolName = `agy-${req.toolCall.kind ?? "tool"}`;
    const protocolRespond = (approved: boolean, reason?: string): void => {
      void reason;
      respond(approved ? "allow_once" : "reject_once");
    };
    if (this.opts.shouldAutoApprove()) {
      registerCliApproval({
        sessionId: this.opts.sessionId,
        label: `${label} (${providerLabel})`,
        detail,
        toolName,
        respond: protocolRespond,
        autoApproved: true,
      });
      return;
    }
    this.emitApproval({
      label: `${label} (${providerLabel})`,
      detail,
      toolName,
      respond: protocolRespond,
    });
  }

  private cardApproval(
    req:
      | ClaudeCanUseToolRequest
      | {
          line: ParsedCodexLine;
          summary: { kind: "commandExecution" | "fileChange" | "permissions"; command?: string; cwd?: string; reason?: string; grantRoot?: string };
          respond: (decision: CodexDecision) => void;
        },
    respond?: ((approved: boolean, note?: string) => void) | ((decision: CodexDecision) => void),
  ): void {
    const opts = this.opts;
    // Normalize to one internal shape so TS narrowing stays simple.
    const isClaude = "tool_name" in req && !!respond;
    const label = isClaude
      ? claudeToolLabel((req as ClaudeCanUseToolRequest).request.tool_name)
      : codexToolLabel(
          (req as { summary: { kind: "commandExecution" | "fileChange" | "permissions" } }).summary
            .kind,
        );
    const detail = isClaude
      ? claudeInputDetail((req as ClaudeCanUseToolRequest).request.input)
      : (req as { summary: { command?: string; grantRoot?: string; reason?: string } }).summary
          .command ??
        (req as { summary: { command?: string; grantRoot?: string; reason?: string } }).summary
          .grantRoot ??
        (req as { summary: { command?: string; grantRoot?: string; reason?: string } }).summary
          .reason;
    const toolName = isClaude
      ? (req as ClaudeCanUseToolRequest).request.tool_name
      : (req as { summary: { kind: string } }).summary.kind;

    const protocolRespond = (approved: boolean, reason?: string): void => {
      if (isClaude) {
        (respond as (approved: boolean, note?: string) => void)(approved, reason);
      } else {
        (
          (req as { respond: (decision: CodexDecision) => void }).respond
        )(approved ? "accept" : "decline");
      }
    };

    if (opts.shouldAutoApprove()) {
      // Allow mode: answer the CLI now, no card. The trust gate lives in the
      // caller's shouldAutoApprove (untrusted projects never reach here true).
      registerCliApproval({
        sessionId: opts.sessionId,
        label,
        detail,
        toolName,
        respond: protocolRespond,
        autoApproved: true,
      });
      return;
    }

    // Ask mode: render the card (native tool part via the emitter) and
    // register the card id so respondToApproval routes the click back.
    this.emitApproval({
      label,
      detail,
      toolName,
      respond: protocolRespond,
    });
  }

  private finishClaude(result: ClaudeResult): void {
    this.running = false;
    if (result.session_id) {
      this.opts.onConversationId?.({ claudeSessionId: result.session_id });
    }
    this.sinks.handleTurnEnd({
      usage: {
        inputTokens: result.usage?.input_tokens,
        outputTokens: result.usage?.output_tokens,
      },
      costUsd: result.total_cost_usd,
      isError: result.is_error || result.subtype !== "success",
      denialCount: result.permission_denials,
    });
  }
}
