import { useCallback, useEffect, useState } from "react";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { Switch } from "@/components/ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { native, type GpgKey, type GpgStatus } from "@/modules/ai/lib/native";
import { revokeStandingAuthorityAlwaysAllow } from "@/modules/ai/lib/standingAuthorityGrants";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import {
  setCommitSigningEnabled,
  setCommitSigningMode,
  setCommitSigningKey,
} from "@/modules/settings/store";
import { Button } from "@/components/ui/button";
import {
  auditAppend,
  AUDIT_KINDS,
  auditClear,
  auditDirPath,
  auditRecent,
  type AuditEvent,
} from "@/modules/ai/lib/audit";
import { setNetworkPolicy, setDefaultShell } from "@/modules/settings/store";
import { IS_WINDOWS } from "@/lib/platform";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { secretsBackendInfo, type SecretsBackendInfo } from "@/modules/ai/lib/secretsBackend";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";
import { cn } from "@/lib/utils";

import { useT } from "@/modules/theme/locales";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import UserGroupIcon from "@hugeicons/core-free-icons/UserGroupIcon";
/**
 * Security — the agent audit trail viewer.
 *
 * The trail is append-only JSONL at ~/.kai/audit/ (outside any project), with
 * credential-shaped values scrubbed on the Rust side before they touch disk.
 * This panel is read-only over it: recent events, open-in-explorer, clear.
 */

const KIND_STYLE: Record<string, string> = {
  "approval.approve": "text-emerald-600 dark:text-emerald-400",
  "approval.deny": "text-amber-600 dark:text-amber-400",
  "security.deny": "text-red-600 dark:text-red-400",
  "sandbox.change": "text-blue-600 dark:text-blue-400",
  "assistant.exec": "text-violet-600 dark:text-violet-400",
};

