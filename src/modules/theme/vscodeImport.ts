/**
 * VS Code theme import (T3 parity, 2026-12-28).
 *
 * Parses a standard VS Code theme JSON (the `.json` from a `*.color-theme`
 * / `*.tmTheme`-backed extension, or an exported theme file) and maps its
 * workbench colors onto KAI's CSS custom-property palette. Token colors
 * (`tokenColors`) are preserved as a custom CodeMirror-syntax hint is out of
 * scope for the first cut — only workbench colors map 1:1.
 *
 * Accepts both the plain object and the `{ workbenchColors: {...} }` variant
 * some exporters produce.
 */
import type { CustomUiTheme } from "./customThemes";
import { makeCustomTheme } from "./customThemes";

/** VS Code theme JSON shape (subset KAI reads). */
export interface VscodeThemeJson {
  name?: string;
  type?: "dark" | "light" | "hc";
  colors?: Record<string, string>;
  workbenchColors?: Record<string, string>;
}

/** Map a hex/rgb VS Code color onto KAI's variables. Unknown formats pass through. */
function normalizeColor(value: string): string {
  return value.trim();
}

/** VS Code workbench color → KAI CSS var mapping. Light and dark variants
 *  come from the same source; when the theme declares `type`, the other
 *  mode is left undefined so it no-ops like a single-mode builtin palette. */
const COLOR_MAP: Record<string, string> = {
  "editor.background": "--background",
  "editor.foreground": "--foreground",
  "editorLineNumber.foreground": "--muted-foreground",
  "editor.selectionBackground": "--secondary",
  "editorWidget.background": "--popover",
  "editorWidget.border": "--border",
  "focusBorder": "--ring",
  "input.background": "--secondary",
  "input.foreground": "--secondary-foreground",
  "button.background": "--primary",
  "button.foreground": "--primary-foreground",
  "dropdown.background": "--popover",
  "dropdown.foreground": "--popover-foreground",
  "list.activeSelectionBackground": "--accent",
  "list.activeSelectionForeground": "--accent-foreground",
  "sideBar.background": "--sidebar",
  "sideBar.foreground": "--sidebar-foreground",
  "activityBar.background": "--sidebar",
  "activityBar.foreground": "--sidebar-foreground",
  "statusBar.background": "--secondary",
  "statusBar.foreground": "--secondary-foreground",
  "titleBar.activeBackground": "--card",
  "titleBar.activeForeground": "--card-foreground",
  "badge.background": "--primary",
  "badge.foreground": "--primary-foreground",
  "notifications.background": "--card",
  "notifications.foreground": "--card-foreground",
  "scrollbarSlider.background": "--border",
  "tab.activeBackground": "--card",
  "tab.inactiveBackground": "--muted",
  "panel.background": "--card",
  "panel.border": "--border",
  "editorError.foreground": "--destructive",
  "editorGutter.background": "--background",
};

export interface ImportResult {
  theme: CustomUiTheme;
  unmapped: string[];
}

/**
 * Convert a parsed VS Code theme JSON to a KAI custom theme. Returns the
 * theme plus the workbench color keys that had no mapping (shown as a
 * warning in the UI; silently ignored otherwise).
 */
export function importVscodeTheme(
  json: VscodeThemeJson,
  existing: CustomUiTheme[] = [],
): ImportResult {
  const colors = json.colors ?? json.workbenchColors ?? {};
  const vars: Record<string, string> = {};
  const unmapped: string[] = [];

  for (const [key, rawValue] of Object.entries(colors)) {
    if (typeof rawValue !== "string" || !rawValue.trim()) continue;
    const target = COLOR_MAP[key];
    if (target) {
      vars[target] = normalizeColor(rawValue);
    } else {
      unmapped.push(key);
    }
  }

  // Both modes get the same var set — the theme is what it is. If the theme
  // declares `type`, only that mode is filled so the other mode falls back
  // to the default palette (mirrors single-mode builtin palettes).
  const dark = json.type === "light" ? undefined : { ...vars };
  const light = json.type === "dark" ? undefined : { ...vars };

  const label = json.name?.trim() || "Imported theme";
  const theme = makeCustomTheme({
    label,
    swatch: vars["--primary"] || vars["--accent"],
    light,
    dark,
    existing,
  });
  return { theme, unmapped };
}

/** Parse raw JSON text and import. Throws on invalid JSON. */
export function importVscodeThemeText(
  text: string,
  existing: CustomUiTheme[] = [],
): ImportResult {
  const json = JSON.parse(text) as VscodeThemeJson;
  if (!json || typeof json !== "object" || (!json.colors && !json.workbenchColors)) {
    throw new Error("Not a VS Code theme: no `colors` or `workbenchColors` object");
  }
  return importVscodeTheme(json, existing);
}
