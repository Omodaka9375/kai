/**
 * Custom UI themes (T3 parity, 2026-12-28): user-authored palettes plus
 * custom CSS, stored in the settings store (KAI's persistence seam — no
 * server, so no `themes/` directory like T3) and selected like a built-in
 * theme via `uiThemeId: "custom:<id>"`.
 *
 * SECURITY — custom CSS: user themes may carry a `css` string. It is
 * sanitized FAIL-CLOSED before injection:
 *   - `@import` and non-`data:`/`#` `url()` are BLOCKED entirely (one hit
 *     discards the whole stylesheet, never a partial sanitize) — mirrors
 *     T3's external-resource block.
 *   - Comments are stripped first so they cannot smuggle disallowed text
 *     past the scan.
 */
import { UI_THEME_MAP, type UiThemePalette } from "./palettes";

export type CustomUiTheme = {
  id: string;
  label: string;
  swatch?: string;
  light?: Record<string, string>;
  dark?: Record<string, string>;
  css?: string;
};

export const CUSTOM_THEME_PREFIX = "custom:";

/** Style element for the active custom theme's CSS (idempotent). */
let _styleEl: HTMLStyleElement | null = null;

function styleElement(): HTMLStyleElement {
  if (!_styleEl) {
    _styleEl = document.createElement("style");
    _styleEl.setAttribute("data-kai-custom-theme", "");
    document.head.appendChild(_styleEl);
  }
  return _styleEl;
}

/** Strip /* … *\/ comments so they cannot hide disallowed content. */
export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Fail-closed CSS sanitizer: returns clean CSS, or null when the sheet
 * contains anything disallowed. Disallowed = @import, or url() that is not
 * data: / #fragment (http(s), file:, javascript:, image-set with remote
 * sources, etc. are all blocked by the url( gate).
 */
export function sanitizeCustomCss(css: string): string | null {
  const clean = stripCssComments(css);
  // CSS escapes can decode into @import/url( after these regex scans.
  if (/\\/.test(clean)) return null;
  if (/@import\b/i.test(clean)) return null;
  // url(...) with anything but data: or #…
  if (/url\(\s*(?!["']?(?:data:|#))/i.test(clean)) return null;
  // image-set / cross-fade can embed remote sources without a raw url( prefix.
  if (/(?:-webkit-)?image-set\s*\(|cross-fade\s*\(/i.test(clean)) return null;
  return clean;
}

function safeThemeId(raw: string): string {
  // Slug: lowercase letters, digits, dashes — never collides with builtins
  // (namespaced at REGISTRATION via custom:, but keep the raw id distinct
  // too so exports/imports stay unambiguous), never carries CSS/pattern
  // metacharacters.
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return slug || `theme-${Date.now().toString(36)}`;
}

/** Built-in ids a custom theme slug must never equal (even though
 *  registration namespaces them, an id colliding with a builtin makes
 *  export filenames and the picker confusing). */
function isBuiltinId(id: string): boolean {
  return UI_THEME_MAP.has(id);
}

/** Ids are namespaced so a custom theme can never shadow a built-in. */
export function customThemeKey(id: string): string {
  return `${CUSTOM_THEME_PREFIX}${id}`;
}

export function isCustomThemeKey(uiThemeId: string): boolean {
  return uiThemeId.startsWith(CUSTOM_THEME_PREFIX);
}

/**
 * Register custom themes into the live palette map (what applyUiTheme
 * consults) and return the picker-ready palettes. Re-registration is
 * idempotent: stale custom entries are removed first.
 */
export function registerCustomThemes(themes: CustomUiTheme[]): UiThemePalette[] {
  for (const key of [...UI_THEME_MAP.keys()]) {
    if (key.startsWith(CUSTOM_THEME_PREFIX)) UI_THEME_MAP.delete(key);
  }
  const palettes: UiThemePalette[] = [];
  for (const theme of themes) {
    const palette: UiThemePalette = {
      id: customThemeKey(theme.id),
      label: theme.label || theme.id,
      swatch: theme.swatch || theme.dark?.["--primary"] || theme.light?.["--primary"] || "#888888",
      light: theme.light,
      dark: theme.dark,
    };
    UI_THEME_MAP.set(palette.id, palette);
    palettes.push(palette);
  }
  return palettes;
}

/**
 * Apply (or clear) the active custom theme's CSS. Called by ThemeProvider
 * right after applyUiTheme — CSS only rides the custom theme it belongs to.
 */
export function applyCustomThemeCss(theme: CustomUiTheme | undefined): void {
  const el = styleElement();
  if (!theme?.css) {
    el.textContent = "";
    return;
  }
  const clean = sanitizeCustomCss(theme.css);
  el.textContent = clean ?? "/* custom CSS rejected: disallowed external resource */";
}

/** Build a CustomUiTheme from an id + label + palette vars. */
export function makeCustomTheme(input: {
  label: string;
  swatch?: string;
  light?: Record<string, string>;
  dark?: Record<string, string>;
  css?: string;
  existing?: CustomUiTheme[];
}): CustomUiTheme {
  const base = safeThemeId(input.label);
  const taken = new Set([...(input.existing ?? []).map((t) => t.id), ...(isBuiltinId(base) ? [base] : [])]);
  let id = taken.has(base) ? `${base}-2` : base;
  let n = 3;
  while (taken.has(id)) id = `${base}-${n++}`;
  return {
    id,
    label: input.label,
    swatch: input.swatch,
    light: input.light,
    dark: input.dark,
    css: input.css,
  };
}
