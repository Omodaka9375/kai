import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  LOCALE_IDS,
  LOCALE_LABELS,
  activeLocale,
  resolveLocale,
  setActiveLocale,
  subscribeLocale,
  t,
} from "./locales";

describe("catalog parity", () => {
  const source = readFileSync(new URL("./locales.ts", import.meta.url), "utf8");

  it("has the same non-empty entries in every catalog", () => {
    const entries = (LOCALE_IDS.filter((locale) => ["de", "fr", "ja", "zh"].includes(locale)) as ("de" | "fr" | "ja" | "zh")[]).map((locale) => {
      const match = source.match(new RegExp(`const ${locale}: Catalog = \\{([\\s\\S]*?)\\n\\};`));
      expect(match).not.toBeNull();
      if (!match) return { locale, entries: [] };
      return {
        locale,
        entries: [...match[1].matchAll(/^  "((?:[^"\\]|\\.)*)": "((?:[^"\\]|\\.)*)",$/gm)].map((entry) => ({
          key: JSON.parse(`"${entry[1]}"`),
          value: JSON.parse(`"${entry[2]}"`),
        })),
      };
    });
    const keys = entries[0].entries.map((entry) => entry.key);
    expect(keys.length).toBeGreaterThan(1000);
    for (const catalog of entries) {
      expect(catalog.entries.map((entry) => entry.key).sort()).toEqual([...keys].sort());
      for (const entry of catalog.entries) expect(entry.value, `${catalog.locale}: ${entry.key}`).not.toBe("");
    }
  });
});

describe("resolveLocale", () => {
  it("returns concrete prefs directly", () => {
    expect(resolveLocale("de")).toBe("de");
    expect(resolveLocale("ja")).toBe("ja");
  });

  it("system falls back through the navigator list", () => {
    expect(resolveLocale("system", ["fr-FR", "en-US"])).toBe("fr");
    expect(resolveLocale("system", ["en-US"])).toBe(DEFAULT_LOCALE);
    expect(resolveLocale("system", ["pt-BR", "en-US"])).toBe(DEFAULT_LOCALE); // unsupported base
    expect(resolveLocale("system", [])).toBe(DEFAULT_LOCALE);
  });

  it("keeps English first when the browser list starts with English", () => {
    expect(resolveLocale("system", ["en-US", "de-DE"])).toBe(DEFAULT_LOCALE);
  });

  it("matches base language across regions", () => {
    expect(resolveLocale("system", ["de-DE", "en"])).toBe("de");
    expect(resolveLocale("system", ["zh-Hans-CN"])).toBe("zh");
  });
});

describe("t()", () => {
  it("translates catalogued keys in the active locale", () => {
    setActiveLocale("de");
    expect(activeLocale()).toBe("de");
    expect(t("Settings")).toBe("Einstellungen");
    expect(t("Pull requests")).toBe("Pull Requests");
  });

  it("falls back to the key for untranslated strings (safe partial catalogs)", () => {
    setActiveLocale("de");
    expect(t("Some string nobody translated")).toBe("Some string nobody translated");
  });

  it("unknown locale resets to English passthrough", () => {
    setActiveLocale("xx");
    expect(activeLocale()).toBe("en");
    expect(t("Settings")).toBe("Settings");
  });
});

describe("reactivity seam (2026-12-28 bug fix)", () => {
  it("setActiveLocale notifies subscribers and bumps the version", () => {
    setActiveLocale("en");
    let fires = 0;
    const unsub = subscribeLocale(() => {
      fires++;
    });
    setActiveLocale("de");
    expect(fires).toBe(1);
    expect(t("Settings")).toBe("Einstellungen");
    // Same locale again: no spurious notification.
    setActiveLocale("de");
    expect(fires).toBe(1);
    unsub();
    setActiveLocale("en");
    expect(fires).toBe(1); // unsubscribed - no further fires
    expect(t("Settings")).toBe("Settings");
  });
});

describe("locale registry", () => {
  it("system is always first and every id has a label", () => {
    expect(LOCALE_IDS[0]).toBe("system");
    for (const id of LOCALE_IDS) {
      expect(typeof LOCALE_LABELS[id]).toBe("string");
    }
  });
});
