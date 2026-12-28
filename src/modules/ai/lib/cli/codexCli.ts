import { Channel } from "@tauri-apps/api/core";
import { native, type CliAgentEvent } from "@/modules/ai/lib/native";
import type { CliImageInput } from "./cliInput";

/**
 * Codex app-server protocol adapter (Phase A3 of the subscription-CLI plan,
 * docs/subscription-oauth.md section 8.2).
 *
 * Drives the official `codex app-server` (JSON-RPC 2.0 over stdio, one JSON
 * object per line) so a ChatGPT subscription backs the run while KAI keeps its
 * normal approval cards.
 *
 *   spawn: codex app-server
 *   initialize -> client/capabilities (experimentalApi)
 *   thread/start { cwd, model, approvalPolicy, approvalsReviewer, sandbox }
 *   turn/start { threadId, input: [...] }     (user turn)
 *   turn/interrupt { threadId }               (Stop button)
 *
 * Approval requests are server->client JSON-RPC REQUESTS (they carry an `id`;
 * the client MUST reply). KAI maps each to an approval card and replies with a
 * decision:
 *   item/commandExecution/requestApproval
 *   item/fileChange/requestApproval
 *     -> { decision: "accept" | "acceptForSession" | "decline" | "cancel" }
 * `decline` lets the agent continue the turn; `cancel` also interrupts it.
 * `approvalsReviewer: "user"` keeps the decision with KAI (NOT auto_review),
 * and `approvalPolicy: "untrusted"` makes anything not allowlisted ask us.
 */

export const CODEX_CLI_PROVIDER = "codex-cli";

/** Model-policy knobs KAI sets so every risky action routes through us. */
export const CODEX_APPROVAL_POLICY = "untrusted" as const;
export const CODEX_APPROVALS_REVIEWER = "user" as const;
export type CodexSandbox = "readOnly" | "workspaceWrite" | "dangerFullAccess";

export type CodexDecision = "accept" | "acceptForSession" | "decline" | "cancel";

// ── Wire types (subset KAI consumes) ────────────────────────────────────────

/** `item/started` / `item/completed` wrapper items. */
export interface CodexItem {
  id: string;
  threadId: string;
  turnId?: string;
  kind?: string;
  [k: string]: unknown;
}

export interface CodexCommandApprovalRequest {
  method: "item/commandExecution/requestApproval";
  id: number | string;
  params: {
    kind?: string;
    threadId: string;
    turnId: string;
    itemId: string;
    startedAtMs?: number;
    approvalId?: string;
    reason?: string;
    command?: string;
    cwd?: string;
    commandActions?: unknown[];
    availableDecisions?: CodexDecision[];
  };
}

export interface CodexFileChangeApprovalRequest {
  method: "item/fileChange/requestApproval";
  id: number | string;
  params: {
    threadId: string;
    turnId: string;
    itemId: string;
    startedAtMs?: number;
    reason?: string;
    grantRoot?: string;
  };
}

/** Any server->client request KAI must answer (approvals live in `params`). */
export interface CodexServerRequest {
  method: string;
  id: number | string;
  params?: Record<string, unknown>;
}

export interface CodexUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  [k: string]: unknown;
}

// ── Pure codec helpers ──────────────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export function rpcRequest(id: number, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

export function rpcNotification(method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", method, params });
}

/** Reply to a server->client request (approvals etc.). Result goes in `result`. */
export function rpcServerResponse(id: number | string, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

/** Approval decision reply for the two requestApproval methods. */
export function buildApprovalResponse(id: number | string, decision: CodexDecision): string {
  return rpcServerResponse(id, { decision });
}

/** Documented initialize params (app-server docs: `clientInfo` + `capabilities`;
 *  the server rejects any request before the handshake with "Not initialized"). */
export function buildInitializeParams(): Record<string, unknown> {
  return {
    clientInfo: { name: "kai", title: "KAI Terminal", version: "0.1.0" },
    capabilities: { experimentalApi: true },
  };
}

export function buildThreadStartParams(
  cwd: string,
  sandbox: CodexSandbox,
  model?: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    cwd,
    sandbox,
    approvalPolicy: CODEX_APPROVAL_POLICY,
    approvalsReviewer: CODEX_APPROVALS_REVIEWER,
  };
  if (model) params.model = model;
  return params;
}

