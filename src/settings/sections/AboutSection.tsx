import { Button } from "@/components/ui/button";
import Alert02Icon from "@hugeicons/core-free-icons/Alert02Icon";
import Clock01Icon from "@hugeicons/core-free-icons/Clock01Icon";
import GithubIcon from "@hugeicons/core-free-icons/GithubIcon";
import Globe02Icon from "@hugeicons/core-free-icons/Globe02Icon";
import RefreshIcon from "@hugeicons/core-free-icons/RefreshIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useUpdater } from "@/modules/updater/useUpdater";
import { getName, getVersion } from "@tauri-apps/api/app";
import { homeDir } from "@tauri-apps/api/path";
import { openUrl } from "@tauri-apps/plugin-opener";
import { arch, platform } from "@tauri-apps/plugin-os";
import { useEffect, useState } from "react";
import { useVisibleInterval } from "@/lib/useVisibleInterval";
import { SectionHeader } from "../components/SectionHeader";
import {
  MAX_ISSUE_URL_BYTES,
  buildIssueBody,
  diagnostics,
  fitBodyForUrl,
  health,
  type HealthCounts,
} from "../lib/diagnostics";

import { useT } from "@/modules/theme/locales";
const REPO_URL = "https://github.com/Omodaka9375/kai";
const AUTHOR_URL = "https://github.com/Omodaka9375";
const WEBSITE = "https://kaiide.com";

const PLATFORM_LABEL: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  ios: "iOS",
  android: "Android",
  freebsd: "FreeBSD",
};

