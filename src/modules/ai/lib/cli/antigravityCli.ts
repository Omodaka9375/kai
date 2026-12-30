import { Channel } from "@tauri-apps/api/core";
import { native, type CliAgentEvent } from "@/modules/ai/lib/native";
import type { CliImageInput } from "./cliInput";
import type { ProviderId } from "@/modules/ai/config";
import { cliModelAlias } from "../cliTurn";

/**
 * Antigravity CLI (`agy acp`, Agent Client Protocol over stdio JSON-RPC).
 *
 * Google's subscription-backed agent CLI (personal accounts moved off
 * Gemini CLI 2026-06-18). Long-lived child process over plain stdio pipes
 * (no PTY), one JSON-RPC message per line. The spike (2026-12-20, agy
 * 1.6.1) verified: initialize / session/new, session/prompt turns,
 * session/request_permission for write + run_command, cross-process
 * session/load resume, session/cancel, set_config_option model +
 * thought_level, and usage on the prompt response.
 *
 * Auth: the user's interactive `agy` login, cached by the CLI itself.
 * GOOGLE_API_KEY / GEMINI_API_KEY are scrubbed by Rust (cli_agent.rs)
 * so the CLI bills the subscription, never an API key.
 *
 * FS capabilities are declared FALSE: agy applies edits through its own
 * tool calls (each permission-gated), so the host must not also claim
 * to do file IO.
 */

export interface AcpAgentInfo {
  name?: string;
  version?: string;
}

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: AcpUsage;
  denialCount?: number;
}

export type AntigravityDecision = "allow_once" | "allow_always" | "reject_once" | "reject_always";

/** One approval option offered by `session/request_permission`. */
export interface AcpPermissionOption {
  optionId: string;
  kind: AntigravityDecision;
  name: string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    kind?: string;
    title?: string;
    locations?: Array<{ path: string; line?: number }>;
    rawInput?: Record<string, unknown>;
  };
  options: AcpPermissionOption[];
}

/** One completed ACP tool call (activity row). */
export interface AntigravityToolDone {
  toolCallId: string;
  toolName: string;
  label: string;
  detail?: string;
  isError?: boolean;
  output?: string;
}

export interface AntigravitySessionHandlers {
  onTextDelta?: (text: string) => void;
  onThought?: (text: string) => void;
  onToolDone?: (done: AntigravityToolDone) => void;
  /** Approval card flow: the driver registers the card and answers via the callback. */
  onPermission?: (req: AcpPermissionRequest, respond: (decision: AntigravityDecision) => void) => void;
  onSessionStarted?: (id: string) => void;
  onTurnEnd?: (result: AcpPromptResult) => void;
  onError?: (message: string) => void;
}

export interface AntigravitySessionOpts {
  sessionId: string;
  cwd: string;
  /** ACP provider id (one of ACP_PROVIDER_SPECS; antigravity-cli was the
   *  original - the session itself is provider-agnostic ACP). */
  provider: string;
  /** KAI model id (provider-prefixed, e.g. antigravity-cli-helium-high). */
  model: string;
  /** Resume a previously persisted session id (session/load), else session/new. */
  resumeSessionId?: string;
  /** KAI tool-input parts to render into the prompt block (unused by ACP; prompt is content blocks). */
  toolInput?: unknown;
  /** Trust + approval gate, bound by the caller to effectiveSessionAutoApprove. */
  shouldAutoApprove: () => boolean;
  images?: CliImageInput[];
  handlers: AntigravitySessionHandlers;
}

interface AcpMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** Build a JSON-RPC request line. */
export function acpRequest(id: number, method: string, params?: unknown): string {
  return JSON.stringify(params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params });
}

/** Build a JSON-RPC notification line. */
export function acpNotify(method: string, params?: unknown): string {
  return JSON.stringify(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
}

/** Build a JSON-RPC response line (for client -> agent requests). */
export function acpResponse(id: number | string, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

const DECISION_KINDS: ReadonlySet<string> = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

/** Parse one line of ACP stdout into a normalized event. Unknown lines -> null. */
export function parseAcpLine(line: string): AcpMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as AcpMessage;
    if (typeof parsed !== "object" || parsed === null || parsed.jsonrpc !== "2.0") return null;
    return parsed;
  } catch {
    return null;
  }
}

