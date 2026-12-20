// The glyph table: one shape per state, always next to a word.
export type Glyph = "done" | "fail" | "stop" | "run" | "wait" | "sleep" | "ask";
export const GLYPH_TEXT: Record<Glyph, string> = {
  done: "✓",
  fail: "⚠",
  stop: "⏸︎",
  run: "",
  wait: "",
  sleep: "⏻",
  ask: "",
};
export function statusOf(s: any): { g: Glyph; word: string } {
  switch (s?.status) {
    case "running":
      return { g: "run", word: "Running" };
    case "waiting_approval":
      return { g: "ask", word: "Needs you" };
    case "review":
      return { g: "ask", word: "Review" };
    case "completed":
      return { g: "done", word: s.check_cmd == null ? "Replied" : "Completed" };
    case "failed":
      return { g: "fail", word: "Failed" };
    case "blocked":
      return { g: "fail", word: "Blocked" };
    case "finding":
      return { g: "fail", word: "Finding" };
    case "killed":
      return { g: "stop", word: "Stopped" };
    case "paused":
      return { g: "stop", word: "Paused" };
    case "acknowledged":
      return { g: "stop", word: "Dismissed" };
    case "asleep":
      return { g: "sleep", word: "Asleep" };
    default:
      return { g: "wait", word: s?.status ? cap(s.status) : "Waiting" };
  }
}
function cap(t: string) {
  return t.charAt(0).toUpperCase() + t.slice(1).replaceAll("_", " ");
}
