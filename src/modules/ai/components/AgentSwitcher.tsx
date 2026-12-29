import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import AbsoluteIcon from "@hugeicons/core-free-icons/AbsoluteIcon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import CodeIcon from "@hugeicons/core-free-icons/CodeIcon";
import PaintBrush04Icon from "@hugeicons/core-free-icons/PaintBrush04Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import ShieldUserIcon from "@hugeicons/core-free-icons/ShieldUserIcon";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMemo } from "react";
import { BUILTIN_AGENTS, type Agent, type AgentIconId } from "../lib/agents";
import { useAgentsStore } from "../store/agentsStore";
import { useChatStore } from "../store/chatStore";
import { getSessionPreferences } from "../store/sessionPreferences";

import { useT } from "@/modules/theme/locales";
const ICONS: Record<AgentIconId, typeof CodeIcon> = {
  coder: CodeIcon,
  architect: AbsoluteIcon,
  reviewer: PencilEdit02Icon,
  security: ShieldUserIcon,
  designer: PaintBrush04Icon,
  spark: SparklesIcon,
};

export function AgentSwitcher({ isMiniWindow, expanded }: { isMiniWindow?: boolean; expanded?: boolean }) {
  const tr = useT();
  // Subscribe to customAgents + activeId so the trigger updates live.
  const customAgents = useAgentsStore((s) => s.customAgents);
  const projectActiveId = useAgentsStore((s) => s.activeId);
  const sessionId = useChatStore((s) => s.activeSessionId);
  const activeId = (sessionId ? getSessionPreferences(sessionId).personaId : undefined) ?? projectActiveId;
  const setActiveId = useAgentsStore((s) => s.setActiveId);

  // Merge customAgents OVER builtins by id (same precedence the model path
  // uses in chatRuntime.getAgentPersona): Settings saves a builtin edit as
  // a customAgents entry with the SAME id, so builtin-first listing showed
  // the OLD name after a rename AND listed the override twice (once under
  // Built-in, once under Custom) with duplicate React keys.
  const list = useMemo(() => {
    const byId = new Map<string, Agent>();
    for (const b of BUILTIN_AGENTS) byId.set(b.id, b);
    for (const c of customAgents) byId.set(c.id, { ...c, builtIn: byId.has(c.id) });
    return [...byId.values()];
  }, [customAgents]);

  const noneSelected = activeId === "__none__";
  const active = noneSelected ? null : (list.find((a) => a.id === activeId) ?? list[0]);
  const builtIn = list.filter((a) => a.builtIn);
  const custom = list.filter((a) => !a.builtIn);
  const ActiveIcon = active ? (ICONS[active.icon] ?? SparklesIcon) : SparklesIcon;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="xs"
          variant="outline"
          className={cn(
            expanded
              ? "flex h-6 w-60 items-center gap-1 rounded-md border border-border/60 bg-card px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
              : !isMiniWindow
                ? "flex h-6 items-center gap-1 rounded-md border border-border/60 bg-card px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
                : "text-xs mr-1",
          )}
          title={noneSelected ? "No agent persona" : `Agent: ${active?.name ?? ""}`}
        >
          {noneSelected ? (
            <span className={cn("truncate text-muted-foreground/70", expanded ? "w-full" : "max-w-[7rem]")}>
              {tr("No persona")}{" "}</span>
          ) : (
            <>
              <HugeiconsIcon icon={ActiveIcon} size={11} strokeWidth={1.75} />
              <span className={cn("truncate", expanded ? "w-full" : "max-w-[7rem]")}>{active?.name}</span>
            </>
          )}
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            size={10}
            strokeWidth={2}
            className="opacity-70"
          />
        </Button>
      </DropdownMenuTrigger>
      {/* max-h-80 caps the list — with 7 built-ins + customs the menu used
          to stretch to the bottom of the window. Compact rows (py-1,
          11px/9.5px text) fit ~9 items in the cap; overflow scrolls.
          NO width override: the ui content already sizes itself to the
          trigger width (w-(--radix-dropdown-menu-trigger-width)); adding
          w-full/min-w-0 here made the portal resolve to max-content and the
          panel blew out far wider than the header pill (2026-11-27). */}
      <DropdownMenuContent align="start" className="max-h-80 min-w-60">
        <DropdownMenuItem
          onSelect={() => setActiveId("__none__")}
          className={cn(
            "flex items-start gap-1.5 px-2 py-1 text-[11px]",
            noneSelected && "bg-accent/40",
          )}
        >
          <span className="text-muted-foreground/70 text-[10px] mt-0.5 w-3 text-center">
            —
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{tr("None")}</span>
            <span className="line-clamp-1 text-[9.5px] text-muted-foreground">
              {tr("No persona — use the base system prompt only")}{" "}</span>
          </span>
          {noneSelected ? (
            <HugeiconsIcon
              icon={Tick02Icon}
              size={12}
              strokeWidth={2}
              className="mt-0.5 shrink-0 text-foreground"
            />
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <div className="px-2 pt-1 pb-0.5 text-[9px] font-medium tracking-wide text-muted-foreground uppercase">
          {tr("Built-in")}{" "}</div>
        {builtIn.map((a) => {
          const Icon = ICONS[a.icon] ?? SparklesIcon;
          return (
            <DropdownMenuItem
              key={a.id}
              onSelect={() => setActiveId(a.id)}
              className={cn(
                "flex items-start gap-1.5 px-2 py-1 text-[11px]",
                a.id === activeId && "bg-accent/40",
              )}
            >
              <HugeiconsIcon
                icon={Icon}
                size={12}
                strokeWidth={1.75}
                className={cn(
                  "mt-0.5",
                  a.id === activeId
                    ? "text-foreground"
                    : "text-muted-foreground",
                )}
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{a.name}</span>
                <span className="line-clamp-1 text-[9.5px] text-muted-foreground">
                  {a.description}
                </span>
              </span>
              {a.id === activeId ? (
                <HugeiconsIcon
                  icon={Tick02Icon}
                  size={12}
                  strokeWidth={2}
                  className="mt-0.5 shrink-0 text-foreground"
                />
              ) : null}
            </DropdownMenuItem>
          );
        })}
        {custom.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 pt-1 pb-0.5 text-[9px] font-medium tracking-wide text-muted-foreground uppercase">
              {tr("Custom")}{" "}</div>
            {custom.map((a) => {
              const Icon = ICONS[a.icon] ?? SparklesIcon;
              return (
                <DropdownMenuItem
                  key={a.id}
                  onSelect={() => setActiveId(a.id)}
                  className={cn(
                    "flex items-start gap-1.5 px-2 py-1 text-[11px]",
                    a.id === activeId && "bg-accent/40",
                  )}
                >
                  <HugeiconsIcon
                    icon={Icon}
                    size={12}
                    strokeWidth={1.75}
                    className="mt-0.5 text-muted-foreground"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{a.name}</span>
                    {a.description ? (
                      <span className="line-clamp-1 text-[9.5px] text-muted-foreground">
                        {a.description}
                      </span>
                    ) : null}
                  </span>
                  {a.id === activeId ? (
                    <HugeiconsIcon
                      icon={Tick02Icon}
                      size={12}
                      strokeWidth={2}
                      className="mt-0.5 shrink-0 text-foreground"
                    />
                  ) : null}
                </DropdownMenuItem>
              );
            })}
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => void openSettingsWindow("agents")}
          className="gap-1.5 px-2 py-1 text-[11px] text-muted-foreground"
        >
          <HugeiconsIcon icon={Settings01Icon} size={12} strokeWidth={1.75} />
          {tr("Manage agents…")}{" "}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export { ICONS as AGENT_ICONS };
