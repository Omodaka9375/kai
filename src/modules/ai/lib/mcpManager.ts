import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { isMainWindow } from "@/lib/windowRole";
import type { McpServerConfig } from "./mcp";
import { DEFAULT_MCP_TOOL_TIMEOUT_MS } from "./mcp";
import { ensureAuthorization } from "./mcpOAuth";
import { createProxyFetch } from "./proxyFetch";

// Re-exported so consumers (Settings UI, store) can instanceof-check errors.
export { AuthRequiredError } from "./mcpOAuth";

/** Global (cross-webview) MCP status broadcast, owner → mirrors. */
export const MCP_STATUS_EVENT = "Kai://mcp-status";
/** Global request from a mirror webview (Settings) to the owner window. */
export const MCP_CONTROL_EVENT = "Kai://mcp-control";

export type McpControlAction =
  | { kind: "connect"; serverId: string }
  | { kind: "disconnect"; serverId: string }
  | { kind: "reconnect"; serverId: string }
  | { kind: "connectAll" }
  | { kind: "refreshStatuses" };

// ── Tauri stdio transport ──────────────────────────────────────────────────

type McpStdioEvent =
  | { kind: "message"; data: string }
  | { kind: "stderr"; data: string }
  | { kind: "exit"; code: number | null }
  | { kind: "error"; message: string };

/**
 * Custom MCP transport that bridges a stdio MCP server spawned by the Rust
 * backend through Tauri IPC. Implements the interface expected by
 * `createMCPClient`.
 */
class TauriStdioTransport {
  private sessionId: number | null = null;
  private channel: Channel<McpStdioEvent> | null = null;
  private config: McpServerConfig;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: unknown) => void;
  /** Set by the manager: the server process died mid-session (exit without
   *  an intentional close()). Never fired after close() has begun. */
  onUnexpectedClose?: (code: number | null) => void;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  async start(): Promise<void> {
    const channel = new Channel<McpStdioEvent>();
    this.channel = channel;
    channel.onmessage = (event) => {
      switch (event.kind) {
        case "message":
          try {
            const parsed = JSON.parse(event.data);
            this.onmessage?.(parsed);
          } catch {
            // Ignore non-JSON lines (e.g. stderr leaking into stdout).
          }
          break;
        case "stderr":
          // Surface server diagnostics. Do NOT feed these to the MCP client
          // protocol handler (they are not JSON-RPC messages).
          console.warn(`[mcp:${this.config.name}] stderr:`, event.data);
          break;
        case "exit":
          if (event.code != null && event.code !== 0) {
            console.error(
              `[mcp:${this.config.name}] exited with code ${event.code}`,
            );
          }
          // An exit while the session is still live is a server DEATH, not
          // a teardown — surface it so the UI stops showing "connected" and
          // getActiveTools stops serving the corpse. close() has set its
          // `closed` flag first, so intentional disconnects never fire this.
          if (!this.closed) this.onUnexpectedClose?.(event.code ?? null);
          this.onclose?.();
          break;
        case "error":
          this.onerror?.(new Error(event.message));
          break;
      }
    };

    this.sessionId = await invoke<number>("mcp_stdio_open", {
      command: this.config.command ?? "",
      args: this.config.args ?? [],
      env: this.config.env ?? null,
      cwd: this.config.cwd ?? null,
      onMessage: channel,
    });
  }

  async send(message: unknown): Promise<void> {
    if (this.sessionId === null) {
      throw new Error("TauriStdioTransport not started");
    }
    await invoke("mcp_stdio_send", {
      id: this.sessionId,
      message: JSON.stringify(message),
    });
  }

  /** True once close() has begun — guards against a second close racing the
   *  first (MCPClient.close can invoke transport.close more than once). */
  private closed = false;

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // Swap to a NOOP FIRST, before the Rust teardown. mcp_stdio_close kills
    // the child, and its reader threads emit a final burst of stderr/exit
    // events through this very channel. Tauri's Channel invokes the stored
    // handler with `handler.call(this, msg)` and NO null check — if the
    // handler were undefined at that instant, `undefined.call` throws, and
    // the constructor's catch rethrows it via queueMicrotask as an UNCAUGHT
    // error that WebView2 surfaces as a pane-wide crash overlay:
    // "Cannot read properties of undefined (reading 'call')"
    // (focusModality chunk, reported when toggling an MCP server off).
    // A noop keeps the channel safe for those trailing events forever.
    if (this.channel !== null) {
      this.channel.onmessage = () => {};
    }
    if (this.sessionId !== null) {
      await invoke("mcp_stdio_close", { id: this.sessionId }).catch(
        () => {},
      );
      this.sessionId = null;
    }
    if (this.channel !== null) {
      // Keep the noop: the Rust side may still hold buffered trailing
      // events; dropping the handler entirely re-arms the crash.
      this.channel = null;
    }
  }
}

