import { WindowControls } from "@/components/WindowControls";
import { IS_MAC, USE_CUSTOM_WINDOW_CONTROLS } from "@/lib/platform";
import type { SettingsTab } from "@/modules/settings/openSettingsWindow";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { t, useLocaleVersion } from "@/modules/theme/locales";
import AiScanIcon from "@hugeicons/core-free-icons/AiScanIcon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import UserMultiple02Icon from "@hugeicons/core-free-icons/UserMultiple02Icon";
import KeyboardIcon from "@hugeicons/core-free-icons/KeyboardIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import LockKeyIcon from "@hugeicons/core-free-icons/LockKeyIcon";
import CubeIcon from "@hugeicons/core-free-icons/CubeIcon";
import UserGroupIcon from "@hugeicons/core-free-icons/UserGroupIcon";
import Mic01Icon from "@hugeicons/core-free-icons/Mic01Icon";
import GlobeIcon from "@hugeicons/core-free-icons/GlobeIcon";
import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

const GeneralSection = lazy(() => import("./sections/GeneralSection").then((m) => ({ default: m.GeneralSection })));
const ShortcutsSection = lazy(() => import("./sections/ShortcutsSection").then((m) => ({ default: m.ShortcutsSection })));
const ModelsSection = lazy(() => import("./sections/ModelsSection").then((m) => ({ default: m.ModelsSection })));
const AgentsSection = lazy(() => import("./sections/AgentsSection").then((m) => ({ default: m.AgentsSection })));
const SkillsSection = lazy(() => import("./sections/SkillsSection").then((m) => ({ default: m.SkillsSection })));
// 2026-11-02: Snippets → Skills rename. The tab ID stays "snippets"
// (denylist/window-state keys churn otherwise — same approach as the
// external → assistant id swap above).
const McpSection = lazy(() => import("./sections/McpSection").then((m) => ({ default: m.McpSection })));
const SandboxSection = lazy(() => import("./sections/SandboxSection").then((m) => ({ default: m.SandboxSection })));
const SecuritySection = lazy(() => import("./sections/SecuritySection").then((m) => ({ default: m.SecuritySection })));
const VaultSection = lazy(() => import("./sections/VaultSection").then((m) => ({ default: m.VaultSection })));
const StaffSection = lazy(() => import("./sections/StaffSection").then((m) => ({ default: m.StaffSection })));
const VoiceSection = lazy(() => import("./sections/VoiceSection").then((m) => ({ default: m.VoiceSection })));
const SocialSection = lazy(() => import("./sections/SocialSection").then((m) => ({ default: m.SocialSection })));
const ReflexSection = lazy(() => import("./sections/ReflexSection").then((m) => ({ default: m.ReflexSection })));
const ExternalSection = lazy(() => import("./sections/ExternalSection").then((m) => ({ default: m.ExternalSection })));
// "Assistant" panel — file kept as ExternalSection.tsx (renaming would churn
// the denylist/window-state keys); id changed external → assistant.
const AboutSection = lazy(() => import("./sections/AboutSection").then((m) => ({ default: m.AboutSection })));

type TabDef = { id: SettingsTab; label: string; icon: typeof Settings01Icon; component: React.LazyExoticComponent<() => React.JSX.Element> };

const TABS: TabDef[] =
  [
    { id: "general", label: "General", icon: Settings01Icon, component: GeneralSection },
    { id: "shortcuts", label: "Shortcuts", icon: KeyboardIcon, component: ShortcutsSection },
    { id: "models", label: "Models", icon: AiScanIcon, component: ModelsSection },
    { id: "agents", label: "Agents", icon: UserMultiple02Icon, component: AgentsSection },
    { id: "snippets", label: "Skills", icon: SparklesIcon, component: SkillsSection },
    { id: "mcp", label: "MCP Servers", icon: PuzzleIcon, component: McpSection },
    { id: "sandbox", label: "Sandbox", icon: CubeIcon, component: SandboxSection },
    { id: "security", label: "Security", icon: Shield01Icon, component: SecuritySection },
    { id: "vault", label: "Vault", icon: LockKeyIcon, component: VaultSection },
    { id: "staff", label: "Staff", icon: UserGroupIcon, component: StaffSection },
    { id: "voice", label: "Voice", icon: Mic01Icon, component: VoiceSection },
    { id: "reflex", label: "Local Reflexes", icon: AiScanIcon, component: ReflexSection },
    { id: "social", label: "Social", icon: UserMultiple02Icon, component: SocialSection },
    { id: "assistant", label: "Assistant", icon: GlobeIcon, component: ExternalSection },
    { id: "about", label: "About", icon: InformationCircleIcon, component: AboutSection },
  ];

