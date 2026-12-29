import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { fmtShortcut, MOD_KEY } from "@/lib/platform";
import { cn } from "@/lib/utils";
import Message01Icon from "@hugeicons/core-free-icons/Message01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useCallback } from "react";
import { useChatStore } from "../store/chatStore";
import { ModelDropdown } from "./ModelPicker";
import { ContextIndicator } from "./ContextIndicator";

import { useT } from "@/modules/theme/locales";
export function AiOpenButton({ onOpen }: { onOpen: () => void }) {
  const tr = useT();
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex h-6 items-center gap-1.5 rounded-md border border-border/60 bg-card px-2 text-xs",
        "text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground",
      )}
      title={tr("Open agent")}
    >
      <span>{tr("Open agent")}</span>
      <Kbd className="h-4 min-w-4 px-1">{fmtShortcut(MOD_KEY, "I")}</Kbd>
    </button>
  );
}

export function AiStatusBarControls({
  left,
}: {
  /** Optional node rendered left of the panel toggle button. */
  left?: React.ReactNode;
}) {
  const tr = useT();
  const togglePanel = useChatStore((s) => s.togglePanel);
  const panelOpen = useChatStore((s) => s.panelOpen);
  const closeMini = useChatStore((s) => s.closeMini);
  const outputTps = useChatStore((s) => s.agentMeta.outputTps);
  const isStreaming = useChatStore((s) => s.agentMeta.status === "streaming");

  const handleToggle = useCallback(() => {
    if (panelOpen) {
      togglePanel();
      closeMini();
    } else {
      togglePanel();
    }
  }, [panelOpen, togglePanel, closeMini]);

  return (
    <div className="flex items-center gap-0.5">
      {isStreaming && outputTps > 0 ? (
        <span className="flex h-5.5 items-center rounded-md border border-border/60 bg-card px-1.5 tabular-nums text-[10px] text-muted-foreground my-1">
          {outputTps} {tr("tok/s")}{" "}</span>
      ) : null}
      {/* CONTEXT CIRCLE BESIDE THE MODEL PICKER (2026-12-10 ask): moved
          from the AI window header so the model's context pressure sits
          with the model control in the bottom bar. Same component, same
          hover card; MemoChain-managed sessions show the brain badge. */}
      <ContextIndicator />
      <ModelDropdown />

      <span className="mx-1 h-8 w-px bg-border" aria-hidden />
      {left}
      <IconBtn
        title={panelOpen ? "Close AI panel" : "Open AI panel"}
        onClick={handleToggle}
      >
        <HugeiconsIcon icon={Message01Icon} size={13} strokeWidth={1.75} />
      </IconBtn>
    </div>
  );
}

function IconBtn({
  title,
  onClick,
  disabled,
  className,
  children,
}: {
  title: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "size-6 rounded-md text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      {children}
    </Button>
  );
}