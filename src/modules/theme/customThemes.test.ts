// @vitest-environment happy-dom
// (the applyCustomThemeCss block needs `document` - without this pragma the
// whole file runs in the node environment and those tests silently SKIP)
import { describe, expect, it } from "vitest";
import {
  applyCustomThemeCss,
  customThemeKey,
  isCustomThemeKey,
  makeCustomTheme,
  registerCustomThemes,
  sanitizeCustomCss,
  stripCssComments,
  type CustomUiTheme,
} from "./customThemes";
import { UI_THEME_MAP } from "./palettes";

describe("sanitizeCustomCss (fail-closed)", () => {
  it("passes plain CSS and data:/#fragment urls", () => {
    expect(sanitizeCustomCss(":root { --radius: 0.4rem; }")).toBe(":root { --radius: 0.4rem; }");
    expect(sanitizeCustomCss("a { background: url(data:image/png;base64,AAA); }")).toContain("data:");
    expect(sanitizeCustomCss('a { background: url("#anchor"); }')).toContain("#anchor");
  });

  it("rejects @import", () => {
    expect(sanitizeCustomCss('@import url("https://evil.example/x.css");')).toBeNull();
  });

  it("rejects external url() of any scheme", () => {
    expect(sanitizeCustomCss('a { background: url("https://evil.example/x.png"); }')).toBeNull();
    expect(sanitizeCustomCss("a { background: url(file:///etc/passwd); }")).toBeNull();
    expect(sanitizeCustomCss("a { background: url(javascript:alert(1)); }")).toBeNull();
  });

  it("rejects -webkit-image-set with remote urls", () => {
    expect(
      sanitizeCustomCss("a { background: -webkit-image-set(url(https://evil.example/x.png) 1x); }"),
    ).toBeNull();
  });

  it("scans past comments (no comment smuggling)", () => {
    // The @import is hidden inside a comment-stripped payload.
    expect(sanitizeCustomCss("/* innocent */ @import 'x.css';")).toBeNull();
  });
});

describe("stripCssComments", () => {
  it("removes block comments including newlines", () => {
    expect(stripCssComments("a { /* multi\nline */ color: red; }")).toBe("a {  color: red; }");
  });
});

describe("registerCustomThemes", () => {
  it("registers under the custom: namespace and clears stale entries", () => {
    const first = makeCustomTheme({ label: "Nightfall", existing: [] });
    registerCustomThemes([first]);
    expect(UI_THEME_MAP.get(customThemeKey(first.id))?.label).toBe("Nightfall");

    // Re-register with a different list: the old entry must be gone.
    const second = makeCustomTheme({ label: "Daylight", existing: [] });
    registerCustomThemes([second]);
    expect(UI_THEME_MAP.has(customThemeKey(first.id))).toBe(false);
    expect(UI_THEME_MAP.get(customThemeKey(second.id))?.label).toBe("Daylight");
    // Built-ins untouched.
    expect(UI_THEME_MAP.has("tokyo-night")).toBe(true);
  });

  it("never shadows a built-in id", () => {
    const t = makeCustomTheme({ label: "Tokyo Night" });
    expect(t.id).not.toBe("tokyo-night");
    expect(isCustomThemeKey(customThemeKey(t.id))).toBe(true);
    expect(isCustomThemeKey("tokyo-night")).toBe(false);
  });
});

describe("makeCustomTheme", () => {
  it("slugs labels and dedupes ids", () => {
    const a = makeCustomTheme({ label: "My Cool Theme!" });
    expect(a.id).toBe("my-cool-theme");
    const b = makeCustomTheme({ label: "My Cool Theme!", existing: [a] });
    expect(b.id).not.toBe(a.id);
  });
});

describe("applyCustomThemeCss", () => {
  // Node test env has no DOM; the jsdom-dependent checks run when present.
  const hasDom = typeof document !== "undefined";
  const domIt = hasDom ? it : it.skip;

  domIt("applies sanitized css and clears when absent", () => {
    const theme: CustomUiTheme = {
      id: "x",
      label: "X",
      css: ":root { --radius: 9px; }",
    };
    applyCustomThemeCss(theme);
    const el = document.querySelector("style[data-kai-custom-theme]") as HTMLStyleElement;
    expect(el?.textContent).toContain("--radius");
    applyCustomThemeCss(undefined);
    expect(el?.textContent).toBe("");
  });

  domIt("renders a refusal marker instead of injecting rejected css", () => {
    applyCustomThemeCss({ id: "x", label: "X", css: '@import "evil";' });
    const el = document.querySelector("style[data-kai-custom-theme]") as HTMLStyleElement;
    expect(el?.textContent).toContain("rejected");
    applyCustomThemeCss(undefined);
  });
});
