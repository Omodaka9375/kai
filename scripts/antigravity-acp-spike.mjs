/**
 * ACP spike for `agy acp` (Antigravity CLI) - verify against real binary:
 *   1. initialize handshake shape
 *   2. session/new response shape
 *   3. session/prompt turn: agent_message_chunk + tool_call events
 *   4. session/request_permission fires for a WRITE + answer allow_once / reject_once
 *   5. resume (second session with same id / session/load) context retained
 *   6. session/cancel interrupt
 *
 * Usage: node scripts/antigravity-acp-spike.mjs [--allow] [--cwd <dir>]
 *   --allow: answer permissions allow_once (default: reject_once, safe).
 * Run from a scratch dir (writes only inside it).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGY = process.env.AGY ?? join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");
const allow = process.argv.includes("--allow");
const cwdArgIdx = process.argv.indexOf("--cwd");
const cwd = cwdArgIdx >= 0 ? process.argv[cwdArgIdx + 1] : mkdtempSync(join(tmpdir(), "agy-spike-"));

let nextId = 1;
const pending = new Map();
let rl;
const events = [];

function send(method, params) {
  const id = nextId++;
  const msg = { jsonrpc: "2.0", id, method, params };
  console.log("[->]", JSON.stringify(msg));
  proc.stdin.write(JSON.stringify(msg) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for response to ${method} (${id})`)); }, 120_000) });
  });
}

function notify(method, params) {
  const msg = { jsonrpc: "2.0", method, params };
  console.log("[->]", JSON.stringify(msg));
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  const msg = { jsonrpc: "2.0", id, result };
  console.log("[<-reply]", JSON.stringify(msg));
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

const proc = spawn(AGY, ["acp"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
proc.on("error", (e) => { console.error("spawn error", e); process.exit(2); });

const { createInterface } = await import("node:readline");
rl = createInterface({ input: proc.stdout });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { console.log("[stdout non-json]", line); return; }
  if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg); }
    return;
  }
  if (msg.method === "session/request_permission") {
    console.log("[PERMISSION REQUEST]", JSON.stringify(msg.params));
    events.push({ kind: "permission", params: msg.params });
    // ACP permission options: kinds allow_once / allow_always / reject_once / reject_always
    const opts = msg.params?.options ?? [];
    const want = allow ? "allow_once" : "reject_once";
    const chosen = opts.find((o) => o.kind === want) ?? opts.find((o) => o.kind === "reject_once") ?? opts[0];
    console.log("[perm] answering", chosen?.kind, "allow=", allow);
    events.push({ kind: "permission-answer", kindChosen: chosen?.kind });
    if (chosen) reply(msg.id, { outcome: { outcome: "selected", optionId: chosen.optionId } });
    else reply(msg.id, { outcome: { outcome: "cancelled" } });
    return;
  }
  events.push(msg);
  console.log("[ev]", JSON.stringify(msg).slice(0, 1200));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  console.log("cwd:", cwd);
  const init = await send("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "kai-spike", version: "0.1.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  console.log("[initialize]", JSON.stringify(init).slice(0, 2000));

  const session = await send("session/new", { cwd });
  console.log("[session/new]", JSON.stringify(session).slice(0, 2000));
  const sessionId = session.result?.sessionId;
  if (!sessionId) throw new Error("no sessionId from session/new");

  // Turn 1: pure text, no tools.
  console.log("\n=== turn 1: text only ===");
  const t1 = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "Reply with exactly the word: apple. Nothing else." }] });
  console.log("[turn1 done]", JSON.stringify(t1).slice(0, 800));

  // Turn 2: WRITE a file - this must trigger session/request_permission.
  console.log("\n=== turn 2: write a file (expect permission) ===");
  const t2 = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "Create a file named spike.txt in the current directory containing exactly: hello-spike. Then confirm." }] });
  console.log("[turn2 done]", JSON.stringify(t2).slice(0, 800));

  // Turn 3: run a command - second permission shape.
  console.log("\n=== turn 3: run a command (expect permission) ===");
  const t3 = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "Run the shell command: echo spike-cmd. Report its output." }] });
  console.log("[turn3 done]", JSON.stringify(t3).slice(0, 800));

  // Turn 4: context retained?
  console.log("\n=== turn 4: recall turn 1 ===");
  const t4 = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "What word did I ask you to reply with in my first message? Answer with just that word." }] });
  console.log("[turn4 done]", JSON.stringify(t4).slice(0, 800));

  // Session/load probe (resume across processes).
  console.log("\n=== session/load probe ===");
  try {
    const loaded = await send("session/load", { sessionId, cwd });
    console.log("[session/load]", JSON.stringify(loaded).slice(0, 800));
  } catch (e) { console.log("[session/load] failed:", e.message); }

  const summary = {
    sessionId,
    permissionRequests: events.filter((e) => e.kind === "permission").map((e) => ({
      toolCallId: e.params?.toolCall?.toolCallId ?? e.params?.toolCallId,
      kind: e.params?.toolCall?.kind,
      title: e.params?.toolCall?.title,
      options: (e.params?.options ?? []).map((o) => `${o.optionId}:${o.kind}`),
    })),
    permissionAnswers: events.filter((e) => e.kind === "permission-answer"),
    eventTypes: events.filter((e) => e.method).map((e) => e.method),
  };
  console.log("\n=== SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
} catch (err) {
  console.error("SPIKE FAILED:", err);
  process.exitCode = 1;
} finally {
  proc.kill();
  if (cwdArgIdx < 0) { try { rmSync(cwd, { recursive: true, force: true }); } catch {} }
}
