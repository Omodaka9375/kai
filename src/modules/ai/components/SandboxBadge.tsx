import CubeIcon from "@hugeicons/core-free-icons/CubeIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useChatStore } from "../store/chatStore";
import { auditAppend, AUDIT_KINDS } from "../lib/audit";
import { native } from "../lib/native";
import type { SandboxMode } from "../lib/native";
import { currentWorkspaceEnv } from "@/modules/workspace/env";
import { projectIdFor } from "@/modules/workspace/projectRuntime";
import {
  isWorkspaceTrusted,
  subscribeWorkspaceTrust,
} from "@/modules/workspace/workspaceTrust";
import {
  loadSandboxMode,
  loadSandboxModeForProject,
  notifySandboxConfigChanged,
  SANDBOX_LABELS,
  subscribeSandboxChanged,
} from "../lib/sandbox";

/** Canonical project id for a workspace root. Uses the AMBIENT workspace env
 *  (same source native.ts reads at invoke time), NOT hardcoded LOCAL - a
 *  hardcoded local scope computes the wrong id for a WSL project root and
 *  the badge would misread its trust entry. */
function activeProjectIdForRoot(root: string): string {
  return projectIdFor(root, currentWorkspaceEnv());
}

/** Same order/wording as Settings → Sandbox, so both surfaces read as one
 *  control. Descriptions are one line each — the pill is compact, not a
 *  settings page. */
const MODES: { id: SandboxMode; label: string; hint: string }[] = [
  { id: "off", label: "Off", hint: "No sandboxing" },
  { id: "readOnly", label: "Read-only", hint: "Writes confined to the project" },
  { id: "workspaceOnly", label: "Workspace only", hint: "All IO confined to the project" },
];

const SHORT: Record<SandboxMode, string> = {
  // "off" renders ICON-ONLY (2026-11-17 ask): a dimmed shield with no label
  // reads as "inactive" without the noisy "off" text; an active mode keeps
  // its label so the user sees WHICH confinement is on at a glance.
  off: "",
  readOnly: "read-only",
  workspaceOnly: "workspace",
};

/**
 * Session sandbox indicator + picker. Shows the active per-project policy
 * mode and lets the user change it in place (2026-11-16: previously
 * read-only status; the mode was only changeable in Settings → Sandbox).
 * Renders whenever a workspace root exists — INCLUDING "off", dimmed, so
 * the sandbox can be turned ON from here; a hidden pill can't be clicked.
 */
export function SandboxBadge() {
  const root = useChatStore((s) => s.live.getWorkspaceRoot());
  const [mode, setMode] = useState<SandboxMode>("off");
  const [saving, setSaving] = useState(false);

  // TRUST-AWARE RESOLUTION (2026-11-25): an untrusted new project with no
  // explicit config shows its seeded read-only default, so the badge and
  // the gates agree on ONE mode.
  const projectId = root ? activeProjectIdForRoot(root) : null;

  useEffect(() => {
    let alive = true;
    const resolve = () => {
      void loadSandboxModeForProject(root, {
        trusted: isWorkspaceTrusted(projectId),
        projectId,
      }).then((m) => {
        if (alive) setMode(m);
      });
    };
    resolve();
    // Settings → Sandbox lives in a separate webview; subscribe to its
    // change event so the badge re-reads (post-invalidation) live. The
    // old effect keyed on [root] only — a mode change never re-ran it.
    let unlisten: (() => void) | null = null;
    void subscribeSandboxChanged(() => {
      resolve();
    }).then((u) => {
      if (alive) unlisten = u;
      else u();
    });
    // TRUST CHANGES re-resolve too (2026-11-25 review): Trust/Untrust flips
    // which mode loadSandboxModeForProject returns (seeded readOnly vs the
    // stored config) - without this the badge keeps the stale mode until a
    // project switch.
    const untrust = subscribeWorkspaceTrust(() => {
      resolve();
    });
    return () => {
      alive = false;
      unlisten?.();
      untrust();
    };
  }, [root, projectId]);

  // No project open — sandboxing is a no-op without a root; nothing to
  // show or change.
  if (!root) return null;

  const onPick = async (next: SandboxMode) => {
    if (!root || saving || next === mode) return;
    setSaving(true);
    // Optimistic: the pill reflects the click immediately; a failed save
    // re-reads and reverts (and stays honest about the on-disk config).
    setMode(next);
    try {
      await native.sandboxSaveConfig(root, next);
      // Broadcast FIRST, then audit — the broadcast is what makes every
      // window (this one included, via the subscription above) re-read.
      notifySandboxConfigChanged();
      auditAppend(
        AUDIT_KINDS.sandboxChange,
        "sandbox-pill",
        `mode → ${next}`,
        root,
      );
    } catch (e) {
      console.error("sandbox pill: failed to save config", e);
      void loadSandboxMode(root).then((m) => setMode(m));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        asChild
        disabled={saving}
        title={`${SANDBOX_LABELS[mode]} — click to change`}
        className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium outline-none transition-colors data-[state=open]:bg-primary/15 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
      >
        <span
          className={
            mode === "off"
              ? "inline-flex items-center gap-1.5 text-muted-foreground/80"
              : "inline-flex items-center gap-1.5 text-primary"
          }
        >
          <HugeiconsIcon
            icon={CubeIcon}
            // 13px (2026-11-23 ask): slightly bigger so the sandbox pill and
            // its label read at the same visual weight as the window's other
            // header controls.
            size={13}
            strokeWidth={1.75}
          />
          {SHORT[mode] ? (
            <span>{SHORT[mode]}</span>
          ) : null}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-56">
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(v) => void onPick(v as SandboxMode)}
        >
          {MODES.map((m) => (
            <DropdownMenuRadioItem key={m.id} value={m.id} className="py-1.5">
              <span className="flex flex-col items-start gap-0.5">
                <span className="text-[12px] font-medium">{m.label}</span>
                <span className="text-[10.5px] text-muted-foreground">
                  {m.hint}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