const KIND_LABEL: Record<string, string> = {
  "approval.approve": "Approved",
  "approval.deny": "Denied",
  "security.deny": "Blocked",
  "sandbox.change": "Sandbox",
  "assistant.exec": "Telegram",
  "tool.exec": "Tool",
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString()} ${time}`;
}

/** Human label for a canonical project id ("local:d:/code/..." /
 *  "wsl:Ubuntu-24.04:..."): the path's tail segment, with the scope
 *  prefix kept when it is not plain "local". Settings is its own webview
 *  with no rail context, so the id itself is all we have - and the tail
 *  segment IS the folder name the user knows. */
function projectIdLabel(projectId: string): string {
  const sep = projectId.indexOf(":");
  const scope = sep >= 0 ? projectId.slice(0, sep) : "";
  const path = sep >= 0 ? projectId.slice(sep + 1) : projectId;
  const tail = path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? path;
  return scope && scope !== "local" ? `${tail} (${scope})` : tail;
}

export function SecuritySection() {
  const tr = useT();
  const networkPolicy = usePreferencesStore((s) => s.networkPolicy);
  const defaultShell = usePreferencesStore((s) => s.defaultShell);
  const authorityGrants = usePreferencesStore(
    (s) => s.standingAuthorityAlwaysAllowed,
  );
  // PER-PROJECT GRANTS (2026-11-25): "Always Allow" clicked on a card now
  // scopes the grant to THAT project. This panel lists both shapes.
  const grantProjects = usePreferencesStore(
    (s) => s.standingAuthorityGrantProjects,
  );

  const onNetworkPolicy = (v: "full" | "lan") => {
    if (v === networkPolicy) return;
    void setNetworkPolicy(v);
    auditAppend(
      AUDIT_KINDS.sandboxChange,
      "network",
      v === "lan" ? "network policy: LAN only" : "network policy: full access",
      "",
    );
  };

  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    // Last 5 — the panel is a glance, not a log viewer; Open folder shows
    // the full JSONL history.
    auditRecent(5)
      .then(setEvents)
      .catch((e) => {
        setError(String(e));
        setEvents([]);
      });
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const onOpenFolder = async () => {
    try {
      const p = await auditDirPath();
      await openPath(p);
    } catch (e) {
      setError(String(e));
    }
  };

  const onClear = async () => {
    setBusy(true);
    setError("");
    try {
      await auditClear();
      setEvents([]);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title={tr("Security")}
        description={tr("Append-only record of agent actions: what you approved, what was blocked, sandbox changes, and headless (Telegram) runs. Lives outside your projects at ~/.kai/audit — agent code cannot rewrite it. Credential-shaped values are scrubbed before anything is written.")}
      />

      <SettingRow
        title={tr("Agent network access")}
        description={
          networkPolicy === "lan"
            ? "Agent web tools and shell commands can reach the LAN (intranet hostnames, local model servers) but not the public internet. Model provider calls, your MCP servers, and the API tester are never restricted — the agent must stay able to think, and human-configured endpoints are trusted. Policy layer, not an OS firewall: for hard confinement use Sandbox → Workspace only."
            : "Unrestricted. The agent's web tools may fetch any public URL (SSRF guard still blocks LAN/metadata), and shell commands may reach the internet."
        }
      >
        <div className="flex items-center gap-1">
          {(["full", "lan"] as const).map((v) => (
            <Button
              key={v}
              size="sm"
              variant={networkPolicy === v ? "default" : "outline"}
              onClick={() => onNetworkPolicy(v)}
              className="h-7 px-3 text-[11px]"
            >
              {v === "full" ? "Full access" : "LAN only"}
            </Button>
          ))}
        </div>
      </SettingRow>

      <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card/50 p-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">{tr("Audit trail")}</span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => void onOpenFolder()}>
              {tr("Open folder")}{" "}</Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void onClear()}
              disabled={busy || !events || events.length === 0}
            >
              {busy ? "Clearing…" : "Clear"}
            </Button>
          </div>
        </div>

        {events === null ? (
          <div className="py-6 text-center text-[11.5px] text-muted-foreground">
            {tr("Loading…")}{" "}</div>
        ) : events.length === 0 ? (
          <div className="py-6 text-center text-[11.5px] text-muted-foreground">
            {tr("No events yet. Approvals, blocked paths, sandbox changes, and Telegram turns will appear here.")}{" "}</div>
        ) : (
          <div className="max-h-110 overflow-y-auto rounded-lg border border-border/60">
            {events.map((e, i) => (
              <div
                key={`${e.ts}-${i}`}
                className={cn(
                  "flex items-baseline gap-3 px-3 py-1.5 text-[11.5px]",
                  i > 0 && "border-t border-border/40",
                )}
              >
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/70">
                  {formatTime(e.ts)}
                </span>
                <span
                  className={cn(
                    "w-16 shrink-0 font-medium",
                    KIND_STYLE[e.kind] ?? "text-muted-foreground",
                  )}
                >
                  {KIND_LABEL[e.kind] ?? e.kind}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80">
                  {e.subject}
                </span>
                <span className="min-w-0 flex-1 break-all text-foreground/90">
                  {e.summary}
                </span>
              </div>
            ))}
          </div>
        )}

        {error ? <span className="text-[11.5px] text-red-500">{error}</span> : null}
      </div>

      <SettingRow
        title={tr("What gets recorded")}
        description={tr("Approve/deny decisions on tool cards, security-layer rejections (secret paths, sandbox violations), sandbox mode changes, and every Telegram assistant turn. Not recorded: file contents, tool output bodies, or your prompts beyond a short excerpt already scrubbed of secrets.")}
      >
        <span />
      </SettingRow>

      {IS_WINDOWS && (
        <div className="flex flex-col gap-2">
          <Label>{tr("Shell")}</Label>
          <SettingRow
            title={tr("Default shell")}
            description={tr("Shell for new terminal tabs. Restart tabs to apply.")}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
                >
                  <span>
                    {{
                      auto: "Auto-detect",
                      cmd: "Command Prompt",
                      powershell: "PowerShell 5",
                      pwsh: "PowerShell 7+",
                    }[defaultShell] ?? defaultShell}
                  </span>
                  <HugeiconsIcon
                    icon={ArrowDown01Icon}
                    size={12}
                    strokeWidth={2}
                    className="opacity-70"
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[220px]">
                {(["auto", "cmd", "powershell", "pwsh"] as const).map((id) => (
                  <DropdownMenuItem
                    key={id}
                    onSelect={() => void setDefaultShell(id)}
                    className={cn(
                      "text-[12px]",
                      id === defaultShell && "bg-accent/50",
                    )}
                  >
                    {{
                      auto: "Auto-detect (pwsh → powershell → cmd)",
                      cmd: "Command Prompt (cmd.exe)",
                      powershell: "Windows PowerShell 5.1",
                      pwsh: "PowerShell 7+ (pwsh.exe)",
                    }[id]}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingRow>
        </div>
      )}

      <KeyStorageBlock />
      <CommitSigningBlock />

      {/* ALWAYS-ALLOW GRANTS (2026-11-16): standing-authority tools the user
          granted cardless passage from the approval card. The revocation
          surface — the card itself has no un-grant path.
          PER-PROJECT (2026-11-25): new grants are scoped to the project
          whose card they were clicked on; a "yes" no longer carries into
          other (possibly untrusted) projects. The legacy list below keeps
          covering trusted projects that predate the split. */}
      <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card/50 p-4">
        <div className="text-sm font-medium">{tr("Always allowed")}</div>
        <div className="text-[10.5px] leading-relaxed text-muted-foreground">
          {tr("Standing-authority tools you granted \"Always Allow\" on an approval card. Each grant counts only in the project where you clicked it. These run without asking in both Ask and Allow modes. Revoke to bring back the approval card.")}{" "}</div>
        {authorityGrants.length === 0 &&
        Object.keys(grantProjects).length === 0 ? (
          <div className="text-[11px] italic text-muted-foreground/70">
            {tr("No grants. The approval card's \"Always Allow\" button (shown only for tools that change persistent agent authority - memory, skills, MCP servers, app settings, watches, personas) lists them here.")}{" "}</div>
        ) : (
          <div className="flex flex-col gap-3">
            {authorityGrants.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <div className="text-[10.5px] font-medium text-muted-foreground">
                  {tr("All trusted projects (older grants)")}{" "}</div>
                <div className="flex flex-wrap gap-1.5">
                  {authorityGrants.map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 font-mono text-[10.5px]"
                    >
                      {name}
                      <button
                        type="button"
                        aria-label={`Revoke always-allow for ${name}`}
                        title={tr("Revoke - this tool asks for approval again")}
                        onClick={() =>
                          void revokeStandingAuthorityAlwaysAllow(name).catch(
                            (e) => console.error("revoke failed:", e),
                          )
                        }
                        className="text-muted-foreground/70 transition-colors hover:text-destructive"
                      >
                        <HugeiconsIcon
                          icon={Cancel01Icon}
                          size={10}
                          strokeWidth={2}
                        />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {Object.entries(grantProjects).map(([projectId, tools]) => (
              <div key={projectId} className="flex flex-col gap-1.5">
                <div className="max-w-full truncate text-[10.5px] font-medium text-muted-foreground">
                  {projectIdLabel(projectId)}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {tools.map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 font-mono text-[10.5px]"
                    >
                      {name}
                      <button
                        type="button"
                        aria-label={`Revoke always-allow for ${name} in this project`}
                        title={tr("Revoke - this tool asks for approval again in this project")}
                        onClick={() =>
                          void revokeStandingAuthorityAlwaysAllow(
                            name,
                            projectId,
                          ).catch((e) => console.error("revoke failed:", e))
                        }
                        className="text-muted-foreground/70 transition-colors hover:text-destructive"
                      >
                        <HugeiconsIcon
                          icon={Cancel01Icon}
                          size={10}
                          strokeWidth={2}
                        />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {/* Staff panel launcher. The Staff inventory (personas, skills, MCP
          servers, reminders, journals) lives in its own settings window; it
          used to also be a hamburger-menu tile, which cost a whole row for
          a panel that is an audit view, not a daily control. One button at
          the bottom of Security keeps it one click away. */}
      <SettingRow
        title={tr("Staff")}
        description={tr("Agents, skills & journals")}
      >
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 px-2.5 text-[11px]"
          onClick={() => void openSettingsWindow("staff")}
        >
          <HugeiconsIcon icon={UserGroupIcon} size={12} strokeWidth={1.75} />
          {tr("Staff")}{" "}
        </Button>
      </SettingRow>
    </div>
  );
}

function KeyStorageBlock() {
  const tr = useT();
  const [info, setInfo] = useState<SecretsBackendInfo | null>(null);

  useEffect(() => {
    secretsBackendInfo().then(setInfo).catch(() => setInfo(null));
  }, []);

  if (!info) return null; // probe in flight or backend unavailable

  const label = {
    keychain: "macOS Keychain",
    "credential-manager": "Windows Credential Manager",
    "secret-service": "System keyring (Secret Service)",
    file: "Local file (0600)",
  }[info.backend] ?? info.backend;

  return (
    <SettingRow
      title={tr("API key storage")}
      description={
        info.encrypted
          ? `Keys are encrypted at rest in the ${label}.`
          : "Keys are stored as a plaintext file readable by processes running as your user. Start a keyring service (gnome-keyring or kwallet) and restart KAI to migrate them into encrypted storage."
      }
    >
      <span
        className={cn(
          "shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
          info.encrypted
            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
            : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
        )}
      >
        {label}
      </span>
    </SettingRow>
  );
}

/** CREDENTIAL VAULT moved to its own panel (2026-11-23): see
 *  VaultSection.tsx — Settings → Vault. */
function CommitSigningBlock() {
  const tr = useT();
  const enabled = usePreferencesStore((s) => s.commitSigningEnabled);
  const mode = usePreferencesStore((s) => s.commitSigningMode);
  const key = usePreferencesStore((s) => s.commitSigningKey);

  const [status, setStatus] = useState<GpgStatus | null>(null);
  const [keys, setKeys] = useState<GpgKey[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, k] = await Promise.all([native.gpgStatus(), native.gpgListKeys()]);
      setStatus(s);
      setKeys(k);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const applyConfig = useCallback(
    async (nextEnabled: boolean, nextMode: "auto" | "approval", nextKey: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        if (nextEnabled && nextMode === "auto" && nextKey) {
          await native.gitConfigSet("commit.gpgsign", "true");
          await native.gitConfigSet("user.signingkey", nextKey);
          if (status?.program) {
            await native.gitConfigSet("gpg.program", status.program);
          }
        } else {
          await native.gitConfigUnset("commit.gpgsign");
          await native.gitConfigUnset("user.signingkey");
          await native.gitConfigUnset("gpg.program");
        }
        setNotice(nextEnabled && nextMode === "auto" ? "Auto-signing enabled." : null);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [status],
  );

  const onToggle = async (v: boolean) => {
    await setCommitSigningEnabled(v);
    await applyConfig(v, mode, key);
  };

  const onPickMode = async (m: "auto" | "approval") => {
    await setCommitSigningMode(m);
    await applyConfig(enabled, m, key);
  };

  const onPickKey = async (fingerprint: string) => {
    await setCommitSigningKey(fingerprint);
    await applyConfig(enabled, mode, fingerprint);
  };

  const copyPublicKey = async () => {
    if (!key) return;
    try {
      const armored = await native.gpgExportPublic(key);
      await navigator.clipboard.writeText(armored);
      setNotice("Public key copied to clipboard.");
    } catch (e) {
      setError(String(e));
    }
  };

  const gpgAvailable = status?.available ?? false;
  const selectedKey = keys.find((k) => k.fingerprint === key);

  return (
    <div className="flex flex-col gap-2">
      <Label>{tr("Commit signing")}</Label>
      <SettingRow
        title={tr("Sign commits with GPG")}
        description={tr("Add a GPG signing key so commits show GitHub's Verified badge. This is optional and off by default.")}
      >
        <Switch
          checked={enabled}
          onCheckedChange={(v) => void onToggle(v)}
          disabled={busy}
        />
      </SettingRow>

      {enabled && (
        <>
          {!gpgAvailable && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
              {status?.error ?? "gpg not found. Install GnuPG (Gpg4win on Windows, `brew install gnupg` on macOS)."}
            </div>
          )}

          <SettingRow
            title={tr("Mode")}
            description={tr("Auto-sign sets global git config so terminal, panel and agent commits are all signed. Approval asks before each panel commit.")}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
                >
                  <span>{mode === "auto" ? "Auto-sign" : "Approval needed"}</span>
                  <HugeiconsIcon
                    icon={ArrowDown01Icon}
                    size={12}
                    strokeWidth={2}
                    className="opacity-70"
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[160px]">
                {(["auto", "approval"] as const).map((m) => (
                  <DropdownMenuItem
                    key={m}
                    onSelect={() => void onPickMode(m)}
                    className={cn("text-[12px]", m === mode && "bg-accent/50")}
                  >
                    {m === "auto" ? "Auto-sign" : "Approval needed"}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingRow>

          <SettingRow
            title={tr("Signing key")}
            description={tr("Select a key already present in your GPG keyring.")}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px] max-w-[240px]"
                >
                  <span className="truncate">
                    {selectedKey
                      ? `${selectedKey.name} · ${selectedKey.fingerprint.slice(-8)}`
                      : key
                        ? key.slice(-8)
                        : "No key selected"}
                  </span>
                  <HugeiconsIcon
                    icon={ArrowDown01Icon}
                    size={12}
                    strokeWidth={2}
                    className="opacity-70"
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[220px] max-h-64 overflow-y-auto">
                {keys.length === 0 ? (
                  <DropdownMenuItem disabled className="text-[12px] text-muted-foreground">
                    {tr("No secret keys found — generate one with `gpg --full-generate-key`.")}{" "}</DropdownMenuItem>
                ) : (
                  keys.map((k) => (
                    <DropdownMenuItem
                      key={k.fingerprint}
                      onSelect={() => void onPickKey(k.fingerprint)}
                      className={cn(
                        "flex-col items-start gap-0.5 text-[12px]",
                        k.fingerprint === key && "bg-accent/50",
                      )}
                    >
                      <span className="font-medium">{k.name}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {k.fingerprint}
                      </span>
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingRow>

          <SettingRow
            title={tr("Add to GitHub")}
            description={tr("Copy the public key, then paste it into GitHub so commits verify.")}
          >
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="secondary" onClick={() => void copyPublicKey()} disabled={!key || busy}>
                {tr("Copy public key")}{" "}</Button>
              <Button size="xs" variant="outline" onClick={() => void openUrl("https://github.com/settings/gpg/new")}>
                {tr("Open GitHub")}{" "}</Button>
            </div>
          </SettingRow>

          {notice && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
              {notice}
            </div>
          )}
          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
              {error}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
      {children}
    </span>
  );
}