const VALID_TABS: SettingsTab[] = [
  "general",
  "shortcuts",
  "models",
  "agents",
  "snippets",
  "mcp",
  "sandbox",
  "security",
  "vault",
  "staff",
  "voice",
  "reflex",
  "social",
  "assistant",
  "about",
];

function readInitialTab(): SettingsTab {
  if (typeof window === "undefined") return "general";
  const url = new URL(window.location.href);
  const t = url.searchParams.get("tab");
  if (!t) return "general";
  const cleanTab = t.split("&")[0];
  // Back-compat: legacy "ai" / "connections" → "models".
  if (cleanTab === "ai" || cleanTab === "connections") return "models";
  if ((VALID_TABS as string[]).includes(cleanTab)) return cleanTab as SettingsTab;
  return "general";
}

/**
 * Every settings panel opens as its OWN window (one per panel — the old
 * shared tab-strip Settings window is gone), so the app is permanently in
 * "isolated" mode: the header shows the panel title instead of a tab bar
 * and there is no in-window tab switching.
 */
export function SettingsApp() {
  const active = readInitialTab();
  const init = usePreferencesStore((s) => s.init);
  // Localization (T3 parity): re-render on language switch; labels ride t().
  useLocaleVersion();
  const ActiveSection = TABS.find(t => t.id === active)?.component;

  useEffect(() => {
    void init();
  }, [init]);

  // READY PING (2026-12-11): tells the Rust open path this window finished
  // mounting its panel, so a hidden reopen is a warm show + focus instead
  // of a husk-check destroy + full cold WebView2 respawn (the multi-second
  // settings-open lag). Pings AFTER the section resolves so a reused panel
  // window never flashes its Suspense fallback on reopen.
  const [sectionMounted, setSectionMounted] = useState(false);
  useEffect(() => {
    if (!ActiveSection) return;
    // Non-lazy components resolve on the next microtask; lazy ones call this
    // from their settled render.
    const t = setTimeout(() => setSectionMounted(true), 0);
    return () => clearTimeout(t);
  }, [ActiveSection]);

  useEffect(() => {
    if (!sectionMounted) return;
    void invoke("settings_window_ready", { label: getCurrentWindow().label }).catch(() => {});
  }, [sectionMounted]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground select-none">
      <header
        data-tauri-drag-region
        className={`flex h-11 shrink-0 items-center border-b border-border/60 bg-card/60 ${
          // macOS traffic lights span ~64..124 CSS px (config x=62); the
          // settings window has no rail, so the title starts 14px after them
          // (pl-34 = 136px, matching the main header's Workspaces mode).
          IS_MAC ? "pr-3 pl-34" : "pr-0 pl-3"
        }`}
      >
        <div className="flex-1 px-3 text-[12.5px] font-semibold text-foreground tracking-tight" data-tauri-drag-region>
          {t(TABS.find((t) => t.id === active)?.label ?? "Settings")}
        </div>
        {USE_CUSTOM_WINDOW_CONTROLS && <WindowControls closeOnly />}
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto px-8 pt-6 pb-7 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="mx-auto w-full max-w-160">
          <Suspense fallback={<div className="py-12 text-center text-[11px] text-muted-foreground">{t("Loading…")}</div>}>
            {ActiveSection && (
              <ReadyOnMount onReady={() => setSectionMounted(true)}>
                <ActiveSection />
              </ReadyOnMount>
            )}
          </Suspense>
        </div>
      </main>
    </div>
  );
}

/** Fires once, on the first commit AFTER the section subtree rendered, so the
 *  ready ping lands post-paint (not mid-render). */
function ReadyOnMount({ onReady, children }: { onReady: () => void; children: React.ReactNode }) {
  useEffect(() => { onReady(); }, [onReady]);
  return <>{children}</>;
}
