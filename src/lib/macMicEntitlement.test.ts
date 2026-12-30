/**
 * macOS microphone permission pins (2026-12-30).
 *
 * Voice input uses getUserMedia in the WKWebView. Tauri signs macOS builds
 * with the hardened runtime by default, and hardened runtime DENIES audio
 * capture unless the app carries `com.apple.security.device.audio-input` —
 * macOS then rejects the request without ever showing the TCC prompt (the
 * "mic permissions" complaints). The entitlement file must stay wired into
 * tauri.conf.json, and Info.plist must keep the usage string, or the prompt
 * cannot appear at all.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("macOS microphone entitlement (source pins)", () => {
  const here = new URL(".", import.meta.url);
  const conf = readFileSync(new URL("../../src-tauri/tauri.conf.json", here), "utf8");
  const plist = readFileSync(new URL("../../src-tauri/Info.plist", here), "utf8");
  const entitlements = readFileSync(new URL("../../src-tauri/Entitlements.plist", here), "utf8");

  it("bundle.macOS points at the entitlements file", () => {
    expect(conf).toContain('"entitlements": "Entitlements.plist"');
  });

  it("entitlements grant audio input (hardened runtime denies it otherwise)", () => {
    expect(entitlements).toContain("com.apple.security.device.audio-input");
  });

  it("Info.plist carries the microphone usage description", () => {
    expect(plist).toContain("NSMicrophoneUsageDescription");
  });
});
