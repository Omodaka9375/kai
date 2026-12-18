import { Channel } from "@tauri-apps/api/core";
import { native, type CliAgentEvent } from "@/modules/ai/lib/native";
import type { CliImageInput } from "./cliInput";

/**
 * Claude Code protocol adapter (Phase A2 of the subscription-CLI plan,
 * docs/subscription-oauth.md section 8.1).
 *
 * Drives the official `claude` CLI over its bidirectional stream-json mode so a
 * subscription (Pro/Max) backs the run while KAI keeps its normal approval
 * cards:
 *
 *   spawn: claude --output-format stream-json --input-format stream-json
 *                --verbose --permission-prompt-tool stdio [--model <alias>]
 *
 * - `--permission-prompt-tool stdio` is REQUIRED: it makes the CLI ask the
 *   host for permission via `control_request` (`can_use_tool`) on stdout and
 *   accept our `control_response` on stdin. Without it, tools that need
 *   permission AUTO-DENY in non-interactive mode.
 * - `--bare` is deliberately NOT used: bare mode drops the claude.ai
 *   subscription login and bills the API instead.
 * - Everything the CLI wants to do arrives as a `can_use_tool` request; KAI
 *   answers allow (echoing `updatedInput`, mandatory) or deny (with a
 *   `message`, mandatory — Claude reads it and adjusts).
 *
 * The wire format is NDJSON both ways: one JSON object per line. Pure codec
 * helpers are exported separately so tests can pin the protocol shape without
 * spawning the CLI.
 */

/** Provider id understood by the Rust bridge (`program_for`). */
export const CLAUDE_CLI_PROVIDER = "claude-cli";

/** CLI args for a KAI-driven session. Long-lived process, one per KAI session.
 *  `resumeSessionId` (a claude session_id from an earlier run of this KAI
 *  session - resume after restart) makes the CLI continue that conversation
 *  instead of starting a fresh one. */
export function buildClaudeArgs(model?: string, resumeSessionId?: string): string[] {
  const args = [
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
  ];
  if (model) args.push("--model", model);
  if (resumeSessionId) args.push("--resume", resumeSessionId);
  return args;
}

// ── Wire types (subset KAI consumes) ────────────────────────────────────────

export type ClaudeContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean }
  | { type: "image"; source: { type: string; media_type: string; data: string } };

/** `system` init message: session identity + what the CLI can do. */
export interface ClaudeSystemInit {
  type: "system";
  subtype: "init";
  session_id: string;
  model?: string;
  tools?: string[];
  cwd?: string;
  permissionMode?: string;
}

/**
 * Assistant message. `message.content` is an array of blocks; text blocks are
 * the agent's prose, `tool_use` blocks are tool calls (display only — the CLI
 * executes them itself after our approval).
 */
export interface ClaudeAssistantMessage {
  type: "assistant";
  message: { id: string; model?: string; content: ClaudeContentBlock[] };
  session_id?: string;
}

/** Approval request the CLI sends when a tool needs permission. */
export interface ClaudeCanUseToolRequest {
  type: "control_request";
  request_id: string;
  request: {
    subtype: "can_use_tool";
    tool_name: string;
    input: unknown;
    decision_reason?: string;
    tool_use_id?: string;
  };
}

/** Result message: end of a turn, carries usage/cost and denial count. */
export interface ClaudeResult {
  type: "result";
  subtype: "success" | "error_max_turns" | "error_during_execution";
  result?: string;
  session_id: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  num_turns?: number;
  permission_denials?: number;
  is_error?: boolean;
}

/** Partial streaming delta (only with --include-partial-messages). */
export interface ClaudeStreamEvent {
  type: "stream_event";
  event: { type: string; delta?: { type?: string; text?: string } };
}

/** Parsed union of every stdout line kind the adapter surfaces. */
export type ClaudeCliLine =
  | ClaudeSystemInit
  | ClaudeAssistantMessage
  | ClaudeCanUseToolRequest
  | ClaudeResult
  | ClaudeStreamEvent
  | { type: string; [k: string]: unknown };

// ── Pure codec helpers ──────────────────────────────────────────────────────

/** Parse one stdout NDJSON line. Returns null for blanks / non-JSON junk. */
export function parseClaudeLine(line: string): ClaudeCliLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as ClaudeCliLine;
  } catch {
    return null;
  }
}

/** One user turn on stdin: `{"type":"user","message":{...content blocks}}`.
 *  Images ride as base64 image blocks (raw base64, no data: prefix). */
export function buildUserMessage(text: string, images: CliImageInput[] = []): string {
  const content: ClaudeContentBlock[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const img of images) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.data },
    });
  }
  if (content.length === 0) content.push({ type: "text", text });
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content,
    },
  });
}

/** Allow a `can_use_tool` request. `updatedInput` is MANDATORY (may equal input). */
export function buildAllowResponse(requestId: string, updatedInput: unknown): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: { behavior: "allow", updatedInput },
    },
  });
}

