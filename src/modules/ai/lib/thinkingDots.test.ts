import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Thinking indicator (2026-12-19, "replace the Game-of-Life spinner").
 *
 * The old spinner ran a 10 Hz JS simulation and rewrote 24 cells' text +
 * className every tick. The user asked for a simple CSS animation (typing
 * dots, like a messenger) that costs the compositor nothing on the main
 * thread.
 *
 * Pinned invariants:
 *  1. globals.css defines .kai-typing-dots with ONE keyframe animation that
 *     only touches opacity/transform (compositor-only), staggered delays,
 *     and a prefers-reduced-motion off-switch.
 *  2. AiChat exports ThinkingDots (three spans) and no GameOfLifeSpinner /
 *     stepGol / seedGolRow / timer code remains anywhere.
 *  3. AiMiniWindow imports ThinkingDots (no stale GameOfLifeSpinner).
 *  4. Group chat's TypingDots uses the same CSS class instead of a
 *     JS-driven motion loop.
 */

const here = new URL(".", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, here), "utf8");

const css = read("../../../styles/globals.css");
const chat = read("../components/AiChat.tsx");
const mini = read("../components/AiMiniWindow.tsx");
const group = read("../components/GroupChatPanelView.tsx");

describe("thinking dots — pure CSS animation", () => {
  it("globals.css has the kai-typing-dots animation with staggered delays", () => {
    expect(css).toContain(".kai-typing-dots span");
    expect(css).toContain("@keyframes kai-typing-dot");
    expect(css).toContain("animation: kai-typing-dot");
    expect(css).toContain(".kai-typing-dots span:nth-child(2)");
    expect(css).toContain(".kai-typing-dots span:nth-child(3)");
    expect(css).toContain("animation-delay");
  });

  it("the keyframe animates only opacity + transform (compositor-only)", () => {
    const start = css.indexOf("@keyframes kai-typing-dot");
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start, css.indexOf("}", start) + 1);
    expect(block).toContain("opacity");
    expect(block).toContain("transform");
    // No paint/layout-heavy properties in the keyframe.
    expect(block).not.toMatch(/box-shadow|width|height|top:|left:|\bcolor\b/);
  });

  it("prefers-reduced-motion swaps to an opacity-only pulse (NOT frozen)", () => {
    // 2026-12-20 report: "the dots are just static, nothing moving". Windows
    // "Animation effects: off" reports prefers-reduced-motion: reduce to
    // WebView2 (MinAnimate=0), so the old `animation: none` froze the dots.
    // The fallback must still animate, using opacity ONLY (no transform).
    const from = css.indexOf(".kai-typing-dots span");
    expect(from).toBeGreaterThan(-1);
    const idx = css.indexOf("@media (prefers-reduced-motion: reduce)", from);
    expect(idx).toBeGreaterThan(-1);
    const tail = css.slice(idx, idx + 500);
    expect(tail).toContain(".kai-typing-dots span");
    expect(tail).toContain("animation: kai-typing-dot-fade");
    expect(tail).not.toContain("animation: none");
    // The fade keyframe has no transform: reduced motion stays movement-free.
    const fadeStart = css.indexOf("@keyframes kai-typing-dot-fade");
    expect(fadeStart).toBeGreaterThan(-1);
    const fadeBlock = css.slice(fadeStart, css.indexOf("}", fadeStart) + 1);
    // Grab both blocks (30% rule follows the first 0%/100% block).
    const fadeFull = css.slice(fadeStart, fadeStart + 260);
    expect(fadeBlock).toContain("opacity");
    expect(fadeFull).toContain("opacity");
    expect(fadeFull).not.toContain("transform");
  });
});

describe("AiChat ThinkingDots replaces the Game-of-Life spinner", () => {
  it("exports ThinkingDots with three spans and no JS timer", () => {
    expect(chat).toContain("export function ThinkingDots()");
    const start = chat.indexOf("export function ThinkingDots()");
    const block = chat.slice(start, start + 700);
    expect(block).toContain("kai-typing-dots");
    const spans = block.match(/<span \/>/g) ?? [];
    expect(spans.length).toBe(3);
    expect(block).not.toContain("setTimeout");
    expect(block).not.toContain("setInterval");
    expect(block).not.toContain("requestAnimationFrame");
    expect(block).not.toContain("useEffect");
  });

  it("the Game-of-Life simulation is gone (no stepGol/seedGolRow/GOL_WIDTH)", () => {
    expect(chat).not.toContain("GameOfLifeSpinner");
    expect(chat).not.toContain("stepGol");
    expect(chat).not.toContain("seedGolRow");
    expect(chat).not.toContain("GOL_WIDTH");
    expect(chat).not.toContain("GLIDER_PATTERN");
  });

  it("the spinner slot renders ThinkingDots", () => {
    const idx = chat.indexOf("{showSpinner &&");
    expect(idx).toBeGreaterThan(-1);
    expect(chat.slice(idx, idx + 200)).toContain("<ThinkingDots />");
  });
});

describe("other surfaces use the same CSS dots", () => {
  it("AiMiniWindow imports + renders ThinkingDots", () => {
    expect(mini).toContain('import { AiChatView, ThinkingDots } from "./AiChat";');
    expect(mini).toContain("<ThinkingDots />");
    expect(mini).not.toContain("GameOfLifeSpinner");
  });

  it("group chat TypingDots is CSS-based (no motion.span loop)", () => {
    expect(group).toContain("kai-typing-dots");
    expect(group).not.toContain("motion.span");
  });
});