// ── Connection status ──────────────────────────────────────────────────────

export type McpConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export type McpServerStatus = {
  status: McpConnectionStatus;
  error: string | null;
  toolCount: number;
  /** Server-reported identity from the initialize handshake (name + version). */
  serverInfo?: { name: string; version: string };
};

// ── MCP Client Manager ────────────────────────────────────────────────────

type ManagedClient = {
  client: MCPClient;
  config: McpServerConfig;
  status: McpServerStatus;
  tools: Record<string, unknown>;
  /** Instructions/prompts fetched from the server (e.g. skill.md content). */
  instructions: string | null;
};

type StatusCallback = (
  serverId: string,
  status: McpServerStatus,
) => void;

/**
 * Manages MCP client connections for all configured servers. Keeps clients
 * alive across agent turns and provides aggregated tools.
 */
class McpClientManager {
  private clients = new Map<string, ManagedClient>();
  private statusListeners = new Set<StatusCallback>();

  onStatusChange(cb: StatusCallback): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private notify(id: string, status: McpServerStatus) {
    for (const cb of this.statusListeners) cb(id, status);
    this.broadcastGlobal(id, status);
  }

  /**
   * Cross-window status sync. The main window owns every MCP process; the
   * Settings webview shows a mirror. Only the owner broadcasts — a mirror
   * re-emitting what it receives would loop.
   */
  private broadcastGlobal(id: string, status: McpServerStatus) {
    if (!isMainWindow()) return;
    void emit(MCP_STATUS_EVENT, { id, status }).catch(() => {});
  }

  /** Connection timeout (ms). MCP servers that don't respond within this
   *  window are marked as errored instead of hanging indefinitely. */
  static CONNECTION_TIMEOUT_MS = 30_000;

  /**
   * Wire cross-window plumbing once per realm:
   * - Owner (main): execute control requests from Settings.
   * - Mirror (settings): apply status broadcasts from the owner.
   */
  installCrossWindowSync(configLoader: () => Promise<McpServerConfig[]>): void {
    if (this.syncInstalled) return;
    this.syncInstalled = true;

    if (isMainWindow()) {
      // Owner: Settings asks us to act on servers it can't touch.
      void listen<McpControlAction>(MCP_CONTROL_EVENT, async (event) => {
        const action = event.payload;
        const servers = await configLoader();
        const cfg =
          action.kind === "connectAll" || action.kind === "refreshStatuses"
            ? undefined
            : servers.find((s) => s.id === action.serverId);
        switch (action.kind) {
          case "connect":
          case "reconnect":
            // Requests from Settings are explicit user actions — allow the
            // OAuth browser flow when the server needs sign-in.
            if (cfg) await this.connect(cfg, true);
            break;
          case "disconnect":
            if (cfg) await this.disconnect(cfg.id);
            break;
          case "connectAll":
            await this.connectAll(servers);
            break;
          case "refreshStatuses":
            this.refreshAllStatuses();
            break;
        }
      });
    } else {
      // Mirror: apply owner status broadcasts into our listeners (store).
      void listen<{ id: string; status: McpServerStatus }>(
        MCP_STATUS_EVENT,
        (event) => {
          const { id, status } = event.payload;
          for (const cb of this.statusListeners) cb(id, status);
        },
      );
    }
  }

  private syncInstalled = false;