export function buildTurnStartParams(
  threadId: string,
  text: string,
  images: CliImageInput[] = [],
  model?: string,
): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];
  if (text.trim()) input.push({ type: "text", text });
  for (const img of images) {
    // app-server v2 UserInput `image` variant (data: URL). `localImage` takes
    // a filesystem path; UI attachments are inline base64, so `image` is the
    // shape that carries them.
    input.push({ type: "image", url: img.dataUrl });
  }
  if (input.length === 0) input.push({ type: "text", text });
  return {
    threadId,
    input,
    // PER-TURN MODEL (2026-12-28, mid-thread model switch): Codex applies the
    // model on turn/start, so a model switch mid-thread needs no respawn.
    ...(model ? { model } : {}),
  };
}

/** Resume a stored thread after a KAI restart (docs: thread/resume). */
export function buildThreadResumeParams(
  threadId: string,
  model?: string,
): Record<string, unknown> {
  return { threadId, ...(model ? { model } : {}) };
}

export interface ParsedCodexLine {
  kind: "response" | "notification" | "serverRequest" | "unknown";
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
  params?: Record<string, unknown>;
}

/** Parse one app-server NDJSON line into a coarse shape. */
export function parseCodexLine(line: string): ParsedCodexLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj["jsonrpc"] !== "2.0") return null;
  if (typeof obj["method"] === "string") {
    return {
      kind: typeof obj["id"] === "number" || typeof obj["id"] === "string" ? "serverRequest" : "notification",
      id: obj["id"] as number | string | undefined,
      method: obj["method"] as string,
      params: (obj["params"] as Record<string, unknown>) ?? undefined,
    };
  }
  if ("id" in obj || "result" in obj || "error" in obj) {
    return {
      kind: "response",
      id: obj["id"] as number | string | undefined,
      result: obj["result"],
      error: obj["error"] as ParsedCodexLine["error"],
    };
  }
  return { kind: "unknown" };
}

/** True when a parsed line is an approval request KAI must card. */
export function isApprovalMethod(method?: string): boolean {
  return (
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "item/permissions/requestApproval"
  );
}

/** Extract the human-facing summary from an approval request's params. */
export function approvalSummary(line: ParsedCodexLine): {
  kind: "commandExecution" | "fileChange" | "permissions";
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
} {
  const params = (line.params ?? {}) as Record<string, unknown>;
  const kind = line.method === "item/commandExecution/requestApproval"
    ? "commandExecution"
    : line.method === "item/fileChange/requestApproval"
      ? "fileChange"
      : "permissions";
  return {
    kind,
    command: typeof params["command"] === "string" ? (params["command"] as string) : undefined,
    cwd: typeof params["cwd"] === "string" ? (params["cwd"] as string) : undefined,
    reason: typeof params["reason"] === "string" ? (params["reason"] as string) : undefined,
    grantRoot: typeof params["grantRoot"] === "string" ? (params["grantRoot"] as string) : undefined,
  };
}

/** Pull the assistant text delta out of `item/agentMessage/delta` params. */
export function agentMessageDelta(line: ParsedCodexLine): string | null {
  if (line.method !== "item/agentMessage/delta") return null;
  const delta = (line.params as Record<string, unknown> | undefined)?.["delta"];
  return typeof delta === "string" ? delta : null;
}

/** Build an activity row from an `item/completed` params payload, or null
 *  when the item is not a tool-shaped call (agentMessage, reasoning). */
export function codexItemDone(line: ParsedCodexLine): CodexItemDone | null {
  if (line.method !== "item/completed") return null;
  const item = (line.params as Record<string, unknown> | undefined)?.["item"] as
    | Record<string, unknown>
    | undefined;
  if (!item || typeof item["id"] !== "string") return null;
  const type = typeof item["type"] === "string" ? item["type"] : "";
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  switch (type) {
    case "commandExecution": {
      const status = str(item["status"]);
      return {
        toolCallId: item["id"] as string,
        toolName: "commandExecution",
        label: "Run command",
        detail: str(item["command"]) ?? str(item["cwd"]),
        isError: status === "failed" || status === "declined",
        output: typeof item["aggregatedOutput"] === "string" ? (item["aggregatedOutput"] as string).slice(0, 2000) || undefined : undefined,
      };
    }
    case "fileChange": {
      return {
        toolCallId: item["id"] as string,
        toolName: "fileChange",
        label: "Edit file",
        detail: str(item["path"]) ?? str(item["file"]) ?? str(item["cwd"]),
        isError: str(item["status"]) === "failed",
      };
    }
    case "webSearch": {
      return {
        toolCallId: item["id"] as string,
        toolName: "webSearch",
        label: "Search",
        detail: str(item["query"]),
      };
    }
    case "mcpToolCall": {
      const label = [str(item["server"]), str(item["tool"])].filter(Boolean).join(" / ") || "MCP tool";
      return {
        toolCallId: item["id"] as string,
        toolName: `mcpToolCall`,
        label,
        detail: str(item["status"]),
        isError: str(item["status"]) === "failed",
      };
    }
    default:
      return null;
  }
}

