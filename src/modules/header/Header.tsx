import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WindowControls } from "@/components/WindowControls";
import { useProjectsMenu } from "@/app/projectsMenu";
import { cn } from "@/lib/utils";
import { IS_MAC, KEY_SEP, USE_CUSTOM_WINDOW_CONTROLS } from "@/lib/platform";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { RadioMarquee } from "@/modules/radio";
import {
  getBindingTokens,
  SHORTCUTS,
  type ShortcutId,
} from "@/modules/shortcuts/shortcuts";
import type { Tab } from "@/modules/tabs";
import { TabBar } from "@/modules/tabs";
import AiScanIcon from "@hugeicons/core-free-icons/AiScanIcon";
import FloppyDiskIcon from "@hugeicons/core-free-icons/FloppyDiskIcon";
import FolderAddIcon from "@hugeicons/core-free-icons/FolderAddIcon";
import GlobeIcon from "@hugeicons/core-free-icons/GlobeIcon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import KeyboardIcon from "@hugeicons/core-free-icons/KeyboardIcon";
import LockKeyIcon from "@hugeicons/core-free-icons/LockKeyIcon";
import Mic01Icon from "@hugeicons/core-free-icons/Mic01Icon";
import PlusSignIcon from "@hugeicons/core-free-icons/PlusSignIcon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import SidebarLeftIcon from "@hugeicons/core-free-icons/SidebarLeftIcon";
import DashboardSquare01Icon from "@hugeicons/core-free-icons/DashboardSquare01Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import { GRID_CHAT_MAX } from "@/modules/ai/store/projectChatGrid";
import { useProjectRailItems } from "@/app/projectsMenu";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import Upload04Icon from "@hugeicons/core-free-icons/Upload04Icon";
import UserGroupIcon from "@hugeicons/core-free-icons/UserGroupIcon";
import UserMultiple02Icon from "@hugeicons/core-free-icons/UserMultiple02Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { setGridLayoutShape, type GridLayoutShape } from "@/modules/settings/store";
import { useProjectChatGridStore } from "@/modules/ai/store/projectChatGrid";
import {
  GRID_LAYOUT_SHAPES,
  type GridLayoutShape as GridShape,
} from "@/modules/ai/store/projectChatGrid";
import {
  SearchInline,
  type SearchInlineHandle,
  type SearchTarget,
} from "./SearchInline";

import { useT } from "@/modules/theme/locales";
type Props = {
  tabs: Tab[];
  activeId: number;
  onSelect: (id: number) => void;
  onNew: () => void;
  onNewEditor: () => void;
  onNewApiTester: () => void;
  onNewPrivate: () => void;
  onClose: (id: number) => void;
  onCloseOthers: (id: number) => void;
  onPin: (id: number) => void;
  onMove: (dragId: number, hoverId: number) => void;
  onSplitTab: (id: number) => void;
  splitTabId: number | null;
  onToggleSidebar: () => void;
  onToggleChatGrid: () => void;
  chatGridOpen: boolean;
  /** Hamburger app menu trigger node (App supplies it so it shares the
   *  rail's FileMenu handlers). Rendered ONLY while Workspaces is open:
   *  the rail's own top-left hamburger is the normal path, and the rail is
   *  collapsed (w-0, pointer-events-none) in grid mode - so this is the
   *  fallback mount, not a second copy. */
  fileMenuSlot?: ReactNode;
  onSplit: (dir: "row" | "col") => void;
  onOpenShortcuts: () => void;
  searchTarget: SearchTarget;
  searchRef: RefObject<SearchInlineHandle | null>;
  projectName: string | null;
};

type FileMenuProps = {
  onSave: () => void;
  onSaveAll: () => void;
  dirtyCount: number;
  activeTab?: Tab;
  children: ReactNode;
};

const COMPACT_WIDTH = 720;

/** Mini visual preview of one grid shape: a tiny CSS grid of cell dots that
 *  mirrors the real shape (hero = one big left cell + 2x2 right). Purely
 *  decorative — the label carries the meaning for a11y. */
