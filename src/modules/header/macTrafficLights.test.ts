/**
 * macOS traffic-light geometry pins (2026-12-17).
 *
 * The native lights are positioned by the OS over our overlay title bar, so
 * the header padding is a hand-tuned constant per mode. Geometry:
 *   - config trafficLightPosition x=62 -> lights span 62..~123 CSS px
 *   - normal mode: header starts at the 48px rail edge -> pl-22 (88) puts
 *     content at 136 (13px after the lights)
 *   - Workspaces mode: rail collapses to w-0 -> pl-34 (136) keeps the same
 *     content start (otherwise the lights sit ON the icons)
 *   - settings window: lights placed x=62, y=24 for its 44px header ->
 *     pl-34 (no rail there)
 *   - vertical: tao's inset makes the light centre y-2 (macOS 26/27), so
 *     y=22 centres them in the 40px main header (centre 20)
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("macOS traffic light placement (source pins)", () => {
  const here = new URL(".", import.meta.url);
  const header = readFileSync(new URL("./Header.tsx", here), "utf8");
  const settings = readFileSync(new URL("../../settings/SettingsApp.tsx", here), "utf8");
  const conf = readFileSync(new URL("../../../src-tauri/tauri.conf.json", here), "utf8");
  const lib = readFileSync(new URL("../../../src-tauri/src/lib.rs", here), "utf8");


  it("main window config puts the lights in the header zone, vertically centred", () => {
    expect(conf).toContain('"trafficLightPosition": { "x": 62, "y": 22 }');
  });

  it("header padding follows the mode: pl-22 with the rail, pl-34 without", () => {
    expect(header).toContain('chatGridOpen ? "pr-2 pl-34" : "pr-2 pl-22"');
    // The old fixed pl-38 gap (39px of dead air after the lights) is gone.
    expect(header).not.toContain("pl-38");
  });

  it("settings window gets the same light x/y and padding (it is built in Rust, not from config)", () => {
    expect(lib).toContain("traffic_light_position(tauri::LogicalPosition::new(62.0, 24.0))");
    expect(settings).toContain('IS_MAC ? "pr-3 pl-34" : "pr-0 pl-3"');
    expect(settings).not.toContain("pl-38");
  });
});