function parsePermissionRequest(params: Record<string, unknown>): AcpPermissionRequest | null {
  const sessionId = params.sessionId;
  const toolCall = params.toolCall as Record<string, unknown> | undefined;
  if (typeof sessionId !== "string" || !toolCall || typeof toolCall.toolCallId !== "string") return null;
  const options = Array.isArray(params.options)
    ? params.options
        .map((o): AcpPermissionOption | null => {
          const opt = o as Record<string, unknown>;
          if (typeof opt.optionId !== "string" || typeof opt.name !== "string") return null;
          if (typeof opt.kind !== "string" || !DECISION_KINDS.has(opt.kind)) return null;
          return { optionId: opt.optionId, kind: opt.kind as AntigravityDecision, name: opt.name };
        })
        .filter((o): o is AcpPermissionOption => o !== null)
    : [];
  if (options.length === 0) return null;
  return {
    sessionId,
    toolCall: {
      toolCallId: toolCall.toolCallId,
      kind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
      title: typeof toolCall.title === "string" ? toolCall.title : undefined,
      locations: Array.isArray(toolCall.locations)
        ? toolCall.locations
            .map((l): { path: string; line?: number } | null => {
              const loc = l as Record<string, unknown>;
              return typeof loc.path === "string" ? { path: loc.path, line: typeof loc.line === "number" ? loc.line : undefined } : null;
            })
            .filter((l): l is { path: string; line?: number } => l !== null)
        : undefined,
      rawInput: toolCall.rawInput && typeof toolCall.rawInput === "object" ? (toolCall.rawInput as Record<string, unknown>) : undefined,
    },
    options,
  };
}

/** Display label + detail for a permission card, from the tool call. */
/** Live agy 1.6.1 rawInput fields (verified 2026-12-20 shape capture):
 *  write_file: { Content, Overwrite, Path }; run_command: { CommandLine,
 *  WaitMsBeforeAsync, toolSummary }. Locations carry the path too. */
export function acpPermissionLabel(req: AcpPermissionRequest): { label: string; detail: string } {
  const raw = req.toolCall.rawInput ?? {};
  const cmd = typeof raw.CommandLine === "string" ? raw.CommandLine : typeof raw.command === "string" ? raw.command : "";
  const uri = typeof raw.Uri === "string" ? raw.Uri : typeof raw.uri === "string" ? raw.uri : "";
  const target =
    typeof raw.Path === "string"
      ? raw.Path
      : typeof raw.TargetFile === "string"
        ? raw.TargetFile
        : typeof raw.targetFile === "string"
          ? raw.targetFile
          : (req.toolCall.locations?.[0]?.path ?? "");
  switch (req.toolCall.kind) {
    case "execute":
      return { label: "Run command", detail: cmd || req.toolCall.title || "" };
    case "edit":
      return { label: "Edit file", detail: target || req.toolCall.title || "" };
    case "read":
      return { label: "Read file", detail: target || req.toolCall.title || "" };
    case "fetch":
      return { label: "Fetch URL", detail: uri || req.toolCall.title || "" };
    case "search":
      return { label: "Search", detail: req.toolCall.title || "" };
    default:
      return { label: req.toolCall.title || req.toolCall.kind || "Tool", detail: target || cmd || uri };
  }
}

/** Start-of-call label/detail from a tool_call or tool_call_update payload
 *  (live agy 1.6.1: { toolCallId, name, args, status, kind, title, locations,
 *  rawInput }). Detail prefers rawInput CommandLine/Path, then locations. */
