import { describe, expect, it } from "vitest";
import {
  compactTestOutput,
  compactToolResultStreams,
} from "./testCompact";

function goVerbose(passing: number, failing = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < passing; i++)
    lines.push(`=== RUN   TestPass${i}`, `--- PASS: TestPass${i} (0.00s)`);
  for (let i = 0; i < failing; i++)
    lines.push(
      `=== RUN   TestFail${i}`,
      `    fail_test.go:12: assertion failed`,
      `--- FAIL: TestFail${i} (0.01s)`,
    );
  lines.push("FAIL", "ok  example.com/pkg 2.5s");
  return lines.join("\n");
}

function cargoVerbose(passing: number, failing = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < passing; i++) lines.push(`test tests::pass_${i} ... ok`);
  for (let i = 0; i < failing; i++)
    lines.push(
      `test tests::fail_${i} ... FAILED`,
      `---- tests::fail_${i} stdout ----`,
      `assertion failed`,
    );
  if (failing > 0) lines.push("failures:", "    tests::fail_0");
  lines.push(
    `test result: FAILED. ${passing} passed; ${failing} failed; 0 ignored; 0 measured; finished in 2.10s`,
  );
  return lines.join("\n");
}

function vitestVerbose(passing: number, failing = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < passing; i++) {
    lines.push(
      `\u2713 src/mod${i}.test.ts > suite ${i} > case ${i} works (${(i % 20) + 1}ms)`,
    );
  }
  for (let i = 0; i < failing; i++)
    lines.push(
      `\u00d7 src/fail${i}.test.ts > suite > breaks (2 ms)`,
      `  expected 1 to be 2`,
    );
  lines.push(
    `Test Files  ${failing} failed | ${passing} passed (${passing + failing})`,
    `     Tests  ${failing} failed | ${passing} passed (${passing + failing})`,
  );
  return lines.join("\n");
}

describe("compactTestOutput", () => {
  it("folds a go test verbose run, keeping failures verbatim", () => {
    const raw = goVerbose(60, 2);
    const out = compactTestOutput(raw);
    expect(out).not.toBeNull();
    expect(out!.label).toBe("go test");
    expect(out!.text).toContain("--- FAIL: TestFail0 (0.01s)");
    expect(out!.text).toContain("fail_test.go:12: assertion failed");
    expect(out!.text).toContain("ok  example.com/pkg 2.5s");
    expect(out!.text).not.toContain("--- PASS: TestPass1 (");
    expect(out!.text).toContain("passing test lines folded");
    expect(out!.text.length).toBeLessThan(raw.length / 2);
  });

  it("folds a cargo test run, keeping failures section verbatim", () => {
    const raw = cargoVerbose(80, 1);
    const out = compactTestOutput(raw);
    expect(out).not.toBeNull();
    expect(out!.label).toBe("cargo test");
    expect(out!.text).toContain("test tests::fail_0 ... FAILED");
    expect(out!.text).toContain("failures:");
    expect(out!.text).toContain("test result: FAILED.");
    expect(out!.text).not.toContain("test tests::pass_1 ... ok");
    expect(out!.text).toContain("passing test lines folded");
  });

  it("folds a vitest run", () => {
    const raw = vitestVerbose(80, 1);
    const out = compactTestOutput(raw);
    expect(out).not.toBeNull();
    expect(out!.label).toBe("vitest/jest");
    expect(out!.text).toContain("Tests  1 failed | 80 passed (81)");
    expect(out!.text).toContain("expected 1 to be 2");
    expect(out!.text).toContain("passing test lines folded");
  });

  it("an all-passing run still folds and keeps the summary", () => {
    const raw = goVerbose(200, 0);
    const out = compactTestOutput(raw);
    expect(out).not.toBeNull();
    expect(out!.text).toContain("ok  example.com/pkg 2.5s");
    expect(out!.text).toContain("passing test lines folded");
  });

  it("returns null when too small to matter", () => {
    expect(compactTestOutput(goVerbose(3, 1))).toBeNull();
  });

  it("returns null when output is not a test format", () => {
    const raw = ["Total 2,447,108 tokens", "cost $1.66"]
      .concat(Array.from({ length: 200 }, (_, i) => `line ${i} of stuff`))
      .join("\n");
    expect(compactTestOutput(raw)).toBeNull();
  });

  it("returns null when compaction would not save 30%", () => {
    // 2k chars of pass lines mixed 1:1 with non-test lines.
    const lines = Array.from(
      { length: 60 },
      (_, i) => `=== RUN   Test${i}\nsome diagnostic output line ${i}`,
    ).join("\n");
    const raw = lines.padEnd(8_000, "x");
    expect(compactTestOutput(raw)).toBeNull();
  });

  it("short fold runs (under 4 lines) stay verbatim", () => {
    const lines = [
      "=== RUN   TestA",
      "--- PASS: TestA (0.00s)",
      "=== RUN   TestB",
      "--- PASS: TestB (0.00s)",
      "diagnostic context line",
      "FAIL",
    ];
    const raw = lines.join("\n").padEnd(6_000, "\npadding line that is not a test");
    // The padded non-test lines keep everything verbatim; no fold marker.
    const out = compactTestOutput(raw);
    if (out) {
      expect(out.text).toContain("--- PASS: TestA (0.00s)");
      expect(out.text).toContain("--- PASS: TestB (0.00s)");
    }
  });
});

describe("compactToolResultStreams", () => {
  it("compacts a bash_run stdout in place and reports deltas", () => {
    const raw = { stdout: goVerbose(50, 1), stderr: "", exit_code: 1 };
    const delta = compactToolResultStreams("bash_run", raw);
    expect(delta.compacted).toBe(true);
    expect(delta.counterfactualChars).toBeGreaterThan(
      delta.actualChars + 2_000,
    );
    expect(raw.stdout).toContain("passing test lines folded");
  });

  it("leaves non-stream tools untouched", () => {
    const raw = { output: goVerbose(50, 1) };
    const delta = compactToolResultStreams("read_file", raw);
    expect(delta.compacted).toBe(false);
  });

  it("leaves results without stdout untouched", () => {
    const raw = { output: goVerbose(50, 1) };
    expect(
      compactToolResultStreams("get_terminal_output", raw).compacted,
    ).toBe(false);
  });
});