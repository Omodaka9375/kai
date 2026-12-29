import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { ThemePref } from "@/modules/settings/store";
import {
  EDITOR_THEME_LABELS,
  EDITOR_THEMES,
  TERMINAL_FONT_SIZES,
  TERMINAL_SCROLLBACK_PRESETS,
  setAutostart,
  setEditorTheme,
  setRestoreWindowState,
      setShowHidden,
  setRadioEnabled,
  setNotificationsMuted,
  setFollowUpBehavior,
  setShowModelThinking,
  setChatFontSize,
  CHAT_FONT_SIZES,
  setTerminalFontSize,
  setTerminalScrollback,
  setTerminalWebglEnabled,
  setVimMode,
  setEditorWordWrap,
  setCustomUiThemes,
  setUiLanguage,
  type EditorThemeId,
} from "@/modules/settings/store";
import { useTheme } from "@/modules/theme";
import { UI_THEMES } from "@/modules/theme/palettes";
import {
  CUSTOM_THEME_PREFIX,
  customThemeKey,
  registerCustomThemes,
  type CustomUiTheme,
} from "@/modules/theme/customThemes";
import { LOCALE_IDS, LOCALE_LABELS, type LocalePref } from "@/modules/theme/locales";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import { CustomThemeEditor } from "./CustomThemeEditor";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ComputerIcon from "@hugeicons/core-free-icons/ComputerIcon";
import Moon02Icon from "@hugeicons/core-free-icons/Moon02Icon";
import Sun03Icon from "@hugeicons/core-free-icons/Sun03Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useMemo, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";

import { useT } from "@/modules/theme/locales";
// NOTE (2026-11-16): the Gmail and X cards moved to SocialSection.tsx
// (hamburger → Social), and the group-chat name pool card was removed —
// group creation already assigns a random pool name and the group header
// has inline rename, which covers the user-facing need without a
// settings-side pool editor.

const APPEARANCE: {
  id: ThemePref;
  label: string;
  icon: typeof ComputerIcon;
}[] = [
  { id: "system", label: "System", icon: ComputerIcon },
  { id: "light", label: "Light", icon: Sun03Icon },
  { id: "dark", label: "Dark", icon: Moon02Icon },
];