function GridShapePreview({ shape }: { shape: GridLayoutShape }) {
  const cell = "rounded-[1px] bg-current";
  const dot = (extra: string, key: string) => (
    <span key={key} className={`${cell} ${extra}`} />
  );
  switch (shape) {
    case "row":
      return (
        <span className="grid h-4 w-7 grid-cols-2 gap-[2px] text-muted-foreground">
          {dot("col-span-1", "a")}
          {dot("col-span-1", "b")}
        </span>
      );
    case "square":
      return (
        <span className="grid h-4 w-4 grid-cols-2 grid-rows-2 gap-[2px] text-muted-foreground">
          {dot("", "a")}
          {dot("", "b")}
          {dot("", "c")}
          {dot("", "d")}
        </span>
      );
    case "six":
      return (
        <span className="grid h-4 w-6 grid-cols-3 grid-rows-2 gap-[2px] text-muted-foreground">
          {dot("", "a")}
          {dot("", "b")}
          {dot("", "c")}
          {dot("", "d")}
          {dot("", "e")}
          {dot("", "f")}
        </span>
      );
    case "eight":
      return (
        <span className="grid h-4 w-8 grid-cols-4 grid-rows-2 gap-[2px] text-muted-foreground">
          {dot("", "a")}
          {dot("", "b")}
          {dot("", "c")}
          {dot("", "d")}
          {dot("", "e")}
          {dot("", "f")}
          {dot("", "g")}
          {dot("", "h")}
        </span>
      );
    case "hero":
      return (
        <span className="grid h-4 w-6 grid-cols-4 grid-rows-2 gap-[2px] text-muted-foreground">
          {dot("col-span-2 row-span-2", "a")}
          {dot("col-span-1", "b")}
          {dot("col-span-1", "c")}
          {dot("col-span-1", "d")}
          {dot("col-span-1", "e")}
        </span>
      );
    default:
      // auto: three stacked dots = shape follows count.
      return (
        <span className="flex h-4 w-7 flex-col justify-center gap-[2px] text-muted-foreground">
          <span className={`${cell} h-[3px] w-full`} />
          <span className={`${cell} h-[3px] w-2/3`} />
          <span className={`${cell} h-[3px] w-1/3`} />
        </span>
      );
  }
}

/** Workspaces grid-shape picker (2026-12-01): rendered in Workspaces mode,
 *  left of the search bar. Choosing a shape persists gridLayoutShape and
 *  the grid re-renders immediately (cells capped to the shape's capacity;
 *  extra projects surface the same cap notice as the 24-cell cap). */