export function acpToolCallStart(update: Record<string, unknown>): { toolName: string; label: string; detail?: string } {
  const kind = typeof update.kind === "string" ? update.kind : "tool";
  const raw = (update.rawInput as Record<string, unknown> | undefined) ?? {};
  const title = typeof update.title === "string" ? update.title : undefined;
  const locations = Array.isArray(update.locations) ? update.locations : [];
  const firstPath = locations.find((l): l is { path: string } => !!l && typeof (l as Record<string, unknown>).path === "string")?.path;
  const cmd = typeof raw.CommandLine === "string" ? raw.CommandLine : typeof raw.command === "string" ? raw.command : undefined;
  const path = typeof raw.Path === "string" ? raw.Path : firstPath;
  switch (kind) {
    case "execute":
      return { toolName: "agy-execute", label: "Run command", detail: cmd ?? title };
    case "edit":
      return { toolName: "agy-edit", label: "Edit file", detail: path ?? title };
    case "read":
      return { toolName: "agy-read", label: "Read file", detail: path ?? title };
    case "fetch":
      return { toolName: "agy-fetch", label: "Fetch URL", detail: title };
    case "search":
      return { toolName: "agy-search", label: "Search", detail: title };
    default:
      return { toolName: "agy-tool", label: title ?? kind, detail: cmd ?? path ?? title };
  }
}

/** Capped output excerpt from a completed tool_call_update (rawOutput.output
 *  string, or nested content text blocks). */