export function AboutSection() {
  const tr = useT();
  const [version, setVersion] = useState("");
  const [name, setName] = useState("Kai");
  const [build, setBuild] = useState("");
  const [reporting, setReporting] = useState(false);
  const [reportError, setReportError] = useState("");
  const [hc, setHc] = useState<HealthCounts | null>(null);
  const updater = useUpdater({ autoCheck: false });

  // Uptime only (process start is captured Rust-side at launch). Refreshes
  // once a minute — the old 10s poll ran for memory/session counters that
  // were remote-debugging aids, not everyday numbers, and aren't shown now.
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      health.counts().then((c) => {
        if (alive) setHc(c);
      }).catch(() => {});
    };
    refresh();
    return () => {
      alive = false;
    };
  }, []);
  // Visibility-aware 60s uptime refresh (2026-12-17): pauses while hidden.
  useVisibleInterval(() => {
    health.counts().then(setHc).catch(() => {});
  }, 60_000);

  useEffect(() => {
    void getVersion().then(setVersion);
    void getName().then(setName);
    try {
      const p = platform();
      const a = arch();
      const platformLabel = PLATFORM_LABEL[p] ?? p;
      setBuild(`${platformLabel} · ${a}`);
    } catch {
      setBuild("");
    }
  }, []);

  const reportIssue = async () => {
    setReporting(true);
    setReportError("");
    try {
      const bundle = await diagnostics.collect();
      const home = await homeDir().catch(() => null);
      const title = `Bug report — v${bundle.version} (${bundle.os}/${bundle.arch})`;
      const base = `${REPO_URL}/issues/new?title=${encodeURIComponent(title)}&body=`;

      // Budget the body so title + base + body stay under GitHub's ~8 KB
      // URL limit (the full bundle is still available via "Copy diagnostics").
      const budget =
        MAX_ISSUE_URL_BYTES - (base.length + encodeURIComponent(title).length);
      const body = fitBodyForUrl(buildIssueBody(bundle, home), budget);
      const url = `${base}${encodeURIComponent(body)}`;
      await openUrl(url);
    } catch (e) {
      setReportError(e instanceof Error ? e.message : String(e));
    } finally {
      setReporting(false);
    }
  };

  const copyDiagnostics = async () => {
    setReporting(true);
    setReportError("");
    try {
      const bundle = await diagnostics.collect();
      const home = await homeDir().catch(() => null);
      const body = buildIssueBody(bundle, home);
      await navigator.clipboard.writeText(body);
    } catch (e) {
      setReportError(e instanceof Error ? e.message : String(e));
    } finally {
      setReporting(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader title={tr("About")} description="" />

      <div className="flex items-center gap-4 rounded-xl border border-border/60 bg-card/60 p-5">
        <img src="/logo.png" alt="" className="size-12" draggable={false} />
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] font-semibold tracking-tight">
            {name}
          </span>
          <span className="text-[11px] text-muted-foreground">
            {tr("Open-source AI-native terminal emulator")}{" "}</span>
          <span className="mt-1 font-mono text-[11px] text-muted-foreground">
            {tr("v")}{version || "—"}
          </span>
        </div>
      </div>

      <dl className="grid grid-cols-[110px_1fr] gap-y-2.5 text-[12px]">
        <dt className="text-muted-foreground">{tr("Build")}</dt>
        <dd className="font-mono text-[11.5px]">
          {build ? `${build} · v${version}` : `v${version}`}
        </dd>

        <dt className="text-muted-foreground">{tr("License")}</dt>
        <dd>{tr("Apache 2.0")}</dd>

        <dt className="text-muted-foreground">{tr("Website")}</dt>
        <dd>
          <button
            type="button"
            onClick={() => void openUrl(WEBSITE)}
            className="inline-flex items-center gap-1.5 rounded-md text-[12px] underline-offset-2 hover:text-foreground hover:underline"
          >
            <HugeiconsIcon icon={Globe02Icon} size={12} strokeWidth={1.75} />
            {tr("kaiide.com")}{" "}</button>
        </dd>

        <dt className="text-muted-foreground">{tr("Author")}</dt>
        <dd>
          <button
            type="button"
            onClick={() => void openUrl(AUTHOR_URL)}
            className="inline-flex items-center gap-1.5 rounded-md text-[12px] underline-offset-2 hover:text-foreground hover:underline"
          >
            <HugeiconsIcon icon={GithubIcon} size={12} strokeWidth={1.75} />
            {tr("Omodaka9375")}{" "}</button>
        </dd>
      </dl>

      {hc && (
        <dl className="grid grid-cols-[110px_1fr] gap-y-2.5 text-[12px]">
          <dt className="text-muted-foreground">{tr("Uptime")}</dt>
          <dd className="font-mono text-[11.5px]">
            {Math.floor(hc.uptimeSecs / 3600)}{tr("h")}{" "}{Math.floor((hc.uptimeSecs % 3600) / 60)}{tr("m")}{" "}</dd>
        </dl>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-2">
          {updater.status.kind === "available" ? (
            <Button
              variant="default"
              size="sm"
              onClick={() => void updater.install()}
              className="gap-1.5"
            >
              {tr("Install update (")}{updater.status.update.version})
            </Button>
          ) : updater.status.kind === "manual-available" ? (
            <Button
              variant="default"
              size="sm"
              onClick={() => void openUrl(updater.status.kind === "manual-available" ? updater.status.info.releaseUrl : REPO_URL)}
              className="gap-1.5"
            >
              {tr("Download v")}{updater.status.info.version}
            </Button>
          ) : updater.status.kind === "downloading" ? (
            <Button variant="outline" size="sm" disabled className="gap-1.5">
              <HugeiconsIcon icon={RefreshIcon} size={12} strokeWidth={1.75} className="animate-spin" />
              {tr("Downloading")}{updater.status.contentLength
                ? ` ${Math.round((updater.status.downloaded / updater.status.contentLength) * 100)}%`
                : "…"}
            </Button>
          ) : updater.status.kind === "ready" ? (
            <Button variant="outline" size="sm" disabled className="gap-1.5">
              {tr("Restarting…")}{" "}</Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void updater.check({ manual: true })}
              disabled={updater.status.kind === "checking"}
              className="gap-1.5"
            >
              <HugeiconsIcon icon={RefreshIcon} size={12} strokeWidth={1.75} className={updater.status.kind === "checking" ? "animate-spin" : ""} />
              {updater.status.kind === "checking"
                ? "Checking…"
                : updater.status.kind === "uptodate"
                  ? "Up to date"
                  : updater.status.kind === "error"
                    ? "Retry check"
                    : "Check for updates"}
            </Button>
          )}
          {(updater.status.kind === "available" || updater.status.kind === "manual-available") && (
            <Button variant="ghost" size="sm" onClick={updater.dismiss}>
              {tr("Dismiss")}{" "}</Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void openUrl(`${REPO_URL}/blob/main/CHANGELOG.md`)}
            className="gap-1.5"
          >
            <HugeiconsIcon icon={Clock01Icon} size={12} strokeWidth={1.75} />
            {tr("Changelog")}{" "}</Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void reportIssue()}
            disabled={reporting}
            title={tr("Open a new GitHub issue with logs pre-attached")}
            className="gap-1.5"
          >
            <HugeiconsIcon icon={Alert02Icon} size={12} strokeWidth={1.75} />
            {tr("Report an issue")}{" "}</Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void openUrl(REPO_URL)}
            className="gap-1.5"
          >
            <HugeiconsIcon icon={GithubIcon} size={12} strokeWidth={1.75} />
            {tr("View on GitHub")}{" "}</Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void copyDiagnostics()}
            disabled={reporting}
            title={tr("Copy a redacted diagnostic bundle to the clipboard")}
          >
            {tr("Copy diagnostics")}{" "}</Button>
        </div>
        {updater.status.kind === "error" && (
          <p className="text-[11px] text-destructive">{updater.status.message}</p>
        )}
        {reportError && (
          <p className="text-[11px] text-destructive">{reportError}</p>
        )}
      </div>
    </div>
  );
}
