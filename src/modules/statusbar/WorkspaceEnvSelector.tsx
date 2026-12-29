import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IS_WINDOWS } from "@/lib/platform";
import {
  LOCAL_WORKSPACE,
  useWorkspaceEnvStore,
  type WorkspaceEnv,
} from "@/modules/workspace";
import Refresh01Icon from "@hugeicons/core-free-icons/Refresh01Icon";
import ServerStack03Icon from "@hugeicons/core-free-icons/ServerStack03Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { sshCheck, sshListHosts, type SshHost } from "@/modules/workspace/remote";

import { useT } from "@/modules/theme/locales";
type Props = {
  onSelect: (env: WorkspaceEnv) => void;
};

/** SSH host quick-probe row (T3 parity remote access, 2026-12-28).
 *  Clicking a host runs a read-only BatchMode connectivity check and shows
 *  ok+latency or the ssh error. No remote workspace switching: KAI's
 *  workspaces stay local/WSL; the check is an affordance for terminal
 *  workflows (open a tab and ssh to the host). */
function SshHostRow({ host }: { host: SshHost }) {
  const [state, setState] = useState<"idle" | "checking" | { ok: boolean; text: string }>("idle");
  const run = async () => {
    if (state === "checking") return;
    setState("checking");
    try {
      const result = await sshCheck(host.name);
      setState(
        result.ok
          ? { ok: true, text: `${result.latencyMs ?? "?"} ms` }
          : { ok: false, text: result.error ?? "unreachable" },
      );
    } catch (error) {
      setState({ ok: false, text: error instanceof Error ? error.message : String(error) });
    }
  };
  return (
    <DropdownMenuItem onSelect={() => void run()} className="justify-between gap-2">
      <span className="truncate">
        {host.user ? `${host.user}@` : ""}
        {host.hostname ?? host.name}
      </span>
      <span className={`shrink-0 text-[10px] ${state === "idle" || state === "checking" ? "text-muted-foreground" : state.ok ? "text-emerald-500" : "text-red-500"}`}>
        {state === "idle" ? "check" : state === "checking" ? "..." : state.text}
      </span>
    </DropdownMenuItem>
  );
}

export function WorkspaceEnvSelector({ onSelect }: Props) {
  const tr = useT();
  // Hooks first — RULES OF HOOKS: the IS_WINDOWS early return used to sit
  // above these five hooks. It's a module constant today so the order never
  // flips, but any future runtime guard here would throw React #310.
  const env = useWorkspaceEnvStore((s) => s.env);
  const distros = useWorkspaceEnvStore((s) => s.distros);
  const loading = useWorkspaceEnvStore((s) => s.loading);
  const error = useWorkspaceEnvStore((s) => s.error);
  const refreshDistros = useWorkspaceEnvStore((s) => s.refreshDistros);

  const [sshHosts, setSshHosts] = useState<SshHost[] | null>(null);
  const [sshError, setSshError] = useState<string | null>(null);

  const loadSshHosts = async () => {
    try {
      setSshHosts(await sshListHosts());
      setSshError(null);
    } catch (e) {
      setSshHosts([]);
      setSshError(e instanceof Error ? e.message : String(e));
    }
  };

  // Mount-once lazy load: sshListHosts reads ~/.ssh/config through Rust.
  // loadSshHosts is a stable closure over setState only, so calling it once
  // on mount with an empty dep list is exact, not stale-state suppression.
  useEffect(() => {
    void loadSshHosts();
  }, []);

  if (!IS_WINDOWS) return null;

  const handleOpenChange = (open: boolean) => {
    if (open && distros.length === 0 && !loading) {
      void refreshDistros();
    }
    if (open && sshHosts === null) void loadSshHosts();
  };

  const label = env.kind === "wsl" ? `WSL: ${env.distro}` : "Windows";

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus:outline-none focus-visible:outline-none focus-visible:ring-0 data-[state=open]:bg-accent data-[state=open]:text-foreground"
          title={tr("Workspace environment")}
        >
          <HugeiconsIcon
            icon={ServerStack03Icon}
            size={13}
            strokeWidth={1.75}
          />
          <span className="max-w-28 truncate">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuItem onSelect={() => onSelect(LOCAL_WORKSPACE)}>
          {tr("Windows Local")}{" "}</DropdownMenuItem>
        <DropdownMenuSeparator />
        {distros.length === 0 ? (
          <DropdownMenuItem disabled>
            {loading
              ? "Loading WSL distros..."
              : error
                ? "WSL unavailable"
                : "No WSL distros found"}
          </DropdownMenuItem>
        ) : (
          distros.map((distro) => (
            <DropdownMenuItem
              key={distro.name}
              onSelect={() => onSelect({ kind: "wsl", distro: distro.name })}
            >
              {tr("WSL:")}{" "}{distro.name}
            </DropdownMenuItem>
          ))
        )}
        {sshHosts !== null && sshHosts.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-muted-foreground">
              {tr("SSH hosts (click to probe)")}{" "}</div>
            {sshHosts.slice(0, 8).map((host) => (
              <SshHostRow key={host.name} host={host} />
            ))}
          </>
        )}
        {sshError && (
          <DropdownMenuItem disabled>{tr("SSH:")}{" "}{sshError}</DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void refreshDistros()}>
          <HugeiconsIcon icon={Refresh01Icon} size={13} strokeWidth={1.75} />
          {tr("Refresh")}{" "}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
