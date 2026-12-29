import { native } from "@/modules/ai/lib/native";
import { useEffect, useState } from "react";

import { useT } from "@/modules/theme/locales";
const FONT_FAMILY = "KAI File Font Preview";
const MAX_FONT_BYTES = 10 * 1024 * 1024;

const SAMPLE = "The quick brown fox jumps over the lazy dog.\n0123456789 — ΑΒΓΔΕ ΖΗΘ ΚΛΜΝ ΟΠΡΣΤΥΦΧΨΩ";

export function FontPreview({ path }: { path: string }) {
  const tr = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    let loadedFace: FontFace | null = null;
    setUrl(null);
    setError(null);
    native.readFileBytes(path).then((bytes) => {
      if (bytes.length > MAX_FONT_BYTES) throw new Error("Font preview is limited to 10 MB.");
      const blob = new Blob([new Uint8Array(bytes)]);
      objectUrl = URL.createObjectURL(blob);
      const face = new FontFace(FONT_FAMILY, `url(${objectUrl})`);
      loadedFace = face;
      void face.load().then((loaded) => {
        if (cancelled) return;
        document.fonts.add(loaded);
        setUrl(objectUrl);
      }).catch(() => {
        if (!cancelled) setError("This font is damaged or unsupported by the browser.");
      });
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
      if (loadedFace) document.fonts.delete(loadedFace);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);

  if (error) {
    return <div role="alert" className="p-6 text-sm text-destructive">{error}</div>;
  }
  return (
    <div className="flex h-full items-center justify-center overflow-auto p-6">
      {url === null ? (
        <div className="text-xs text-muted-foreground">{tr("Loading font…")}</div>
      ) : (
        <div className="w-full max-w-2xl space-y-5" style={{ fontFamily: `'${FONT_FAMILY}', serif` }}>
          <div className="text-center text-2xl">{SAMPLE.split("\n")[0]}</div>
          <div className="border-t border-border/60 pt-4 text-center text-lg">{SAMPLE.split("\n")[1]}</div>
          <div className="grid grid-cols-4 gap-2 text-center text-xs text-muted-foreground">
            <div className="rounded border border-border/60 p-2">{tr("ABC")}<br />{tr("abc")}</div>
            <div className="rounded border border-border/60 p-2 font-bold">{tr("Bold ABC")}</div>
            <div className="rounded border border-border/60 p-2 italic">{tr("Italic ABC")}</div>
            <div className="rounded border border-border/60 p-2 font-bold italic">{tr("Bold Italic")}</div>
          </div>
        </div>
      )}
    </div>
  );
}
