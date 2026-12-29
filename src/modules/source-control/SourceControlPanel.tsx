import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { IS_MAC } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { t, useLocaleVersion } from "@/modules/theme/locales";
import { fileIconUrl } from "@/modules/explorer/lib/iconResolver";
import AddSquareIcon from "@hugeicons/core-free-icons/AddSquareIcon";
import AiContentGenerator02Icon from "@hugeicons/core-free-icons/AiContentGenerator02Icon";
import Archive01Icon from "@hugeicons/core-free-icons/Archive01Icon";
import ArchiveArrowDownIcon from "@hugeicons/core-free-icons/ArchiveArrowDownIcon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import ArrowUp01Icon from "@hugeicons/core-free-icons/ArrowUp01Icon";
import CheckmarkCircle01Icon from "@hugeicons/core-free-icons/CheckmarkCircle01Icon";
import Delete01Icon from "@hugeicons/core-free-icons/Delete01Icon";
import Download01Icon from "@hugeicons/core-free-icons/Download01Icon";
import FolderGitTwoIcon from "@hugeicons/core-free-icons/FolderGitTwoIcon";
import GitMergeIcon from "@hugeicons/core-free-icons/GitMergeIcon";
import MinusSignIcon from "@hugeicons/core-free-icons/MinusSignIcon";
import MinusSignSquareIcon from "@hugeicons/core-free-icons/MinusSignSquareIcon";
import Refresh01Icon from "@hugeicons/core-free-icons/Refresh01Icon";
import RemoveSquareIcon from "@hugeicons/core-free-icons/RemoveSquareIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  native,
  type GitConflictFile,
  type GitStashEntry,
} from "@/modules/ai/lib/native";
import { useChatStore } from "@/modules/ai/store/chatStore";
import type { SourceControlSummary } from "./useSourceControl";
import {
  useSourceControlPanel,
  type SourceControlEntry,
} from "./useSourceControlPanel";
import { BranchSwitcher } from "./BranchSwitcher";
import GitPullRequestIcon from "@hugeicons/core-free-icons/GitPullRequestIcon";
import { IssuePanel } from "@/modules/issues/IssuePanel";
import { PullRequestPanel } from "@/modules/pull-requests/PullRequestPanel";

import { useT } from "@/modules/theme/locales";
type Props = {
  open: boolean;
  sourceControl: SourceControlSummary;
  onOpenDiff: (input: {
    path: string;
    repoRoot: string;
    mode: "+" | "-";
    originalPath: string | null;
    title?: string;
  }) => void;
  /** Explicit refresh request - fired when the user clicks into the panel
   *  (pointerdown anywhere inside it). Together with the Refresh icon and
   *  the rail icon click, these are the ONLY triggers (no background
   *  focus/file-change polling - the user asked for no blinking). */
  onRequestRefresh?: () => void;
};

const SOURCE_CONTROL_TOOLTIP_CLASS =
  "border border-border/70 bg-zinc-950 text-zinc-100 shadow-lg shadow-black/30 dark:border-border/60 dark:bg-zinc-950 dark:text-zinc-100";

const ROW_HEIGHTS = {
  banner: 32,
  groupHeader: 28,
  entry: 30,
  emptyPlaceholder: 24,
} as const;

type GroupId = "staged" | "unstaged" | "stash";

type RowDescriptor =
  | { kind: "banner-conflicts"; key: string }
  | { kind: "group-header"; key: string; group: GroupId; count: number }
  | { kind: "entry"; key: string; group: GroupId; entry: SourceControlEntry }
  | { kind: "stash-row"; key: string; entry: GitStashEntry }
  | { kind: "empty"; key: string; group: GroupId; text: string };

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function dirname(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "";
  return normalized.slice(0, index);
}

function entryPathLabel(entry: SourceControlEntry): string {
  if (entry.originalPath) return `${entry.originalPath} → ${entry.path}`;
  return dirname(entry.path);
}

function upstreamBadgeLabel(upstream: string | null | undefined): string {
  if (!upstream) return "No upstream";
  return upstream;
}

/** Convert a git remote URL + branch name into a GitHub tree browse URL.
 *  Handles https://, git@, and ssh:// formats. Returns null for
 *  non-GitHub remotes. */
function parseGithubBranchUrl(remoteUrl: string, branch: string): string | null {
  const m =
    remoteUrl.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?(?:\/|$)/);
  if (!m) return null;
  return `https://github.com/${m[1]}/tree/${branch}`;
}

function statusTone(code: string): string {
  switch (code) {
    case "A":
      return "text-emerald-600/80 dark:text-emerald-400/85";
    case "U":
      return "text-teal-600/80 dark:text-teal-400/85";
    case "M":
      return "text-amber-600/85 dark:text-amber-400/90";
    case "D":
      return "text-rose-600/80 dark:text-rose-400/85";
    case "R":
      return "text-sky-600/80 dark:text-sky-400/85";
    default:
      return "text-muted-foreground/75";
  }
}

function statusAccent(code: string): string {
  switch (code) {
    case "A":
      return "bg-emerald-500/85";
    case "U":
      return "bg-teal-500/85";
    case "M":
      return "bg-amber-500/85";
    case "D":
      return "bg-rose-500/85";
    case "R":
      return "bg-sky-500/85";
    default:
      return "bg-muted-foreground/40";
  }
}

