import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * CHAT TEXT JITTER (2026-12-18 "why im typing or LLm is writing reply in
 * chat the text moves and jumps"): three separate causes, each pinned here.
 *
 * 1. EVERY programmatic scrollToBottom() used the library's SPRING
 *    animation. It is called on send AND on every throttled streamed
 *    message update (~50ms), so the spring restarted mid-flight and the
 *    whole transcript visibly chased the bottom while the model wrote.
 *    -> scrollToBottom({ animation: "instant" }) everywhere KAI scrolls
 *       programmatically. The catch-up arrow keeps the default (user click).
 * 2. The AI mini-window carried an ALWAYS-ON 300ms CSS transition on
 *    bottom/height/top/left. It exists for the expand/collapse toggle, but
 *    it also fired whenever --kai-input-bar-h changed - i.e. every time the
 *    composer grew by one wrapped line while the user typed: the window
 *    slid/resized over 300ms and the transcript reflowed each frame.
 *    -> the transition is armed only for the toggle window.
 * 3. The composer textarea was auto-resized in a passive useEffect: the
 *    wrapped line painted at the OLD height, then the box grew and
 *    everything below shifted (a jump on every wrap). The Workspaces card
 *    input already used useLayoutEffect.
 *    -> AiInputBar uses useLayoutEffect (pre-paint).
 */

const here = new URL(".", import.meta.url);
const chatSrc = readFileSync(
  new URL("../components/AiChat.tsx", here),
  "utf8",
);
const groupSrc = readFileSync(
  new URL("../components/GroupChatPanelView.tsx", here),
  "utf8",
);
const miniSrc = readFileSync(
  new URL("../components/AiMiniWindow.tsx", here),
  "utf8",
);
const inputBarSrc = readFileSync(
  new URL("../components/AiInputBar.tsx", here),
  "utf8",
);

describe("programmatic scroll is instant (no spring re-triggered per token)", () => {
  it("the send-jump and the streaming lock both pass animation: instant", () => {
    // Both effects in AiChatView.
    const matches = chatSrc.match(/scrollToBottom\(\{ animation: "instant" \}\)/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
    // No bare scrollToBottom() call remains in the chat surfaces.
    expect(chatSrc).not.toMatch(/scrollCtx\.current\?\.scrollToBottom\(\)/);
    expect(groupSrc).not.toMatch(/scrollCtx\.current\?\.scrollToBottom\(\)/);
    expect(groupSrc).toContain('scrollToBottom({ animation: "instant" })');
  });

  it("the streaming re-assert still gates on isNearBottom (manual scroll-up stays respected)", () => {
    expect(chatSrc).toContain("scrollCtx.current?.state.isNearBottom");
  });
});

describe("mini-window geometry transition only fires for the expand toggle", () => {
  it("the transition class is gated on geomAnim, not unconditional", () => {
    expect(miniSrc).toContain("const [geomAnim, setGeomAnim] = useState(false);");
    expect(miniSrc).toContain("geomAnim &&\n");
    // The conditional line must carry the transition utility; there is no
    // unconditional copy of the same transition string left in the file.
    const transitionLines = miniSrc
      .split("\n")
      .filter((l) => l.includes('"transition-[bottom,height,width,right,top,opacity] duration-300'));
    expect(transitionLines.length).toBe(1);
    expect(miniSrc).toContain("GEOMETRY TRANSITION GATE");
    // Toggle window is shorter than the 300ms transition so it disarms.
    expect(miniSrc).toMatch(/setTimeout\(\(\) => setGeomAnim\(false\), 3\d\d\)/);
  });
});

describe("composer textarea resize happens before paint", () => {
  it("AiInputBar resizes in useLayoutEffect (not a late passive effect)", () => {
    // Exactly one autoresize call in an effect, and the nearest preceding
    // hook registration for it is useLayoutEffect (the Workspaces card input's
    // geometry - ProjectChatGrid resizeCardTextarea).
    const calls = inputBarSrc.match(/autoresize\(c\.textareaRef\.current\)/g) ?? [];
    expect(calls.length).toBe(1);
    const idx = inputBarSrc.indexOf("autoresize(c.textareaRef.current)");
    const before = inputBarSrc.slice(0, idx);
    const lastHook = before.lastIndexOf("useEffect(() => {");
    const lastLayout = before.lastIndexOf("useLayoutEffect(() => {");
    expect(lastLayout).toBeGreaterThan(lastHook);
  });
});