/** Pull usage out of `turn/completed` params. */
export function turnCompletedUsage(line: ParsedCodexLine): CodexUsage | null {
  if (line.method !== "turn/completed") return null;
  const usage = (line.params as Record<string, unknown> | undefined)?.["usage"];
  return (usage as CodexUsage) ?? null;
}

// ── Session wrapper ────────────────────────────────────────────────────────

/** A completed codex item (command execution / file change / ...). */
export interface CodexItemDone {
  toolCallId: string;
  toolName: string;
  label: string;
  detail?: string;
  isError?: boolean;
  output?: string;
}

export interface CodexCliHandlers {
  /** Agent prose delta (`item/agentMessage/delta`). */
  onText?: (delta: string) => void;
  /** An item finished (`item/completed`) — activity row, not approval. */
  onItemCompleted?: (done: CodexItemDone) => void;
  /** The CLI wants permission for an action; reply with a decision. */
  onApproval?: (
    line: ParsedCodexLine,
    summary: ReturnType<typeof approvalSummary>,
    respond: (decision: CodexDecision) => void,
  ) => void;
  /** Turn finished (`turn/completed`). */
  onTurnCompleted?: (usage: CodexUsage | null) => void;
  /** Turn failed (`turn/failed`). */
  onTurnFailed?: (message?: string) => void;
  /** A pending approval was resolved elsewhere (auto-review) — drop the card. */
  onApprovalResolved?: () => void;
  /** Thread id assigned by `thread/started`. */
  onThreadStarted?: (threadId: string) => void;
  /** Non-protocol stderr line (diagnostics). */
  onStderr?: (line: string) => void;
  /** Process exited. */
  onExit?: (code: number | null) => void;
  /** Fatal adapter-level error. */
  onError?: (message: string) => void;
}

let nextRpcId = 1;

export class CodexCliSession {
  private handle: number | null = null;
  private threadId: string | null = null;
  /** JSON-RPC id of the thread/start (or thread/resume) request whose
   *  response carries `result.thread.id`. */
  private threadRpcId: number | null = null;
  private readonly responded = new Set<string>();

  private constructor(private readonly handlers: CodexCliHandlers) {}

  /** Spawn `codex app-server` and run the initialize handshake.
   *  `resumeThreadId` reopens an existing thread (resume after restart)
   *  instead of starting a fresh one. */
  static async start(
    cwd: string,
    sandbox: CodexSandbox,
    handlers: CodexCliHandlers,
    model?: string,
    resumeThreadId?: string,
  ): Promise<CodexCliSession> {
    const session = new CodexCliSession(handlers);
    const channel = new Channel<CliAgentEvent>();
    channel.onmessage = (event) => session.onEvent(event);
    session.handle = await native.cliAgentSpawn(
      CODEX_CLI_PROVIDER,
      cwd,
      ["app-server"],
      channel,
    );
    // initialize handshake: experimental API is required for some approval fields.
    // The `initialized` notification MUST follow the initialize request or
    // every later request is rejected with "Not initialized".
    await session.sendRpc("initialize", buildInitializeParams());
    await session.writeNotification("initialized");
    if (resumeThreadId) {
      session.threadId = resumeThreadId;
      // sendRpc consumes nextRpcId synchronously - record it first so a fast
      // response can never miss the match.
      session.threadRpcId = nextRpcId;
      await session.sendRpc("thread/resume", buildThreadResumeParams(resumeThreadId, model));
      // Remember the model so send() can carry it per turn (Codex applies the
      // model on turn/start; a switch mid-thread just changes this field).
      session.model = model;
      return session;
    }
    // thread/start: every risky action must route back to us (approvalsReviewer
    // "user", approvalPolicy "untrusted").
    session.threadRpcId = nextRpcId;
    await session.sendRpc("thread/start", buildThreadStartParams(cwd, sandbox, model));
    session.model = model;
    return session;
  }

  /** Model pinned to the thread (updated on a mid-thread model switch). */
  model?: string;

  /** Switch the model for the NEXT turn without respawning (Codex applies it
   *  on turn/start). */
  setModel(model: string | undefined): void {
    this.model = model;
  }

