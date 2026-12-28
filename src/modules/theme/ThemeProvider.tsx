import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  loadPreferences,
  onPreferencesChange,
  setTheme as persistTheme,
  setUiThemeId as persistUiTheme,
  type ThemePref,
} from "@/modules/settings/store";
import { applyUiTheme } from "./palettes";
import {
  applyCustomThemeCss,
  customThemeKey,
  isCustomThemeKey,
  registerCustomThemes,
  type CustomUiTheme,
} from "./customThemes";
import { resolveLocale, setActiveLocale, type LocalePref } from "./locales";

export type Theme = ThemePref;

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
};

type ThemeProviderState = {
  theme: Theme;
  resolvedTheme: "dark" | "light";
  setTheme: (theme: Theme) => void;
  uiThemeId: string;
  setUiThemeId: (id: string) => void;
};

const ThemeProviderContext = createContext<ThemeProviderState | null>(null);

export function ThemeProvider({
  children,
  defaultTheme = "system",
}: ThemeProviderProps) {
  // Initial paint uses the defaults; the persistent preference (in
  // tauri-plugin-store) hydrates on mount via the effect below. We no longer
  // mirror to localStorage: the per-PID WebView2 profile wipes it every
  // launch, so it only ever helped in-session reloads — not worth the code.
  const [theme, setThemeState] = useState<Theme>(defaultTheme);
  const [uiThemeId, setUiThemeIdState] = useState<string>("default");
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window === "undefined"
      ? true
      : window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  // Track the last-applied (uiThemeId, mode) pair so we can skip
  // redundant applyUiTheme calls when only one of the two changes in a
  // way that doesn't affect the output (e.g. system dark-mode toggle
  // while on a palette that only has dark vars).
  const lastAppliedRef = useRef<{ id: string; mode: "light" | "dark" } | null>(null);

  // Custom themes (T3 parity 2026-12-28). A ref, not state: registration
  // is a side effect on the palette MAP, and the apply effect below already
  // re-runs on (uiThemeId, mode) change — re-rendering the tree for a theme
  // list change would remount nothing but waste a paint.
  const customThemesRef = useRef<CustomUiTheme[]>([]);
  // Bumped whenever the custom-theme list changes - part of the apply
  // effect's deps so editing the ACTIVE custom theme re-applies its
  // palette + CSS (2026-12-28 review fix: the old listener reset
  // lastAppliedRef and then set the theme id to the same value, which is a
  // React bail-out - the effect never re-ran and the edit never showed).
  const [customThemesVersion, setCustomThemesVersion] = useState(0);

  // Hydrate from the persistent store (cross-window source of truth).
  useEffect(() => {
    let alive = true;
    void loadPreferences().then((p) => {
      if (!alive) return;
      setThemeState(p.theme);
      setUiThemeIdState(p.uiThemeId);
      // Custom themes (T3 parity 2026-12-28): register before this
      // provider's first applyUiTheme so a persisted "custom:<id>"
      // selection resolves on the same paint.
      registerCustomThemes(p.customUiThemes ?? []);
      customThemesRef.current = p.customUiThemes ?? [];
      setCustomThemesVersion((v) => v + 1);
      // Locale (T3 parity): resolve + activate the catalog once prefs load.
      setActiveLocale(resolveLocale(p.uiLanguage ?? "system", navigator.languages));
    });
    const unlistenP = onPreferencesChange((key, value) => {
      // Guard: skip if the value matches current state — prevents the
      // window that originated the change from re-applying its own write.
      if (key === "theme" && (value === "system" || value === "light" || value === "dark")) {
        setThemeState((prev) => (prev === value ? prev : value));
      }
      if (key === "uiThemeId" && typeof value === "string") {
        setUiThemeIdState((prev) => (prev === value ? prev : value));
      }
      if (key === "customUiThemes" && Array.isArray(value)) {
        registerCustomThemes(value);
        customThemesRef.current = value;
        // Force a re-apply: the active theme's CSS may have changed under us.
        // A version bump (not a same-value setState, which React bails on)
        // re-runs the apply effect below.
        lastAppliedRef.current = null;
        setCustomThemesVersion((v) => v + 1);
      }
      if (key === "uiLanguage" && typeof value === "string") {
        setActiveLocale(resolveLocale(value as LocalePref, navigator.languages));
      }
    });
    return () => {
      alive = false;
      void unlistenP.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolvedTheme: "dark" | "light" =
    theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    // Skip if the (id, mode) pair hasn't changed — avoids wasted
    // teardown/rebuild cycles on system dark-mode toggles, hydration
    // re-renders, or cross-window event echoes.
    const prev = lastAppliedRef.current;
    if (prev && prev.id === uiThemeId && prev.mode === resolvedTheme) return;
    lastAppliedRef.current = { id: uiThemeId, mode: resolvedTheme };

    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(resolvedTheme);
    registerCustomThemes(customThemesRef.current);
    applyUiTheme(uiThemeId, resolvedTheme);
    // Custom CSS rides only its own theme; sanitizeCustomCss inside is
    // fail-closed (@import / external url() rejected whole-sheet).
    applyCustomThemeCss(
      isCustomThemeKey(uiThemeId)
        ? customThemesRef.current.find((theme) => customThemeKey(theme.id) === uiThemeId)
        : undefined,
    );
  }, [resolvedTheme, uiThemeId, customThemesVersion]);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    void persistTheme(next);
  }, []);

  const setUiThemeId = useCallback((id: string) => {
    setUiThemeIdState(id);
    void persistUiTheme(id);
  }, []);

  const value = useMemo<ThemeProviderState>(
    () => ({ theme, resolvedTheme, setTheme, uiThemeId, setUiThemeId }),
    [theme, resolvedTheme, setTheme, uiThemeId, setUiThemeId],
  );

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export function useTheme(): ThemeProviderState {
  const ctx = useContext(ThemeProviderContext);
  if (!ctx) throw new Error("useTheme must be used within a <ThemeProvider>");
  return ctx;
}
