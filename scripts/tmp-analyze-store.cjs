// TEMP diagnostic part 3: structure of the giant generate_video tool part.
const fs = require("fs");
const path = require("path");
const dir = path.join(process.env.APPDATA, "app.kai.terminal");
const file = path.join(dir, "kai-sessions-3txqrkj3bmodn.json");
const data = JSON.parse(fs.readFileSync(file, "utf8"));
const part = data["messages:s-mwe8x5d9-wqcexv"][0].parts.find((p) => p.type === "tool-generate_video");
console.log("input keys:", Object.keys(part.input ?? {}));
console.log("input.prompt len:", (part.input?.prompt ?? "").length);
const out = part.output;
console.log("output type:", typeof out, Array.isArray(out) ? "array" : "");
if (typeof out === "object" && out) {
  for (const [k, v] of Object.entries(out)) {
    const s = typeof v === "string" ? v.length : JSON.stringify(v ?? "").length;
    console.log("  output." + k, typeof v, (s / 1048576).toFixed(2) + "MB");
  }
}
