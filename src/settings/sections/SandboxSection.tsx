import { Button } from "@/components/ui/button";
import { native, type SandboxMode, type SandboxSetupEvent, type SandboxStatus } from "@/modules/ai/lib/native";
import { notifySandboxConfigChanged } from "@/modules/ai/lib/sandbox";
import { auditAppend, AUDIT_KINDS } from "@/modules/ai/lib/audit";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { IS_WINDOWS } from "@/lib/platform";
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";

import { useT } from "@/modules/theme/locales";
const MODES: { id: SandboxMode; label: string; description: string }[] = [
  {
    id: "off",
    label: "Off",
    description: "No sandboxing — the agent works with normal tool approvals.",
  },
  {
    id: "readOnly",
    label: "Read-only",
    description:
      "Reads allowed anywhere the security layer permits; writes are confined to the project directory — enforced by the OS for agent shells.",
  },
  {
    id: "workspaceOnly",
    label: "Workspace only",
    description:
      "All file reads and writes are confined to the project directory. Anything outside is rejected before approval.",
  },
];

function CapabilityRow({ label, ok, note }: { label: string; ok: boolean; note: string }) {
  const tr = useT();
  return (
    <div className="flex items-center justify-between text-[12px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono text-[11.5px]">
        {ok ? <span className="text-emerald-500">{tr("available")}</span> : <span className="text-muted-foreground/70">{note}</span>}
      </span>
    </div>
  );
}

/** Vertical block row — for settings whose control is a stack of full-width
 *  cards or lists, not a compact control in SettingRow's right column. */
