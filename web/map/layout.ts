// Subway map layout. Pure functions: graph from the goalGraph op in, shapes out.
//
// Desktop: time runs left to right. The trunk is the goal. Each child line
// gets its own parallel track, leaves its parent with a 45° bend, and either
// bends back in at its merge station or stops at a bar (a dead end).
// Time is ordinal, not linear: each moment gets its own column, so a burst
// of work in one minute and a quiet hour both stay readable.
//
// Phone: a vertical strip, newest at the top, one column per line.

export type Line = {
  id: string;
  parent: string | null;
  name: string;
  title: string;
  kind: string;
  state: string;
  status: string;
  model: string;
  start: number;
  end: number;
  git: { ref: string; commit: string } | null;
};
export type Station = {
  line: string;
  t: number;
  kind: string;
  title: string;
  result?: string;
  detail?: string;
  from?: string;
};
export type Graph = { lines: Line[]; stations: Station[]; now: number; goal: any; proof: any[]; summary: any; visual: any };

export const STEP = 56; // px between moments
export const WIDE = 132; // px between two labelled stations
export const TRACK = 84; // px between parallel tracks
const MIN_RUN = 24; // shortest flat run on a track

/** The station shape for a kind: proof, fail, dot, xfer, pause, end, land, talk. */
export function symbol(s: Station): string {
  switch (s.kind) {
    case "check":
      return s.result === "passed" ? "proof" : s.result === "failed" ? "fail" : "dot";
    case "fail":
      return "fail";
    case "handoff":
      return "xfer";
    case "stop":
      return "pause";
    case "dead":
      return "end";
    case "accept":
    case "review":
    case "land":
      return "land";
    case "conflict":
      return "ask";
    case "talk":
      return "talk";
    case "approval":
      return s.result === "pending" ? "ask" : "dot";
    case "merge":
    case "repair":
      return "dot";
    default:
      return "none";
  }
}
/** Stations that get a written label on the desktop map. The rest show on hover. */
export function labelled(s: Station) {
  return ["check", "merge", "dead", "fail", "review", "accept", "handoff", "repair", "start", "stop", "land", "conflict"].includes(s.kind);
}

