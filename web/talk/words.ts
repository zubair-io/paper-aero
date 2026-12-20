// Pure helpers for the talk bar.

/** The text after an "@" that the caret is in, or null. */
export function atQuery(text: string, caret: number): string | null {
  const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  return m ? m[2] : null;
}

/** Does this message ask to change the plan (add, drop, swap or fork work)? */
export function planChange(text: string): boolean {
  const t = " " + text.toLowerCase() + " ";
  if (/\?\s*$/.test(text.trim()) && !/\b(can you|could you|please|would you)\b/.test(t)) return false;
  return [
    /\binstead\b/,
    /\b(also|then) (add|build|make|ship|support)\b/,
    /\b(drop|skip|remove|cancel|abandon)\b.*\b(stage|step|line|milestone|part|it|this)\b/,
    /\b(fork|race|try (it )?both|both ways)\b/,
    /\bchange (the )?plan\b/,
    /\bnew (stage|milestone|requirement)\b/,
    /\b(stop|pause) (the )?(goal|line|work)\b/,
  ].some((r) => r.test(t));
}

/** Address a message to a line. The goal's agent reads the prefix and passes it on. */
export function address(text: string, line: { name: string; id: string } | null): string {
  if (!line) return text;
  return `@${line.name} (line ${line.id.slice(0, 8)}): ${text}`;
}
