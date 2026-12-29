import { native } from "@/modules/ai/lib/native";
import { useEffect, useState } from "react";

import { useT } from "@/modules/theme/locales";
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read-only image preview with browser conversion for HEIC and TIFF files. */
export function ImagePreview({ path, ext }: { path: string; ext: string }) {
  const tr = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setError(null);
    native.readFileBytes(path).then(async (bytes) => {
      const data = new Uint8Array(bytes);
      let blob = new Blob([data]);
      if (ext === "heic" || ext === "heif") {
        const { heicTo } = await import("heic-to");
        blob = await heicTo({ blob, type: "image/png" });
      } else if (ext === "tif" || ext === "tiff") {
        const { decode } = await import("tiff");
        const pages = decode(data);
        if (pages.length === 0) throw new Error("This TIFF contains no readable image pages.");
        const canvas = document.createElement("canvas");
        canvas.width = pages[0].width;
        canvas.height = pages[0].height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("This browser cannot draw TIFF images.");
        const image = context.createImageData(pages[0].width, pages[0].height);
        image.data.set(pages[0].data);
        context.putImageData(image, 0, 0);
        const converted = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((value) => value ? resolve(value) : reject(new Error("TIFF conversion failed.")), "image/png");
        });
        blob = converted;
      }
      if (cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(errorMessage(cause));
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, ext]);

  if (error) {
    return <div role="alert" className="p-6 text-sm text-destructive">{error}</div>;
  }
  if (!url) {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{tr("Loading image…")}</div>;
  }
  return (
    <div className="flex h-full items-center justify-center overflow-auto bg-background p-4">
      <img src={url} alt={path.split(/[\\/]/).pop() ?? ""} className="max-h-full max-w-full rounded object-contain" draggable={false} />
    </div>
  );
}