/** Deny a `can_use_tool` request. `message` is MANDATORY (Claude reads it). */
export function buildDenyResponse(requestId: string, message: string): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: { behavior: "deny", message },
    },
  });
}

/** True when a parsed line is a permission request KAI must card. */
export function isApprovalRequest(line: ClaudeCliLine | null): line is ClaudeCanUseToolRequest {
  return (
    !!line &&
    line.type === "control_request" &&
    (line as ClaudeCanUseToolRequest).request?.subtype === "can_use_tool"
  );
}

/** Extract text from an assistant message's blocks (concatenated text blocks). */
export function assistantText(msg: ClaudeAssistantMessage): string {
  return msg.message.content
    .filter((b): b is Extract<ClaudeContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

// ── Session wrapper ────────────────────────────────────────────────────────

export interface ClaudeCliHandlers {
  /** Agent prose delta (assistant text blocks / stream deltas). */
  onText?: (delta: string) => void;
  /** A tool the CLI wants to run needs permission. */
  onApproval?: (
    approval: ClaudeCanUseToolRequest,
    respond: (approved: boolean, note?: string) => void,
  ) => void;
  /** Turn finished (`result`). */
  onResult?: (result: ClaudeResult) => void;
  /** Session init (`system` init). */
  onInit?: (init: ClaudeSystemInit) => void;
  /** Non-protocol stderr line (diagnostics). */
  onStderr?: (line: string) => void;
  /** Process exited. */
  onExit?: (code: number | null) => void;
  /** Fatal adapter-level error (spawn failure, write failure). */
  onError?: (message: string) => void;
}

export class ClaudeCliSession {
  private handle: number | null = null;
  private readonly responded = new Set<string>();

  private constructor(
    private readonly handlers: ClaudeCliHandlers,
    private readonly channel: Channel<CliAgentEvent>,
  ) {}

  /** Spawn the CLI (cwd = project root). Rejects when claude is missing.
   *  `resumeSessionId` continues an existing claude conversation. */
  static async start(
    cwd: string,
    handlers: ClaudeCliHandlers,
    model?: string,
    resumeSessionId?: string,
  ): Promise<ClaudeCliSession> {
    const session = new ClaudeCliSession(
      handlers,
      new Channel<CliAgentEvent>(),
    );
    session.channel.onmessage = (event) => session.onEvent(event);
    session.handle = await native.cliAgentSpawn(
      CLAUDE_CLI_PROVIDER,
      cwd,
      buildClaudeArgs(model, resumeSessionId),
      session.channel,
    );
    return session;
  }

  /** True while the CLI process is alive. */
  get isAlive(): boolean {
    return this.handle != null;
  }


  /** Send the next user turn (the CLI keeps its own history). */
  async send(text: string, images: CliImageInput[] = []): Promise<void> {
    await this.writeLine(buildUserMessage(text, images));
  }

  /**
   * Answer a pending approval. Safe to call once per request_id.
   * `updatedInput` is what the CLI runs when allowed — pass the request's
   * original `input` (the protocol requires the field on allow).
   */
  async respondApproval(
    requestId: string,
    approved: boolean,
    updatedInput: unknown,
    note?: string,
  ): Promise<void> {
    if (this.responded.has(requestId)) return;
    this.responded.add(requestId);
    const line = approved
      ? buildAllowResponse(requestId, updatedInput)
      : buildDenyResponse(requestId, note ?? "User denied this action");
    await this.writeLine(line);
  }

  private async writeLine(line: string): Promise<void> {
    const handle = this.handle;
    if (handle == null) throw new Error("claude session is not running");
    await native.cliAgentWrite(handle, line);
  }

  /** Stop the CLI and its process tree. Idempotent. */
  async stop(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (handle != null) await native.cliAgentKill(handle);
  }

  private onEvent(event: CliAgentEvent): void {
    switch (event.kind) {
      case "stdout":
        this.onStdoutLine(event.line);
        break;
      case "stderr":
        this.handlers.onStderr?.(event.line);
        break;
      case "exit":
        this.handle = null;
        this.handlers.onExit?.(event.code ?? null);
        break;
    }
  }

  private onStdoutLine(line: string): void {
    const parsed = parseClaudeLine(line);
    if (!parsed) return;
    if (isApprovalRequest(parsed)) {
      this.handlers.onApproval?.(parsed, (approved, note) => {
        void this.respondApproval(
          parsed.request_id,
          approved,
          parsed.request.input,
          note,
        );
      });
      return;
    }
    switch (parsed.type) {
      case "system":
        if ((parsed as ClaudeSystemInit).subtype === "init") {
          this.handlers.onInit?.(parsed as ClaudeSystemInit);
        }
        break;
      case "assistant":
        this.handlers.onText?.(assistantText(parsed as ClaudeAssistantMessage));
        break;
      case "stream_event": {
        const delta = (parsed as ClaudeStreamEvent).event?.delta;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          this.handlers.onText?.(delta.text);
        }
        break;
      }
      case "result":
        this.handlers.onResult?.(parsed as ClaudeResult);
        break;
      default:
        break; // user / unknown types: nothing KAI surfaces today
    }
  }
}
