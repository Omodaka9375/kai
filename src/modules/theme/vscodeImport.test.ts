import { describe, expect, it } from "vitest";
import { importVscodeTheme, importVscodeThemeText } from "./vscodeImport";

const NIGHT_OWLISH = {
  name: "Night Owlish",
  type: "dark" as const,
  colors: {
    "editor.background": "#011627",
    "editor.foreground": "#d6deeb",
    "editorLineNumber.foreground": "#5f7a61",
    "focusBorder": "#5f7a61",
    "button.background": "#7e57c2",
    "button.foreground": "#ffffff",
    "sideBar.background": "#01111d",
    "sideBar.foreground": "#d6deeb",
    "editorError.foreground": "#ef5350",
    "editor.unmappedWeirdKey": "#123456",
  },
};

describe("importVscodeTheme", () => {
  it("maps workbench colors onto KAI css vars", () => {
    const { theme, unmapped } = importVscodeTheme(NIGHT_OWLISH);
    expect(theme.label).toBe("Night Owlish");
    expect(theme.dark?.["--background"]).toBe("#011627");
    expect(theme.dark?.["--foreground"]).toBe("#d6deeb");
    expect(theme.dark?.["--primary"]).toBe("#7e57c2");
    expect(theme.dark?.["--sidebar"]).toBe("#01111d");
    expect(theme.dark?.["--destructive"]).toBe("#ef5350");
    expect(unmapped).toContain("editor.unmappedWeirdKey");
  });

  it("declares only the theme's mode (single-mode palette semantics)", () => {
    const dark = importVscodeTheme(NIGHT_OWLISH).theme;
    expect(dark.dark).toBeDefined();
    expect(dark.light).toBeUndefined();

    const light = importVscodeTheme({ ...NIGHT_OWLISH, type: "light" }).theme;
    expect(light.light).toBeDefined();
    expect(light.dark).toBeUndefined();
  });

  it("fills both modes when type is missing (auto themes)", () => {
    const { theme } = importVscodeTheme({ name: "Auto", colors: NIGHT_OWLISH.colors });
    expect(theme.dark).toBeDefined();
    expect(theme.light).toBeDefined();
  });

  it("accepts the workbenchColors variant", () => {
    const { theme } = importVscodeTheme({
      name: "Variant",
      workbenchColors: { "editor.background": "#101010" },
    });
    expect(theme.dark?.["--background"]).toBe("#101010");
  });

  it("text import rejects non-theme JSON", () => {
    expect(() => importVscodeThemeText('{"name":"nope"}')).toThrow("Not a VS Code theme");
    expect(() => importVscodeThemeText("not json")).toThrow();
  });

  it("dedupes labels against existing custom themes", () => {
    const first = importVscodeTheme(NIGHT_OWLISH);
    const second = importVscodeTheme(NIGHT_OWLISH, [first.theme]);
    expect(second.theme.id).not.toBe(first.theme.id);
  });
});
