import { create } from "zustand";
import type { GridLayoutShape } from "@/modules/settings/store";

/**
 * Project chat grid state (2026-11-18).
 *
 * An overview surface: every OPEN project gets one live chat cell
 * (mini-window body, no top bar) with a working input and the shared mic.
 * The grid lives in its own store so the Header toggle (App-level) and the
 * ProjectChatGrid component (AppShell-level, above the per-project
 * workspaces) can share the flag without a new prop-drilling chain.
 *
 * ADAPTIVE LAYOUT (2026-11-26): the grid shape follows the number of OPEN
 * projects instead of a fixed 2x4 with holes. gridLayoutFor maps the count
 * to a tier; GRID_CHAT_MAX (24 = 3 rows x 8 columns) is the absolute cap.
 * Projects beyond the cap get no cell (the rail remains the full list) and
 * the grid shows a "close one to make room" notice — never a crash and
 * never a scroll region.
 *
 * GRID_ROWS/GRID_COLS remain the DEFAULT tier (3-8 projects) so existing
 * pins and the persisted gridOrder row-major semantics stay stable.
 *
 * MANUAL SHAPES (2026-12-01): the user can pin a shape from the header
 * picker (left of the search bar, Workspaces mode). A pinned shape wins
 * over the adaptive tier; projects beyond the shape's capacity render no
 * card (the same cap-notice path). "hero" is the split view — one tall
 * card on the left, a 2x2 square of smaller cards on the right (2x4 grid,
 * up to 5 projects) that extends to 2x3 on the right (2x5 grid, up to 7
 * projects) when 6+ projects are open — with the first card spanning rows
 * 1-2 x cols 1-2 (grid-row: span 2, grid-column: span 2), so drag-reorder
 * and CSS Grid `order` keep working unchanged.
 */
export const GRID_ROWS = 2;
export const GRID_COLS = 4;
/** Absolute cap on Workspaces cells: the 3x8 tier. */
export const GRID_CHAT_MAX = 24;

export type GridLayout = { rows: number; cols: number };

/** Grid tier per open-project count (capacity always >= count up to the cap):
 *   1        -> 1x1 (single full-size card)
 *   2        -> 1x2 (50/50 split)
 *   3..8     -> 2x4 (the long-standing default)
 *   9..24    -> 3x8 (dense overview)
 * Anything past 24 keeps the 3x8 shape; the component caps `cells` and
 * surfaces a "close a project" notice instead of growing or scrolling. */
export function gridLayoutFor(projectCount: number): GridLayout {
  if (projectCount <= 1) return { rows: 1, cols: 1 };
  if (projectCount === 2) return { rows: 1, cols: 2 };
  if (projectCount <= GRID_ROWS * GRID_COLS) return { rows: GRID_ROWS, cols: GRID_COLS };
  return { rows: 3, cols: 8 };
}

/** MANUAL GRID SHAPES (2026-12-01 header picker). Labels/desc live here so
 *  the header picker and any future settings page share one source.
 *  capacity: how many cards the shape holds (beyond that, no card + notice).
 *  hero: the split view - first card tall on the left half, 2x2 right. */
export const GRID_LAYOUT_SHAPES: ReadonlyArray<{
  id: GridLayoutShape;
  label: string;
  desc: string;
  capacity: number;
}> = [
  {
    id: "auto",
    label: "Auto",
    desc: "Follows project count",
    capacity: GRID_CHAT_MAX,
  },
  {
    id: "row",
    label: "1x1 / 1x2",
    desc: "Side by side, up to 2",
    capacity: 2,
  },
  {
    id: "square",
    label: "2x2",
    desc: "Square, up to 4",
    capacity: 4,
  },
  {
    id: "six",
    label: "2x3",
    desc: "Up to 6",
    capacity: 6,
  },
  {
    id: "eight",
    label: "2x4",
    desc: "Up to 8",
    capacity: 8,
  },
  {
    id: "hero",
    label: "Hero + 2x2 / 2x3",
    desc: "One tall left, up to 6 right",
    capacity: 7,
  },
];

/** Resolve the effective layout for a shape + open-project count.
 *  "auto" delegates to the adaptive tier; pinned shapes report their own
 *  rows/cols (hero renders as 2x4 for <= 5 projects and extends to 2x5 for
 *  6+ projects, with the first card spanning 2x2). */
export function resolveGridLayout(
  shape: GridLayoutShape,
  projectCount: number,
): { layout: GridLayout; hero: boolean } {
  switch (shape) {
    case "row":
      return { layout: { rows: 1, cols: 2 }, hero: false };
    case "square":
      return { layout: { rows: 2, cols: 2 }, hero: false };
    case "six":
      return { layout: { rows: 2, cols: 3 }, hero: false };
    case "eight":
      return { layout: { rows: 2, cols: 4 }, hero: false };
    case "hero":
      // 2x4 grid (hero span 2x2 + 2x2 right, up to 5 projects); extends to
      // 2x5 (hero span 2x2 + 2x3 right, up to 7 projects) when 6+ are open.
      return {
        layout: { rows: 2, cols: projectCount > 5 ? 5 : 4 },
        hero: true,
      };
    default:
      return { layout: gridLayoutFor(projectCount), hero: false };
  }
}

export type { GridLayoutShape };

type ProjectChatGridState = {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
};

export const useProjectChatGridStore = create<ProjectChatGridState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  toggle: () => set((s) => ({ open: !s.open })),
}));
