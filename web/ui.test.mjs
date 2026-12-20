// Unit tests for the pure UI helpers (glyph table, map layout).
import assert from "node:assert/strict";
import { build } from "esbuild";
async function load(entry) {
  const r = await build({ entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "neutral" });
  return import("data:text/javascript;base64," + Buffer.from(r.outputFiles[0].text).toString("base64"));
}
const { statusOf } = await load("ui/status.ts");
assert.deepEqual(statusOf({ status: "completed", check_cmd: null }), { g: "done", word: "Replied" });
assert.deepEqual(statusOf({ status: "completed", check_cmd: "true" }), { g: "done", word: "Completed" });
assert.equal(statusOf({ status: "failed" }).g, "fail");
assert.equal(statusOf({ status: "waiting_approval" }).g, "ask");
assert.equal(statusOf({ status: "killed" }).g, "stop");
assert.equal(statusOf({ status: "running" }).g, "run");
assert.equal(statusOf({ status: "weird_one" }).word, "Weird one");
console.log("UI helpers passed");
