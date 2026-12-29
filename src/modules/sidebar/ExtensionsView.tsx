import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { newMcpServerId, type McpServerConfig } from "@/modules/ai/lib/mcp";
import {
  fetchRegistryServers,
  runtimeCommandFor,
  type McpRegistryEntry,
  type McpRegistryPackage,
} from "@/modules/ai/lib/mcpRegistry";
import { useMcpStore } from "@/modules/ai/store/mcpStore";
import { McpInstallDialog } from "./McpInstallDialog";
import { McpDetailPopover } from "./McpDetailPopover";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Download01Icon from "@hugeicons/core-free-icons/Download01Icon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import Search01Icon from "@hugeicons/core-free-icons/Search01Icon";
import WifiConnected01Icon from "@hugeicons/core-free-icons/WifiConnected01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useT } from "@/modules/theme/locales";
export function ExtensionsView() {
  const tr = useT();
  /** Raw input value — committed to `query` on Enter (search-on-Enter). */
  const [search, setSearch] = useState("");
  /** The query the visible results belong to. Changes ONLY on Enter/Escape. */
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<McpRegistryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  /** Monotonic fetch id — a stale (out-of-order) response is dropped. */
  const requestIdRef = useRef(0);
  const installedServers = useMcpStore((s) => s.servers);
  const addServer = useMcpStore((s) => s.addServer);
  const upgradeServer = useMcpStore((s) => s.upgradeServer);
  const hydrate = useMcpStore((s) => s.hydrate);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const doFetch = useCallback(
    async (q: string, nextCursor?: string) => {
      // Pagination appends; a fresh query replaces. Only the newest request
      // may commit either way — a slow older response landing late must
      // never overwrite a newer one.
      const id = (requestIdRef.current += 1);
      const isPaged = nextCursor !== undefined;
      setLoading(true);
      setError(null);
      try {
        const resp = await fetchRegistryServers({
          search: q || undefined,
          cursor: nextCursor,
        });
        if (id !== requestIdRef.current) return;
        if (isPaged) {
          setEntries((prev) => [...prev, ...resp.servers]);
        } else {
          setEntries(resp.servers);
        }
        setCursor(resp.metadata.nextCursor);
        setHasMore(
          resp.metadata.nextCursor !== null && resp.servers.length > 0,
        );
      } catch (e) {
        if (id !== requestIdRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (id === requestIdRef.current) setLoading(false);
      }
    },
    [],
  );

  // One effect drives ALL fetches: `query` starts empty (initial full
  // list) and changes ONLY when the user commits with Enter (or resets with
  // Escape). No as-you-type debounce — typing never fires a request.
  useEffect(() => {
    void doFetch(query);
  }, [query, doFetch]);

  const commitSearch = () => {
    const next = search.trim();
    if (next === query) return;
    setQuery(next);
  };

  const resetSearch = () => {
    setSearch("");
    if (query !== "") setQuery("");
  };

  const loadMore = () => {
    if (cursor && !loading) void doFetch(query, cursor);
  };

  /** The installed config matching a registry entry, if any — for the
   *  upgrade path. Name matching mirrors isInstalled. */
  const installedConfigFor = (
    s: McpRegistryEntry["server"],
  ): McpServerConfig | undefined => {
    const targetName = s.title || displayName(s.name);
    return installedServers.find(
      (installed) =>
        installed.name === s.name ||
        installed.name === targetName ||
        installed.name === displayName(s.name),
    );
  };

  /** True when the installed copy predates the registry's version. Absent
   *  registryVersion (pre-feature installs, manual entries) is NOT an
   *  upgrade — we cannot know what it pins, and re-pinning could change a
   *  hand-edited command. */
  const needsUpgrade = (
    s: McpRegistryEntry["server"],
    installed: McpServerConfig | undefined,
  ): installed is McpServerConfig =>
    Boolean(
      installed &&
        installed.transport === "stdio" &&
        installed.registryVersion &&
        installed.registryVersion !== s.version,
    );

  /** Upgrade in place: same id, same env (API keys survive), new pinned
   *  command from the fresh registry entry. The store disconnects the old
   *  process before reconnecting so the runner re-resolves the new version
   *  instead of keeping the cached old one alive. */
  const upgrade = (entry: McpRegistryEntry, current: McpServerConfig) => {
    const config = registryEntryToConfig(entry.server);
    if (!config) return;
    upgradeServer(current.id, {
      name: config.name,
      command: config.command,
      args: config.args,
      registryVersion: entry.server.version,
    });
  };

  // Pending install: a registry entry whose package declares environment
  // variables (API tokens etc.) — the dialog collects them before addServer.
  const [pendingInstall, setPendingInstall] = useState<{
    pkg: McpRegistryPackage | null;
    config: McpServerConfig;
  } | null>(null);

  const install = (entry: McpRegistryEntry) => {
    const config = registryEntryToConfig(entry.server);
    if (!config) return;
    // Stamp the registry version so future loads can offer Upgrade when
    // the registry moves ahead (2026-11-17 report: new version visible but
    // no upgrade path; delete+reinstall showed the OLD version again).
    config.registryVersion = entry.server.version;
    const pkg = entry.server.packages?.find(
      (p) => p.transport.type === config.transport || p.transport.type === "stdio",
    );
    const hasEnv = (pkg?.environmentVariables?.length ?? 0) > 0;
    if (hasEnv) {
      setPendingInstall({ pkg: pkg ?? null, config });
    } else {
      addServer(config);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center border-b border-border/60 px-3">
        <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
          {tr("MCP Registry")}{" "}</span>
      </div>
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/60 px-2">
        {loading ? (
          <Spinner className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <HugeiconsIcon
            icon={Search01Icon}
            size={13}
            strokeWidth={1.75}
            className="shrink-0 text-muted-foreground/70"
          />
        )}
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitSearch();
            } else if (e.key === "Escape") {
              e.preventDefault();
              resetSearch();
            }
          }}
          placeholder={tr("Search MCP servers (Enter)")}
          spellCheck={false}
          className="w-full bg-transparent text-[12px] outline-none placeholder:text-muted-foreground/50"
        />
        {/* Dirty state: typed but not committed — hint that Enter applies. */}
        {search.trim() !== query && (
          <kbd className="shrink-0 rounded border border-border/60 bg-muted/40 px-1 font-mono text-[9px] leading-4 text-muted-foreground">
            ↵
          </kbd>
        )}
      </div>

      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto transition-opacity",
          loading && "pointer-events-none opacity-50",
        )}
      >
        {error && (
          <div className="px-3 py-4 text-center text-[11px] text-destructive">
            {error}
          </div>
        )}

        {entries.length === 0 && !error && (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
            {loading ? (
              <Spinner className="size-4 text-muted-foreground/70" />
            ) : (
              <HugeiconsIcon
                icon={PuzzleIcon}
                size={20}
                strokeWidth={1.5}
                className="text-muted-foreground/60"
              />
            )}
            <span className="text-[11px] text-muted-foreground">
              {loading
                ? query
                  ? "Searching…"
                  : "Loading registry…"
                : query
                  ? `No servers found for “${query}”.`
                  : "No servers available."}
            </span>
          </div>
        )}

        <ul className="flex flex-col">
          {entries.map((entry) => {
            const s = entry.server;
            const installedConfig = installedConfigFor(s);
            const installed = Boolean(installedConfig);
            const upgradable = needsUpgrade(s, installedConfig);
            const hasStdio = s.packages?.some(
              (p) => p.transport.type === "stdio",
            );
            const hasRemote = (s.remotes?.length ?? 0) > 0;
            // stdio packages need a resolvable runtime command; when the
            // registry gives neither a hint nor a known registryType, the
            // install would silently no-op — flag the row instead.
            const stdioPkg = s.packages?.find(
              (p) => p.transport.type === "stdio",
            );
            const installable =
              !hasStdio || (stdioPkg ? runtimeCommandFor(stdioPkg) !== null : false);
            const transport = hasStdio
              ? "stdio"
              : hasRemote
                ? "remote"
                : "unknown";
            return (
              <li
                key={s.name}
                className="flex items-start gap-2 border-b border-border/30 px-3 py-2.5"
              >
                <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/40 text-muted-foreground">
                  <HugeiconsIcon
                    icon={WifiConnected01Icon}
                    size={14}
                    strokeWidth={1.5}
                  />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-center gap-1.5">
                    {/* Clickable title -> detail popover (author, full
                        description, links, env vars - the row can't show
                        these). 2026-11-14 ask. */}
                    <McpDetailPopover
                      entry={entry}
                      installed={installed}
                      onInstall={() => install(entry)}
                    >
                      <button
                        type="button"
                        title={tr("Server details")}
                        className="min-w-0 cursor-pointer truncate rounded text-left text-[12px] font-medium text-foreground transition-colors hover:text-primary hover:underline hover:decoration-primary/50 hover:underline-offset-2"
                      >
                        {s.title || displayName(s.name)}
                      </button>
                    </McpDetailPopover>
                    <span className="shrink-0 rounded bg-muted/50 px-1 py-0.5 text-[9px] text-muted-foreground">
                      {transport}
                    </span>
                    <span className="shrink-0 text-[9px] text-muted-foreground/70">
                      {tr("v")}{s.version}
                    </span>
                  </div>
                  {s.description && (
                    <span className="line-clamp-2 text-[10.5px] leading-relaxed text-muted-foreground">
                      {s.description}
                    </span>
                  )}
                </div>
                <div className="shrink-0 pt-0.5">
                  {installed ? (
                    upgradable && installedConfig ? (
                      <Button
                        size="xs"
                        variant="outline"
                        className="h-6 gap-1 px-2 text-[10px]"
                        title={`Installed ${installedConfig.registryVersion} — registry has ${s.version}. Upgrades the command in place; env/keys are kept, the old process is replaced on reconnect.`}
                        onClick={() => upgrade(entry, installedConfig)}
                      >
                        <HugeiconsIcon
                          icon={Download01Icon}
                          size={11}
                          strokeWidth={2}
                        />
                        {tr("Upgrade")}{" "}</Button>
                    ) : (
                      <span className="flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400">
                        <HugeiconsIcon
                          icon={CheckmarkCircle02Icon}
                          size={12}
                          strokeWidth={2}
                        />
                        {tr("Installed")}{" "}</span>
                    )
                  ) : installable ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[10px]"
                      onClick={() => install(entry)}
                    >
                      <HugeiconsIcon
                        icon={Download01Icon}
                        size={11}
                        strokeWidth={2}
                      />
                      {tr("Install")}{" "}</Button>
                  ) : (
                    <span
                      title={tr("No runnable package: the registry entry lists no supported runtime (npm/npx or pypi/uvx) and no remote endpoint.")}
                      className="text-[10px] text-muted-foreground/70"
                    >
                      {tr("No runnable package")}{" "}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        {hasMore && !loading && (
          <button
            type="button"
            onClick={loadMore}
            className="flex w-full items-center justify-center gap-1.5 px-3 py-2.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={12}
              strokeWidth={2}
            />
            {tr("Load more")}{" "}</button>
        )}
      </div>

      <McpInstallDialog
        open={pendingInstall !== null}
        onOpenChange={(open) => {
          if (!open) setPendingInstall(null);
        }}
        pkg={pendingInstall?.pkg ?? null}
        config={pendingInstall?.config ?? null}
        onInstall={(config) => {
          addServer(config);
          setPendingInstall(null);
        }}
      />
    </div>
  );
}

function displayName(name: string): string {
  const last = name.split("/").pop() ?? name;
  return last
    .replace(/[-_]/g, " ")
    .replace(/\bmcp\b/gi, "")
    .trim();
}

/** Convert a registry entry to a Kai MCP server config. */
function registryEntryToConfig(
  s: McpRegistryEntry["server"],
): McpServerConfig | null {
  const stdioPkg = s.packages?.find((p) => p.transport.type === "stdio");
  if (stdioPkg) {
    // No blind "npx" fallback: an unknown runtime type must refuse the
    // install rather than spawn a wrong command (runtimeCommandFor derives
    // from registryType when the registry gives no hint).
    const command = runtimeCommandFor(stdioPkg);
    if (!command) return null;
    const args: string[] = [];
    if (stdioPkg.runtimeArguments) {
      for (const arg of stdioPkg.runtimeArguments) args.push(arg.value);
    }
    args.push(stdioPkg.identifier);
    return {
      id: newMcpServerId(),
      name: s.title || displayName(s.name),
      transport: "stdio",
      command,
      args,
      enabled: true,
    };
  }
  const remote = s.remotes?.[0];
  if (remote) {
    const transport =
      (remote.type === "sse" || remote.type === "streamable-http")
        ? ("sse" as const)
        : ("http" as const);
    return {
      id: newMcpServerId(),
      name: s.title || displayName(s.name),
      transport,
      url: remote.url,
      enabled: true,
    };
  }
  return null;
}