export function clock(t: number) {
  if (!t) return "";
  const d = new Date(t * 1000);
  return d.toTimeString().slice(0, 5);
}
export function day(t: number) {
  if (!t) return "";
  return new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Tracks: trunk 0, then children alternate below and above, nested children beside their parent. */
export function tracks(g: Graph): Map<string, number> {
  const out = new Map<string, number>();
  const trunk = g.lines[0];
  if (!trunk) return out;
  out.set(trunk.id, 0);
  let below = 0,
    above = 0;
  const children = (id: string) => g.lines.filter((l) => l.parent === id);
  const place = (l: Line, side: number) => {
    if (side > 0) out.set(l.id, ++below);
    else out.set(l.id, -++above);
    for (const c of children(l.id)) place(c, side);
  };
  children(trunk.id).forEach((c, i) => place(c, i % 2 === 0 ? 1 : -1));
  // Anything unreachable (should not happen) goes below.
  for (const l of g.lines) if (!out.has(l.id)) out.set(l.id, ++below);
  return out;
}

/**
 * Slots: every station gets its own column, in time order, so stations that
 * happened in the same second never sit on top of each other. A line starts
 * at its fork station and ends at its merge or dead-end station. Then each
 * line is stretched until it is long enough for two 45° bends.
 */
export function slots(g: Graph, tr: Map<string, number>, x0 = 40) {
  const order = g.stations.map((s, i) => i).sort((a, b) => g.stations[a].t - g.stations[b].t || a - b);
  const x = new Array<number>(g.stations.length);
  // Labelled stations need room for their words; the rest are small marks.
  let at = x0,
    prev = false;
  order.forEach((i, k) => {
    const lab = labelled(g.stations[i]) && g.stations[i].kind !== "start";
    if (k) at += lab && prev ? WIDE : lab || prev ? STEP + 20 : STEP;
    x[i] = at;
    prev = lab;
  });
  const span = (l: Line) => {
    const mine = g.stations.map((s, i) => i).filter((i) => g.stations[i].line === l.id || g.stations[i].from === l.id);
    const start = mine.find((i) => g.stations[i].kind === "fork" || g.stations[i].kind === "start");
    const end = mine.find((i) => (g.stations[i].from === l.id && g.stations[i].kind === "merge") || (g.stations[i].line === l.id && (g.stations[i].kind === "dead" || g.stations[i].kind === "conflict")));
    const last = mine.reduce((m, i) => (m < 0 || x[i] > x[m] ? i : m), -1);
    return { start: start ?? mine[0] ?? -1, end: end ?? last };
  };
  const spans = new Map(g.lines.map((l) => [l.id, span(l)]));
  for (let pass = 0; pass < 3; pass++)
    for (const l of g.lines.slice(1)) {
      const sp = spans.get(l.id)!;
      if (sp.start < 0 || sp.end < 0) continue;
      const d = Math.abs((tr.get(l.id) ?? 0) - (tr.get(l.parent || "") ?? 0)) * TRACK;
      const need = x[sp.start] + 2 * d + MIN_RUN - x[sp.end];
      if (need > 0) {
        const at = x[sp.end];
        for (let i = 0; i < x.length; i++) if (x[i] >= at) x[i] += need;
      }
    }
  return { x, spans };
}

export type Drawn = {
  id: string;
  d: string; // path
  dash?: string; // the not-yet part
  y: number;
  x1: number;
  x2: number;
  line: Line;
  dead: boolean;
  label: { x: number; y: number };
};
export type Placed = { s: Station; x: number; y: number; sym: string; above: boolean };

export function layout(g: Graph, height = 0) {
  const tr = tracks(g);
  const { x: sx, spans } = slots(g, tr);
  const max = Math.max(0, ...tr.values()),
    min = Math.min(0, ...tr.values());
  const top = 56 + -min * TRACK;
  const yOf = (id: string) => top + (tr.get(id) ?? 0) * TRACK;
  const drawn: Drawn[] = [];
  const trunk = g.lines[0];
  let right = 0;
  for (const l of g.lines) {
    const y = yOf(l.id);
    const sp = spans.get(l.id)!;
    const x1 = sp.start >= 0 ? sx[sp.start] : 40,
      x2 = sp.end >= 0 ? sx[sp.end] : x1 + STEP;
    right = Math.max(right, x2);
    let d: string, dash: string | undefined;
    const open = l.state === "open" || l.state === "review";
    if (l === trunk) {
      d = `M${x1} ${y} L${x2} ${y}`;
      if (open) dash = `M${x2 + 12} ${y} L${x2 + STEP * 1.5} ${y}`;
    } else {
      const py = yOf(l.parent || trunk.id);
      const dy = Math.abs(y - py);
      const pts: [number, number][] = [
        [x1, py],
        [x1 + dy, y],
      ];
      if (l.state === "merged") pts.push([x2 - dy, y], [x2, py]);
      else pts.push([Math.max(x2, x1 + dy + MIN_RUN), y]);
      d = pts.map(([x, yy], i) => `${i ? "L" : "M"}${x} ${yy}`).join(" ");
      if (open) {
        const last = pts[pts.length - 1];
        dash = `M${last[0] + 10} ${y} L${last[0] + STEP} ${y}`;
      }
    }
    const below = y >= top;
    drawn.push({
      id: l.id,
      d,
      dash,
      y,
      x1,
      x2,
      line: l,
      dead: l.state === "dead",
      label: { x: l === trunk ? x1 : x1 + Math.abs(y - yOf(l.parent || trunk.id)) + 4, y: below ? y + 54 : y - 46 },
    });
  }
  const placed: Placed[] = g.stations.map((s, i) => {
    const l = drawn.find((d) => d.id === s.line) || drawn[0];
    let x = sx[i];
    if (l && l.line !== trunk && s.kind !== "fork") {
      const dy = Math.abs(l.y - yOf(l.line.parent || trunk.id));
      const lo = l.x1 + dy,
        hi = l.line.state === "merged" ? l.x2 - dy : Math.max(l.x2, lo + MIN_RUN);
      x = Math.min(Math.max(x, lo), hi);
    }
    const y = s.kind === "fork" || s.kind === "merge" ? yOf(s.line) : (l?.y ?? top);
    return { s, x, y, sym: symbol(s), above: y < top };
  });
  const end = trunk && (trunk.state === "review" || trunk.state === "open") ? (drawn[0]?.x2 ?? 0) + STEP * 1.5 + 14 : 0;
  const bottom = top + max * TRACK + 70;
  return {
    drawn,
    placed,
    width: Math.max(right, end) + 120,
    height: Math.max(bottom, height),
    top,
    land: end ? { x: end, y: top } : null,
  };
}

/** Phone strip: newest first, one column per line, a row per labelled station. */
export function strip(g: Graph) {
  const tr = tracks(g);
  // Columns: trunk 0, children in track order by distance from the trunk.
  const order = [...g.lines].sort((a, b) => Math.abs(tr.get(a.id) ?? 0) - Math.abs(tr.get(b.id) ?? 0));
  const colOf = new Map(order.map((l, i) => [l.id, i]));
  const rows = g.stations
    .filter((s) => labelled(s) || s.kind === "fork" || s.kind === "talk")
    .slice()
    .sort((a, b) => b.t - a.t);
  const rowOf = (t: number, id: string, kind: "start" | "end") => {
    // newest first: the first row at or before t (for start) / at or after t (for end)
    let best = kind === "end" ? 0 : rows.length - 1;
    rows.forEach((r, i) => {
      if (kind === "end" && r.t >= t) best = i;
      if (kind === "start" && r.t <= t && i < best && r.line === id) best = i;
    });
    return best;
  };
  const segs = g.lines.map((l) => {
    const c = colOf.get(l.id) ?? 0;
    const startRow = Math.max(0, rows.findIndex((r) => r.line === l.id && (r.kind === "fork" || r.kind === "start")));
    const endRow = rows.findIndex((r) => (r.line === l.id || r.from === l.id) && r.t >= l.end - 1);
    return {
      line: l,
      col: c,
      parentCol: colOf.get(l.parent || "") ?? 0,
      from: startRow < 0 ? rows.length - 1 : startRow,
      to: endRow < 0 ? rowOf(l.end, l.id, "end") : endRow,
    };
  });
  return { rows, segs, cols: order.length, colOf };
}