export const SourceControlPanel = memo(function SourceControlPanel({
  open,
  sourceControl,
  onOpenDiff,
  onRequestRefresh,
}: Props) {
  const tr = useT();
  const scm = useSourceControlPanel(open, sourceControl, onOpenDiff);
  useLocaleVersion(); // re-render on language switch (T3 parity seam)
  const refreshAnimationRef = useRef<number | null>(null);
  const [refreshAnimating, setRefreshAnimating] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [prsOpen, setPrsOpen] = useState(false);

  // Click-into-the-panel refresh: any pointerdown inside the panel is the
  // user "focusing" Source Control - refresh once (debounced by the App-
  // supplied scheduler). Registered on the WINDOW with a check that the
  // event lands inside THIS panel, so it survives React portals (branch
  // switcher popovers render in portals but are panel-scoped UX).
  // EXEMPTION (2026-11-02): interactive TEXT inputs (the commit box) opt out
  // via [data-no-sc-refresh] — clicking into the commit box to type is not a
  // "look at git state" gesture, and a refresh here remounts the textarea and
  // wipes the caret mid-typing.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target?.closest("[data-source-control-panel]")) return;
      if (target.closest("[data-no-sc-refresh]")) return;
      onRequestRefresh?.();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open, onRequestRefresh]);
  const [stagedOpen, setStagedOpen] = useState(true);
  const [unstagedOpen, setUnstagedOpen] = useState(true);
  const [stashesOpen, setStashesOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (refreshAnimationRef.current) {
        window.clearTimeout(refreshAnimationRef.current);
      }
    };
  }, []);

  const isRefreshing = scm.panelState === "loading";
  // Background refresh in flight (incl. the initial remote fetch): surface a
  // syncing indicator in the header instead of leaving the previous
  // project's branch label / "detached" badge frozen with no explanation.
  const isSyncing = scm.isSyncing === true;
  const repoLabel = useMemo(() => {
    if (!scm.status) return "Source Control";
    return scm.status.isDetached ? "detached" : scm.status.branch;
  }, [scm.status]);

  // Conflict details (files + the line of each conflict region), fetched from
  // the git backend so the banner can show a count and the popover can show
  // exactly where each conflict is — GitHub Desktop style. Re-fetched whenever
  // the conflict set may have changed (repo root / status change).
  const [conflictFiles, setConflictFiles] = useState<GitConflictFile[]>([]);
  useEffect(() => {
    const repoRoot = scm.status?.repoRoot;
    if (!repoRoot || !scm.hasConflicts) {
      setConflictFiles([]);
      return;
    }
    let cancelled = false;
    native
      .gitListConflicts(repoRoot)
      .then((files) => {
        if (!cancelled) setConflictFiles(files);
      })
      .catch(() => {
        if (!cancelled) setConflictFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [scm.status?.repoRoot, scm.hasConflicts]);

  // Total number of conflict regions across all conflicted files (for the
  // "N conflicts in M files" summary in the banner/popover).
  const conflictCount = useMemo(
    () => conflictFiles.reduce((n, f) => n + f.regions.length, 0),
    [conflictFiles],
  );

  const askKaiToResolveConflicts = useCallback(() => {
    const root = scm.status?.repoRoot;
    const branch = scm.status?.branch ?? "(unknown)";
    const context = [
      `Merge conflicts to resolve (repo: ${root ?? "unknown"}, branch: ${branch}):`,
      ...(conflictFiles.length > 0
        ? conflictFiles.map((f) => `- ${f.path}`)
        : ["(no specific files were reported)"]),
      "",
      "Resolve these merge conflicts so the working tree can be committed.",
    ].join("\n");

    const store = useChatStore.getState();
    store.attachSelection(context, "terminal");
    store.openPanel();
    store.focusInput("Resolve the merge conflicts");
  }, [scm.status, conflictFiles]);
  const [branchUrl, setBranchUrl] = useState<string | null>(null);
  useEffect(() => {
    const repoRoot = scm.status?.repoRoot;
    if (!repoRoot || !scm.status || scm.status.isDetached) {
      setBranchUrl(null);
      return;
    }
    let cancelled = false;
    native.gitRemoteUrl(repoRoot).then((raw) => {
      if (cancelled || !raw) return;
      setBranchUrl(parseGithubBranchUrl(raw, scm.status!.branch));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [scm.status?.repoRoot, scm.status?.branch, scm.status?.isDetached]);

  const commitShortcut = IS_MAC ? "⌘↩" : "Ctrl+Enter";
  const generateShortcut = IS_MAC ? "⌘G" : "Ctrl+G";
  const canCommit =
    scm.stagedEntries.length > 0 &&
    scm.commitMessage.trim().length > 0 &&
    !scm.actionBusy &&
    !scm.hasConflicts;
  const commitDisabledReason = scm.actionBusy
    ? "Wait for the current Git action to finish."
    : scm.hasConflicts
      ? "Resolve merge conflicts before committing."
      : scm.stagedEntries.length === 0
        ? "Stage changes to enable commit."
        : scm.commitMessage.trim().length === 0
          ? "Enter a commit message to enable commit."
          : null;
  const commitHint = canCommit
    ? `Commit with ${commitShortcut}.`
    : (commitDisabledReason ?? `Commit with ${commitShortcut}.`);
  const pushHint = scm.pushHint ?? "Push is unavailable right now.";
  const pushDisabledReason = scm.actionBusy
    ? "Wait for the current Git action to finish."
    : pushHint;
  const stagedCount = scm.stagedEntries.length;
  const unstagedCount = scm.unstagedEntries.length;
  const stashCount = scm.stashes.length;
  const pushStatusLabel = upstreamBadgeLabel(scm.status?.upstream);
  const hasUpstream = !!scm.status?.upstream;
  const isDiverged =
    !!scm.status && scm.status.ahead > 0 && scm.status.behind > 0;

  const canPull =
    hasUpstream &&
    !scm.actionBusy &&
    !sourceControl.busyAction;

  const footerFeedback = useMemo(() => {
    if (scm.actionError)
      return { tone: "error", message: scm.actionError } as const;
    if (scm.remoteError)
      return { tone: "error", message: scm.remoteError } as const;
    if (scm.actionMessage)
      return { tone: "success", message: scm.actionMessage } as const;
    return null;
  }, [scm.actionError, scm.actionMessage, scm.remoteError]);

  const handleCommitShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      canCommit
    ) {
      event.preventDefault();
      void scm.commit();
      return;
    }
    if (
      event.key.toLowerCase() === "g" &&
      (event.metaKey || event.ctrlKey) &&
      scm.canGenerateCommitMessage
    ) {
      event.preventDefault();
      void scm.generateCommitMessage();
    }
  };

  const handleRefresh = useCallback(() => {
    setRefreshAnimating(true);
    if (refreshAnimationRef.current) {
      window.clearTimeout(refreshAnimationRef.current);
    }
    void scm.refresh().finally(() => {
      refreshAnimationRef.current = window.setTimeout(() => {
        setRefreshAnimating(false);
        refreshAnimationRef.current = null;
      }, 450);
    });
  }, [scm]);

  const handlePull = useCallback(() => {
    void scm.pull();
  }, [scm]);

  const rows = useMemo<RowDescriptor[]>(() => {
    const result: RowDescriptor[] = [];
    if (scm.hasConflicts) {
      result.push({ kind: "banner-conflicts", key: "banner-conflicts" });
    }

    if (stagedCount > 0) {
      result.push({
        kind: "group-header",
        key: "header-staged",
        group: "staged",
        count: stagedCount,
      });
      if (stagedOpen) {
        for (const entry of scm.stagedEntries) {
          result.push({
            kind: "entry",
            key: `staged:${entry.key}`,
            group: "staged",
            entry,
          });
        }
      }
    }

    if (unstagedCount > 0) {
      result.push({
        kind: "group-header",
        key: "header-unstaged",
        group: "unstaged",
        count: unstagedCount,
      });
      if (unstagedOpen) {
        for (const entry of scm.unstagedEntries) {
          result.push({
            kind: "entry",
            key: `unstaged:${entry.key}`,
            group: "unstaged",
            entry,
          });
        }
      }
    }

    if (stashCount > 0) {
      result.push({
        kind: "group-header",
        key: "header-stash",
        group: "stash",
        count: stashCount,
      });
      if (stashesOpen) {
        for (const entry of scm.stashes) {
          result.push({
            kind: "stash-row",
            key: `stash:${entry.index}`,
            entry,
          });
        }
      }
    }

    return result;
  }, [
    scm.stagedEntries,
    scm.unstagedEntries,
    scm.stashes,
    stagedCount,
    stashCount,
    stagedOpen,
    unstagedCount,
    unstagedOpen,
    stashesOpen,
  ]);

  const rowKeyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => map.set(row.key, index));
    return map;
  }, [rows]);

  useEffect(() => {
    if (!focusedRowKey) return;
    if (!rowKeyToIndex.has(focusedRowKey)) {
      setFocusedRowKey(null);
    }
  }, [focusedRowKey, rowKeyToIndex]);

  const focusableIndices = useMemo(() => {
    const out: number[] = [];
    rows.forEach((row, index) => {
      if (row.kind === "entry") out.push(index);
    });
    return out;
  }, [rows]);

  const estimateSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return ROW_HEIGHTS.entry;
      switch (row.kind) {
        case "banner-conflicts":
          return ROW_HEIGHTS.banner;
        case "group-header":
          return ROW_HEIGHTS.groupHeader;
        case "entry":
          return ROW_HEIGHTS.entry;
        case "stash-row":
          return ROW_HEIGHTS.entry;
        case "empty":
          return ROW_HEIGHTS.emptyPlaceholder;
      }
    },
    [rows],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    overscan: 12,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const moveFocus = useCallback(
    (direction: 1 | -1) => {
      if (focusableIndices.length === 0) return;
      const currentIndex =
        focusedRowKey === null ? -1 : (rowKeyToIndex.get(focusedRowKey) ?? -1);
      let pos = focusableIndices.findIndex((i) => i === currentIndex);
      if (pos === -1) pos = direction > 0 ? -1 : focusableIndices.length;
      let nextPos = pos + direction;
      if (nextPos < 0) nextPos = 0;
      if (nextPos > focusableIndices.length - 1)
        nextPos = focusableIndices.length - 1;
      const targetRowIndex = focusableIndices[nextPos];
      const target = rows[targetRowIndex];
      if (!target) return;
      setFocusedRowKey(target.key);
      virtualizer.scrollToIndex(targetRowIndex, { align: "auto" });
    },
    [focusableIndices, focusedRowKey, rowKeyToIndex, rows, virtualizer],
  );

  const activateFocused = useCallback(() => {
    if (!focusedRowKey) return;
    const index = rowKeyToIndex.get(focusedRowKey);
    if (index === undefined) return;
    const row = rows[index];
    if (!row || row.kind !== "entry") return;
    void scm.selectEntry(row.entry);
  }, [focusedRowKey, rowKeyToIndex, rows, scm]);

  const toggleStageFocused = useCallback(() => {
    if (!focusedRowKey) return;
    const index = rowKeyToIndex.get(focusedRowKey);
    if (index === undefined) return;
    const row = rows[index];
    if (!row || row.kind !== "entry") return;
    if (row.group === "staged") void scm.unstageEntry(row.entry);
    else void scm.stageEntry(row.entry);
  }, [focusedRowKey, rowKeyToIndex, rows, scm]);

  const discardFocused = useCallback(() => {
    if (!focusedRowKey) return;
    const index = rowKeyToIndex.get(focusedRowKey);
    if (index === undefined) return;
    const row = rows[index];
    if (!row || row.kind !== "entry" || row.group !== "unstaged") return;
    scm.requestDiscardEntry(row.entry);
  }, [focusedRowKey, rowKeyToIndex, rows, scm]);

  const handlePanelKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT")
      ) {
        return;
      }
      const meta = event.metaKey || event.ctrlKey;
      if (meta && (event.key === "r" || event.key === "R")) {
        event.preventDefault();
        handleRefresh();
        return;
      }
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          moveFocus(1);
          break;
        case "ArrowUp":
          event.preventDefault();
          moveFocus(-1);
          break;
        case "Enter":
          if (focusedRowKey) {
            event.preventDefault();
            activateFocused();
          }
          break;
        case "s":
        case "S":
          if (!meta) {
            event.preventDefault();
            toggleStageFocused();
          }
          break;
        case "d":
        case "D":
          if (!meta) {
            event.preventDefault();
            discardFocused();
          }
          break;
      }
    },
    [
      activateFocused,
      discardFocused,
      focusedRowKey,
      handleRefresh,
      moveFocus,
      toggleStageFocused,
    ],
  );

  if (!open) return null;

  const pullBusy = sourceControl.busyAction === "pull";

  return (
    <TooltipProvider delayDuration={800} skipDelayDuration={300}>
      <aside
        data-source-control-panel
        className="relative flex h-full min-w-0 flex-col bg-card/80 backdrop-blur [contain:layout_style]"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 pb-2.5 pt-3">
          <div className="flex min-w-0 items-center gap-1.5">
            {scm.status ? (
              <BranchSwitcher
                repoRoot={scm.status.repoRoot}
                currentBranch={scm.status.branch}
                isDetached={scm.status.isDetached}
                onChanged={() => scm.refresh({ mutation: true })}
              />
            ) : (
              <div className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-foreground/5 px-2 py-1 text-[11.5px] font-medium leading-none text-foreground">
                <HugeiconsIcon
                  icon={FolderGitTwoIcon}
                  size={12}
                  strokeWidth={1.9}
                  className="shrink-0 text-muted-foreground"
                />
                <span className="max-w-[140px] truncate">{repoLabel}</span>
              </div>
            )}
            {branchUrl ? (
              <a
                href={branchUrl}
                target="_blank"
                rel="noreferrer"
                title={`View ${scm.status?.branch ?? "branch"} on GitHub`}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              >
                <HugeiconsIcon
                  icon={FolderGitTwoIcon}
                  size={13}
                  strokeWidth={1.9}
                />
              </a>
            ) : null}
            {scm.status && (scm.status.ahead > 0 || scm.status.behind > 0) ? (
              <div className="flex shrink-0 items-center gap-0.5 text-[10px] font-semibold tabular-nums leading-none">
                {scm.status.ahead > 0 ? (
                  <span className="inline-flex items-center gap-0.5 rounded-md border border-emerald-500/35 px-1 py-0.5 text-emerald-700 dark:text-emerald-300">
                    <HugeiconsIcon
                      icon={ArrowUp01Icon}
                      size={9}
                      strokeWidth={2.2}
                    />
                    {scm.status.ahead}
                  </span>
                ) : null}
                {scm.status.behind > 0 ? (
                  <span className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/35 px-1 py-0.5 text-amber-700 dark:text-amber-300">
                    <HugeiconsIcon
                      icon={ArrowDown01Icon}
                      size={9}
                      strokeWidth={2.2}
                    />
                    {scm.status.behind}
                  </span>
                ) : null}
              </div>
            ) : null}
            {scm.status?.isDetached ? (
              <span className="rounded bg-muted/55 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {tr("detached")}{" "}</span>
            ) : null}
            {isSyncing ? (
              <span
                title={tr("Syncing with remote — showing the last known status")}
                className="inline-flex shrink-0 items-center"
              >
                <Spinner className="size-2.5" />
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {scm.status ? (
              <IconActionButton
                label={t("Issues")}
                onClick={() => { setIssuesOpen((value) => !value); setPrsOpen(false); }}
                side="bottom"
              >
                <HugeiconsIcon icon={FolderGitTwoIcon} size={14} strokeWidth={1.9} />
              </IconActionButton>
            ) : null}
            {scm.status ? (
              <IconActionButton
                label={t("Pull requests")}
                onClick={() => { setPrsOpen((value) => !value); setIssuesOpen(false); }}
                side="bottom"
              >
                <HugeiconsIcon icon={GitPullRequestIcon} size={14} strokeWidth={1.9} />
              </IconActionButton>
            ) : null}
            <IconActionButton
              label={
                pullBusy
                  ? "Pulling…"
                  : !hasUpstream
                    ? "No upstream configured"
                    : isDiverged
                      ? `Pull & merge ${scm.status?.behind ?? 0} commits — conflicts may need resolution`
                      : (scm.status?.behind ?? 0) > 0
                        ? `Pull ${scm.status?.behind ?? 0} commits (fast-forward)`
                        : "Pull from remote (up to date)"
              }
              disabled={!canPull}
              onClick={handlePull}
              side="bottom"
            >
              {pullBusy ? (
                <Spinner className="size-3" />
              ) : (
                <HugeiconsIcon
                  icon={Download01Icon}
                  size={14}
                  strokeWidth={1.9}
                />
              )}
            </IconActionButton>
            <IconActionButton
              label={tr("Refresh source control")}
              disabled={isRefreshing || !!scm.actionBusy}
              onClick={handleRefresh}
              side="bottom"
            >
              {isRefreshing ? (
                <Spinner className="size-3.5" />
              ) : (
                <HugeiconsIcon
                  icon={Refresh01Icon}
                  size={14}
                  strokeWidth={1.9}
                  className={cn(refreshAnimating && "animate-spin")}
                />
              )}
            </IconActionButton>
          </div>
        </header>

        {issuesOpen && scm.status ? (
          <div className="absolute inset-x-0 bottom-0 top-[49px] z-10 overflow-hidden border-b border-border/50 bg-card">
            <IssuePanel repoRoot={scm.status.repoRoot} onClose={() => setIssuesOpen(false)} />
          </div>
        ) : null}
        {prsOpen && scm.status ? (
          <div className="absolute inset-x-0 bottom-0 top-[49px] z-10 overflow-hidden border-b border-border/50 bg-card">
            <PullRequestPanel repoRoot={scm.status.repoRoot} onClose={() => setPrsOpen(false)} />
          </div>
        ) : null}

        {scm.panelState === "loading" ? (
          <PanelCenter title={tr("Loading repository")} />
        ) : null}

        {scm.panelState === "no-repo" ? (
          <PanelCenter
            title={tr("No repository")}
            body="The active workspace is not inside a Git repository."
          />
        ) : null}

        {scm.panelState === "error" ? (
          <PanelCenter
            title={tr("Source control error")}
            body={scm.statusError ?? "Unknown source control error"}
            action={
              <Button size="sm" onClick={() => void scm.refresh()}>
                {tr("Retry")}{" "}</Button>
            }
          />
        ) : null}

        {scm.panelState === "ready" && scm.status ? (
          <>
            <div className="relative shrink-0 space-y-2 border-b border-border/40 bg-gradient-to-b from-card/65 to-card/30 px-2.5 pb-2.5 pt-2.5">
              <div
                className={cn(
                  "relative rounded-lg border bg-background/95 shadow-sm transition-colors",
                  scm.commitMessage.length > 0
                    ? "border-border/70"
                    : "border-border/45",
                  "focus-within:border-primary/45 focus-within:shadow-md focus-within:shadow-primary/5",
                )}
              >
                <Textarea
                  value={scm.commitMessage}
                  onChange={(event) => scm.setCommitMessage(event.target.value)}
                  onKeyDown={handleCommitShortcut}
                  placeholder={tr("Commit message")}
                  rows={3}
                  // Click-to-refresh exemption (2026-11-02): the panel treats
                  // any pointerdown inside it as "user is looking at git" and
                  // refreshes — but clicking into the commit box is a TYPING
                  // action. A refresh remounts this textarea (panelState
                  // cycles through loading) and the caret disappears mid-
                  // word. Opt out of that trigger; commit/stage actions still
                  // refresh explicitly on completion.
                  data-no-sc-refresh
                  className={cn(
                    "min-h-[72px] border-  resize-none rounded-lg  bg-transparent px-3 pb-7 pt-2.5 text-[12.5px] leading-snug shadow-none placeholder:text-muted-foreground/65 focus-visible:ring-0 focus:border-0",
                  )}
                />
                <div className="pointer-events-none absolute inset-x-3 bottom-1.5 flex items-center justify-between p-1 gap-2 text-[10px] tabular-nums text-muted-foreground/55">
                  {scm.commitMessage.length > 0 ? (
                    <span>{tr("Ch:")}{" "}{scm.commitMessage.length}</span>
                  ) : (
                    <span className="flex gap-2 items-center">
                      {commitShortcut} {tr("to commit")}{" "}</span>
                  )}
                </div>
                <div className="absolute right-1 top-1">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={`${scm.generateCommitMessageHint} (${generateShortcut})`}
                        disabled={!scm.canGenerateCommitMessage}
                        onClick={() => void scm.generateCommitMessage()}
                        className={cn(
                          "inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground/65 transition-colors",
                          "hover:bg-foreground/[0.06] hover:text-foreground",
                          "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground/65",
                        )}
                      >
                        {scm.actionBusy === "generate-message" ? (
                          <Spinner className="size-3" />
                        ) : (
                          <HugeiconsIcon
                            icon={AiContentGenerator02Icon}
                            size={14}
                            strokeWidth={1.75}
                          />
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent
                      side="left"
                      className={cn(
                        SOURCE_CONTROL_TOOLTIP_CLASS,
                        "text-[10.5px]",
                      )}
                    >
                      {`${scm.generateCommitMessageHint} (${generateShortcut})`}
                    </TooltipContent>
                  </Tooltip>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                    "flex h-4 shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none",
                    canCommit
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : stagedCount > 0
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "border-border/40 bg-muted/30 text-muted-foreground",
                  )}
                >
                  {stagedCount === 0
                    ? "Empty"
                    : `${stagedCount} staged`}
                </span>
                <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground/65">
                  {pushStatusLabel}
                </span>
              </div>

              </div>

              <div className="grid w-full grid-cols-2 gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="xs"
                      className="h-7 cursor-pointer text-[11.5px] font-semibold tracking-tight shadow-sm disabled:cursor-not-allowed disabled:shadow-none"
                      disabled={!canCommit}
                      onClick={() => void scm.commit()}
                    >
                      {scm.actionBusy === "commit" ? "Committing…" : "Commit"}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="bottom"
                    className={cn(
                      SOURCE_CONTROL_TOOLTIP_CLASS,
                      "text-[10.5px]",
                    )}
                  >
                    {commitHint}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="xs"
                      variant="secondary"
                      className="h-7 cursor-pointer text-[11.5px] font-medium disabled:cursor-not-allowed"
                      disabled={!scm.canPush || !!scm.actionBusy}
                      onClick={() => void scm.push()}
                    >
                      {scm.actionBusy === "push"
                        ? "Pushing…"
                        : !hasUpstream && (scm.status?.ahead ?? 0) > 0
                          ? "Publish"
                          : "Push"}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="bottom"
                    className={cn(
                      SOURCE_CONTROL_TOOLTIP_CLASS,
                      "max-w-64 text-[10.5px]",
                    )}
                  >
                    {pushDisabledReason}
                  </TooltipContent>
                </Tooltip>
              </div>

              <div className="grid w-full grid-cols-1 gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="xs"
                      variant="outline"
                      className="h-7 cursor-pointer text-[11px] font-medium disabled:cursor-not-allowed"
                      disabled={!scm.canOpenPr || !!scm.actionBusy}
                      onClick={() => void scm.openPr()}
                    >
                      {tr("Open pull request…")}{" "}</Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="bottom"
                    className={cn(
                      SOURCE_CONTROL_TOOLTIP_CLASS,
                      "max-w-64 text-[10.5px]",
                    )}
                  >
                    {tr("Push the branch first — opens the repo host's create-PR page (GitHub, GitLab, Bitbucket).")}{" "}</TooltipContent>
                </Tooltip>
              </div>

              <CommitFeedback feedback={footerFeedback} />
            </div>

            {scm.allClean ? <CleanTreeHint repoLabel={repoLabel} /> : null}

            <div
              ref={containerRef}
              tabIndex={0}
              role="listbox"
              aria-label={tr("Changed files")}
              aria-activedescendant={
                focusedRowKey ? `scm-row-${focusedRowKey}` : undefined
              }
              onKeyDown={handlePanelKeyDown}
              className="relative min-h-0 flex-1 outline-none focus-visible:ring-1 focus-visible:ring-primary/30"
            >
              <div
                ref={scrollRef}
                className="h-full overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable]"
              >
                <div
                  style={{
                    height: virtualizer.getTotalSize(),
                    position: "relative",
                    width: "100%",
                  }}
                >
                  {virtualizer.getVirtualItems().map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    if (!row) return null;
                    return (
                      <div
                        key={virtualRow.key}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: virtualRow.size,
                          transform: `translateY(${virtualRow.start}px)`,
                        }}
                      >
                        <RowRenderer
                          row={row}
                          focused={focusedRowKey === row.key}
                          selected={scm.selected}
                          actionBusy={scm.actionBusy}
                          stagedOpen={stagedOpen}
                          unstagedOpen={unstagedOpen}
                          stashesOpen={stashesOpen}
                          setStagedOpen={setStagedOpen}
                          setUnstagedOpen={setUnstagedOpen}
                          setStashesOpen={setStashesOpen}
                          onFocusRow={setFocusedRowKey}
                          onStageAll={scm.stageAllEntries}
                          onUnstageAll={scm.unstageAllEntries}
                          onDiscardAll={scm.requestDiscardAll}
                          onStashAll={scm.stashAll}
                          onSelectEntry={scm.selectEntry}
                          onStageEntry={scm.stageEntry}
                          onUnstageEntry={scm.unstageEntry}
                          onDiscardEntry={scm.requestDiscardEntry}
                          stashBusy={scm.stashBusy}
                          onPopStash={scm.popStash}
                          onApplyStash={scm.applyStash}
                          onDropStash={scm.requestDropStash}
                          conflictFiles={conflictFiles}
                          conflictCount={conflictCount}
                          onAskKaiResolve={askKaiToResolveConflicts}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </>
        ) : null}
      </aside>

      <AlertDialog
        open={scm.pendingDiscard !== null}
        onOpenChange={(o) => {
          if (!o) scm.cancelPendingDiscard();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Discard changes?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {scm.pendingDiscard?.scope === "all"
                ? `This will discard ${scm.pendingDiscard.label} and cannot be undone.`
                : scm.pendingDiscard
                  ? `Discard changes in "${scm.pendingDiscard.label}"? This cannot be undone.`
                  : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => scm.cancelPendingDiscard()}>
              {tr("Cancel")}{" "}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void scm.confirmPendingDiscard()}>
              {tr("Discard")}{" "}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={scm.pendingSignConfirm}
        onOpenChange={(o) => {
          if (!o) scm.cancelSignCommit();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Sign this commit?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("GPG signing is set to \"approval needed\". Sign with your selected key (shows a Verified badge on GitHub), or commit without signing.")}{" "}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => scm.cancelSignCommit()}>
              {tr("Cancel")}{" "}</AlertDialogCancel>
            <Button
              variant="secondary"
              onClick={() => void scm.confirmSignCommit(false)}
            >
              {tr("Commit unsigned")}{" "}</Button>
            <AlertDialogAction onClick={() => void scm.confirmSignCommit(true)}>
              {tr("Sign & commit")}{" "}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={scm.pendingDropStash !== null}
        onOpenChange={(o) => {
          if (!o) scm.cancelDropStash();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Drop stash?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {scm.pendingDropStash
                ? `Drop ${scm.pendingDropStash.refName} ("${scm.pendingDropStash.subject}")? This cannot be undone.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => scm.cancelDropStash()}>
              {tr("Cancel")}{" "}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void scm.confirmDropStash()}>
              {tr("Drop")}{" "}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
});

function PanelCenter({
  title,
  body,
  action,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <div className="text-sm font-medium">{title}</div>
      {body ? (
        <div className="max-w-64 text-[11px] leading-relaxed text-muted-foreground">
          {body}
        </div>
      ) : null}
      {action}
    </div>
  );
}

function CleanTreeHint({ repoLabel }: { repoLabel: string }) {
  const tr = useT();
  return (
    <div className="flex shrink-0 flex-col items-center gap-1.5 px-4 py-4 text-center">
      <div className="flex size-8 items-center justify-center rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
        <HugeiconsIcon
          icon={CheckmarkCircle01Icon}
          size={16}
          strokeWidth={1.75}
        />
      </div>
      <div className="text-[11.5px] font-medium">{tr("Working tree clean")}</div>
      <div className="text-[10.5px] leading-snug text-muted-foreground">
        {tr("on")}{" "}<span className="font-mono text-foreground/80">{repoLabel}</span>
      </div>
    </div>
  );
}

type RowRendererProps = {
  row: RowDescriptor;
  focused: boolean;
  selected: { path: string; mode: "+" | "-" } | null;
  actionBusy: string | null;
  stagedOpen: boolean;
  unstagedOpen: boolean;
  stashesOpen: boolean;
  setStagedOpen: (open: boolean) => void;
  setUnstagedOpen: (open: boolean) => void;
  setStashesOpen: (open: boolean) => void;
  onFocusRow: (key: string | null) => void;
  onStageAll: () => Promise<void> | void;
  onUnstageAll: () => Promise<void> | void;
  onDiscardAll: () => void;
  onStashAll: () => Promise<void> | void;
  onSelectEntry: (entry: SourceControlEntry) => Promise<void>;
  onStageEntry: (entry: SourceControlEntry) => Promise<void>;
  onUnstageEntry: (entry: SourceControlEntry) => Promise<void>;
  onDiscardEntry: (entry: SourceControlEntry) => void;
  stashBusy: string | null;
  onPopStash: (entry: GitStashEntry) => Promise<void> | void;
  onApplyStash: (entry: GitStashEntry) => Promise<void> | void;
  onDropStash: (entry: GitStashEntry) => void;
  conflictFiles: GitConflictFile[];
  conflictCount: number;
  onAskKaiResolve: () => void;
};

const RowRenderer = memo(function RowRenderer(props: RowRendererProps) {
  const { row } = props;
  switch (row.kind) {
    case "banner-conflicts":
      return (
        <ConflictsBanner
          conflictFiles={props.conflictFiles}
          conflictCount={props.conflictCount}
          onAskKaiResolve={props.onAskKaiResolve}
        />
      );
    case "group-header":
      return <GroupHeader {...props} row={row} />;
    case "entry":
      return <EntryRow {...props} row={row} />;
    case "stash-row":
      return <StashRow {...props} row={row} />;
    case "empty":
      return (
        <div className="px-3 pt-0.5 text-[11px] text-muted-foreground/80">
          {row.text}
        </div>
      );
  }
});

function ConflictsBanner({
  conflictFiles,
  conflictCount,
  onAskKaiResolve,
}: {
  conflictFiles: GitConflictFile[];
  conflictCount: number;
  onAskKaiResolve: () => void;
}) {
  const tr = useT();
  const fileCount = conflictFiles.length;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="mx-2 mt-1 flex h-7 w-[calc(100%-1rem)] cursor-pointer items-center gap-1.5 rounded-md border border-destructive/25 bg-destructive/[0.07] px-2 text-left text-[10.5px] leading-none text-destructive transition-colors hover:bg-destructive/[0.12] dark:text-red-300"
        >
          <HugeiconsIcon
            icon={GitMergeIcon}
            size={12}
            strokeWidth={2}
            className="shrink-0"
          />
          <span className="truncate font-medium">
            {conflictCount > 0
              ? `${conflictCount} conflict${conflictCount === 1 ? "" : "s"} in ${fileCount} file${fileCount === 1 ? "" : "s"}`
              : "Unresolved Merge Conflicts"}
          </span>
          {conflictCount > 0 ? (
            <span className="shrink-0 rounded bg-destructive/20 px-1.5 py-0.5 text-[9.5px] font-semibold tabular-nums">
              {conflictCount}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="z-50 w-80 gap-0 rounded-xl p-3 text-sm text-popover-foreground"
      >
        <div className="flex items-center gap-2">
          <HugeiconsIcon
            icon={GitMergeIcon}
            size={15}
            strokeWidth={1.9}
            className="shrink-0 text-destructive"
          />
          <div className="text-[12.5px] font-medium">
            {conflictCount > 0
              ? `${conflictCount} conflict${conflictCount === 1 ? "" : "s"} in ${fileCount} file${fileCount === 1 ? "" : "s"}`
              : "Resolve merge conflicts"}
          </div>
        </div>

        {conflictFiles.length > 0 ? (
          <div className="mt-2 flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border border-border/50 bg-muted/30 p-1.5">
            {conflictFiles.map((f) => {
              const lines = f.regions.map((r) => r.line);
              const summary =
                lines.length === 1
                  ? `line ${lines[0]}`
                  : `lines ${lines.join(", ")}`;
              return (
                <div key={f.path} className="px-1 py-0.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate font-mono text-[10.5px] leading-relaxed text-foreground/90">
                      {f.path}
                    </span>
                    <span className="shrink-0 text-[9.5px] font-medium tabular-nums text-destructive">
                      {f.regions.length}
                    </span>
                  </div>
                  <div className="truncate text-[9.5px] leading-relaxed text-muted-foreground">
                    {summary}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
          {tr("Ask KAI to read the conflict markers and resolve them so the working tree can be committed.")}{" "}</p>

        <Button
          size="xs"
          className="mt-2.5 w-full cursor-pointer"
          onClick={onAskKaiResolve}
        >
          <HugeiconsIcon
            icon={AiContentGenerator02Icon}
            size={13}
            strokeWidth={1.9}
            className="shrink-0"
          />
          {tr("Ask KAI to resolve")}{" "}</Button>
      </PopoverContent>
    </Popover>
  );
}

function GroupHeader({
  row,
  stagedOpen,
  unstagedOpen,
  stashesOpen,
  setStagedOpen,
  setUnstagedOpen,
  setStashesOpen,
  actionBusy,
  onStageAll,
  onUnstageAll,
  onDiscardAll,
  onStashAll,
  stashBusy,
}: RowRendererProps & {
  row: Extract<RowDescriptor, { kind: "group-header" }>;
}) {
  const tr = useT();
  const isOpen =
    row.group === "staged"
      ? stagedOpen
      : row.group === "unstaged"
        ? unstagedOpen
        : stashesOpen;
  const toggle = () => {
    if (row.group === "staged") setStagedOpen(!stagedOpen);
    else if (row.group === "unstaged") setUnstagedOpen(!unstagedOpen);
    else setStashesOpen(!stashesOpen);
  };
  const title =
    row.group === "staged" ? "Staged" : row.group === "unstaged" ? "Changes" : "Stashes";

  return (
    <div className="flex h-7 items-center gap-1.5 px-2">
      <button
        type="button"
        onClick={toggle}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left text-muted-foreground/85 transition-colors hover:bg-accent/30 hover:text-foreground"
        aria-expanded={isOpen}
      >
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          size={10}
          strokeWidth={2.2}
          className={cn(
            "shrink-0 transition-transform duration-150",
            isOpen && "rotate-90",
          )}
        />
        <span className="truncate text-[10.5px] font-semibold uppercase tracking-[0.16em]">
          {title}
        </span>
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-border/60 px-1 text-[9.5px] font-semibold tabular-nums text-muted-foreground">
          {row.count}
        </span>
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        {row.group === "unstaged" ? (
          <IconActionButton
            label={tr("Stash all changes")}
            disabled={actionBusy !== null || stashBusy !== null || row.count === 0}
            onClick={() => void onStashAll()}
          >
            {stashBusy === "stash:all" ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon
                icon={Archive01Icon}
                size={12}
                strokeWidth={1.85}
              />
            )}
          </IconActionButton>
        ) : null}
        {row.group === "unstaged" ? (
          <IconActionButton
            label={tr("Discard all changes")}
            disabled={actionBusy !== null || row.count === 0}
            onClick={() => onDiscardAll()}
          >
            {actionBusy === "discard:all" ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon
                icon={RemoveSquareIcon}
                size={12}
                strokeWidth={1.85}
              />
            )}
          </IconActionButton>
        ) : null}
        {row.group === "unstaged" ? (
          <IconActionButton
            label={tr("Stage all")}
            disabled={actionBusy !== null || row.count === 0}
            onClick={() => void onStageAll()}
          >
            {actionBusy === "stage:all" ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon icon={AddSquareIcon} size={12} strokeWidth={2} />
            )}
          </IconActionButton>
        ) : null}
        {row.group === "staged" ? (
          <IconActionButton
            label={tr("Unstage all")}
            disabled={actionBusy !== null || row.count === 0}
            onClick={() => void onUnstageAll()}
          >
            {actionBusy === "unstage:all" ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon icon={MinusSignIcon} size={12} strokeWidth={2} />
            )}
          </IconActionButton>
        ) : null}
      </div>
    </div>
  );
}

const EntryRow = memo(function EntryRow({
  row,
  focused,
  selected,
  actionBusy,
  onFocusRow,
  onSelectEntry,
  onStageEntry,
  onUnstageEntry,
  onDiscardEntry,
}: RowRendererProps & {
  row: Extract<RowDescriptor, { kind: "entry" }>;
}) {
  const entry = row.entry;
  const isSelected =
    !!selected && selected.path === entry.path && selected.mode === entry.mode;
  const fileName = basename(entry.path);
  const iconUrl = fileIconUrl(fileName);
  const pathLabel = entryPathLabel(entry);
  const actionType = row.group === "staged" ? "unstage" : "stage";
  const actionLabel = actionType === "stage" ? "Stage" : "Unstage";
  const onAction =
    actionType === "stage"
      ? () => void onStageEntry(entry)
      : () => void onUnstageEntry(entry);
  const showDiscard = row.group === "unstaged";
  const isBusy = actionBusy === `${actionType}:${entry.path}`;
  const isDiscardBusy = actionBusy === `discard:${entry.path}`;
  const disabled = actionBusy !== null;

  return (
    <div
      id={`scm-row-${row.key}`}
      data-focused={focused || undefined}
      data-selected={isSelected || undefined}
      role="option"
      aria-selected={isSelected}
      onMouseDown={() => onFocusRow(row.key)}
      className={cn(
        "group relative flex h-[30px] items-center gap-2 rounded-md pl-2 pr-1.5 transition-colors duration-100",
        focused
          ? "bg-accent/60"
          : isSelected
            ? "bg-accent/55 text-foreground"
            : "hover:bg-accent/30",
      )}
    >
      <span
        className={cn(
          "pointer-events-none absolute inset-y-1 left-0 w-[2px] rounded-full transition-opacity",
          statusAccent(entry.statusCode),
          isSelected || focused
            ? "opacity-100"
            : "opacity-55 group-hover:opacity-95",
        )}
        aria-hidden
      />
      <button
        type="button"
        onClick={() => {
          onFocusRow(row.key);
          void onSelectEntry(entry);
        }}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        {iconUrl ? (
          <img src={iconUrl} alt="" className="size-4 shrink-0" />
        ) : (
          <span className="size-4 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5 leading-none">
          <span
            className={cn(
              "truncate text-[12px] leading-tight",
              isSelected || focused
                ? "font-semibold text-foreground"
                : "font-medium text-foreground/95",
              pathLabel ? "max-w-[58%] shrink-0" : "min-w-0 flex-1",
            )}
          >
            {fileName}
          </span>
          {pathLabel ? (
            <span className="min-w-0 flex-1 truncate text-[10.5px] leading-tight text-muted-foreground/75">
              {pathLabel}
            </span>
          ) : null}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 data-[focused=true]:opacity-100 data-[selected=true]:opacity-100">
        {showDiscard ? (
          <IconActionButton
            label={`Discard ${entry.path}`}
            disabled={disabled}
            side="top"
            onClick={() => onDiscardEntry(entry)}
          >
            {isDiscardBusy ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon
                icon={RemoveSquareIcon}
                size={11}
                strokeWidth={1.9}
              />
            )}
          </IconActionButton>
        ) : null}
        <IconActionButton
          label={`${actionLabel} ${entry.path}`}
          disabled={disabled}
          side="top"
          onClick={onAction}
        >
          {isBusy ? (
            <Spinner className="size-3" />
          ) : (
            <HugeiconsIcon
              icon={actionType === "unstage" ? MinusSignSquareIcon : AddSquareIcon}
              size={12}
              strokeWidth={2}
            />
          )}
        </IconActionButton>
      </div>

      <span
        className={cn(
          "inline-flex w-3.5 shrink-0 justify-center font-mono text-[10.5px] font-semibold leading-none tabular-nums",
          statusTone(entry.statusCode),
        )}
        title={entry.statusLabel}
      >
        {entry.statusCode}
      </span>
    </div>
  );
});

const StashRow = memo(function StashRow({
  row,
  stashBusy,
  onPopStash,
  onApplyStash,
  onDropStash,
}: RowRendererProps & {
  row: Extract<RowDescriptor, { kind: "stash-row" }>;
}) {
  const entry = row.entry;
  const isPopBusy = stashBusy === `pop:${entry.index}`;
  const isApplyBusy = stashBusy === `apply:${entry.index}`;
  const isDropBusy = stashBusy === `drop:${entry.index}`;
  const disabled = stashBusy !== null;

  return (
    <div
      id={`scm-row-${row.key}`}
      className="group relative flex h-[30px] items-center gap-2 rounded-md pl-2 pr-1.5 transition-colors duration-100 hover:bg-accent/30"
    >
      <span
        className="pointer-events-none absolute inset-y-1 left-0 w-[2px] rounded-full bg-sky-500/70 opacity-55 group-hover:opacity-95"
        aria-hidden
      />
      <HugeiconsIcon
        icon={Archive01Icon}
        size={14}
        strokeWidth={1.75}
        className="shrink-0 text-muted-foreground"
      />
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5 leading-none">
        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80">
          {entry.refName}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-tight text-foreground/95">
          {entry.subject}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 data-[focused=true]:opacity-100">
        <IconActionButton
          label={`Apply ${entry.refName}`}
          disabled={disabled}
          side="top"
          onClick={() => void onApplyStash(entry)}
        >
          {isApplyBusy ? (
            <Spinner className="size-3" />
          ) : (
            <HugeiconsIcon
              icon={ArchiveArrowDownIcon}
              size={11}
              strokeWidth={1.9}
            />
          )}
        </IconActionButton>
        <IconActionButton
          label={`Pop ${entry.refName} (apply & drop)`}
          disabled={disabled}
          side="top"
          onClick={() => void onPopStash(entry)}
        >
          {isPopBusy ? (
            <Spinner className="size-3" />
          ) : (
            <HugeiconsIcon
              icon={ArrowUp01Icon}
              size={11}
              strokeWidth={1.9}
            />
          )}
        </IconActionButton>
        <IconActionButton
          label={`Drop ${entry.refName}`}
          disabled={disabled}
          side="top"
          onClick={() => onDropStash(entry)}
        >
          {isDropBusy ? (
            <Spinner className="size-3" />
          ) : (
            <HugeiconsIcon
              icon={Delete01Icon}
              size={11}
              strokeWidth={1.9}
            />
          )}
        </IconActionButton>
      </div>
    </div>
  );
});

function IconActionButton({
  label,
  disabled,
  side = "left",
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  side?: "left" | "top" | "right" | "bottom";
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className="size-6 p-3 cursor-pointer rounded-md text-muted-foreground hover:text-foreground disabled:cursor-not-allowed"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent
        side={side}
        className={cn(SOURCE_CONTROL_TOOLTIP_CLASS, "text-[10.5px]")}
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function CommitFeedback({
  feedback,
}: {
  feedback: { tone: "error" | "success"; message: string } | null;
}) {
  const [visibleFeedback, setVisibleFeedback] = useState(feedback);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    if (!feedback) {
      setIsVisible(false);
      return;
    }
    setVisibleFeedback(feedback);
    setIsVisible(true);
    const hideTimer = window.setTimeout(() => setIsVisible(false), 6000);
    const clearTimer = window.setTimeout(() => {
      setVisibleFeedback((current) =>
        current?.message === feedback.message && current.tone === feedback.tone
          ? null
          : current,
      );
    }, 6300);
    return () => {
      window.clearTimeout(hideTimer);
      window.clearTimeout(clearTimer);
    };
  }, [feedback]);

  if (!visibleFeedback) return null;

  const isError = visibleFeedback.tone === "error";
  return (
    <div
      className={cn(
        "mt-1 flex min-w-0 items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] leading-snug shadow-sm backdrop-blur transition-[opacity,transform,color] duration-200",
        isVisible ? "translate-y-0 opacity-100" : "-translate-y-1 opacity-0",
        isError
          ? "border-destructive/30 bg-destructive/5 text-destructive"
          : "border-emerald-500/20 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300",
      )}
    >
      <span
        className={cn(
          "min-w-0 flex-1 break-words whitespace-normal",
          isError ? "text-destructive" : "",
        )}
      >
        {visibleFeedback.message}
      </span>
    </div>
  );
}
