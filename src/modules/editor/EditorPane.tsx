import {
  findNext,
  findPrevious,
  replaceNext as cmReplaceNext,
  replaceAll as cmReplaceAll,
  RegExpCursor,
  SearchCursor,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { keymap, EditorView } from "@codemirror/view";
import { usePreferencesStore } from "@/modules/settings/preferences";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { EDITOR_THEME_EXT } from "./lib/themes";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Prec } from "@codemirror/state";
import { vim } from "@replit/codemirror-vim";
import {
  buildSharedExtensions,
  languageCompartment,
  vimCompartment,
  wrapCompartment,
} from "./lib/extensions";
import { initVimGlobals, vimHandlersExtension } from "./lib/vim";

initVimGlobals();
import { resolveLanguage } from "./lib/languageResolver";
import { useDocument } from "./lib/useDocument";
import type { SaveOutcome } from "./lib/useDocument";
import { DocxPreview } from "./DocxPreview";
import { EpubPreview } from "./EpubPreview";
import { FontPreview } from "./FontPreview";
import { ImagePreview } from "./ImagePreview";
import { PptxPreview } from "./PptxPreview";
import { XlsxPreview } from "./XlsxPreview";
import { invoke } from "@tauri-apps/api/core";
import { currentWorkspaceEnv, useProjectRuntime } from "@/modules/workspace";
import {
  formatDocument,
  formatSelection,
} from "./lib/formatter";

import { useT } from "@/modules/theme/locales";
/** Built ONCE per module. `buildSharedExtensions()` returns a fresh
 *  EditorView.theme() value each call, and CM6 keys its injected stylesheet
 *  on the theme object — building it per editor means every open editor tab
 *  injects its own near-identical style block, re-scanning the DOM on each
 *  mount. AiDiffPane/GitDiffPane already share theirs this way. */
const SHARED_EXT = buildSharedExtensions();

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "tif", "tiff", "heic", "heif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "flac", "aac", "m4a", "opus", "aiff"]);
const PDF_EXT = "pdf";
const DOCX_EXT = "docx";
const PPTX_EXT = "pptx";
const EPUB_EXT = "epub";
const FONT_EXTS = new Set(["ttf", "otf", "woff", "woff2"]);
const SPREADSHEET_EXTS = new Set(["xlsx", "xlsm", "xlsb", "xls", "ods"]);

const MIME_MAP: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  m4a: "audio/mp4",
  opus: "audio/ogg",
  aiff: "audio/aiff",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
};

function fileExt(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
}

/** Read binary file via Rust and return a blob URL or a surfaced error. */
function useBlobUrl(path: string, mime: string, enabled: boolean): { url: string | null; error: string | null } {
  const runtime = useProjectRuntime();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let revoke: string | null = null;
    setUrl(null);
    setError(null);
    invoke<number[]>("fs_read_file_bytes", { path, workspace: runtime?.env ?? currentWorkspaceEnv() })
      .then((bytes) => {
        if (cancelled) return;
        const blob = new Blob([new Uint8Array(bytes)], { type: mime });
        const u = URL.createObjectURL(blob);
        revoke = u;
        setUrl(u);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
      if (revoke) URL.revokeObjectURL(revoke);
    };
  }, [path, mime, enabled]);
  return { url, error };
}