export function GeneralSection() {
  const tr = useT();
  const { theme, setTheme, uiThemeId, setUiThemeId } = useTheme();
  const editorTheme = usePreferencesStore((s) => s.editorTheme);
  const autostart = usePreferencesStore((s) => s.autostart);
  const restoreWindowState = usePreferencesStore((s) => s.restoreWindowState);
  const vimMode = usePreferencesStore((s) => s.vimMode);
  const editorWordWrap = usePreferencesStore((s) => s.editorWordWrap);
  const showHidden = usePreferencesStore((s) => s.showHidden);
  const notificationsMuted = usePreferencesStore((s) => s.notificationsMuted);
  const showModelThinking = usePreferencesStore((s) => s.showModelThinking);
  const followUpBehavior = usePreferencesStore((s) => s.followUpBehavior);
  const chatFontSize = usePreferencesStore((s) => s.chatFontSize);
  const radioEnabled = usePreferencesStore((s) => s.radioEnabled);
  const terminalWebglEnabled = usePreferencesStore(
    (s) => s.terminalWebglEnabled,
  );
  const terminalFontSize = usePreferencesStore((s) => s.terminalFontSize);
  const terminalScrollback = usePreferencesStore((s) => s.terminalScrollback);

  // Reconcile autostart pref with the actual OS state on mount — the user may
  // have toggled it from System Settings.
  useEffect(() => {
    let alive = true;
    void isEnabled()
      .then((on) => {
        if (!alive) return;
        if (on !== usePreferencesStore.getState().autostart) {
          void setAutostart(on);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const onToggleAutostart = async (next: boolean) => {
    try {
      if (next) await enable();
      else await disable();
      await setAutostart(next);
    } catch (e) {
      console.error("autostart toggle failed", e);
    }
  };

  const onPickEditor = (id: EditorThemeId) => void setEditorTheme(id);

  const onToggleTerminalWebgl = (next: boolean) => {
    void setTerminalWebglEnabled(next).catch((e) =>
      console.error("terminal WebGL preference update failed", e),
    );
  };

  const onPickTerminalFontSize = (size: number) => void setTerminalFontSize(size);

  const onPickScrollback = (lines: number) => void setTerminalScrollback(lines);

  const onPickChatFontSize = (size: number) => void setChatFontSize(size);

  // Custom themes (T3 parity 2026-12-28): create / import / edit / delete.
  const customUiThemes = usePreferencesStore((s) => s.customUiThemes);
  const uiLanguage = usePreferencesStore((s) => s.uiLanguage);
  const [themeEditorOpen, setThemeEditorOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const customPalettes = useMemo(
    () => registerCustomThemes(customUiThemes ?? []),
    [customUiThemes],
  );

  const onSaveCustomThemes = (next: CustomUiTheme[]) => {
    void setCustomUiThemes(next).catch((e) =>
      console.error("custom themes persist failed", e),
    );
  };

  const onImportFile = async (file: File) => {
    setImportError(null);
    try {
      const { importVscodeThemeText } = await import("@/modules/theme/vscodeImport");
      const text = await file.text();
      const { theme, unmapped } = importVscodeThemeText(text, customUiThemes ?? []);
      onSaveCustomThemes([...(customUiThemes ?? []), theme]);
      void setUiThemeId(customThemeKey(theme.id));
      if (unmapped.length > 0) {
        setImportError(
          `Imported "${theme.label}" — ${unmapped.length} VS Code color${unmapped.length === 1 ? "" : "s"} had no KAI mapping and were ignored.`,
        );
      }
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    }
  };

  const onDeleteCustomTheme = (id: string) => {
    const next = (customUiThemes ?? []).filter((t) => t.id !== id);
    onSaveCustomThemes(next);
    if (uiThemeId === customThemeKey(id)) void setUiThemeId("default");
  };

  const onPickLanguage = (id: LocalePref) => {
    void setUiLanguage(id).catch((e) =>
      console.error("language preference update failed", e),
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title={tr("General")}
        description={tr("Appearance, editor, and startup.")}
      />

      <div className="flex flex-col gap-2">
        <Label>{tr("Appearance")}</Label>
        <div className="grid grid-cols-3 gap-2">
          {APPEARANCE.map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => setTheme(o.id)}
              className={cn(
                "group flex h-20 flex-col items-center justify-center gap-1.5 rounded-lg border bg-card transition-colors",
                theme === o.id
                  ? "border-foreground/60 ring-1 ring-foreground/20"
                  : "border-border/60 hover:border-border",
              )}
            >
              <HugeiconsIcon icon={o.icon} size={18} strokeWidth={1.5} />
              <span className="text-[11.5px]">{o.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("UI theme")}</Label>
        <div className="grid grid-cols-4 gap-2">
          {UI_THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setUiThemeId(t.id)}
              className={cn(
                "group flex h-14 flex-col items-center justify-center gap-1.5 rounded-lg border transition-colors",
                uiThemeId === t.id
                  ? "border-foreground/60 ring-1 ring-foreground/20"
                  : "border-border/60 hover:border-border",
              )}
            >
              <span
                className="size-4 rounded-full border border-border/40"
                style={{ backgroundColor: t.swatch }}
              />
              <span className="text-[10px] leading-none">{t.label}</span>
            </button>
          ))}
          {customPalettes.map((t) => (
            <div key={t.id} className="relative">
              <button
                type="button"
                onClick={() => setUiThemeId(t.id)}
                className={cn(
                  "group flex h-14 w-full flex-col items-center justify-center gap-1.5 rounded-lg border transition-colors",
                  uiThemeId === t.id
                    ? "border-foreground/60 ring-1 ring-foreground/20"
                    : "border-border/60 hover:border-border",
                )}
              >
                <span
                  className="size-4 rounded-full border border-border/40"
                  style={{ backgroundColor: t.swatch }}
                />
                <span className="max-w-full truncate px-1 text-[10px] leading-none">{t.label}</span>
              </button>
              <button
                type="button"
                aria-label={`Delete custom theme ${t.label}`}
                title={tr("Delete custom theme")}
                onClick={() => onDeleteCustomTheme(t.id.slice(CUSTOM_THEME_PREFIX.length))}
                className="absolute -right-1.5 -top-1.5 z-10 flex size-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus:opacity-100"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2} />
              </button>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            className="h-8 px-2.5 text-[12px]"
            onClick={() => setThemeEditorOpen(true)}
          >
            {tr("Create theme")}{" "}</Button>
          <label className="inline-flex">
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void onImportFile(file);
              }}
            />
            <span className="inline-flex h-8 cursor-pointer items-center rounded-md border px-2.5 text-[12px] hover:bg-accent">
              {tr("Import VS Code theme")}{" "}</span>
          </label>
          <Button
            variant="outline"
            className="h-8 px-2.5 text-[12px]"
            onClick={() => {
              const active = (customUiThemes ?? []).find((t) => customThemeKey(t.id) === uiThemeId);
              if (!active) return;
              const blob = new Blob([JSON.stringify(active, null, 2)], { type: "application/json" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `${active.id}.json`;
              a.click();
              URL.revokeObjectURL(url);
            }}
          >
            {tr("Export active theme")}{" "}</Button>
        </div>
        {importError && <p className="text-[11px] text-muted-foreground">{importError}</p>}
      </div>

      <CustomThemeEditor
        open={themeEditorOpen}
        existing={customUiThemes ?? []}
        onClose={() => setThemeEditorOpen(false)}
        onSave={(theme) => {
          const next = [...(customUiThemes ?? []).filter((t) => t.id !== theme.id), theme];
          onSaveCustomThemes(next);
          void setUiThemeId(customThemeKey(theme.id));
        }}
      />

      <div className="flex flex-col gap-2">
        <Label>{tr("Language")}</Label>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="h-9 w-56 justify-between px-2.5 text-[12px]">
              {LOCALE_LABELS[uiLanguage] ?? uiLanguage}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {LOCALE_IDS.map((id) => (
              <DropdownMenuItem key={id} onSelect={() => onPickLanguage(id)}>
                {LOCALE_LABELS[id]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <p className="text-[11px] text-muted-foreground">
          {tr("UI language for menus and common labels. Untranslated strings stay in English.")}{" "}</p>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Editor theme")}</Label>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              className="h-9 justify-between gap-2 px-2.5 text-[12px]"
            >
              <span>{EDITOR_THEME_LABELS[editorTheme]}</span>
              <HugeiconsIcon
                icon={ArrowDown01Icon}
                size={12}
                strokeWidth={2}
                className="opacity-70"
              />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-[220px]">
            {EDITOR_THEMES.map((t) => (
              <DropdownMenuItem
                key={t}
                onSelect={() => onPickEditor(t)}
                className={cn(
                  "text-[12px]",
                  t === editorTheme && "bg-accent/50",
                )}
              >
                {EDITOR_THEME_LABELS[t]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <SettingRow
          title={tr("Vim mode")}
          description={tr("Enable Vim keybindings in the code editor.")}
        >
          <Switch
            checked={vimMode}
            onCheckedChange={(v) => void setVimMode(v)}
          />
        </SettingRow>
        <SettingRow
          title={tr("Word wrap")}
          description={tr("Wrap long lines instead of expanding the editor horizontally. Applies to text, markdown, and code files.")}
        >
          <Switch
            checked={editorWordWrap}
            onCheckedChange={(v) => void setEditorWordWrap(v)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Explorer")}</Label>
        <SettingRow
          title={tr("Show hidden files")}
          description={tr("Include dot-prefixed files and folders (.env, .gitignore, .config) in the file explorer and search.")}
        >
          <Switch
            checked={showHidden}
            onCheckedChange={(v) => void setShowHidden(v)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Notifications")}</Label>
        <SettingRow
          title={tr("Mute desktop notifications")}
          description={tr("KAI only toasts while its window is hidden or minimized. Turn this on to silence those toasts entirely - the activity rail dot and chat panel still update.")}
        >
          <Switch
            checked={notificationsMuted}
            onCheckedChange={(v) => void setNotificationsMuted(v)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Chat")}</Label>
        <SettingRow
          title={tr("Show model inner thinking")}
          description={tr("Show the animated brain pill for the model's reasoning blocks in the chat. When off, reasoning is hidden entirely.")}
        >
          <Switch
            checked={showModelThinking}
            onCheckedChange={(v) => void setShowModelThinking(v)}
          />
        </SettingRow>
        <SettingRow
          title={tr("Follow-up behavior while the agent works")}
          description={tr("Steer: your message is injected into the running turn at its next step (nothing is aborted). Queue: it waits and is sent as the next turn. Ctrl/Cmd+Enter in the composer uses the opposite action.")}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
              >
                <span>
                  {followUpBehavior === "queue" ? "Queue" : "Steer"}
                </span>
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  size={12}
                  strokeWidth={2}
                  className="opacity-70"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-[80px] rounded-none border border-border bg-popover p-0 shadow-none ring-0"
            >
              {(["steer", "queue"] as const).map((mode) => (
                <DropdownMenuItem
                  key={mode}
                  onSelect={() => void setFollowUpBehavior(mode)}
                  className={cn(
                    "rounded-none px-3 py-1.5 text-[12px]",
                    mode === followUpBehavior && "bg-accent/50",
                  )}
                >
                  {mode === "queue" ? "Queue" : "Steer"}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
        <SettingRow
          title={tr("Font size")}
          description={tr("AI chat and group chat text size. Ctrl+scroll or Ctrl+plus/minus inside a chat panel also adjusts this.")}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
              >
                <span>{chatFontSize} {tr("px")}</span>
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  size={12}
                  strokeWidth={2}
                  className="opacity-70"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-[80px] rounded-none border border-border bg-popover p-0 shadow-none ring-0"
            >
              {CHAT_FONT_SIZES.map((size) => (
                <DropdownMenuItem
                  key={size}
                  onSelect={() => onPickChatFontSize(size)}
                  className={cn(
                    "rounded-none px-3 py-1.5 text-[12px]",
                    size === chatFontSize && "bg-accent/50",
                  )}
                >
                  {size} {tr("px")}{" "}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Mood")}</Label>
        <SettingRow
          title={tr("SomaFM radio")}
          description={
            <>
              {tr("Chill background music in the status bar — a station picker and a now-playing marquee. Streams from SomaFM (listener-supported, somafm.com).")}{" "}
              <button
                type="button"
                className="inline text-foreground/80 underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
                onClick={() =>
                  void openUrl("https://somafm.com/support/")
                }
              >
                {tr("Support them here")}{" "}</button>
              .
            </>
          }
        >
          <Switch
            checked={radioEnabled}
            onCheckedChange={(v) => void setRadioEnabled(v)}
          />
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Terminal")}</Label>
        <SettingRow
          title={
            <span className="inline-flex items-center gap-1.5">
              {tr("Use WebGL renderer")}{" "}<TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      className="cursor-help text-[11px] text-muted-foreground/70 leading-none"
                      aria-label={tr("More info about WebGL renderer")}
                    >
                      ⓘ
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-[260px] text-[11px]">
                    {tr("xterm's WebGL renderer caches glyphs in a GPU texture atlas. On some macOS setups (especially with Nerd Fonts), the atlas corrupts and terminal text becomes unreadable. Turn this off as a fallback — performance dips slightly, but text renders correctly via the DOM renderer.")}{" "}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </span>
          }
          description={tr("Hardware-accelerated rendering. Turn off if text shows corruption or blank tiles.")}
        >
          <Switch
            checked={terminalWebglEnabled}
            onCheckedChange={onToggleTerminalWebgl}
          />
        </SettingRow>
        <SettingRow
          title={tr("Font size")}
          description={tr("Terminal text size.")}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
              >
                <span>{terminalFontSize} {tr("px")}</span>
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  size={12}
                  strokeWidth={2}
                  className="opacity-70"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-[80px] rounded-none border border-border bg-popover p-0 shadow-none ring-0"
            >
              {TERMINAL_FONT_SIZES.map((size) => (
                <DropdownMenuItem
                  key={size}
                  onSelect={() => onPickTerminalFontSize(size)}
                  className={cn(
                    "rounded-none px-3 py-1.5 text-[12px]",
                    size === terminalFontSize && "bg-accent/50",
                  )}
                >
                  {size} {tr("px")}{" "}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
        <SettingRow
          title={tr("Scrollback")}
          description={tr("Lines of history kept per terminal. Higher uses more RAM (~3 KB / line).")}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="h-8 justify-between gap-2 rounded-none px-2.5 text-[12px]"
              >
                <span>{terminalScrollback.toLocaleString()} {tr("lines")}</span>
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  size={12}
                  strokeWidth={2}
                  className="opacity-70"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-[140px] rounded-none border border-border bg-popover p-0 shadow-none ring-0"
            >
              {TERMINAL_SCROLLBACK_PRESETS.map((lines) => (
                <DropdownMenuItem
                  key={lines}
                  onSelect={() => onPickScrollback(lines)}
                  className={cn(
                    "rounded-none px-3 py-1.5 text-[12px]",
                    lines === terminalScrollback && "bg-accent/50",
                  )}
                >
                  {lines.toLocaleString()} {tr("lines")}{" "}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>
      </div>

      <div className="flex flex-col gap-2">
        <Label>{tr("Startup")}</Label>
        <div className="flex flex-col gap-2">
          <SettingRow
            title={tr("Launch at login")}
            description={tr("Open Kai automatically when you sign in.")}
          >
            <Switch
              checked={autostart}
              onCheckedChange={(v) => void onToggleAutostart(v)}
            />
          </SettingRow>
          <SettingRow
            title={tr("Restore window position & size")}
            description={tr("Reopen the main window where you left it. Applies on next launch.")}
          >
            <Switch
              checked={restoreWindowState}
              onCheckedChange={(v) => void setRestoreWindowState(v)}
            />
          </SettingRow>
        </div>
      </div>
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
      {children}
    </span>
  );
}
