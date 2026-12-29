import { useCallback } from "react";
import { useChatStore } from "@/modules/ai";
import {
  AiOpenButton,
  AiStatusBarControls,
} from "@/modules/ai/components/AiStatusBarControls";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import IncognitoIcon from "@hugeicons/core-free-icons/IncognitoIcon";
import UserMultiple02Icon from "@hugeicons/core-free-icons/UserMultiple02Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { CwdBreadcrumb } from "./CwdBreadcrumb";
import { WorkspaceEnvSelector } from "./WorkspaceEnvSelector";
import { McpStatusPill } from "./McpStatusPill";
import { LocalModelStatusPill } from "./LocalModelStatusPill";
import { RadioMarquee } from "@/modules/radio";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { WorkspaceEnv } from "@/modules/workspace";

import { useT } from "@/modules/theme/locales";
type Props = {
  cwd: string | null;
  filePath?: string | null;
  home: string | null;
  onCd: (path: string) => void;
  onWorkspaceChange: (env: WorkspaceEnv) => void;
  /** Only rendered when the AI panel is open and a key is loaded. */
  hasComposer: boolean;
  privateActive: boolean;
};

export function StatusBar({
  cwd,
  filePath,
  home,
  onCd,
  onWorkspaceChange,
  hasComposer,
  privateActive,
}: Props) {
  const tr = useT();
  const panelOpen = useChatStore((s) => s.panelOpen);
  const radioEnabled = usePreferencesStore((s) => s.radioEnabled);
  const togglePanel = useChatStore((s) => s.togglePanel);
  const openMini = useChatStore((s) => s.openMini);
  const closeMini = useChatStore((s) => s.closeMini);

  const handleOpenAgent = useCallback(() => {
    if (panelOpen) {
      togglePanel();
      closeMini();
    } else {
      togglePanel();
      openMini();
    }
  }, [panelOpen, togglePanel, openMini, closeMini]);

  // Group-chat toggle — visible ONLY while the AI panel is open, sitting
  // immediately LEFT of the Close AI panel button. Hidden when the panel
  // is closed (the "Open agent" pill stands alone).
  // 2026-11-03: NO project-count gate. A brand-new install has ONE project
  // open, and the icon never rendered — the feature was undiscoverable.
  // A single project + agent PERSONAS is a fully valid group (personas
  // join without projects; the picker's Create enables on persona picks
  // alone), so the button always shows while the panel is open.
  const groupToggleButton = (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent("Kai:new-group-chat"))}
      title={tr("Start a group chat")}
      aria-label={tr("Start a group chat")}
      className="flex h-6 w-6 items-center justify-center rounded-md border border-border/60 bg-card text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
    >
      <HugeiconsIcon icon={UserMultiple02Icon} size={13} strokeWidth={1.75} />
    </button>
  );

  return (
    <footer className="grid h-9 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 overflow-hidden border-t border-border/60 bg-card/60 px-3 pb-0.5 text-[11px]">
      <div className="flex min-w-0 items-center gap-2">
        <WorkspaceEnvSelector onSelect={onWorkspaceChange} />
        <CwdBreadcrumb cwd={cwd} filePath={filePath} home={home} onCd={onCd} />
        {privateActive ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex shrink-0 cursor-default items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
                <HugeiconsIcon icon={IncognitoIcon} size={11} strokeWidth={2} />
                <span>{tr("Private: hidden from AI")}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-64 text-[11px] leading-relaxed">
              {tr("AI can't see this terminal's output. Use it for secrets, SSH, or anything you don't want sent to the model.")}{" "}</TooltipContent>
          </Tooltip>
        ) : null}
        <McpStatusPill />
        <LocalModelStatusPill />
      </div>
      {/* Center column — the radio marquee lives here, truly centered. */}
      <div className="flex min-w-0 items-center justify-center">
        {radioEnabled ? <RadioMarquee /> : null}
      </div>
      <div className="flex min-w-0 items-center justify-end gap-1.5">
        {panelOpen && hasComposer ? (
          <AiStatusBarControls left={groupToggleButton} />
        ) : (
          <AiOpenButton onOpen={handleOpenAgent} />
        )}
      </div>
    </footer>
  );
}