export type EditorPaneHandle = {
  setQuery: (q: string) => void;
  setSearchReplace: (search: string, replace: string, caseSensitive: boolean, regexp: boolean) => void;
  /**
   * Sync the query into the editor's search state WITHOUT navigating.
   * The header search input survives tab/target switches while the
   * editor's query does not (clearQuery on switch; each editor tab has
   * its own CM state) — CM's find/replace commands fall back to OPENING
   * THE STOCK SEARCH PANEL when no valid query exists, so every navigate
   * must re-sync first.
   */
  syncQuery: (search: string, replace: string, caseSensitive: boolean, regexp: boolean) => void;
  findNext: () => void;
  findPrevious: () => void;
  replaceNext: () => void;
  replaceAll: () => void;
  clearQuery: () => void;
  /** Count matches of the query in the document (capped). null = invalid
   *  query (e.g. broken regexp) or no editor attached. */
  countMatches: (
    search: string,
    caseSensitive: boolean,
    regexp: boolean,
  ) => number | null;
  focus: () => void;
  getSelection: () => string | null;
  getPath: () => string;
  /** Re-read the file from disk. Skips silently if the buffer is dirty. */
  reload: () => boolean;
  scrollToLine: (lineNum: number) => void;
  /** Save the buffer to disk. No-op if not dirty. */
  save: () => Promise<void>;
  /** Format the document (or just the selection). Rejects on formatter
   *  failure — the caller (App context menu) surfaces the error. */
  format: (selectionOnly: boolean) => Promise<void>;
};