  /** Send the next user turn on the started thread. */
  async send(text: string, images: CliImageInput[] = []): Promise<void> {
    const threadId = this.threadId;
    if (!threadId) throw new Error("codex thread not started yet");
    await this.sendRpc("turn/start", buildTurnStartParams(threadId, text, images, this.model));
  }

  /** True while the app-server process is alive. */
  get isAlive(): boolean {
    return this.handle != null;
  }

  /** Stop button: interrupt the running turn (pending cards resolve as declined). */
  async interrupt(): Promise<void> {
    const threadId = this.threadId;
    if (!threadId) return;
    await this.sendRpc("turn/interrupt", { threadId });
  }

  /** Answer a pending approval. Safe to call once per request id. */
  async respondApproval(id: number | string, decision: CodexDecision): Promise<void> {
    const key = String(id);
    if (this.responded.has(key)) return;
    this.responded.add(key);
    await this.writeLine(buildApprovalResponse(id, decision));
  }

  private async sendRpc(method: string, params?: unknown): Promise<number> {
    const id = nextRpcId++;
    await this.writeLine(rpcRequest(id, method, params));
    return id;
  }

  private async writeNotification(method: string, params?: unknown): Promise<void> {
    await this.writeLine(rpcNotification(method, params ?? {}));
  }

  private async writeLine(line: string): Promise<void> {
    const handle = this.handle;
    if (handle == null) throw new Error("codex session is not running");
    await native.cliAgentWrite(handle, line);
  }

  /** Stop the app-server and its process tree. Idempotent. */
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
    const parsed = parseCodexLine(line);
    if (!parsed) return;
    if (parsed.kind === "serverRequest") {
      if (isApprovalMethod(parsed.method)) {
        const summary = approvalSummary(parsed);
        this.handlers.onApproval?.(parsed, summary, (decision) => {
          void this.respondApproval(parsed.id as number | string, decision);
        });
        return;
      }
      if (parsed.method === "item/tool/requestUserInput" || parsed.method === "mcpServer/elicitation/request") {
        // v1: these need UI that doesn't exist yet — answer decline/cancel so
        // the turn isn't stuck waiting on a request nobody will read.
        const key = String(parsed.id);
        if (!this.responded.has(key)) {
          this.responded.add(key);
          void this.writeLine(rpcServerResponse(parsed.id as number | string, {
            decision: "decline",
          })).catch(() => undefined);
        }
        return;
      }
      return;
    }
    if (parsed.kind === "notification") {
      switch (parsed.method) {
        case "thread/started": {
          // Shape per docs: params.thread.id (legacy flat params.threadId too).
          const params = parsed.params as Record<string, unknown> | undefined;
          const nested = params?.["thread"] as Record<string, unknown> | undefined;
          const id = typeof nested?.["id"] === "string"
            ? (nested["id"] as string)
            : typeof params?.["threadId"] === "string"
              ? (params["threadId"] as string)
              : null;
          if (id) this.setThreadId(id);
          break;
        }
        case "serverRequest/resolved":
          this.handlers.onApprovalResolved?.();
          break;
        case "item/agentMessage/delta": {
          const delta = agentMessageDelta(parsed);
          if (delta) this.handlers.onText?.(delta);
          break;
        }
        case "item/completed": {
          const done = codexItemDone(parsed);
          if (done) this.handlers.onItemCompleted?.(done);
          break;
        }
        case "turn/completed":
          this.handlers.onTurnCompleted?.(turnCompletedUsage(parsed));
          break;
        case "turn/failed": {
          const err = (parsed.params as Record<string, unknown> | undefined)?.["error"];
          this.handlers.onTurnFailed?.(
            typeof (err as Record<string, unknown> | undefined)?.["message"] === "string"
              ? ((err as Record<string, unknown>)["message"] as string)
              : undefined,
          );
          break;
        }
        default:
          break;
      }
      return;
    }
    // Responses to our own requests: only the thread/start (resume) response
    // matters - its result.thread.id is the thread to drive.
    if (parsed.kind === "response" && parsed.id === this.threadRpcId) {
      const result = parsed.result as Record<string, unknown> | undefined;
      const thread = result?.["thread"] as Record<string, unknown> | undefined;
      if (typeof thread?.["id"] === "string") this.setThreadId(thread["id"] as string);
    }
  }

  private setThreadId(id: string): void {
    if (this.threadId === id) return;
    this.threadId = id;
    this.handlers.onThreadStarted?.(id);
  }
}
