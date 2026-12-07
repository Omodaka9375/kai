import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PATTERNS, redactSourceText } from "./redact";

/**
 * PROBE GATE — every redaction pattern must stay probe-gated AND actually
 * fire behind its probe.
 *
 * Real past mistake (hit twice: 2026-08-18 and 2026-08-31): per-token
 * rendering ran global regexes over the WHOLE accumulated stream — an O(n²)
 * streaming freeze that locked the app until thinking finished. The contract
 * since encoded in redact.ts: every pattern carries cheap literal `probe`
 * strings gating an `indexOf` before its regex ever runs. A pattern added
 * WITHOUT a probe silently reintroduces the freeze; a probe that its own
 * regex would never see silently disables the pattern (leak instead of
 * redaction). This gate makes both impossible.
 */

const REDACT_TS = fileURLToPath(new URL("./redact.ts", import.meta.url));

/** Minimal live-fire sample per pattern kind: contains the probe literal AND
 *  a secret the regex should match. If the probe is dead or the sample
 *  drifts, redaction fails and this test names the pattern. */
const SAMPLES: Record<string, string> = {
  "private-key-block":
    "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----",
  "anthropic-key": "key sk-ant-api03-abcdefghijklmnopqrstu",
  "openai-key": "sk-proj-abcdefghijklmnopqrstuvwx",
  "aws-access-key": "AKIAIOSFODNN7EXAMPLE",
  "github-token": `ghp_${"a".repeat(36)}`,
  "github-pat": `github_pat_${"a".repeat(40)}`,
  "google-api-key": `AIza${"A".repeat(35)}`,
  "slack-token": "xoxb-1234567890abcdefghij",
  "stripe-key": `sk_live_${"a".repeat(24)}`,
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  bearer: "Authorization: Bearer abcdefghijklmnopqrst",
};

describe("redaction probe gate — patterns stay cheap and alive", () => {
  it("every pattern carries a non-empty probe", () => {
    const unprobed = PATTERNS.filter((p) => !p.probe || p.probe.length === 0);
    expect(
      unprobed.map((p) => p.kind),
      "pattern(s) without a probe: a global regex over every tool output per " +
        "token is the exact streaming-freeze mistake (hit twice). Add literal " +
        "probe strings that gate the regex.",
    ).toEqual([]);
  });

  it("the hot path actually gates on probes before running regexes", () => {
    const source = readFileSync(REDACT_TS, "utf8");
    expect(
      source.includes("if (!hasAny(out, p.probe)) continue;"),
      "applyPatternTier no longer gates on hasAny(out, p.probe) — restore the " +
        "indexOf gate in front of every regex",
    ).toBe(true);
  });

  it("every pattern fires on a probe-carrying sample (dead-probe detection)", () => {
    const kinds = PATTERNS.map((p) => p.kind);
    const unknown = kinds.filter((k) => !(k in SAMPLES));
    expect(
      unknown,
      "new pattern kind(s) without a live-fire sample — add one to SAMPLES " +
        "here so the probe contract stays checkable",
    ).toEqual([]);

    for (const p of PATTERNS) {
      const sample = SAMPLES[p.kind]!;
      // The sample must contain a probe literal, otherwise this pattern's own
      // gate would skip it — meaning the probe can never fire in production
      // text shaped like the sample either.
      const probePresent = p.probe.some((probe) => sample.includes(probe));
      expect(
        probePresent,
        `pattern "${p.kind}" has no sample containing any of its probes ` +
          `[${p.probe.join(", ")}] — the probe is dead and the pattern can ` +
          "never fire; fix the probe or the pattern",
      ).toBe(true);
      const redacted = redactSourceText(sample);
      expect(
        redacted.includes(`<REDACTED:${p.kind}>`),
        `pattern "${p.kind}" did not redact its own sample — regex or tier ` +
          "drifted; the probe passed but the regex never matched",
      ).toBe(true);
    }
  });
});