function GridShapePicker() {
  const tr = useT();
  const shape = usePreferencesStore((s) => s.gridLayoutShape);
  const [open, setOpen] = useState(false);
  const active = GRID_LAYOUT_SHAPES.find((s) => s.id === shape) ?? GRID_LAYOUT_SHAPES[0];
  const pick = (id: GridLayoutShape) => {
    setOpen(false);
    if (id !== shape) void setGridLayoutShape(id);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={tr("Grid layout")}
          title={`Grid layout — ${active.label} (${active.desc})`}
          className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <GridShapePreview shape={shape} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" className="w-52 rounded-xl p-1.5">
        <div className="px-2 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
          {tr("Grid layout")}{" "}</div>
        {GRID_LAYOUT_SHAPES.map((s) => {
          const isActive = s.id === shape;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => pick(s.id as GridShape)}
              aria-pressed={isActive}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent",
                isActive && "bg-accent",
              )}
            >
              <span className="flex h-4 w-8 shrink-0 items-center justify-center">
                <GridShapePreview shape={s.id as GridShape} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">{s.label}</span>
                <span className="block truncate text-[10px] leading-3 text-muted-foreground/70">
                  {s.desc}
                </span>
              </span>
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

/** +N chip beside the Workspaces toggle listing projects that exceed the
 *  grid shape's capacity (2026-12-10 ask: replace the in-grid notice row).
 *  Renders ONLY while the grid is open and there IS an overflow. Switching
 *  from the dropdown mirrors the card-click contract: switchProject (the
 *  menu's plain switch keeps AppShell's stale-flash-free path for NON-card
 *  switches) then close the grid. Close uses projectsMenu.closeProject -
 *  the rail's X path including AppShell's confirmation. */
function HiddenProjectsBadge() {
  const tr = useT();
  const items = useProjectRailItems();
  const projectsMenu = useProjectsMenu();
  const shape = usePreferencesStore((s) => s.gridLayoutShape);
  const shapeMeta = GRID_LAYOUT_SHAPES.find((s) => s.id === shape);
  const capacity = shapeMeta ? Math.min(shapeMeta.capacity, GRID_CHAT_MAX) : GRID_CHAT_MAX;
  // Must mirror the grid's own visibility derivation EXACTLY (2026-12-10
  // review fix): ProjectChatGrid slices its cells from the RAIL order
  // (items.slice(0, capacity), ProjectChatGrid.tsx) and applies the
  // persisted gridOrder only as the cards' CSS display order. Deriving the
  // hidden set from a gridOrder-first permutation instead made one ordinary
  // grid drag shift a hidden project into gridOrder's leading window - the
  // chip then omitted a project with no card (unreachable) and/or listed one
  // that had a card. Visibility depends on rail position alone, so:
  // hidden = everything after position `capacity` in the rail order.
  const hidden = useMemo(() => items.slice(capacity), [items, capacity]);
  if (hidden.length === 0) return null;
  const n = hidden.length;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={`${n} more open project${n === 1 ? "" : "s"} without a card — click to switch or close`}
          className="flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-accent/60 px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          +{n}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" className="max-h-72 w-56 overflow-y-auto p-1">
        <DropdownMenuLabel className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
          {tr("No card —")}{" "}{n} {tr("project")}{n === 1 ? "" : "s"}
        </DropdownMenuLabel>
        {hidden.map((p) => (
          <DropdownMenuItem
            key={p.id}
            className="group flex items-center gap-1.5 rounded px-2 py-1.5 text-xs"
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              onClick={() => {
                projectsMenu?.switchProject(p.id);
                useProjectChatGridStore.getState().setOpen(false);
              }}
              title={tr("Switch to this project")}
            >
              <span className="truncate">{p.name}</span>
              {p.status === "running" ? (
                <span className="shrink-0 size-1.5 rounded-full bg-emerald-500" title={tr("Agent running")} />
              ) : p.status === "awaiting" ? (
                <span className="shrink-0 size-1.5 rounded-full bg-amber-500" title={tr("Needs your input")} />
              ) : null}
            </button>
            <button
              type="button"
              aria-label={tr("Close {name}", { name: p.name })}
              title={tr("Close project (confirmation applies)")}
              className="shrink-0 rounded p-0.5 text-muted-foreground/50 opacity-0 transition-opacity hover:bg-foreground/10 hover:text-foreground group-hover:opacity-100"
              onClick={(e) => {
                e.stopPropagation();
                projectsMenu?.closeProject(p.id);
              }}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
            </button>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator className="my-1" />
        <div className="px-2 pb-0.5 pt-0.5 text-[10px] leading-relaxed text-muted-foreground/70">
          {tr("Close a card to make room, or pick a larger grid layout.")}{" "}</div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Launcher tile: icon + label on top row, optional description beneath.
 *  textValue keeps Radix typeahead keyed to the label, not the combined
 *  text content (label + desc would make typeahead matches ambiguous). */
function MenuTile({
  icon: Icon,
  label,
  desc,
  shortcut,
  disabled,
  onSelect,
}: {
  icon: typeof Settings01Icon;
  label: string;
  desc?: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      textValue={label}
      disabled={disabled}
      onSelect={onSelect}
      className="flex flex-col items-start gap-0.5 rounded-xl px-2.5 py-2"
    >
      {/* Row 1: icon + label ONLY. Never the shortcut: at ~150px per tile,
          label + "Ctrl+Shift+S" overflows, the span wraps, and the Save
          tiles' rows break alignment entirely. */}
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <HugeiconsIcon icon={Icon} size={13} strokeWidth={1.75} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-xs font-medium">{label}</span>
      </span>
      {/* Row 2: optional desc left, shortcut right — both short enough to
          never wrap. With no desc (Save tiles) the shortcut left-aligns. */}
      <span className="flex w-full min-w-0 items-center gap-1.5">
        {desc ? <span className="min-w-0 truncate text-[10px] leading-3 font-normal text-muted-foreground/70">{desc}</span> : null}
        {shortcut ? <span className={`${desc ? "ml-auto " : ""}shrink-0 text-[10px] leading-3 font-normal text-muted-foreground/60`}>{shortcut}</span> : null}
      </span>
    </DropdownMenuItem>
  );
}

/** The rail supplies the trigger; the active project supplies these actions. */
export function FileMenu({
  onSave,
  onSaveAll,
  dirtyCount,
  activeTab,
  children,
}: FileMenuProps) {
  const tr = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 rounded-2xl p-2">
        <DropdownMenuLabel className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
          {tr("File")}{" "}</DropdownMenuLabel>
        <div className="grid grid-cols-2 gap-1">
          <MenuTile
            icon={FloppyDiskIcon}
            label={tr("Save")}
            shortcut={IS_MAC ? "⌘S" : "Ctrl+S"}
            disabled={!activeTab || activeTab.kind !== "editor" || !activeTab.dirty}
            onSelect={onSave}
          />
          <MenuTile
            icon={FloppyDiskIcon}
            label={tr("Save All")}
            shortcut={IS_MAC ? "⌘⇧S" : "Ctrl+Shift+S"}
            disabled={dirtyCount < 2}
            onSelect={onSaveAll}
          />
        </div>
        <DropdownMenuSeparator className="my-1.5" />
        <DropdownMenuLabel className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
          {tr("Settings")}{" "}</DropdownMenuLabel>
        <div className="grid grid-cols-2 gap-1">
          <MenuTile icon={Settings01Icon} label={tr("General")} desc="Theme, behavior, startup" onSelect={() => void openSettingsWindow("general")} />
          <MenuTile icon={KeyboardIcon} label={tr("Shortcuts")} desc="Key bindings" onSelect={() => void openSettingsWindow("shortcuts")} />
          <MenuTile icon={AiScanIcon} label={tr("API Keys")} desc="Providers & models" onSelect={() => void openSettingsWindow("models")} />
          <MenuTile icon={UserMultiple02Icon} label={tr("Agents")} desc="Sub-agent registry" onSelect={() => void openSettingsWindow("agents")} />
          <MenuTile icon={SparklesIcon} label={tr("Skills")} desc="Reusable agent skills" onSelect={() => void openSettingsWindow("snippets")} />
          <MenuTile icon={PuzzleIcon} label={tr("MCP Servers")} desc="External tool servers" onSelect={() => void openSettingsWindow("mcp")} />
          <MenuTile icon={Shield01Icon} label={tr("Sandbox")} desc="Shadow mode" onSelect={() => void openSettingsWindow("sandbox")} />
          <MenuTile icon={LockKeyIcon} label={tr("Security")} desc="Approvals & audit" onSelect={() => void openSettingsWindow("security")} />
          <MenuTile icon={LockKeyIcon} label={tr("Vault")} desc="Credential secrets" onSelect={() => void openSettingsWindow("vault")} />
          <MenuTile icon={UserGroupIcon} label={tr("Staff")} desc="Agents, skills & journals" onSelect={() => void openSettingsWindow("staff")} />
          <MenuTile icon={Mic01Icon} label={tr("Voice")} desc="Speech & TTS" onSelect={() => void openSettingsWindow("voice")} />
          <MenuTile icon={AiScanIcon} label={tr("Local Reflex")} desc="On-device command classifier" onSelect={() => void openSettingsWindow("reflex")} />
          <MenuTile icon={UserMultiple02Icon} label={tr("Social")} desc="Gmail & X access" onSelect={() => void openSettingsWindow("social")} />
          <MenuTile icon={GlobeIcon} label={tr("Assistant")} desc="Telegram channels" onSelect={() => void openSettingsWindow("assistant")} />
        </div>
        <DropdownMenuSeparator className="my-1.5" />
        <DropdownMenuItem
          textValue="About"
          onSelect={() => void openSettingsWindow("about")}
          className="flex items-center gap-2 rounded-xl px-2.5 py-1.5"
        >
          <HugeiconsIcon icon={InformationCircleIcon} size={13} strokeWidth={1.75} className="shrink-0 text-muted-foreground" />
          <span className="text-xs font-medium">{tr("About")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Header({
  tabs,
  activeId,
  onSelect,
  onNew,
  onNewEditor,
  onNewApiTester,
  onNewPrivate,
  onClose,
  onCloseOthers,
  onPin,
  onMove,
  onSplitTab,
  splitTabId,
  onToggleSidebar,
  onToggleChatGrid,
  chatGridOpen,
  fileMenuSlot,
  onSplit,
  onOpenShortcuts,
  searchTarget,
  searchRef,
  projectName,
}: Props) {
  const tr = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const userShortcuts = usePreferencesStore((s) => s.shortcuts);
  const radioEnabled = usePreferencesStore((s) => s.radioEnabled);
  const projectsMenu = useProjectsMenu();

  const tokensFor = (id: ShortcutId): string => {
    const s = SHORTCUTS.find((s) => s.id === id);
    if (!s) return "";
    const bindings = userShortcuts[id] || s.defaultBindings;
    if (!bindings || bindings.length === 0) return "";
    return getBindingTokens(bindings[0]).join(KEY_SEP);
  };
  const shortcutLabel = useMemo(() => {
    const tokens = tokensFor("shortcuts.open");
    return tokens ? `Keyboard shortcuts (${tokens})` : "Keyboard shortcuts";
  }, [userShortcuts]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setCompact(w < COMPACT_WIDTH);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={rootRef}
      data-tauri-drag-region
      className={`flex h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-card select-none ${
        // macOS traffic lights (2026-12-17): config puts them at x=62, y=22 -
        // vertically centered in this 40px bar (centre y=20) and 14px clear of
        // the rail's right edge (rail is 48px wide). The three lights span
        // 62..~122, so content starts 14px after them at 136px. Normal mode:
        // the header begins at the rail edge (48) -> 136-48 = 88 = pl-22.
        // Workspaces collapses the rail to w-0, so the header begins at 0 ->
        // the full 136 = pl-34 (otherwise the lights would sit ON the icons).
        IS_MAC ? (chatGridOpen ? "pr-2 pl-34" : "pr-2 pl-22") : "pr-0 pl-2"
      }`}
    >
      <div className="flex shrink-0 items-center gap-0.5">
        {/* Sidebar toggle: hidden while Workspaces is open — the sidebar is
            collapsed in that mode, so its toggle is meaningless chrome. */}
        {!chatGridOpen && (
          <Button
            onClick={onToggleSidebar}
            title={tr("Toggle sidebar")}
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={SidebarLeftIcon} size={18} strokeWidth={1.75} />
          </Button>
        )}
        {/* ONE HAMBURGER (2026-11-21): the rail owns the app menu in normal
            mode, so the header must NOT render a second copy of it - two
            identical hamburgers sat side by side (rail's top-left one plus
            this slot) and read as a bug. Workspaces collapses the rail, so
            THIS is the only reachable menu path there: mount it only then.
            Order stays sidebar toggle -> [menu] -> Workspaces toggle. */}
        {chatGridOpen && fileMenuSlot}
        {/* HIDDEN-PROJECTS BADGE (2026-12-10): open projects beyond the
            grid shape's capacity used to take a whole notice ROW inside the
            grid. The count now lives on the Workspaces toggle as a +N chip;
            its dropdown lists every hidden project - click a name to switch
            into it (closing the grid like a card click), X to close it via
            the same projectsMenu.closeProject path the rail's X takes
            (AppShell's confirmation included). Zero grid real estate. */}
        {chatGridOpen && <HiddenProjectsBadge />}
        <Button
          onClick={onToggleChatGrid}
          title={chatGridOpen ? "Close Workspaces (Esc)" : "Workspaces — all project chats"}
          aria-pressed={chatGridOpen}
          variant="ghost"
          size="icon-sm"
          className={cn(
            "shrink-0 rounded-md transition-colors hover:bg-accent hover:text-foreground",
            chatGridOpen ? "text-foreground bg-accent" : "text-muted-foreground",
          )}
        >
          <HugeiconsIcon icon={DashboardSquare01Icon} size={18} strokeWidth={1.75} />
        </Button>
        {/* Current-project name: hidden in Workspaces mode — the mode is not
            tied to any project; the cards carry their own names. */}
        {projectName && !compact && !chatGridOpen && (
          <span className="ml-1 max-w-[180px] truncate text-xs font-medium text-muted-foreground" title={projectName}>
            {projectName}
          </span>
        )}
      </div>
      {!IS_MAC && <span className="mx-1 h-5 w-px shrink-0 bg-border" />}
      {IS_MAC && <span className="mr-1 h-full w-px shrink-0 bg-border" />}
      <div className="flex min-w-0 flex-1 items-center gap-2" data-tauri-drag-region>
        {/* FILE TABS HIDDEN IN WORKSPACES (2026-11-21): Workspaces is a
            multi-CHAT surface, not file work - the tab strip (and its +
            launcher) is meaningless chrome there. In its place, render a
            left-aligned + launcher (styled like the new-tab + button) for
            New Project / Open Project since the project rail is collapsed. */}
        {!chatGridOpen && (
          <TabBar
            tabs={tabs}
            activeId={activeId}
            onSelect={onSelect}
            onNew={onNew}
            onNewEditor={onNewEditor}
            onNewApiTester={onNewApiTester}
            onNewPrivate={onNewPrivate}
            onClose={onClose}
            onCloseOthers={onCloseOthers}
            onPin={onPin}
            onMove={onMove}
            onSplitTab={onSplitTab}
            splitTabId={splitTabId}
            onSplitPane={onSplit}
            compact={compact}
          />
        )}
        {chatGridOpen && projectsMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={tr("Add project")}
                title={tr("Add project")}
                className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <HugeiconsIcon icon={PlusSignIcon} size={14} strokeWidth={2} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-44">
              <DropdownMenuItem onSelect={() => void projectsMenu.newProject()}>
                <HugeiconsIcon
                  icon={FolderAddIcon}
                  size={14}
                  strokeWidth={1.75}
                />
                <span className="flex-1">{tr("New Project")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void projectsMenu.addProject()}>
                <HugeiconsIcon
                  icon={Upload04Icon}
                  size={14}
                  strokeWidth={1.75}
                />
                <span className="flex-1">{tr("Open Project")}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {/* RADIO RE-HOME, CENTERED (2026-11-19 re-home, 2026-11-25 centering):
            the marquee normally lives in the status bar's center column;
            Workspaces hides that bar, so it surfaces here. Centered via two
            equal flex-1 spacers - the same visual position it has at the
            bottom. Tabs are NOT rendered in Workspaces ({!chatGridOpen &&
            <TabBar/>}), so the spacers only ever split the empty drag
            region; they cannot squeeze anything. Dropdown opens
            DOWN/START-aligned (placement="header"). */}
        {chatGridOpen && radioEnabled && (
          <div data-tauri-drag-region className="h-full min-w-2 flex-1" />
        )}
        {chatGridOpen && radioEnabled && (
          <span className="flex min-w-0 items-center">
            <RadioMarquee placement="header" />
          </span>
        )}
        <div data-tauri-drag-region className="h-full min-w-2 flex-1" />
      </div>
      {/* GRID SHAPE PICKER (2026-12-01): Workspaces mode only — the shape is
          meaningless without the grid. Sits LEFT of the search bar. */}
      {chatGridOpen && <GridShapePicker />}
      <SearchInline ref={searchRef} target={searchTarget} compact={compact} />
      <Button
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onOpenShortcuts}
        title={shortcutLabel}
      >
        <HugeiconsIcon icon={KeyboardIcon} size={16} strokeWidth={1.75} />
      </Button>
      {USE_CUSTOM_WINDOW_CONTROLS && (
        <>
          <span className="ml-1 h-5 w-px shrink-0 bg-border" />
          <WindowControls />
        </>
      )}
    </div>
  );
}
