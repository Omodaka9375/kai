import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ProviderInfo } from "@/modules/ai/config";
import { native } from "@/modules/ai/lib/native";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import RefreshIcon from "@hugeicons/core-free-icons/Refresh01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useState } from "react";
import { ProviderIcon } from "./ProviderIcon";

import { useT } from "@/modules/theme/locales";
/**
 * Subscription-CLI provider status card (Phase A5, docs/subscription-oauth.md
 * section 8.4). CLI providers have NO API key: the user's `claude` /
 * `codex` login backs the run. The card answers the two questions a user
 * actually has before picking a CLI model: is the CLI installed, and does
 * it respond to a version probe? (Sign-in state lives inside the CLI; the
 * honest signal we can show is install + probe health, plus the login hint.)
 */

type Status = "checking" | "installed" | "missing";

type Props = {
  provider: ProviderInfo;
};

export function CliProviderStatusCard({ provider }: Props) {
  const tr = useT();
  const cli = provider.cli;
  const [status, setStatus] = useState<Status>("checking");
  const [version, setVersion] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);

  const probe = useCallback(async () => {
    if (!cli) return;
    setStatus("checking");
    setVersion(null);
    try {
      // `--version` is a pure local probe: no network, no login needed.
      const out = await native.runCommand(
        `${cli.program} --version`,
        null,
        10,
      );
      const ok = out.exit_code === 0 && !!out.stdout.trim();
      setStatus(ok ? "installed" : "missing");
      if (ok) setVersion(out.stdout.trim().split("\n")[0] ?? null);
    } catch {
      setStatus("missing");
    }
  }, [cli]);

  useEffect(() => {
    void probe();
  }, [probe]);

  if (!cli) return null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card/40 p-3">
      <div className="flex items-center gap-2">
        <ProviderIcon provider={provider.id} size={15} />
        <span className="text-[12.5px] font-medium">{provider.label}</span>
        <Badge
          variant="secondary"
          className={cn(
            "ml-auto h-5 gap-1 px-1.5 text-[10px] font-normal",
            status === "installed" &&
              "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
            status === "missing" &&
              "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
          )}
        >
          {status === "checking" && "Checking…"}
          {status === "installed" && (
            <>
              <HugeiconsIcon icon={CheckmarkCircle02Icon} size={11} strokeWidth={2} />
              {tr("Installed")}{" "}</>
          )}
          {status === "missing" && (
            <>
              <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} />
              {tr("Not found")}{" "}</>
          )}
        </Badge>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0"
          title={tr("Re-check")}
          onClick={() => void probe()}
        >
          <HugeiconsIcon icon={RefreshIcon} size={12} strokeWidth={1.75} />
        </Button>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {tr("Your subscription login - no API key.")}{" "}
        {status === "installed" && version
          ? `Detected ${version}.`
          : status === "missing"
            ? "Install the CLI first, then re-check."
            : ""}
      </p>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="text-[11px] text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => setRevealed((r) => !r)}
        >
          {tr("Sign-in help")}{" "}</button>
        <button
          type="button"
          className="text-[11px] text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => void openUrl(provider.consoleUrl)}
        >
          {tr("Get the CLI")}{" "}</button>
      </div>
      {revealed && (
        <p className="rounded border border-border bg-muted/40 px-2 py-1 font-mono text-[10.5px] text-muted-foreground">
          {cli.loginHint}
        </p>
      )}
    </div>
  );
}
