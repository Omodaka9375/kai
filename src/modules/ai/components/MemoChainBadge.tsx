import AiBrain01Icon from "@hugeicons/core-free-icons/AiBrain01Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  isMemoChainActiveForSession,
  subscribeSessionPreferences,
} from "../store/sessionPreferences";

import { useT } from "@/modules/theme/locales";
/**
 * Small "durable memory" marker shown when MemoChain is active for a session
 * (global default or per-session override). Renders NOTHING when inactive so
 * it never adds empty spacing to standard sessions.
 */
export function MemoChainBadge({
  sessionId,
  className,
  size = 11,
}: {
  sessionId: string | null | undefined;
  className?: string;
  /** Icon size; call sites pick 13 (context trigger) to match adjacent labels. */
  size?: number;
}) {
  const tr = useT();
  usePreferencesStore((s) => s.memoChainEnabled);
  const active = useSyncExternalStore(
    subscribeSessionPreferences,
    () => isMemoChainActiveForSession(sessionId),
  );
  if (!active) return null;
  return (
    <span
      title={tr("Durable memory (MemoChain) — this session folds overflow history into a verifiable in-app memory capsule.")}
      className="inline-flex shrink-0"
    >
      <HugeiconsIcon
        icon={AiBrain01Icon}
        size={size}
        strokeWidth={1.75}
        className={cn("text-primary/90", className)}
      />
    </span>
  );
}
