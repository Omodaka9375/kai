import AlertCircleIcon from "@hugeicons/core-free-icons/AlertCircleIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useProjectRailItems } from "@/app/projectsMenu";
import { IS_LINUX } from "@/lib/platform";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import {
  getWorkspaceTrustVersion,
  isWorkspaceTrustHydrated,
  isWorkspaceTrusted,
  subscribeWorkspaceTrust,
  trustWorkspace,
} from "@/modules/workspace/workspaceTrust";
import { sandboxRunnerAvailable, subscribeSandboxChanged } from "../lib/sandbox";

import { useT } from "@/modules/theme/locales";
/**
 * Untrusted-project banner (2026-11-25 per-project trust toggle): the AI
 * window of a project the user has not yet trusted shows this strip above
 * the transcript. One click trusts the project: Allow mode becomes
 * effective again and the <untrusted-project> prompt notice disappears.
 *
 * Vocabulary: "Trust this project" - not "Allow" (that is the Ask/Allow
 * pill's word) and not "Verify" (that implies KAI checked the repo; trust
 * is the USER's call).
 *
 * NO-SANDBOX HINT (2026-12-17): on a machine without the L2 runner (e.g. a
 * fresh Windows install without the kai-sandbox distro) an untrusted project
 * is NOT seeded read-only - the sandbox cannot be enforced there, so the
 * untrusted gate applies in full and the strip explains the two ways out:
 * trust the project (everything allowed) or install the sandbox.
 *
 * LINUX: there is no KAI-managed install for bwrap (Settings > Sandbox only
 * shows a read-only capability row), so the button is hidden and the message
 * names the actual step instead: install bubblewrap with your package
 * manager (apt/pacman/zypper).
 */

/** null = probing, false = no runner for this project, true = ready. */
function useSandboxRunnerAvailable(projectId: string | null): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    let unlisten: (() => void) | null = null;
    const resolve = () => {
      void sandboxRunnerAvailable(projectId).then((ok) => {
        if (alive) setAvailable(ok);
      });
    };
    resolve();
    // Installing/removing the sandbox distro broadcasts the change - drop
    // the cached probe and re-resolve so the hint disappears live.
    void subscribeSandboxChanged(resolve).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [projectId]);
  return available;
}

export function TrustStrip() {
  const tr = useT();
  const items = useProjectRailItems();
  const activeItem = items.find((i) => i.active) ?? null;
  useSyncExternalStore(subscribeWorkspaceTrust, getWorkspaceTrustVersion);
  const noSandbox = useSandboxRunnerAvailable(activeItem?.id ?? null) === false;
  const hydrated = isWorkspaceTrustHydrated();
  // Defer until the registry loads so the strip never flashes on boot for
  // already-trusted projects.
  if (!hydrated || !activeItem) return null;
  if (isWorkspaceTrusted(activeItem.id)) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5">
      <HugeiconsIcon
        icon={AlertCircleIcon}
        size={13}
        strokeWidth={1.75}
        className="shrink-0 text-amber-600 dark:text-amber-400"
      />
      <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
        {tr("Untrusted project")}{" "}</span>
      <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
        {noSandbox
          ? IS_LINUX
            ? "Ask mode is enforced. Trust this project to allow everything, or install bubblewrap with your package manager to confine its commands."
            : "Ask mode is enforced. Trust this project to allow everything, or install the sandbox to confine its commands."
          : "Ask mode is enforced; rules files from this repo are treated as untrusted. Trust this project to allow everything."}
      </span>
      {noSandbox && !IS_LINUX && (
        <button
          type="button"
          onClick={() => void openSettingsWindow("sandbox")}
          className="shrink-0 rounded border border-border bg-background px-2 py-0.5 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          {tr("Install sandbox")}{" "}</button>
      )}
      <button
        type="button"
        onClick={() => trustWorkspace(activeItem.id)}
        className="shrink-0 rounded border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
      >
        {tr("Trust this project")}{" "}</button>
    </div>
  );
}

/**
 * Per-card variant for the Workspaces grid (2026-11-25): the grid shows
 * MANY projects at once, so the ACTIVE-project strip above cannot cover it
 * - each untrusted card carries its own compact banner with its own Trust
 * button. Same vocabulary ("Trust"), same subscribe/defer semantics as
 * TrustStrip: nothing renders until the registry hydrates, trusted
 * projects show nothing.
 */
export function CardTrustStrip({ projectId }: { projectId: string }) {
  const tr = useT();
  useSyncExternalStore(subscribeWorkspaceTrust, getWorkspaceTrustVersion);
  const noSandbox = useSandboxRunnerAvailable(projectId) === false;
  const hydrated = isWorkspaceTrustHydrated();
  if (!hydrated) return null;
  if (isWorkspaceTrusted(projectId)) return null;
  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-2 py-1">
      <HugeiconsIcon
        icon={AlertCircleIcon}
        size={11}
        strokeWidth={1.75}
        className="shrink-0 text-amber-600 dark:text-amber-400"
      />
      <span className="shrink-0 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300">
        {tr("Untrusted")}{" "}</span>
      <span className="min-w-0 flex-1 truncate text-[9.5px] leading-none text-muted-foreground">
        {noSandbox
          ? IS_LINUX
            ? "Trust to allow everything, or install bubblewrap"
            : "Trust to allow everything"
          : "Ask mode is enforced"}
      </span>
      <button
        type="button"
        onClick={() => trustWorkspace(projectId)}
        className="shrink-0 rounded border border-amber-500/50 bg-amber-500/15 px-1.5 py-px text-[10px] font-medium leading-tight text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
      >
        {tr("Trust")}{" "}</button>
    </div>
  );
}