type Props = {
  path: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => void;
  onClose?: () => void;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Replace the whole document. Only dispatches when the text actually
 *  changed (prettier can return an identical string) so we don't mark the
 *  buffer dirty (and add an undo step) for a no-op format. */
function applyFormattedDoc(view: EditorView, formatted: string) {
  const current = view.state.doc.toString();
  if (formatted === current) return;
  view.dispatch({
    changes: { from: 0, to: current.length, insert: formatted },
  });
}

/**
 * Narrow a full-document replacement to the range that actually differs.
 *
 * A whole-document change maps EVERY cursor position to the end of the new
 * document, so an external reload (the agent writing to an open file) yanks
 * the caret to the last line and scrolls the viewport there. Trimming the
 * common prefix and suffix keeps the caret where the user left it whenever
 * the reload only touched other parts of the file.
 */
function minimalDocChange(
  current: string,
  next: string,
): { from: number; to: number; insert: string } {
  const shorter = Math.min(current.length, next.length);
  let start = 0;
  while (
    start < shorter &&
    current.charCodeAt(start) === next.charCodeAt(start)
  ) {
    start++;
  }
  let curEnd = current.length;
  let nextEnd = next.length;
  while (
    curEnd > start &&
    nextEnd > start &&
    current.charCodeAt(curEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    curEnd--;
    nextEnd--;
  }
  return { from: start, to: curEnd, insert: next.slice(start, nextEnd) };
}

export const EditorPane = forwardRef<EditorPaneHandle, Props>(
  function EditorPane({ path, onDirtyChange, onSaved, onClose }, ref) {
  const tr = useT();
    const { doc, dirty, conflict, onChange, save, overwriteDisk, reload, takeDiskVersion } =
      useDocument({ path, onDirtyChange });
    const reloadRef = useRef(reload);
    reloadRef.current = reload;
    const takeDiskRef = useRef(takeDiskVersion);
    takeDiskRef.current = takeDiskVersion;
    const cmRef = useRef<ReactCodeMirrorRef>(null);
    /**
     * The `value` prop is only the SEED for the CodeMirror document, captured
     * when a file first loads. It deliberately does not track `doc.content`:
     * @uiw/react-codemirror reacts to a changed `value` by replacing the
     * ENTIRE document, and a whole-document change maps every cursor position
     * to the new end of the doc — so a background reload (the agent writing to
     * an open file) teleported the caret to the last line and scrolled the
     * viewport there. Later content (reload / take-disk) is applied by the
     * effect below as a minimal-diff change instead.
     *
     * Keyed by path: the seed must never outlive the file it belongs to.
     */
    const seedRef = useRef<{ path: string; content: string } | null>(null);
    if (doc.status === "ready" && seedRef.current?.path !== path) {
      seedRef.current = { path, content: doc.content };
    }
    const editorThemeId = usePreferencesStore((s) => s.editorTheme);
    const vimMode = usePreferencesStore((s) => s.vimMode);
    const wordWrap = usePreferencesStore((s) => s.editorWordWrap);
    const themeExt = EDITOR_THEME_EXT[editorThemeId] ?? EDITOR_THEME_EXT.atomone;

    // ── Formatting (invoked from the App-level context menu) ────────────
    const formatBusyRef = useRef(false);
    const doFormat = useCallback(async (selectionOnly: boolean): Promise<void> => {
      const view = cmRef.current?.view;
      if (!view || formatBusyRef.current) return;
      formatBusyRef.current = true;
      try {
        const source = view.state.doc.toString();
        const range = view.state.selection.main;
        const hasSelection = !range.empty;

        if (selectionOnly && hasSelection) {
          const fragment = view.state.sliceDoc(range.from, range.to);
          const formatted = await formatSelection(path, fragment);
          if (formatted === null) {
            // Fragment can't be wrapped (e.g. json) — format the whole doc.
            const whole = await formatDocument(path, source);
            applyFormattedDoc(view, whole);
          } else if (formatted !== fragment) {
            view.dispatch({
              changes: { from: range.from, to: range.to, insert: formatted },
              // Keep the formatted text selected so the user sees what changed.
              selection: { anchor: range.from, head: range.from + formatted.length },
            });
          }
        } else {
          const whole = await formatDocument(path, source);
          applyFormattedDoc(view, whole);
        }
        view.focus();
      } finally {
        formatBusyRef.current = false;
      }
    }, [path]);

    const doFormatRef = useRef(doFormat);
    doFormatRef.current = doFormat;

    // Stabilize save + onSaved via refs
    // identity — a new identity makes @uiw/react-codemirror reconfigure the
    // whole state, wiping the language compartment.
    const saveRef = useRef(save);
    saveRef.current = save;
    const overwriteRef = useRef(overwriteDisk);
    overwriteRef.current = overwriteDisk;
    const conflictRef = useRef(conflict);
    conflictRef.current = conflict;
    const onSavedRef = useRef(onSaved);
    onSavedRef.current = onSaved;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    /** Shared save path: refuses to clobber on conflict, reports outcome.
     *  `onSaved` fires only on a successful write. */
    const saveAndReport = useCallback(async (): Promise<SaveOutcome> => {
      const outcome = conflictRef.current
        ? { ok: false as const, conflict: true as const }
        : await saveRef.current();
      if (outcome.ok) onSavedRef.current?.();
      return outcome;
    }, []);
    const saveAndReportRef = useRef(saveAndReport);
    saveAndReportRef.current = saveAndReport;

    const [overwriteBusy, setOverwriteBusy] = useState(false);
    const [overwriteError, setOverwriteError] = useState<string | null>(null);
    const doOverwrite = useCallback(async () => {
      if (overwriteBusy) return;
      setOverwriteBusy(true);
      setOverwriteError(null);
      try {
        const outcome = await overwriteRef.current();
        if (!outcome.ok) {
          if (outcome.conflict) {
            setOverwriteError("conflict");
          } else {
            setOverwriteError(outcome.error);
          }
        }
      } catch (e) {
        setOverwriteError(String(e));
      } finally {
        setOverwriteBusy(false);
      }
    }, [overwriteBusy]);
    const doOverwriteRef = useRef(doOverwrite);
    doOverwriteRef.current = doOverwrite;
    const [takeDiskBusy, setTakeDiskBusy] = useState(false);
    const doTakeDisk = useCallback(async () => {
      if (takeDiskBusy) return;
      setTakeDiskBusy(true);
      try {
        await takeDiskRef.current();
      } catch {
        // ignore
      } finally {
        setTakeDiskBusy(false);
      }
    }, [takeDiskBusy]);

    const extensions = useMemo(
      () => [
        // basicSetup is added before user extensions by @uiw/react-codemirror,
        // so we must elevate vim's precedence to win the keymap.
        vimCompartment.of(
          usePreferencesStore.getState().vimMode ? Prec.highest(vim()) : [],
        ),
        vimHandlersExtension(() => ({
          save: () => {
            void (async () => {
              await saveAndReportRef.current();
            })();
          },
          close: () => onCloseRef.current?.(),
        })),
        ...SHARED_EXT,
        languageCompartment.of([]),
        wrapCompartment.of(
          usePreferencesStore.getState().editorWordWrap
            ? EditorView.lineWrapping
            : [],
        ),
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              void (async () => {
                await saveAndReportRef.current();
              })();
              return true;
            },
          },
          {
            // Route find/replace to the header's themed SearchInline instead
            // of CodeMirror's stock panel (which paints its own unstyled DOM
            // — the "metallic" addon). searchKeymap is disabled below, so
            // these are the ONLY find bindings. The current selection seeds
            // the query (single-line only) via the event detail.
            key: "Mod-f",
            preventDefault: true,
            run: (view) => {
              const { from, to } = view.state.selection.main;
              const sel = from !== to ? view.state.sliceDoc(from, to) : "";
              window.dispatchEvent(
                new CustomEvent("Kai:editor-search", {
                  detail: { replace: false, selection: sel },
                }),
              );
              return true;
            },
          },
          {
            key: "Mod-h",
            preventDefault: true,
            run: (view) => {
              const { from, to } = view.state.selection.main;
              const sel = from !== to ? view.state.sliceDoc(from, to) : "";
              window.dispatchEvent(
                new CustomEvent("Kai:editor-search", {
                  detail: { replace: true, selection: sel },
                }),
              );
              return true;
            },
          },
        ]),
      ],
      [],
    );

    useEffect(() => {
      const view = cmRef.current?.view;
      if (!view) return;
      view.dispatch({
        effects: vimCompartment.reconfigure(
          vimMode ? Prec.highest(vim()) : [],
        ),
      });
    }, [vimMode]);

    useEffect(() => {
      const view = cmRef.current?.view;
      if (!view) return;
      view.dispatch({
        effects: wrapCompartment.reconfigure(
          wordWrap ? EditorView.lineWrapping : [],
        ),
      });
    }, [wordWrap]);

    // Apply externally-driven content changes (reload after an external
    // `fs-changed`, or "take disk version" from the conflict banner) as the
    // SMALLEST possible change so the caret, selection and scroll position
    // survive when the edit landed elsewhere in the file.
    useEffect(() => {
      if (doc.status !== "ready") return;
      const view = cmRef.current?.view;
      if (!view) return;
      const current = view.state.doc.toString();
      if (current === doc.content) return;
      view.dispatch({ changes: minimalDocChange(current, doc.content) });
    }, [doc]);

    useEffect(() => {
      let cancelled = false;
      resolveLanguage(path).then((ext) => {
        if (cancelled) return;
        const view = cmRef.current?.view;
        if (!view) return;
        view.dispatch({
          effects: languageCompartment.reconfigure(ext ?? []),
        });
      });
      return () => {
        cancelled = true;
      };
    }, [path, doc.status]);

    useImperativeHandle(
      ref,
      () => ({
        setQuery: (q: string) => {
          const view = cmRef.current?.view;
          if (!view) return;
          view.dispatch({
            effects: setSearchQuery.of(
              new SearchQuery({ search: q, caseSensitive: false }),
            ),
          });
          if (q) findNext(view);
        },
        setSearchReplace: (search: string, replace: string, caseSensitive: boolean, regexp: boolean) => {
          const view = cmRef.current?.view;
          if (!view) return;
          view.dispatch({
            effects: setSearchQuery.of(
              new SearchQuery({ search, replace, caseSensitive, regexp }),
            ),
          });
          if (search) findNext(view);
        },
        syncQuery: (
          search: string,
          replace: string,
          caseSensitive: boolean,
          regexp: boolean,
        ) => {
          const view = cmRef.current?.view;
          if (!view) return;
          view.dispatch({
            effects: setSearchQuery.of(
              new SearchQuery({ search, replace, caseSensitive, regexp }),
            ),
          });
        },
        findNext: () => {
          const view = cmRef.current?.view;
          if (view) findNext(view);
        },
        findPrevious: () => {
          const view = cmRef.current?.view;
          if (view) findPrevious(view);
        },
        replaceNext: () => {
          const view = cmRef.current?.view;
          if (view) cmReplaceNext(view);
        },
        replaceAll: () => {
          const view = cmRef.current?.view;
          if (view) cmReplaceAll(view);
        },
        clearQuery: () => {
          const view = cmRef.current?.view;
          if (!view) return;
          view.dispatch({
            effects: setSearchQuery.of(new SearchQuery({ search: "" })),
          });
        },
        countMatches: (search, caseSensitive, regexp) => {
          const view = cmRef.current?.view;
          if (!view || !search) return null;
          try {
            const doc = view.state.doc;
            // Cap the walk: huge files don't need an exact count past the
            // display limit (the UI shows 999+), and the counter runs on
            // every keystroke while typing.
            const CAP = 1000;
            let count = 0;
            if (regexp) {
              const cursor = new RegExpCursor(doc, search, {
                ignoreCase: !caseSensitive,
              });
              while (!cursor.done && count < CAP) {
                if (cursor.value) count++;
                cursor.next();
              }
            } else {
              const cursor = new SearchCursor(
                doc,
                search,
                0,
                doc.length,
                caseSensitive ? undefined : (s) => s.toLowerCase(),
              );
              while (!cursor.done && count < CAP) {
                count++;
                cursor.next();
              }
            }
            return count;
          } catch {
            // Invalid regexp mid-typing — not an error, just no count.
            return null;
          }
        },
        focus: () => {
          cmRef.current?.view?.focus();
        },
        getSelection: () => {
          const view = cmRef.current?.view;
          if (!view) return null;
          const { from, to } = view.state.selection.main;
          if (from === to) return null;
          return view.state.sliceDoc(from, to);
        },
        getPath: () => path,
        reload: () => reloadRef.current(),
        save: async () => {
          await saveAndReportRef.current();
        },
        format: async (selectionOnly: boolean) => {
          await doFormatRef.current(selectionOnly);
        },
        scrollToLine: (lineNum: number) => {
          const view = cmRef.current?.view;
          if (!view) return;
          try {
            const line = view.state.doc.line(Math.max(1, Math.min(lineNum, view.state.doc.lines)));
            view.dispatch({
              effects: EditorView.scrollIntoView(line.from, { y: "center" }),
              selection: { anchor: line.from },
            });
            view.focus();
          } catch (e) {
            console.error("scrollToLine failed:", e);
          }
        },
      }),
      [path],
    );

    if (doc.status === "loading") {
      return (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          {tr("Loading…")}{" "}</div>
      );
    }
    if (doc.status === "error") {
      return (
        <div className="flex h-full items-center justify-center px-6 text-center text-xs text-destructive">
          {doc.message}
        </div>
      );
    }
    if (doc.status === "binary") {
      const ext = fileExt(path);
      if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext) || ext === PDF_EXT) {
        return <BinaryPreview path={path} ext={ext} />;
      }
      if (ext === DOCX_EXT) {
        return <DocxPreview path={path} />;
      }

      if (ext === PPTX_EXT) {
        return <PptxPreview path={path} />;
      }

      if (ext === EPUB_EXT) {
        return <EpubPreview path={path} />;
      }

      if (FONT_EXTS.has(ext)) {
        return <FontPreview path={path} />;
      }

      if (SPREADSHEET_EXTS.has(ext)) {
        return <XlsxPreview path={path} />;
      }
      return (
        <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
          <div className="text-sm text-foreground">{tr("Binary file")}</div>
          <div className="text-xs text-muted-foreground">
            {formatBytes(doc.size)} {tr("· preview not supported")}{" "}</div>
        </div>
      );
    }
    if (doc.status === "toolarge") {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
          <div className="text-sm text-foreground">{tr("File too large")}</div>
          <div className="text-xs text-muted-foreground">
            {formatBytes(doc.size)} {tr("exceeds the")}{" "}{formatBytes(doc.limit)} {tr("limit.")}{" "}</div>
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-0 flex-col">
        {conflict && (
          <div
            className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400"
            role="alert"
          >
            <span className="min-w-0 flex-1">
              <span className="font-medium">{tr("File changed on disk.")}</span>{" "}
              {dirty
                ? "Your unsaved edits conflict with the external change (e.g. the AI agent). Reload to take the new version — your edits are discarded — or overwrite to keep your buffer."
                : "The file changed outside the editor while you had it open. Your buffer is now out of date."}
            </span>
            <button
              type="button"
              disabled={takeDiskBusy}
              onClick={() => void doTakeDisk()}
              className="rounded border border-amber-600/50 bg-amber-500/15 px-2 py-0.5 font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
            >
              {takeDiskBusy ? "Reloading…" : dirty ? "Reload (discard my edits)" : "Reload"}
            </button>
            {dirty && (
              <button
                type="button"
                disabled={overwriteBusy}
                onClick={() => void doOverwrite()}
                className="rounded border border-amber-600/50 bg-amber-500/15 px-2 py-0.5 font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
              >
                {overwriteBusy ? "Writing…" : "Overwrite with my edits"}
              </button>
            )}
            {overwriteError && (
              <span className="w-full text-destructive">{overwriteError}</span>
            )}
          </div>
        )}
        <CodeMirror
          ref={cmRef}
          value={seedRef.current?.content ?? ""}
          onChange={onChange}
          theme={themeExt}
          extensions={extensions}
          height="100%"
          className="flex-1 min-h-0 overflow-hidden"
          basicSetup={{
            lineNumbers: true,
            highlightActiveLineGutter: true,
            foldGutter: true,
            bracketMatching: true,
            closeBrackets: true,
            autocompletion: true,
            highlightActiveLine: true,
            highlightSelectionMatches: true,
            // The stock find panel is replaced by the header's SearchInline
            // (routed via the Mod-f/Mod-h keymap above). Its keymap would
            // also grab Enter/Escape/mod-g for a panel that never opens.
            searchKeymap: false,
          }}
        />
      </div>
    );
  },
);

