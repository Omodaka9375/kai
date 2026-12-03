/**
 * Per-session deferred MCP tool loading (2026-12-03 input-spend fix).
 *
 * Every connected MCP server's full tool schemas ride EVERY request today
 * (easily 15-30k tokens per step with a few servers attached) even when the
 * turn never touches them. This module tracks which MCP servers the model
 * ACTIVATED for the current session; transport.ts ships only those servers'
 * tool schemas, and the system prompt lists the rest by NAME with a pointer
 * to the `mcp_use_server` tool. Activating is one cheap auto-execute call;
 * activation persists for the session (until deactivated or session deleted).
 */

const activeServers = new Map<string, Set<string>>();

/** Server names are matched case-insensitively (the store keeps them unique
 *  that way already — see mcpTools's idempotency check). */
function norm(name: string): string {
  return name.trim().toLowerCase();
}

/** True when the session has at least one activated MCP server. */
export function sessionHasActiveMcp(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return (activeServers.get(sessionId)?.size ?? 0) > 0;
}

/** The activated server NAMES for a session (normalized, lowercase). */
export function getSessionMcpServers(sessionId: string | null | undefined): Set<string> {
  if (!sessionId) return new Set();
  return activeServers.get(sessionId) ?? new Set();
}

/** Activate one server for the session. Returns the normalized name. */
export function activateMcpServerForSession(sessionId: string, name: string): string {
  const key = norm(name);
  let set = activeServers.get(sessionId);
  if (!set) {
    set = new Set();
    activeServers.set(sessionId, set);
  }
  set.add(key);
  return key;
}

/** Deactivate one server for the session. Returns true when it was active. */
export function deactivateMcpServerForSession(sessionId: string, name: string): boolean {
  const set = activeServers.get(sessionId);
  if (!set) return false;
  return set.delete(norm(name));
}

/** Drop all MCP activations for a session (call on session delete). */
export function clearSessionMcpServers(sessionId: string): void {
  activeServers.delete(sessionId);
}