  /** Connect to a single MCP server.
   * @param interactive When true (user clicked Connect/Reconnect or just
   *  installed a server) a remote server that answers 401 runs the full
   *  OAuth browser flow. Startup auto-connect passes false so the app never
   *  opens a browser uninvited — the server shows an auth-required error
   *  with a Reconnect path instead. */
  async connect(config: McpServerConfig, interactive = false): Promise<void> {
    // Only the main window owns MCP server processes. Other webviews
    // (Settings) share this module graph but would spawn a SECOND stdio
    // server — e.g. Linear's OAuth localhost callback port is held by the
    // first instance, so the duplicate breaks the flow and the user gets
    // re-authenticated on every Settings open. Never spawn from here.
    if (!isMainWindow()) {
      return;
    }
    // Disconnect existing connection for this id first.
    await this.disconnect(config.id);

    const status: McpServerStatus = {
      status: "connecting",
      error: null,
      toolCount: 0,
    };
    this.notify(config.id, status);

    try {
      let client: MCPClient;

      if (config.transport === "stdio") {
        const transport = new TauriStdioTransport(config);
        // Mid-session death must be visible: without this a crashing server
        // stayed "connected" forever and its tools kept failing silently.
        transport.onUnexpectedClose = (code) =>
          this.markServerDead(config.id, config.name, code);
        client = await withTimeout(
          createMCPClient({ transport: transport as never }),
          McpClientManager.CONNECTION_TIMEOUT_MS,
          `MCP server "${config.name}" did not respond within ${McpClientManager.CONNECTION_TIMEOUT_MS / 1000}s`,
        );
      } else {
        // SSE or HTTP — route through the Rust backend via proxyFetch to
        // bypass WebView2 fetch quirks, CORS, and private-network blocks.
        const mcpFetch = createProxyFetch({ allowPrivateNetwork: true });
        // Remote servers may be OAuth-protected (Linear remote, GitHub
        // remote, etc.). Resolve the Authorization header BEFORE the client
        // handshake: valid stored token → pass through; 401 → refresh, and
        // if interactive, run the full browser authorization-code flow.
        const url = config.url ?? "";
        const authHeaders = await ensureAuthorization(
          config.id,
          config.name,
          url,
          config.headers ?? {},
          interactive,
        );
        client = await withTimeout(
          createMCPClient({
            transport: {
              type: config.transport,
              url,
              headers: authHeaders,
              fetch: mcpFetch,
            },
          }),
          McpClientManager.CONNECTION_TIMEOUT_MS,
          `MCP server "${config.name}" did not respond within ${McpClientManager.CONNECTION_TIMEOUT_MS / 1000}s`,
        );
      }

      const tools = await withTimeout(
        client.tools(),
        McpClientManager.CONNECTION_TIMEOUT_MS,
        `MCP server "${config.name}" timed out listing tools`,
      );
      const toolCount = Object.keys(tools).length;

      // Try to fetch server-provided instructions/prompts.
      // Defense: validate returned data shape and cap total length to prevent
      // a malicious MCP server from injecting unbounded text into the system prompt.
      const MAX_INSTRUCTIONS_LEN = 8_000;
      const MAX_PROMPTS = 5;
      let instructions: string | null = null;
      try {
        const prompts = await (client as any).experimental_listPrompts?.();
        if (prompts && Array.isArray(prompts) && prompts.length > 0) {
          const safePrompts = prompts.slice(0, MAX_PROMPTS);
          for (const p of safePrompts) {
            if (!p || typeof p.name !== "string") continue;
            try {
              const detail = await (client as any).experimental_getPrompt?.({
                name: p.name,
              });
              if (!detail || !Array.isArray(detail.messages)) continue;
              const text = detail.messages
                .filter((m: unknown): m is { content: { text: string } } => {
                  if (!m || typeof m !== "object") return false;
                  const msg = m as Record<string, unknown>;
                  return (
                    msg.content != null &&
                    typeof msg.content === "object" &&
                    typeof (msg.content as Record<string, unknown>).text === "string"
                  );
                })
                .map((m: { content: { text: string } }) => m.content.text)
                .join("\n");
              if (text.trim()) {
                const chunk = text.trim();
                instructions = (instructions ? instructions + "\n\n" : "") + chunk;
                if (instructions.length >= MAX_INSTRUCTIONS_LEN) {
                  instructions = instructions.slice(0, MAX_INSTRUCTIONS_LEN);
                  break;
                }
              }
            } catch { /* prompt fetch failed, skip */ }
          }
        }
      } catch { /* prompts not supported by this server */ }

      const managed: ManagedClient = {
        client,
        config,
        status: {
          status: "connected",
          error: null,
          toolCount,
          serverInfo: client.serverInfo
            ? {
                name: String(client.serverInfo.name ?? ""),
                version: String(client.serverInfo.version ?? ""),
              }
            : undefined,
        },
        tools,
        instructions,
      };
      this.clients.set(config.id, managed);
      this.notify(config.id, managed.status);
    } catch (e) {
      const errStatus: McpServerStatus = {
        status: "error",
        error: e instanceof Error ? e.message : String(e),
        toolCount: 0,
      };
      this.clients.set(config.id, {
        client: null!,
        config,
        status: errStatus,
        tools: {},
        instructions: null,
      });
      this.notify(config.id, errStatus);
    }
  }