function BinaryPreview({ path, ext }: { path: string; ext: string }) {
  const tr = useT();
  const mime = MIME_MAP[ext] ?? "application/octet-stream";
  const isBrowserImage = IMAGE_EXTS.has(ext) && !["tif", "tiff", "heic", "heif"].includes(ext);
  const { url, error } = useBlobUrl(path, mime, isBrowserImage || AUDIO_EXTS.has(ext) || VIDEO_EXTS.has(ext) || ext === PDF_EXT);

  if (["tif", "tiff", "heic", "heif"].includes(ext)) {
    return <ImagePreview path={path} ext={ext} />;
  }
  if (error) {
    return <div role="alert" className="p-6 text-sm text-destructive">{error}</div>;
  }
  if (!url) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {tr("Loading preview…")}{" "}</div>
    );
  }
  if (AUDIO_EXTS.has(ext)) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <audio controls src={url} className="w-full max-w-lg">
          {tr("Your browser cannot play this audio file.")}{" "}</audio>
      </div>
    );
  }
  if (IMAGE_EXTS.has(ext)) {
    return (
      <div className="flex h-full items-center justify-center overflow-auto bg-background p-4">
        <img
          src={url}
          alt={path.split(/[\\/]/).pop() ?? ""}
          className="max-h-full max-w-full object-contain rounded"
          draggable={false}
        />
      </div>
    );
  }

  if (VIDEO_EXTS.has(ext)) {
    return (
      <div className="flex h-full items-center justify-center overflow-auto bg-background p-4">
        <video src={url} controls className="max-h-full max-w-full rounded" />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full">
      <iframe
        src={url}
        title={path.split(/[\\/]/).pop() ?? "PDF"}
        className="h-full w-full border-0"
      />
    </div>
  );
}
