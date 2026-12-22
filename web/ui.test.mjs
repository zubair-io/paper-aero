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
const w = await load("talk/words.ts");
assert.equal(w.atQuery("hello @Rev", 10), "Rev");
assert.equal(w.atQuery("mail a@b", 8), null);
assert.equal(w.atQuery("@", 1), "");
assert.equal(w.planChange("Try it both ways"), true);
assert.equal(w.planChange("Use the view model instead"), true);
assert.equal(w.planChange("why did A2 fail?"), false);
assert.equal(w.planChange("looks good"), false);
assert.equal(w.address("hi", { name: "Review", id: "0123456789ab" }), "@Review (line 01234567): hi");
assert.equal(w.address("hi", null), "hi");
console.log("Talk helpers passed");
const m = await load("map/layout.ts");
const L = (id, parent, state, start, end, kind = "work") => ({ id, parent, name: id, title: id, kind, state, status: "", model: "m", start, end, git: null });
const graph = {
  lines: [L("g", null, "review", 100, 200, "trunk"), L("a", "g", "merged", 110, 150), L("b", "g", "dead", 120, 130), L("c", "a", "merged", 115, 140)],
  stations: [
    { line: "g", t: 100, kind: "start", title: "Start" },
    { line: "a", t: 110, kind: "fork", title: "a forks" },
    { line: "c", t: 115, kind: "fork", title: "c forks" },
    { line: "b", t: 120, kind: "fork", title: "b forks" },
    { line: "b", t: 130, kind: "dead", title: "b dropped" },
    { line: "a", from: "c", t: 140, kind: "merge", title: "c merges" },
    { line: "g", from: "a", t: 150, kind: "merge", title: "a merges" },
    { line: "g", t: 150, kind: "check", result: "passed", title: "A1" },
    { line: "g", t: 200, kind: "review", title: "Your review" },
  ],
  now: 300, goal: {}, proof: [], summary: {}, visual: null,
};
const tr = m.tracks(graph);
assert.equal(tr.get("g"), 0);
assert.ok(tr.get("a") > 0 && tr.get("b") < 0, "children alternate sides");
assert.ok(tr.get("c") > tr.get("a"), "a nested child sits beside its parent, away from the trunk");
const shape = m.layout(graph);
const xs = shape.placed.map((p) => p.x);
const sameTime = shape.placed.filter((p) => p.s.t === 150).map((p) => p.x);
assert.notEqual(sameTime[0], sameTime[1], "two stations at the same second get their own columns");
for (const d of shape.drawn.filter((d) => d.line.kind !== "trunk")) {
  const pts = d.d.split(/[ML]/).filter(Boolean).map((p) => p.trim().split(" ").map(Number));
  const [x0, y0] = pts[0], [x1, y1] = pts[1];
  assert.equal(Math.abs(x1 - x0), Math.abs(y1 - y0), `${d.id} leaves at 45°`);
  if (d.line.state === "merged") assert.equal(pts.length, 4, `${d.id} bends back in`);
  else assert.equal(pts.length, 3, `${d.id} ends on its own track`);
}
assert.ok(shape.land, "a goal in review shows where it would land");
assert.equal(m.symbol({ kind: "check", result: "passed" }), "proof");
assert.equal(m.symbol({ kind: "dead" }), "end");
const st = m.strip(graph);
assert.equal(st.rows[0].t, 200, "newest first on the phone");
assert.equal(st.cols, 4);
console.log("Map layout passed");
const h = await load("home/feed.ts");
{
  const notes = [{ id: "n1", content: "make the grid stay", t: 100 }];
  const reports = [
    { goal: "g", goalTitle: "Grid", line: "g", t: 101, kind: "start", text: "Opened" },
    { goal: "g", goalTitle: "Grid", line: "g", t: 150, kind: "pass", text: "Proof: A1 passed" },
    { goal: "g", goalTitle: "Grid", line: "g", t: 170, kind: "pass", text: "Proof: A2 passed" },
    { goal: "g", goalTitle: "Grid", line: "w", t: 180, kind: "needs", text: "Needs you: approve `swift test`" },
  ];
  const t = h.timeline(notes, reports);
  assert.deepEqual(t.map((e) => e.who), ["you", "goal", "goal", "goal"]);
  assert.equal(t[2].text, "Proof: A1 passed · A2 passed", "a burst of checks folds into one line");
  assert.equal(t[3].g, "ask");
  assert.equal(h.timeline(notes, reports, 2).length, 2);
  const goals = [
    { id: "g", title: "Grid keeps its place", status: "running", needs: false, pending: 0, proof: { passed: 0, total: 1 }, t: 0,
      lines: [{ id: "w", name: "app.html", state: "open", status: "running", kind: "work" }, { id: "x", name: "Old", state: "dead", status: "failed", kind: "work" }] },
    { id: "h", title: "Phone strip", status: "review", needs: true, pending: 1, proof: { passed: 1, total: 1 }, t: 0, lines: [] },
  ];
  assert.deepEqual(h.targets(goals, "").map((x) => x.id), ["g", "h", "w"], "dead lines cannot be addressed");
  assert.deepEqual(h.targets(goals, "app").map((x) => x.kind), ["line"]);
  assert.equal(h.needsYou(goals), "h");
  assert.equal(h.lineGlyph("merged"), "done");
  assert.equal(h.short("a".repeat(40)).length, 28);
}
console.log("Home helpers passed");
{
  const m2 = await load("map/layout.ts");
  assert.equal(m2.symbol({ kind: "land" }), "land");
  assert.equal(m2.symbol({ kind: "conflict" }), "ask");
  assert.ok(m2.labelled({ kind: "conflict" }));
  const L2 = (id, parent, state, start, end, kind = "work") => ({ id, parent, name: id, title: id, kind, state, status: "", model: "m", start, end, git: null });
  const g2 = {
    lines: [L2("g", null, "landed", 100, 200, "trunk"), L2("a", "g", "merged", 110, 150)],
    stations: [
      { line: "g", t: 100, kind: "start", title: "Start" },
      { line: "a", t: 110, kind: "fork", title: "a forks" },
      { line: "a", t: 150, kind: "conflict", title: "a conflicts in 1 file" },
      { line: "g", t: 190, kind: "land", title: "Landed · PR #4 into main" },
    ],
    now: 200, goal: {}, proof: [], summary: {}, visual: null,
  };
  const shape = m2.layout(g2);
  assert.ok(shape, "a line that conflicted still lays out");
}
console.log("Merge and land on the map passed");
