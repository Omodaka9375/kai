import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GRID_COLS,
  GRID_ROWS,
  GRID_CHAT_MAX,
  GRID_LAYOUT_SHAPES,
  gridLayoutFor,
  resolveGridLayout,
  useProjectChatGridStore,
} from "./projectChatGrid";

describe("project chat grid store", () => {
  beforeEach(() => {
    useProjectChatGridStore.getState().setOpen(false);
  });

  it("defaults to closed", () => {
    expect(useProjectChatGridStore.getState().open).toBe(false);
  });

  it("setOpen and toggle flip the flag", () => {
    useProjectChatGridStore.getState().setOpen(true);
    expect(useProjectChatGridStore.getState().open).toBe(true);
    useProjectChatGridStore.getState().toggle();
    expect(useProjectChatGridStore.getState().open).toBe(false);
    useProjectChatGridStore.getState().toggle();
    expect(useProjectChatGridStore.getState().open).toBe(true);
  });

  it("subscribers are notified on toggle", () => {
    const listener = vi.fn();
    const unsub = useProjectChatGridStore.subscribe(listener);
    useProjectChatGridStore.getState().toggle();
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();
    useProjectChatGridStore.getState().setOpen(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("default tier stays 2 rows x 4 columns and the absolute cap is 24", () => {
    expect(GRID_ROWS).toBe(2);
    expect(GRID_COLS).toBe(4);
    expect(GRID_CHAT_MAX).toBe(24);
  });

  it("gridLayoutFor maps every count to a tier whose capacity covers it (up to the cap)", () => {
    expect(gridLayoutFor(1)).toEqual({ rows: 1, cols: 1 });
    expect(gridLayoutFor(2)).toEqual({ rows: 1, cols: 2 });
    for (let n = 3; n <= 8; n++) {
      expect(gridLayoutFor(n)).toEqual({ rows: 2, cols: 4 });
    }
    for (let n = 9; n <= 24; n++) {
      expect(gridLayoutFor(n)).toEqual({ rows: 3, cols: 8 });
    }
    // Past the cap the layout stays 3x8 — the component caps cells and
    // shows the overflow notice instead of growing or scrolling.
    expect(gridLayoutFor(30)).toEqual({ rows: 3, cols: 8 });
    // Zero/negative counts never produce a degenerate grid.
    expect(gridLayoutFor(0)).toEqual({ rows: 1, cols: 1 });
    expect(gridLayoutFor(-3)).toEqual({ rows: 1, cols: 1 });
  });

  // ── Manual grid shapes (2026-12-01 header picker) ─────────────────────────

  it("resolveGridLayout: auto delegates to the adaptive tier", () => {
    expect(resolveGridLayout("auto", 1)).toEqual({
      layout: { rows: 1, cols: 1 },
      hero: false,
    });
    expect(resolveGridLayout("auto", 5)).toEqual({
      layout: { rows: 2, cols: 4 },
      hero: false,
    });
    expect(resolveGridLayout("auto", 12)).toEqual({
      layout: { rows: 3, cols: 8 },
      hero: false,
    });
  });

  it("resolveGridLayout: pinned shapes are fixed regardless of project count", () => {
    expect(resolveGridLayout("row", 5)).toEqual({
      layout: { rows: 1, cols: 2 },
      hero: false,
    });
    expect(resolveGridLayout("square", 8)).toEqual({
      layout: { rows: 2, cols: 2 },
      hero: false,
    });
    expect(resolveGridLayout("six", 2)).toEqual({
      layout: { rows: 2, cols: 3 },
      hero: false,
    });
    expect(resolveGridLayout("eight", 3)).toEqual({
      layout: { rows: 2, cols: 4 },
      hero: false,
    });
  });

  it("resolveGridLayout: hero uses 2x4 up to 5 projects and extends to 2x5 for 6+ projects", () => {
    // Up to 5 projects: 2x4 grid with card 0 spanning 2x2 (1 hero + 2x2 right).
    for (let n = 1; n <= 5; n++) {
      expect(resolveGridLayout("hero", n)).toEqual({
        layout: { rows: 2, cols: 4 },
        hero: true,
      });
    }
    // 6-7+ projects (5-6 side projects next to the hero): extends to 2x5
    // (1 hero spanning 2x2 + 2x3 right, capacity 7).
    expect(resolveGridLayout("hero", 6)).toEqual({
      layout: { rows: 2, cols: 5 },
      hero: true,
    });
    expect(resolveGridLayout("hero", 7)).toEqual({
      layout: { rows: 2, cols: 5 },
      hero: true,
    });
    expect(resolveGridLayout("hero", 9)).toEqual({
      layout: { rows: 2, cols: 5 },
      hero: true,
    });
  });

  it("the shape catalog covers every shape id with a capacity", () => {
    const ids = GRID_LAYOUT_SHAPES.map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining(["auto", "row", "square", "six", "eight", "hero"]),
    );
    for (const s of GRID_LAYOUT_SHAPES) {
      expect(s.capacity).toBeGreaterThan(0);
      expect(s.capacity).toBeLessThanOrEqual(GRID_CHAT_MAX);
      expect(s.label.length).toBeGreaterThan(0);
      expect(s.desc.length).toBeGreaterThan(0);
    }
    // Every id resolves — the catalog and resolver cannot drift.
    for (const s of GRID_LAYOUT_SHAPES) {
      const r = resolveGridLayout(s.id, 3);
      expect(r.layout.rows).toBeGreaterThan(0);
      expect(r.layout.cols).toBeGreaterThan(0);
      expect(typeof r.hero).toBe("boolean");
    }
  });

  it("hero capacity is 7: one tall card + up to six (2x3) on the right", () => {
    const hero = GRID_LAYOUT_SHAPES.find((s) => s.id === "hero");
    expect(hero?.capacity).toBe(7);
  });
});