function SettingBlock({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="flex flex-col gap-0.5">
        <span className="text-[12.5px] font-medium">{title}</span>
        {description ? (
          <span className="text-[10.5px] leading-relaxed text-muted-foreground">
            {description}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function SandboxSection() {
  const tr = useT();
  const [status, setStatus] = useState<SandboxStatus | null>(null);
  const [mode, setMode] = useState<SandboxMode>("off");
  const [saving, setSaving] = useState(false);
  // The main window persists its live workspace root; the settings webview
  // (separate JS context, no setLive) rehydrates that value via its own
  // preferences init(). This is the same source App.tsx uses.
  const root = usePreferencesStore((s) => s.lastWorkspaceCwd) || null;

  useEffect(() => {
    let alive = true;
    void native.sandboxStatus().then((s) => {
      if (alive) setStatus(s);
    }).catch(() => {
      if (alive) setStatus(null);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    if (!root) return;
    // RAW STORED CONFIG, deliberately NOT trust-aware (2026-11-25 review):
    // this page EDITS .kai/sandbox.json, so it shows what is ON DISK - the
    // effective mode (new-project read-only default for untrusted projects)
    // is the badge's job. The settings webview also never hydrates the trust
    // registry (its own JS context), so isWorkspaceTrusted() here would
    // always read false and mislabel trusted projects as sandboxed.
    void native.sandboxLoadConfig(root).then((c) => {
      if (alive) setMode(c.mode);
    }).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [root]);

  const onPick = async (next: SandboxMode) => {
    if (!root || saving) return;
    setSaving(true);
    setMode(next);
    try {
      await native.sandboxSaveConfig(root, next);
      notifySandboxConfigChanged();
      auditAppend(
        AUDIT_KINDS.sandboxChange,
        "sandbox",
        `mode → ${next}`,
        root,
      );
    } catch (e) {
      console.error("sandbox: failed to save config", e);
    } finally {
      setSaving(false);
    }
  };

  // ── Windows sandbox distro lifecycle ────────────────────────────────
  const [wslBusy, setWslBusy] = useState(false);
  const [wslProgress, setWslProgress] = useState<SandboxSetupEvent | null>(null);
  const [wslError, setWslError] = useState("");

  const onSetupWsl = async () => {
    if (wslBusy) return;
    setWslBusy(true);
    setWslError("");
    setWslProgress(null);
    const onEvent = new Channel<SandboxSetupEvent>();
    onEvent.onmessage = (e) => setWslProgress(e);
    try {
      await native.sandboxWslSetup(onEvent);
      // The runner readiness flipped: drop every window's sandbox cache so
      // the untrusted-project readOnly seed re-evaluates against the now-
      // installed runner (2026-12-17).
      notifySandboxConfigChanged();
      void native.sandboxStatus().then((s) => setStatus(s));
    } catch (e) {
      setWslError(String(e));
    } finally {
      setWslBusy(false);
    }
  };

  const onRemoveWsl = async () => {
    if (wslBusy) return;
    setWslBusy(true);
    setWslError("");
    try {
      await native.sandboxWslRemove();
      notifySandboxConfigChanged();
      void native.sandboxStatus().then((s) => setStatus(s));
    } catch (e) {
      setWslError(String(e));
    } finally {
      setWslBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title={tr("Sandbox")}
        description={tr("Per-project execution policy for AI tools. Written to .kai/sandbox.json in the project.")}
      />

      <SettingBlock
        title={tr("Mode")}
        description={root ? `Applies to ${root}` : "No project open — open a workspace first."}
      >
        <div className="flex flex-col gap-1.5">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={!root || saving}
              onClick={() => void onPick(m.id)}
              className={`flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                mode === m.id
                  ? "border-primary bg-primary/10"
                  : "border-border hover:bg-accent"
              } ${!root ? "opacity-60" : ""}`}
            >
              <span className="text-[12.5px] font-medium">{m.label}</span>
              <span className="text-[11.5px] text-muted-foreground">{m.description}</span>
            </button>
          ))}
        </div>
      </SettingBlock>

      <SettingBlock
        title={tr("OS enforcement (Layer 2)")}
        description={tr("Detected sandboxing mechanisms for this machine. Both read-only and workspace-only modes confine agent shells at the OS level; when no runner is available the shell refuses to run rather than silently run unconfined.")}
      >
        <div className="flex flex-col gap-1.5">
          {status === null ? (
            <span className="text-[11.5px] text-muted-foreground">{tr("Detecting…")}</span>
          ) : (
            <>
              <CapabilityRow label={tr("Landlock (Linux)")} ok={status.landlock} note="kernel < 5.13" />
              <CapabilityRow label={tr("bubblewrap (Linux)")} ok={status.bwrap} note="not installed" />
              <CapabilityRow label={tr("sandbox-exec (macOS)")} ok={status.sandboxExec} note="not available" />
              <CapabilityRow
                label={tr("WSL (Windows)")}
                ok={status.wslDistro}
                note={status.wsl ? "platform installed — no distro" : "not installed"}
              />
              {status.kernel ? (
                <span className="text-[11px] text-muted-foreground/70">{tr("kernel")}{" "}{status.kernel}</span>
              ) : null}
            </>
          )}
        </div>
      </SettingBlock>

      {IS_WINDOWS && status?.wsl ? (
        <SettingBlock
          title={tr("Windows sandbox distro")}
          description={tr("A dedicated minimal WSL distro (kai-sandbox) with host-drive automount disabled — agent shells see ONLY the project. Filesystem confinement; network isolation is not possible per-distro under WSL2.")}
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={wslBusy}
                onClick={() => void onSetupWsl()}
              >
                {wslBusy ? "Working…" : "Install sandbox distro"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={wslBusy || !status?.kaiSandboxDistro}
                onClick={() => void onRemoveWsl()}
              >
                {tr("Remove")}{" "}</Button>
            </div>

            {wslProgress?.phase === "download" && wslProgress.total > 0 ? (
              <div className="flex flex-col gap-1">
                <div className="h-1 w-56 overflow-hidden rounded-full bg-border">
                  <div
                    className="h-full bg-primary transition-[width]"
                    style={{
                      width: `${Math.round((wslProgress.downloaded / wslProgress.total) * 100)}%`,
                    }}
                  />
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {formatBytes(wslProgress.downloaded)} / {formatBytes(wslProgress.total)}
                </span>
              </div>
            ) : null}
            {wslProgress?.phase === "import" ? (
              <span className="text-[11.5px] text-muted-foreground">{tr("Importing distro — this takes ~10 seconds…")}</span>
            ) : null}
            {wslProgress?.phase === "done" ? (
              <span className="text-[11.5px] text-emerald-500">{tr("Sandbox distro ready")}</span>
            ) : null}
            {wslError ? (
              <span className="text-[11.5px] text-red-500">{wslError}</span>
            ) : null}
          </div>
        </SettingBlock>
      ) : null}
    </div>
  );
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}
