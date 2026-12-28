import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { t, useLocaleVersion } from "@/modules/theme/locales";
import FolderGitTwoIcon from "@hugeicons/core-free-icons/FolderGitTwoIcon";
import FolderTreeIcon from "@hugeicons/core-free-icons/FolderTreeIcon";
import GitForkIcon from "@hugeicons/core-free-icons/GitForkIcon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import type { SidebarViewId } from "./types";

export const SIDEBAR_RAIL_HEIGHT = 42;

const RAIL_TOOLTIP_CLASS =
  "border border-border/60 bg-zinc-950 text-zinc-100 shadow-lg shadow-black/30 dark:bg-zinc-950 dark:text-zinc-100";

type RailSlot =
  | {
      kind: "view";
      id: SidebarViewId;
      label: string;
      icon: Parameters<typeof HugeiconsIcon>[0]["icon"];
      badge?: number;
    }
  | {
      kind: "action";
      id: string;
      label: string;
      icon: Parameters<typeof HugeiconsIcon>[0]["icon"];
      onTrigger: () => void;
      disabled?: boolean;
      active?: boolean;
    };

type Props = {
  activeView: SidebarViewId;
  onSelectView: (view: SidebarViewId) => void;
  changedCount: number;
  onOpenGitGraph?: () => void;
};

export function SidebarRail({
  activeView,
  onSelectView,
  changedCount,
  onOpenGitGraph,
}: Props) {
  // Localization (T3 parity): re-render on language switch; rail labels
  // are the highest-traffic translated chrome.
  useLocaleVersion();
  const slots: RailSlot[] = [
    {
      kind: "view",
      id: "explorer",
      label: t("Files"),
      icon: FolderTreeIcon,
    },
    {
      kind: "view",
      id: "source-control",
      label: t("Source control"),
      icon: FolderGitTwoIcon,
      badge: changedCount,
    },
    {
      kind: "action",
      id: "git-graph",
      label: t("Git graph"),
      icon: GitForkIcon,
      onTrigger: () => onOpenGitGraph?.(),
      disabled: !onOpenGitGraph,
    },
    {
      kind: "view",
      id: "extensions",
      label: t("Extensions"),
      icon: PuzzleIcon,
    },
  ];

  return (
    <div
      className="flex h-full items-center justify-around border-t border-border/60 bg-card/85 px-1.5 backdrop-blur"
    >
      {slots.map((slot) => {
        const isActive = slot.kind === "view" && slot.id === activeView;
        const isAction = slot.kind === "action";
        const isActionActive = isAction && slot.active === true;
        const isDisabled = isAction && slot.disabled === true;
        const showBadge =
          slot.kind === "view" && !!slot.badge && slot.badge > 0;
        return (
          <Tooltip key={slot.id}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={slot.label}
                aria-pressed={isActive || undefined}
                disabled={isDisabled}
                onClick={() => {
                  if (slot.kind === "view") onSelectView(slot.id);
                  else slot.onTrigger();
                }}
                className={cn(
                  "group relative inline-flex size-9 cursor-pointer items-center justify-center rounded-lg border outline-none transition-[background-color,border-color,color,box-shadow] duration-150",
                  "focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-0",
                  "disabled:cursor-not-allowed disabled:opacity-40",
                  isActive
                    ? "border-border/70 bg-foreground/[0.07] text-foreground shadow-[inset_0_0_0_1px_rgba(255,255,255,0.02)] dark:bg-foreground/[0.09]"
                    : isActionActive
                      ? "border-border/60 bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.08] dark:bg-foreground/[0.08]"
                      : isAction
                        ? "border-transparent bg-foreground/[0.025] text-muted-foreground hover:border-border/60 hover:bg-foreground/[0.06] hover:text-foreground dark:bg-foreground/[0.04]"
                        : "border-transparent bg-foreground/[0.035] text-muted-foreground hover:border-border/55 hover:bg-foreground/[0.07] hover:text-foreground dark:bg-foreground/[0.05]",
                )}
              >
                <HugeiconsIcon
                  icon={slot.icon}
                  size={17}
                  strokeWidth={isActive ? 2 : 1.75}
                  className="transition-[stroke-width] duration-150"
                />
                {showBadge ? (
                  <span
                    className={cn(
                      "pointer-events-none absolute -right-1 -top-1 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full border px-1 text-[8.5px] font-semibold leading-none tabular-nums",
                      "border-border/70 bg-card text-muted-foreground/95 ring-2 ring-card",
                    )}
                  >
                    {slot.badge! > 99 ? "99+" : slot.badge}
                  </span>
                ) : null}
              </button>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              sideOffset={8}
              className={cn(RAIL_TOOLTIP_CLASS, "text-[10.5px]")}
            >
              {slot.label}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
