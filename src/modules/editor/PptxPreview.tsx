import { native } from "@/modules/ai/lib/native";
import { useEffect, useState } from "react";
import { PptxEditor } from "@betteroffice/pptx-react";

import { useT } from "@/modules/theme/locales";
/** Read-only PowerPoint preview using the complete BetterOffice React viewer. */
export function PptxPreview({ path }: { path: string }) {
  const tr = useT();
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setBytes(null);
    setError(null);
    native.readFileBytes(path).then((data) => {
      if (!cancelled) setBytes(new Uint8Array(data));
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [path]);

  if (error) {
    return <div role="alert" className="p-6 text-sm text-destructive">{error}</div>;
  }
  if (!bytes) {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{tr("Opening slides…")}</div>;
  }
  return (
    <div className="h-full min-h-0">
      <PptxEditor file={bytes} readOnly experimentalWorkerOpen />
    </div>
  );
}
