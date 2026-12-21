import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REFLEX_ALLOWED_NARROW_TOOLS } from "@/modules/ai/lib/localReflex";

const src = readFileSync(
  new URL("./ReflexSection.tsx", import.meta.url),
  "utf8",
);

/** Pull the tool names out of the CAPABILITY_GROUPS literals. */
function catalogTools(): string[] {
  const tools: string[] = [];
  const re = /tool:\s*"([a-z_]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) tools.push(m[1]);
  return tools;
}

describe("ReflexSection capability catalogue", () => {
  it("lists every allowlisted narrow tool exactly once", () => {
    const tools = catalogTools();
    expect(new Set(tools).size).toBe(tools.length);
    expect(new Set(tools)).toEqual(new Set(REFLEX_ALLOWED_NARROW_TOOLS));
  });

  it("shows a runnable example prompt for every entry", () => {
    const examples = src.match(/example:\s*"/g) ?? [];
    expect(examples.length).toBe(REFLEX_ALLOWED_NARROW_TOOLS.size);
  });

  it("keeps the privacy / no-guess framing", () => {
    expect(src).toContain("on-device only");
    expect(src).toContain("No guessing");
  });
});
