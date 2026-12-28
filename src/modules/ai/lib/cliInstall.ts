import type { ProviderId } from "@/modules/ai/config";
import { PROVIDERS } from "@/modules/ai/config";
import { native } from "./native";

/**
 * Subscription-CLI install probe (shared by the model picker + the Settings
 * status card). Runs `<program> --version` once per CLI provider and caches
 * the result for the session; a CLI model is only "selectable" when its
 * binary answers, otherwise the picker must hide/gate it (picking a model
 * whose CLI is absent would spawn-and-fail mid-turn).
 *
 * Mirrors the probe CliProviderStatusCard does, but memoized so the picker
 * does not re-spawn the CLIs on every open. Callers that need a fresh answer
 * (the status card's re-check button) can bypass via probeCliInstalled().
 */

export type CliInstallState = "unknown" | "installed" | "missing";

const cache = new Map<ProviderId, boolean>();
/** Single-flight for a probe round: every caller that arrives while one is in
 *  flight awaits the SAME promise. Without this, N mounted model pickers (one
 *  per open project, plus remounts) each spawned 8 `<cli> --version` shells at
 *  boot - 96 PowerShell spawns in 27s on a 6-project launch (measured
 *  2026-12-28), saturating the async IPC runtime and stalling session
 *  hydration behind it. */
let probeRound: Promise<Map<ProviderId, boolean>> | null = null;

/** True when this provider id is a subscription-CLI provider. */
export function isCliProviderId(id: ProviderId): boolean {
  return PROVIDERS.some((p) => p.id === id && p.cli != null);
}

export function cliInstallState(id: ProviderId): CliInstallState {
  if (!isCliProviderId(id)) return "unknown";
  const cached = cache.get(id);
  return cached === undefined ? "unknown" : cached ? "installed" : "missing";
}

/** Probe one CLI provider. Returns true iff `<program> --version` exits 0
 *  with output. Failures (not on PATH, non-zero exit, timeout) count as
 *  missing. */
export async function probeCliInstalled(id: ProviderId): Promise<boolean> {
  const provider = PROVIDERS.find((p) => p.id === id);
  if (!provider?.cli) return false;
  try {
    const out = await native.runCommand(`${provider.cli.program} --version`, null, 10);
    const ok = out.exit_code === 0 && !!out.stdout.trim();
    cache.set(id, ok);
    return ok;
  } catch {
    cache.set(id, false);
    return false;
  }
}

/** Probe every installed-known CLI provider that is not cached yet.
 *  Returns a fresh snapshot of id -> installed. */
export async function ensureCliInstallProbed(): Promise<Map<ProviderId, boolean>> {
  if (probeRound) return probeRound;
  const ids = PROVIDERS.filter((p) => p.cli != null).map((p) => p.id);
  const round = Promise.all(
    ids.filter((id) => !cache.has(id)).map((id) => probeCliInstalled(id)),
  )
    .then(() => new Map(ids.map((id) => [id, cache.get(id) ?? false])))
    .finally(() => {
      if (probeRound === round) probeRound = null;
    });
  probeRound = round;
  return round;
}

export function resetCliInstallCache(): void {
  cache.clear();
  probeRound = null;
}
