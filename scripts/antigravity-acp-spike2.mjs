/**
 * ACP spike 2: cross-process resume + allow_once + set_config_option + cancel.
 * Usage: node scripts/antigravity-acp-spike2.mjs [--cwd <dir>]
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGY = process.env.AGY ?? join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");
const cwdArgIdx = process.argv.indexOf("--cwd");
const cwd = cwdArgIdx >= 0 ? process.argv[cwdArgIdx + 1] : mkdtempSync(join(tmpdir(), "agy-spike2-"));

function startAcp() {
  const proc = spawn(AGY, ["acp"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  let permAnswer = "allow_once";
  proc.on("error", (e) => { console.error("spawn error", e); process.exit(2); });
  const rl = createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { console.log("[non-json]", line); return; }
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg); }
      return;
    }
    if (msg.method === "session/request_permission") {
      console.log("[PERMISSION]", JSON.stringify(msg.params).slice(0, 900));
      events.push({ kind: "permission", params: msg.params });
      const opts = msg.params?.options ?? [];
      const chosen = opts.find((o) => o.kind === permAnswer) ?? opts.find((o) => o.kind === "reject_once") ?? opts[0];
      console.log("[perm] ->", chosen?.kind);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: chosen?.optionId } } }) + "\n");
      return;
    }
    events.push(msg);
    if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "agent_message_chunk") {
      console.log("[chunk]", JSON.stringify(msg.params.update.content));
    }
  });
  function send(method, params) {
    const id = nextId++;
    console.log("[->]", method, JSON.stringify(params).slice(0, 300));
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, 180_000) });
    });
  }
  function notify(method, params) { proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); console.log("[-> notify]", method); }
  return { proc, send, notify, events, setPermAnswer: (v) => { permAnswer = v; } };
}

const text = (t) => [{ type: "text", text: t }];

console.log("cwd:", cwd);
const a = startAcp();
const init = await a.send("initialize", { protocolVersion: 1, clientInfo: { name: "kai-spike2", version: "0.1.0" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
console.log("[init ok]", init.result?.agentInfo);
const s = await a.send("session/new", { cwd });
const sessionId = s.result.sessionId;
console.log("sessionId:", sessionId);

// config option probe: set model to hydrogen + thought_level low
for (const [key, value] of [["model", "gemini-4-hydrogen"], ["thought_level", "low"]]) {
  try {
    const r = await a.send("session/set_config_option", { sessionId, configId: key, value });
    console.log(`[set_config_option ${key}=${value}]`, JSON.stringify(r).slice(0, 300));
  } catch (e) { console.log(`[set_config_option ${key}] failed:`, e.message); }
}

const t1 = await a.send("session/prompt", { sessionId, prompt: text("Reply with exactly: banana") });
console.log("[turn1 stopReason]", t1.result?.stopReason, "| usage:", JSON.stringify(t1.result?.usage));

// allow_once write
a.setPermAnswer("allow_once");
const t2 = await a.send("session/prompt", { sessionId, prompt: text("Create spike2.txt in the current directory with exactly: cross-process-ok. Then confirm.") });
console.log("[turn2 stopReason]", t2.result?.stopReason, "| file exists:", existsSync(join(cwd, "spike2.txt")), existsSync(join(cwd, "spike2.txt")) ? JSON.stringify(readFileSync(join(cwd, "spike2.txt"), "utf8")) : "");

console.log("=== kill process, fresh process, session/load ===");
a.proc.kill();
await new Promise((r) => setTimeout(r, 1000));

const b = startAcp();
await b.send("initialize", { protocolVersion: 1, clientInfo: { name: "kai-spike2", version: "0.1.0" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
const loaded = await b.send("session/load", { sessionId, cwd });
console.log("[session/load result]", JSON.stringify(loaded.result ?? loaded.error).slice(0, 600));

const t3 = await b.send("session/prompt", { sessionId, prompt: text("What word did I ask you to reply with in my very first message? Answer with just that word.") });
console.log("[resume turn stopReason]", t3.result?.stopReason);

// cancel probe: long task then cancel after 2s
console.log("=== cancel probe ===");
const longP = b.send("session/prompt", { sessionId, prompt: text("Write a 200-line essay about the history of computing. Do not stop early.") });
setTimeout(() => b.notify("session/cancel", { sessionId }), 2000);
const tc = await longP;
console.log("[cancelled turn stopReason]", tc.result?.stopReason ?? JSON.stringify(tc).slice(0, 300));

console.log("=== DONE ===");
b.proc.kill();
if (cwdArgIdx < 0) { try { rmSync(cwd, { recursive: true, force: true }); } catch {} }
