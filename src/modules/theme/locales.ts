/**
 * UI localization (T3 parity, 2026-12-28).
 *
 * KAI is English-first; this module adds the parity SEAM: a persisted
 * `language` preference, OS-locale fallback, and a `t()` lookup with
 * per-locale message catalogs. The initial catalogs cover the highest-
 * traffic chrome (menu labels, buttons, common status lines); the seam
 * exists so the rest of the app can adopt it incrementally — every
 * untranslated key falls back to the English string, so partial catalogs
 * are safe by construction.
 *
 * No external i18n framework: a flat Record lookup is all the desktop app
 * needs, keeps the bundle tiny, and avoids a dependency for a catalog that
 * is mostly passthrough today.
 */

export const DEFAULT_LOCALE = "en";

/** Locale catalog ids. `system` resolves at runtime from navigator/OS. */
export const LOCALE_IDS = ["system", "en", "de", "fr", "ja", "zh"] as const;
export type LocalePref = (typeof LOCALE_IDS)[number];

/** Language-neutral key → per-locale translation. Keys are the English strings. */
type Catalog = Record<string, string>;

const de: Catalog = {
  // Shell / tabs
  Terminal: "Terminal",
  Editor: "Editor",
  Settings: "Einstellungen",
  Close: "Schließen",
  New: "Neu",
  Cancel: "Abbrechen",
  Save: "Speichern",
  Delete: "Löschen",
  Refresh: "Aktualisieren",
  Loading: "Lädt…",
  Error: "Fehler",
  // Source control
  Issues: "Issues",
  "Pull requests": "Pull Requests",
  Commit: "Committen",
  Push: "Pushen",
  Stage: "Stagen",
  Unstage: "Entstagen",
  "Source control": "Quellcodeverwaltung",
  // Status bar
  Searching: "Suche läuft",
  "No results": "Keine Ergebnisse",
};

const fr: Catalog = {
  Terminal: "Terminal",
  Editor: "Éditeur",
  Settings: "Paramètres",
  Close: "Fermer",
  New: "Nouveau",
  Cancel: "Annuler",
  Save: "Enregistrer",
  Delete: "Supprimer",
  Refresh: "Rafraîchir",
  Loading: "Chargement…",
  Error: "Erreur",
  Issues: "Tickets",
  "Pull requests": "Pull requests",
  Commit: "Commit",
  Push: "Pousser",
  Stage: "Préparer",
  Unstage: "Retirer",
  "Source control": "Contrôle de code source",
  Searching: "Recherche",
  "No results": "Aucun résultat",
};

const ja: Catalog = {
  Terminal: "ターミナル",
  Editor: "エディタ",
  Settings: "設定",
  Close: "閉じる",
  New: "新規",
  Cancel: "キャンセル",
  Save: "保存",
  Delete: "削除",
  Refresh: "更新",
  Loading: "読み込み中…",
  Error: "エラー",
  Issues: "課題",
  "Pull requests": "プルリクエスト",
  Commit: "コミット",
  Push: "プッシュ",
  Stage: "ステージ",
  Unstage: "ステージ解除",
  "Source control": "ソース管理",
  Searching: "検索中",
  "No results": "結果なし",
};

const zh: Catalog = {
  Terminal: "终端",
  Editor: "编辑器",
  Settings: "设置",
  Close: "关闭",
  New: "新建",
  Cancel: "取消",
  Save: "保存",
  Delete: "删除",
  Refresh: "刷新",
  Loading: "加载中…",
  Error: "错误",
  Issues: "议题",
  "Pull requests": "拉取请求",
  Commit: "提交",
  Push: "推送",
  Stage: "暂存",
  Unstage: "取消暂存",
  "Source control": "源代码管理",
  Searching: "搜索中",
  "No results": "无结果",
};

const CATALOGS: Record<string, Catalog> = { de, fr, ja, zh };

/** Resolve a locale preference to a concrete catalog locale. `system` reads
 *  the browser/OS language list and picks the first supported base language. */
export function resolveLocale(
  pref: LocalePref,
  navigatorLanguages: readonly string[] = [],
): string {
  if (pref !== "system") return pref;
  for (const tag of navigatorLanguages) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    if (base && base !== DEFAULT_LOCALE && CATALOGS[base]) return base;
  }
  return DEFAULT_LOCALE;
}

let _activeLocale = DEFAULT_LOCALE;

/** Set the active catalog locale (called once at boot + on preference change). */
export function setActiveLocale(locale: string): void {
  _activeLocale = CATALOGS[locale] ? locale : DEFAULT_LOCALE;
}

export function activeLocale(): string {
  return _activeLocale;
}

/** Translate a key. Falls back to the key itself (English) — untranslated
 *  strings render identically to today, so catalogs can stay partial. */
export function t(key: string): string {
  return CATALOGS[_activeLocale]?.[key] ?? key;
}

/** Locale display names for the settings dropdown. */
export const LOCALE_LABELS: Record<LocalePref, string> = {
  system: "System",
  en: "English",
  de: "Deutsch",
  fr: "Français",
  ja: "日本語",
  zh: "中文",
};
