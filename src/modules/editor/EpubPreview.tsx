import { native } from "@/modules/ai/lib/native";
import { useEffect, useState } from "react";
import { EpubReader } from "./lib/epub";

import { useT } from "@/modules/theme/locales";
/** EPUB chapter reader with local-only images, styles, and navigation. */
export function EpubPreview({ path }: { path: string }) {
  const tr = useT();
  const [reader, setReader] = useState<EpubReader | null>(null);
  const [chapter, setChapter] = useState(0);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReader(null);
    setChapter(0);
    setHtml(null);
    setError(null);
    native.readFileBytes(path).then(async (bytes) => {
      const opened = await EpubReader.open(new Uint8Array(bytes));
      if (!cancelled) setReader(opened);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEffect(() => {
    let cancelled = false;
    if (!reader || chapter < 0 || chapter >= reader.chapters.length) return;
    setHtml(null);
    reader.chapterHtml(chapter).then((content) => {
      if (!cancelled) setHtml(content);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [reader, chapter]);

  const onChapterClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("a[data-epub-chapter]");
    const value = target?.dataset.epubChapter;
    if (!target || value == null) return;
    event.preventDefault();
    event.stopPropagation();
    setChapter(Number(value));
  };

  if (error) {
    return <div role="alert" className="p-6 text-sm text-destructive">{error}</div>;
  }
  if (!reader) {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{tr("Opening book…")}</div>;
  }
  const current = reader.chapters[chapter];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <button type="button" disabled={chapter === 0} onClick={() => setChapter(chapter - 1)} className="rounded border border-border/60 px-2 py-1 text-xs disabled:opacity-40">{tr("Previous")}</button>
        <select aria-label={tr("Chapter")} value={chapter} onChange={(event) => setChapter(Number(event.target.value))} className="min-w-0 flex-1 rounded border border-border/60 bg-background px-2 py-1 text-xs">
          {reader.chapters.map((item, index) => <option key={item.path} value={index}>{item.title}</option>)}
        </select>
        <button type="button" disabled={chapter === reader.chapters.length - 1} onClick={() => setChapter(chapter + 1)} className="rounded border border-border/60 px-2 py-1 text-xs disabled:opacity-40">{tr("Next")}</button>
      </div>
      <div id="kai-epub-reader" onClick={onChapterClick} className="min-h-0 flex-1 overflow-auto bg-background">
        {html === null ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{tr("Rendering chapter…")}</div>
        ) : (
          <article className="epub-reader mx-auto max-w-3xl px-8 py-6 text-[14px] leading-7" dangerouslySetInnerHTML={{ __html: html }} />
        )}
        <div className="sr-only">{current?.title}</div>
      </div>
    </div>
  );
}