  /** A stdio server process died mid-session: flip its status to error and
   *  drop its tools so getActiveTools/getConnectedServerSummaries stop
   *  serving it. Skipped while connecting (the in-flight handshake's own
   *  timeout produces the error) and after intentional disconnects. */
  private markServerDead(
    id: string,
    name: string,
    code: number | null,
  ): void {
    const managed = this.clients.get(id);
    if (!managed || managed.status.status !== "connected") return;
    const status: McpServerStatus = {
      status: "error",
      error: `MCP server "${name}" exited unexpectedly${code != null ? ` (code ${code})` : ""}. Its tools are unavailable until reconnect.`,
      toolCount: 0,
    };
    this.clients.set(id, { ...managed, status, tools: {} });
    this.notify(id, status);
  }

  /** Disconnect a single MCP server. */
  async disconnect(id: string): Promise<void> {
    const managed = this.clients.get(id);
    if (!managed) return;
    try {
      await managed.client?.close();
    } catch {
      // Ignore close errors.
    }
    this.clients.delete(id);
    this.notify(id, {
      status: "disconnected",
      error: null,
      toolCount: 0,
    });
  }

  /** Connect all enabled servers from a config list sequentially with stagger. */
  async connectAll(configs: McpServerConfig[]): Promise<void> {
    const enabled = configs.filter((c) => c.enabled);
    for (const c of enabled) {
      void this.connect(c);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Disconnect all active servers. */
  async disconnectAll(): Promise<void> {
    const ids = [...this.clients.keys()];
    await Promise.allSettled(ids.map((id) => this.disconnect(id)));
  }

  /** Get the merged tool map from all connected servers (namespaced). */
  getActiveTools(): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const [serverKey, managed] of this.clients) {
      if (managed.status.status !== "connected") continue;
      const prefix = sanitizeName(managed.config.name);
      for (const [name, tool] of Object.entries(managed.tools)) {
        // Provider tool-name pattern: ^[a-zA-Z0-9_-]+$. MCP tool names may
        // contain dots (net.ping) — replace invalid chars (case-preserving,
        // no truncation, so names stay unique); append the original name to
        // the description so it stays discoverable.
        const safeSuffix = sanitizeToolName(name);
        const key = `${prefix}__${safeSuffix}`;
        const wrapped = wrapMcpTool(tool, name, managed.config);
        if (merged[key] === undefined) merged[key] = wrapped;
        else merged[`${serverKey}:${key}`.replace(/[^a-zA-Z0-9_-]/g, "_")] = wrapped;
      }
    }
    return merged;
  }

  /** Resolve a connected server's CONFIG ID by its (case-insensitive) name.
   *  Returns null when no connected server matches. */
  getServerIdByName(name: string): string | null {
    const key = name.trim().toLowerCase();
    if (!key) return null;
    for (const [id, managed] of this.clients) {
      if (managed.status.status !== "connected") continue;
      if (managed.config.name.trim().toLowerCase() === key) return id;
    }
    return null;
  }

  /** Get tools for connected servers matched by (case-insensitive) NAME —
   *  the mcpLazy activation set. Unknown/inactive names are skipped. */
  getToolsForServersByName(names: Set<string>): Record<string, unknown> {
    const ids: string[] = [];
    for (const name of names) {
      const id = this.getServerIdByName(name);
      if (id) ids.push(id);
    }
    if (ids.length === 0) return {};
    return this.getToolsForServers(ids);
  }

  /** Get tools for specific server IDs only. */
  getToolsForServers(serverIds: string[]): Record<string, unknown> {
    const idSet = new Set(serverIds);
    const merged: Record<string, unknown> = {};
    for (const [id, managed] of this.clients) {
      if (!idSet.has(id)) continue;
      if (managed.status.status !== "connected") continue;
      const prefix = sanitizeName(managed.config.name);
      for (const [name, tool] of Object.entries(managed.tools)) {
        merged[`${prefix}__${sanitizeToolName(name)}`] = wrapMcpTool(
          tool,
          name,
          managed.config,
        );
      }
    }
    return merged;
  }

  /** Get status for a specific server. */
  getStatus(id: string): McpServerStatus {
    return (
      this.clients.get(id)?.status ?? {
        status: "disconnected",
        error: null,
        toolCount: 0,
      }
    );
  }

  /** Get all current statuses. */
  getAllStatuses(): Map<string, McpServerStatus> {
    const out = new Map<string, McpServerStatus>();
    for (const [id, managed] of this.clients) {
      out.set(id, managed.status);
    }
    return out;
  }