export function acpToolCallOutput(update: Record<string, unknown>): string | undefined {
  const rawOutput = update.rawOutput as Record<string, unknown> | undefined;
  if (typeof rawOutput?.output === "string") return rawOutput.output.slice(0, 2000) || undefined;
  const content = Array.isArray(update.content) ? update.content : [];
  const text = content
    .map((c) => {
      const inner = (c as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined;
      return inner?.type === "text" && typeof inner.text === "string" ? inner.text : typeof (c as Record<string, unknown> | undefined)?.text === "string" ? ((c as Record<string, unknown>).text as string) : "";
    })
    .filter(Boolean)
    .join("\n");
  return text.slice(0, 2000) || undefined;
}

/** Per-provider ACP facts for the generalized session (T3 parity
 *  2026-12-28: OpenCode / Copilot / Kiro / Pi / Muse ride the same
 *  Agent Client Protocol adapter antigravity-cli pioneered). `models`
 *  maps a KAI model alias to the CLI's model id; empty = the CLI default. */
interface AcpProviderSpec {
  /** Provider id for the Rust spawn bridge (program_for in cli_agent.rs). */
  provider: ProviderId;
  /** Spawn argv (after the program). All of these CLIs expose `acp`. */
  argv: string[];
  /** Model alias -> CLI model id (no configId/thought_level split). */
  models: (alias: string) => string | null;
}

export const ACP_PROVIDER_SPECS: Record<string, AcpProviderSpec> = {
  "antigravity-cli": {
    provider: "antigravity-cli",
    argv: ["acp"],
    models: (alias) => antigravityConfigFor(alias)?.model ?? null,
  },
  "opencode-cli": {
    provider: "opencode-cli",
    argv: ["acp"],
    models: (alias) => acpAutoModel(alias, "opencode-cli-"),
  },
  "copilot-cli": {
    provider: "copilot-cli",
    argv: ["acp"],
    models: (alias) => acpAutoModel(alias, "copilot-cli-"),
  },
  "kiro-cli": {
    provider: "kiro-cli",
    argv: ["acp"],
    models: (alias) => acpAutoModel(alias, "kiro-cli-"),
  },
  "pi-cli": {
    provider: "pi-cli",
    argv: ["acp"],
    models: (alias) => acpAutoModel(alias, "pi-cli-"),
  },
  "muse-cli": {
    provider: "muse-cli",
    argv: ["acp"],
    models: (alias) => acpAutoModel(alias, "muse-cli-"),
  },
};

/** Resolve a CLI model alias: strip the provider prefix, and treat the
 *  "auto" alias as "no explicit model" (null) - pinning the literal "auto"
 *  via session/set_config_option is not a real model id. */
function acpAutoModel(alias: string, prefix: string): string | null {
  const m = alias.replace(new RegExp(`^${prefix}`), "");
  return m && m !== "auto" ? m : null;
}
export function antigravityConfigFor(modelId: string): { model: string; thoughtLevel: "low" | "medium" | "high" } | null {
  const alias = cliModelAlias(modelId);
  if (!alias) return null;
  // alias: "helium-high" | "hydrogen-xhigh" | ...
  const dash = alias.lastIndexOf("-");
  if (dash <= 0) return null;
  const family = alias.slice(0, dash);
  const level = alias.slice(dash + 1);
  const model = family === "helium" ? "gemini-helium" : family === "hydrogen" ? "gemini-4-hydrogen" : null;
  if (!model) return null;
  return { model, thoughtLevel: level === "xhigh" || level === "high" ? "high" : level === "low" ? "low" : "medium" };
}

export class AntigravityCliSession {
  private readonly opts: AntigravitySessionOpts;
  private readonly handlers: AntigravitySessionHandlers;
  private nextId = 1;
  private pending = new Map<number, { resolve: (msg: AcpMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> | null }>();
  private handle: number | null = null;
  private sessionId: string | null = null;
  private started = false;
  private dead = false;
  /** Set by an intentional kill() so a rejected in-flight prompt does not
   *  surface as an error line in the transcript. */
  private stopping = false;
  private denialCount = 0;
  /** toolCallId -> display name (for potential diagnostics; not surfaced). */
  /** toolCallId -> { label, detail, toolName } captured at tool_call start. */
  private readonly pendingToolCalls = new Map<string, { toolName: string; label: string; detail?: string }>();
  private readonly approvalWaits = new Set<() => void>();

  constructor(opts: AntigravitySessionOpts) {
    this.opts = opts;
    this.handlers = opts.handlers;
  }

  /** ACP provider id this session drives (from opts.provider). */
  private get acpProvider(): string {
    return this.opts.provider;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Generalized ACP spawn (T3 parity 2026-12-28): the spec table carries
    // the provider id + argv; antigravity-cli is one entry among six.
    const spec = ACP_PROVIDER_SPECS[this.acpProvider];
    if (!spec) throw new Error(`No ACP spec for provider: ${this.acpProvider}`);
    try {
      const channel = new Channel<CliAgentEvent>();
      channel.onmessage = (event) => this.onEvent(event);
      this.handle = await native.cliAgentSpawn(
        spec.provider,
        this.opts.cwd,
        spec.argv,
        channel,
      );
    } catch (err) {
      this.dead = true;
      this.handlers.onError?.(err instanceof Error ? err.message : String(err));
      throw err;
    }
    try {
      const init = await this.rpc("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "kai", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      if (init.error) throw new Error(init.error.message ?? `${this.acpProvider} initialize failed`);
      // antigravity-cli maps to configId+thought_level; the others take a
      // plain model id via the same config option (best-effort, below).
      const config = antigravityConfigFor(this.opts.model);
      if (!config && this.acpProvider === "antigravity-cli")
        throw new Error(`Unknown Antigravity model: ${this.opts.model}`);

      if (this.opts.resumeSessionId) {
        try {
          const loaded = await this.rpc("session/load", { sessionId: this.opts.resumeSessionId, cwd: this.opts.cwd });
          // A non-error load means the thread resumed. The spec-shaped
          // LoadSessionResponse carries no sessionId, so keep the requested
          // id rather than falling through to session/new (which would
          // overwrite the stored id and silently start a fresh thread).
          if (!loaded.error) {
            this.sessionId =
              typeof loaded.result?.sessionId === "string"
                ? loaded.result.sessionId
                : this.opts.resumeSessionId;
            this.handlers.onSessionStarted?.(this.sessionId);
          }
        } catch {
          /* fall through to session/new */
        }
      }
      if (!this.sessionId) {
        const created = await this.rpc("session/new", { cwd: this.opts.cwd });
        if (created.error) throw new Error(created.error.message ?? `${this.acpProvider} session/new failed`);
        const sid = created.result?.sessionId;
        if (typeof sid !== "string") throw new Error(`${this.acpProvider} session/new returned no sessionId`);
        this.sessionId = sid;
        this.handlers.onSessionStarted?.(sid);
      }
      // Pin model + thinking after session creation (spike verified).
      // Best-effort: a rejected config option (e.g. older agy without
      // thought_level, or an ACP CLI with a different config vocabulary)
      // must not kill a usable session - the turn still runs.
      const spec = ACP_PROVIDER_SPECS[this.acpProvider]!;
      const modelValue = config?.model ?? spec.models(this.opts.model) ?? undefined;
      if (modelValue) {
        // Best-effort with a short timeout: an ACP CLI that does not know
        // this method must not block session start for the full RPC timeout.
        await this.rpc("session/set_config_option", { sessionId: this.sessionId, configId: "model", value: modelValue }, 5_000).catch(() => {});
      }
      if (config) {
        await this.rpc("session/set_config_option", { sessionId: this.sessionId, configId: "thought_level", value: config.thoughtLevel }, 5_000).catch(() => {});
      }
    } catch (err) {
      this.dead = true;
      this.handlers.onError?.(err instanceof Error ? err.message : String(err));
      await this.kill();
      throw err;
    }
  }

  async sendTurn(text: string, images: CliImageInput[] = []): Promise<void> {
    if (!this.sessionId || this.dead) {
      // A dead session must still settle the turn, or the UI stays busy
      // forever (the driver's running flag never clears).
      if (!this.stopping) this.handlers.onError?.(`${this.acpProvider} session is not running`);
      return;
    }
    this.denialCount = 0;
    const prompt: Array<Record<string, unknown>> = [{ type: "text", text }];
    for (const image of images) {
      prompt.push({ type: "image", data: image.data, mimeType: image.mediaType });
    }
    try {
      // No timeout on the prompt: an agentic turn can run for many minutes,
      // and a frontend timeout would leave the agent still working while
      // the next prompt hits ACP's "prompt already running" rejection.
      const res = await this.rpc("session/prompt", { sessionId: this.sessionId, prompt }, 0);
      if (res.error) {
        this.handlers.onError?.(res.error.message ?? `${this.acpProvider} turn failed`);
        // Error response is not a completed turn - no handleTurnEnd, so the
        // bridge does not mark the turn finished on a failed prompt.
        return;
      }
      if (res.result) {
        this.handlers.onTurnEnd?.({
          stopReason: typeof res.result.stopReason === "string" ? res.result.stopReason : undefined,
          usage: res.result.usage as AcpUsage | undefined,
          denialCount: this.denialCount,
        });
      }
    } catch (err) {
      if (!this.stopping) this.handlers.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  async cancel(): Promise<void> {
    if (this.sessionId && !this.dead) {
      this.notify("session/cancel", { sessionId: this.sessionId });
    }
  }

  get isDead(): boolean {
    return this.dead;
  }

  async kill(): Promise<void> {
    this.stopping = true;
    this.dead = true;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("agy session killed"));
    }
    this.pending.clear();
    this.wakeApprovals();
    if (this.handle) {
      await native.cliAgentKill(this.handle).catch(() => {});
      this.handle = null;
    }
  }

  async dispose(): Promise<void> {
    await this.kill();
  }

  private async rpc(method: string, params: unknown, timeoutMs = 300_000): Promise<AcpMessage> {
    if (!this.handle || this.dead) throw new Error("agy session not started");
    const id = this.nextId++;
    const promise = new Promise<AcpMessage>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`agy ${method} timed out`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
    });
    await native.cliAgentWrite(this.handle, acpRequest(id, method, params));
    return promise;
  }

  private notify(method: string, params?: unknown): void {
    if (!this.handle || this.dead) return;
    void native.cliAgentWrite(this.handle, acpNotify(method, params)).catch(() => {});
  }

  private wakeApprovals(): void {
    for (const wake of this.approvalWaits) wake();
    this.approvalWaits.clear();
  }

  private onEvent(event: CliAgentEvent): void {
    if (event.kind === "exit") {
      this.dead = true;
      this.wakeApprovals();
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error("agy exited"));
      }
      this.pending.clear();
      // Reap the exited child's handle so it does not linger in the Rust
      // CliAgentState map (holding stdin + the Windows Job handle) until
      // app exit.
      if (this.handle) {
        void native.cliAgentKill(this.handle).catch(() => {});
        this.handle = null;
      }
      return;
    }
    if (event.kind === "stderr") {
      // stderr is diagnostic only: the new ACP CLIs are Node/npm shims that
      // routinely print warnings. Routing it to onError would settle the
      // turn and wedge the session (the driver's running flag never clears).
      return;
    }
    const msg = parseAcpLine(event.line);
    if (!msg) return;
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id as number);
      if (p) {
        this.pending.delete(msg.id as number);
        if (p.timer) clearTimeout(p.timer);
        p.resolve(msg);
      }
      return;
    }
    if (msg.method === "session/request_permission") {
      void this.handlePermission(msg.id as number | string, msg.params ?? {});
      return;
    }
    if (msg.method === "session/update") {
      this.handleUpdate(msg.params?.update as Record<string, unknown> | undefined);
      return;
    }
    // Any other agent -> client request must be answered, or the agent
    // blocks on it forever (its prompt never completes).
    if (msg.id != null && msg.method && this.handle && !this.dead) {
      void native
        .cliAgentWrite(
          this.handle,
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }),
        )
        .catch(() => {});
    }
  }

  private handleUpdate(update: Record<string, unknown> | undefined): void {
    if (!update) return;
    const kind = update.sessionUpdate as string | undefined;
    if (kind === "agent_message_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      if (content?.type === "text" && typeof content.text === "string") this.handlers.onTextDelta?.(content.text);
      return;
    }
    if (kind === "agent_thought_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      if (content?.type === "text" && typeof content.text === "string") this.handlers.onThought?.(content.text);
      return;
    }
    if (kind === "tool_call") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!id) return;
      const start = acpToolCallStart(update);
      this.pendingToolCalls.set(id, start);
      return;
    }
    if (kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!id || (update.status !== "completed" && update.status !== "failed")) return;
      const start = this.pendingToolCalls.get(id) ?? acpToolCallStart(update);
      this.pendingToolCalls.delete(id);
      const output = acpToolCallOutput(update);
      this.handlers.onToolDone?.({
        toolCallId: id,
        toolName: start.toolName,
        label: start.label,
        detail: start.detail,
        isError: update.status === "failed",
        output,
      });
    }
  }

  private async handlePermission(id: number | string, params: Record<string, unknown>): Promise<void> {
    const req = parsePermissionRequest(params);
    if (!req) {
      this.respondPermission(id, "reject_once", []);
      return;
    }
    if (this.opts.shouldAutoApprove()) {
      // Prefer allow_always when offered (one card suppresses repeats this
      // session - same semantics as the Claude `acceptEdits` path);
      // fall back to allow_once, then the first offered option.
      const allow =
        req.options.find((o) => o.kind === "allow_always") ??
        req.options.find((o) => o.kind === "allow_once") ??
        req.options[0];
      if (allow) this.respondPermission(id, allow.kind, req.options);
      return;
    }
    let settled = false;
    const wake = () => {
      if (settled) return;
      settled = true;
      this.respondPermission(id, "reject_once", req.options);
    };
    this.approvalWaits.add(wake);
    this.handlers.onPermission?.(req, (decision) => {
      if (settled) return;
      settled = true;
      this.approvalWaits.delete(wake);
      if (decision === "reject_once" || decision === "reject_always") this.denialCount += 1;
      this.respondPermission(id, decision, req.options);
    });
  }

  private respondPermission(id: number | string, decision: AntigravityDecision, options: AcpPermissionOption[]): void {
    if (!this.handle || this.dead) return;
    const rejecting = decision === "reject_once" || decision === "reject_always";
    const chosen = options.find((o) => o.kind === decision)
      ?? (rejecting
        ? options.find((o) => o.kind === "reject_once" || o.kind === "reject_always")
        : options.find((o) => o.kind.startsWith("allow")))
      ?? (!rejecting ? options[0] : undefined);
    if (!chosen) {
      if (rejecting && this.handle && !this.dead) {
        void native.cliAgentWrite(
          this.handle,
          acpResponse(id, { outcome: { outcome: "cancelled" } }),
        ).catch(() => {});
      }
      return;
    }
    void native.cliAgentWrite(
      this.handle,
      acpResponse(id, { outcome: { outcome: "selected", optionId: chosen.optionId } }),
    ).catch(() => {});
  }
}
