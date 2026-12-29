/**
 * Custom theme editor (T3 parity, 2026-12-28): palette color fields plus
 * a custom-CSS textarea. Export/import ride GeneralSection; this modal
 * creates or edits one CustomUiTheme.
 *
 * Component-file purity (rule pack): the editor is a leaf component defined
 * at module scope; the fields array is computed inside the component from
 * props/state, never as JSX in module scope.
 */
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { CustomUiTheme } from "@/modules/theme/customThemes";
import { makeCustomTheme, sanitizeCustomCss } from "@/modules/theme/customThemes";
import { useEffect, useState } from "react";

import { useT } from "@/modules/theme/locales";
/** Palette slots exposed in the editor. CSS variable → human label. */
const COLOR_FIELDS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "--background", label: "Background" },
  { key: "--foreground", label: "Foreground" },
  { key: "--card", label: "Card" },
  { key: "--primary", label: "Accent (primary)" },
  { key: "--secondary", label: "Secondary" },
  { key: "--muted", label: "Muted" },
  { key: "--border", label: "Border" },
  { key: "--destructive", label: "Error / destructive" },
];

type Props = {
  open: boolean;
  existing: CustomUiTheme[];
  /** When set, edit this theme instead of creating one. */
  edit?: CustomUiTheme;
  onClose: () => void;
  onSave: (theme: CustomUiTheme) => void;
};

export function CustomThemeEditor({ open, existing, edit, onClose, onSave }: Props) {
  const tr = useT();
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<"dark" | "light">("dark");
  const [css, setCss] = useState("");
  const [colors, setColors] = useState<Record<string, string>>({});
  const [cssError, setCssError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLabel(edit?.label ?? "");
    setCss(edit?.css ?? "");
    setCssError(null);
    setMode(edit?.dark ? "dark" : "light");
    setColors((edit?.dark ?? edit?.light) ?? {});
  }, [open, edit]);

  const setField = (key: string, value: string) =>
    setColors((prev) => ({ ...prev, [key]: value }));

  const save = () => {
    const trimmedLabel = label.trim();
    if (!trimmedLabel) return;
    const cleanCss = css.trim() ? sanitizeCustomCss(css) : undefined;
    if (css.trim() && cleanCss === null) {
      setCssError(
        "Custom CSS rejected: @import and external url() are blocked. Use data: URIs or remove them.",
      );
      return;
    }
    const vars: Record<string, string> = {};
    for (const [key, value] of Object.entries(colors)) {
      if (value.trim()) vars[key] = value.trim();
    }
    const theme = edit
      ? { ...edit, label: trimmedLabel, css: cleanCss ?? undefined, [mode]: vars }
      : makeCustomTheme({
          label: trimmedLabel,
          swatch: vars["--primary"],
          existing,
          css: cleanCss ?? undefined,
          ...(mode === "dark" ? { dark: vars } : { light: vars }),
        });
    onSave(theme);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{edit ? "Edit theme" : "Create theme"}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-xs">
            {tr("Name")}{" "}<input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={tr("Nightfall")}
              className="rounded-md border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <div className="flex gap-2 text-xs">
            {(["dark", "light"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setMode(value)}
                className={`rounded-md border px-2.5 py-1 ${mode === value ? "border-foreground/60 font-medium" : "border-border"}`}
              >
                {value}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2">
            {COLOR_FIELDS.map((field) => (
              <label key={field.key} className="flex flex-col gap-1 text-xs">
                {field.label}
                <span className="flex items-center gap-1.5">
                  <input
                    type="color"
                    value={colors[field.key] || "#1a1a1a"}
                    onChange={(event) => setField(field.key, event.target.value)}
                    className="size-7 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0"
                  />
                  <input
                    value={colors[field.key] ?? ""}
                    onChange={(event) => setField(field.key, event.target.value)}
                    placeholder={tr("#1a1b26")}
                    className="w-full rounded-md border bg-background px-1.5 py-1 font-mono text-[11px]"
                  />
                </span>
              </label>
            ))}
          </div>
          <label className="flex flex-col gap-1 text-xs">
            {tr("Custom CSS (optional — @import and external url() are blocked)")}{" "}<textarea
              value={css}
              onChange={(event) => {
                setCss(event.target.value);
                setCssError(null);
              }}
              rows={5}
              placeholder={tr(":root:not(.light) { --radius: 0.4rem; }")}
              className="rounded-md border bg-background p-2 font-mono text-[11px]"
            />
          </label>
          {cssError && <p role="alert" className="text-[11px] text-red-500">{cssError}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" className="h-8" onClick={onClose}>
            {tr("Cancel")}{" "}</Button>
          <Button className="h-8" disabled={!label.trim()} onClick={save}>
            {edit ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