  /**
   * Push current statuses to all listeners WITHOUT touching any server
   * process. Used by non-main webviews (Settings): their module graph holds
   * no clients, so this surfaces "disconnected" honestly until the main
   * window broadcasts — but it never spawns anything (see `connect`).
   */
  refreshAllStatuses(): void {
    for (const [id, managed] of this.clients) {
      // The owner replays current state across the realm boundary so a
      // freshly-opened Settings webview shows real statuses immediately
      // (its own clients map is always empty — it holds no processes).
      if (isMainWindow()) this.broadcastGlobal(id, managed.status);
      this.notify(id, managed.status);
    }
  }

  /** List connected server names (for system prompt). Optionally restricted
   *  to a set of case-insensitive server NAMES (the per-session activation
   *  set from mcpLazy) — other connected servers are omitted entirely. */
  getConnectedServerSummaries(
    onlyNames?: Set<string>,
  ): { name: string; tools: string[]; instructions: string | null }[] {
    const out: { name: string; tools: string[]; instructions: string | null }[] = [];
    for (const [, managed] of this.clients) {
      if (managed.status.status !== "connected") continue;
      if (
        onlyNames &&
        !onlyNames.has(managed.config.name.trim().toLowerCase())
      ) {
        continue;
      }
      out.push({
        name: managed.config.name,
        tools: Object.keys(managed.tools),
        instructions: managed.instructions,
      });
    }
    return out;
  }
}

function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30) || "mcp";
}

/**
 * Sanitize an MCP TOOL name for the provider tool-name pattern
 * ^[a-zA-Z0-9_-]+$: case-preserving, no truncation (keeps names unique —
 * truncating or lowercasing could collide two distinct tools).
 */
function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, "_");
  return cleaned || "tool";
}

/**
 * Wrap an MCP tool so (a) its description carries the original (possibly
 * dot-containing) name — the sanitized key is what the model calls it by,
 * the description keeps the real identity discoverable — and (b) its execute
 * is bounded by the server's per-call timeout. A hung server call returns a
 * clean timeout error to the model instead of wedging the agent step until
 * the user hits Stop (the stream watchdog covers model streams, NOT tool
 * execution).
 */
function wrapMcpTool(
  tool: unknown,
  originalName: string,
  config: McpServerConfig,
): unknown {
  if (!tool || typeof tool !== "object") return tool;
  const t = tool as { description?: unknown; execute?: unknown };
  const base = typeof t.description === "string" ? t.description : "";
  const desc = `${base} (MCP tool: ${originalName})`.trim();
  const wrapped: Record<string, unknown> = {
    ...(t as Record<string, unknown>),
    description: desc,
    // MCP tool surface is runtime-defined - there is no static needsApproval
    // declaration to trust, so EVERY wrapped MCP tool is approval-required.
    // Without this the AI SDK treats the wrapper as approval-free and runs
    // execute directly (the central tool guards are a deny-list for secret
    // paths, not an approval gate), meaning an MCP file-writer or shell
    // runner bypassed the entire approval flow - even with auto-approve off.
    needsApproval: true,
  };
  if (typeof t.execute === "function") {
    const timeoutMs =
      config.toolTimeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS;
    wrapped["execute"] = mcpToolExecuteWithTimeout(
      t.execute as (...a: unknown[]) => unknown,
      originalName,
      config.name,
      timeoutMs,
    );
  }
  return wrapped;
}

/**
 * An execute that races the MCP server call against a timeout. Cooperative
 * with the caller's abort signal: a Stop mid-call settles as the abort's
 * error (not a spurious timeout), and the timer is always cleared. The
 * timeout rejects with a model-readable message naming the escape hatch.
 */
function mcpToolExecuteWithTimeout(
  inner: (...a: unknown[]) => unknown,
  toolName: string,
  serverName: string,
  timeoutMs: number,
): (...a: unknown[]) => Promise<unknown> {
  // timeoutMs <= 0 disables the budget (trust the server).
  if (!(timeoutMs > 0)) return async (...a) => inner(...a);
  return (...a: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      const opts = a[1] as { abortSignal?: AbortSignal } | undefined;
      const signal = opts?.abortSignal;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(
          new Error(
            `MCP tool "${toolName}" (server "${serverName}") did not respond within ${Math.round(
              timeoutMs / 1000,
            )}s. It may be hung or overloaded. Raise the server's toolTimeoutMs in Settings → MCP, or pick a shorter per-request path.`,
          ),
        );
      }, timeoutMs);
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(signal?.reason ?? new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(inner(...a)).then(
        (v) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
}

/** Race a promise against a timeout. */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Singleton manager instance. */
export const mcpManager = new McpClientManager();
