// Pure helpers for the main conversation (Home).
import type { Glyph } from "../ui/status";

export type Note = { id: string; content: string; t: number };
export type Report = { goal: string; goalTitle: string; line: string; t: number; kind: string; text: string; id?: string };
export type Line = { id: string; name: string; state: string; status: string; kind: string };
export type Goal = { id: string; title: string; status: string; needs: boolean; pending: number; proof: { passed: number; total: number }; lines: Line[]; t: number };
export type Entry = { key: string; t: number; who: "you" | "goal"; text: string; goal?: string; goalTitle?: string; kind?: string; g?: Glyph };

/** The glyph for a line on the goals rail. */
export function lineGlyph(state: string): Glyph {
  switch (state) {
    case "merged":
    case "landed":
      return "done";
    case "failed":
      return "fail";
    case "dead":
    case "stopped":
      return "stop";
    case "review":
      return "ask";
    default:
      return "run";
  }
}

/** The glyph for a goal's report in the conversation. */
export function reportGlyph(kind: string): Glyph {
  if (kind === "needs" || kind === "ready") return "ask";
  if (kind === "fail") return "fail";
  if (kind === "dead" || kind === "stop") return "stop";
  if (kind === "repair") return "run";
  if (kind === "start") return "wait";
  return "done";
}

/**
 * Your notes and the goals' reports, oldest first, newest at the bottom,
 * at most `limit` entries. A report of the same goal and kind as the one just
 * before it within a minute is folded into it, so a burst of checks reads as
 * one line.
 */
export function timeline(notes: Note[], reports: Report[], limit = 80): Entry[] {
  const all: Entry[] = [
    ...notes.map((n) => ({ key: "n" + n.id, t: n.t, who: "you" as const, text: n.content })),
    ...reports.map((r, i) => ({
      key: `r${r.goal}:${r.kind}:${r.id || r.line}:${r.t}:${i}`,
      t: r.t,
      who: "goal" as const,
      text: r.text,
      goal: r.goal,
      goalTitle: r.goalTitle,
      kind: r.kind,
      g: reportGlyph(r.kind),
    })),
  ].sort((a, b) => a.t - b.t || (a.who === b.who ? 0 : a.who === "goal" ? -1 : 1));
  const out: Entry[] = [];
  for (const e of all) {
    const prev = out[out.length - 1];
    if (prev && e.who === "goal" && prev.who === "goal" && prev.goal === e.goal && prev.kind === e.kind && e.t - prev.t < 60 && e.kind !== "needs") {
      out[out.length - 1] = { ...e, text: prev.text + " · " + e.text.replace(/^Proof: /, "") };
      continue;
    }
    out.push(e);
  }
  return out.slice(-limit);
}

/** What the @ menu offers on Home: goals, then their lines, matching the query. */
export function targets(goals: Goal[], q: string, max = 8) {
  const k = q.toLowerCase();
  const out: { kind: "goal" | "line"; id: string; name: string; goal: Goal; line?: Line }[] = [];
  for (const g of goals) if (g.title.toLowerCase().includes(k)) out.push({ kind: "goal", id: g.id, name: short(g.title), goal: g });
  for (const g of goals)
    for (const l of g.lines)
      if (l.state === "open" && l.name.toLowerCase().includes(k)) out.push({ kind: "line", id: l.id, name: l.name, goal: g, line: l });
  return out.slice(0, max);
}

/** A goal title short enough for a chip. */
export function short(t: string, n = 28) {
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}

/** The goal that needs you most: a pending approval first, then the newest. */
export function needsYou(goals: Goal[]): string {
  return (goals.find((g) => g.pending > 0) || goals.find((g) => g.needs))?.id || "";
}
