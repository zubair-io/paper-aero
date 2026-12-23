export interface Header {
  subject: string | null;
  alsoAnswers: number[];
  body: string;
}

const LINE = /^(subject|also answers):[ \t]*(.*)$/i;
const NAMES = ['subject:', 'also answers:'];
const SUBJECT_MAX = 32;

/**
 * Reads the short header each answer starts with. Returns null while more text could still belong to it.
 * `known` are subjects already used: models sometimes send one on a line of its own and forget the label.
 */
export function readHeader(text: string, complete: boolean, known: string[] = []): Header | null {
  let rest = text.trimStart();
  const bare = known.find((name) => rest.startsWith(`${name}\n\n`) && rest.slice(name.length).trim());
  if (bare) return { subject: bare, alsoAnswers: [], body: rest.slice(bare.length).trimStart() };
  if (!complete && known.some((name) => `${name}\n\n`.startsWith(rest) || !rest.slice(name.length).trim() && rest.startsWith(name))) return null;
  let subject: string | null = null;
  let alsoAnswers: number[] = [];
  for (;;) {
    const end = rest.indexOf('\n');
    const line = end === -1 ? rest : rest.slice(0, end);
    if (end === -1 && !complete) {
      const start = line.toLowerCase();
      if (NAMES.some((name) => name.startsWith(start) || start.startsWith(name))) return null;
    }
    const match = LINE.exec(line.trimEnd());
    if (!match) return { subject, alsoAnswers, body: rest };
    const value = match[2]!.trim();
    if (match[1]!.toLowerCase() === 'subject') {
      subject = value.replace(/^["“*]+|["”*.]+$/g, '').slice(0, SUBJECT_MAX) || null;
    } else {
      alsoAnswers = (value.match(/\d+/g) ?? []).map(Number);
    }
    rest = end === -1 ? '' : rest.slice(end + 1).replace(/^\s*\n/, '');
  }
}
