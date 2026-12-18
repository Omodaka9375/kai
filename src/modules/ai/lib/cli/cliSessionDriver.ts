import {
  ClaudeCliSession,
  type ClaudeCanUseToolRequest,
  type ClaudeResult,
} from "./claudeCli";
import {
  CodexCliSession,
  type CodexDecision,
  type ParsedCodexLine,
} from "./codexCli";
import {
  cancelPendingCliApprovals,
  registerCliApproval,
} from "./cliApprovals";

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

export type CliProviderKind = "claude-cli" | "codex-cli";

export interface CliSessionDriverOptions {
  sessionId: string;
  provider: CliProviderKind;
  cwd: string;
  /** Model alias/id for the CLI (opus/sonnet/... or gpt-6.x-...). */
  model?: string;
  /** Codex sandbox mapping; ignored for Claude (cards cover it). */
  sandbox?: "readOnly" | "workspaceWrite";
  /** Allow mode: auto-accept CLI permission requests. Ask = always card. */
  shouldAutoApprove: () => boolean;
  /** Agent prose sink (appends into the live assistant message). */
  handleText: (delta: string) => void;
  /** Turn finished (result / turn completed) with usage, cost optional. */
  handleTurnEnd: (info: { usage?: CliUsage; costUsd?: number; isError?: boolean; denialCount?: number }) => void;
  /** Driver-level error surfaced as the message error text. */
  handleError: (message: string) => void;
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
  private running = false;
  /** Current-turn sinks (re-bound by cliTurn per turn); defaults to the
   *  constructor opts so a driver used directly still works. */
  private sinks: Pick<CliSessionDriverOptions, "handleText" | "handleTurnEnd" | "handleError">;
  /** Current-turn approval emitter (re-bound with the sinks). */
  private emitApproval: CliSessionDriverOptions["emitApproval"];

  private constructor(private readonly opts: CliSessionDriverOptions) {
    this.sinks = {
      handleText: opts.handleText,
      handleTurnEnd: opts.handleTurnEnd,
      handleError: opts.handleError,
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
          onApproval: (req, respond) =>
            driver.cardApproval(req, (approved: boolean, note?: string) =>
              respond(approved, note),
            ),
          onResult: (result) => driver.finishClaude(result),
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
      );
    } else {
      driver.codex = await CodexCliSession.start(
        opts.cwd,
        opts.sandbox ?? "workspaceWrite",
        {
          onText: (delta) => driver.sinks.handleText(delta),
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
          onThreadStarted: () => undefined,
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
      );
    }
    return driver;
  }

  /** Send the next user turn (the CLI keeps its own history). */
  async send(text: string): Promise<void> {
    this.running = true;
    if (this.claude) await this.claude.send(text);
    else if (this.codex) await this.codex.send(text);
  }

  /** Stop: interrupt the turn and deny any pending cards for this session. */
  async stop(): Promise<void> {
    this.running = false;
    cancelPendingCliApprovals(this.opts.sessionId);
    if (this.codex) await this.codex.interrupt().catch(() => undefined);
    await this.kill();
  }

  /** Kill the process without touching pending cards (session teardown). */
  async kill(): Promise<void> {
    this.running = false;
    if (this.claude) await this.claude.stop();
    if (this.codex) await this.codex.stop();
    this.claude = null;
    this.codex = null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Re-bind the text/turn-end/error sinks for the CURRENT turn (the stream
   * owns them; approval sink stays on the driver). Called by cliTurn before
   * each send so a fresh chunk stream receives the deltas.
   */
  bindSinks(sinks: Pick<CliSessionDriverOptions, "handleText" | "handleTurnEnd" | "handleError">): void {
    this.sinks = sinks;
  }

  /** Re-bind the approval emitter for the current turn (paired with
   *  bindSinks when a live driver gets a new chunk stream). */
  bindApprovalEmitter(emit: CliSessionDriverOptions["emitApproval"]): void {
    this.emitApproval = emit;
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
