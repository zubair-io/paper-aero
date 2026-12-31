/** About 400 tokens. */
export const PIECE = 1_600;
/** The share that a piece repeats of the one before it, so that nothing said across a cut is lost. */
const OVERLAP = 1 / 8;
/** Where to cut, the best place first. */
const ENDS = [/\n\s*\n/g, /\n/g, /[.!?…]["')\]”’]*\s|[。！？]/g, /\s/g];

export interface Piece {
  /** The character it starts at. */
  start: number;
  text: string;
}

/** A text in overlapping pieces, cut where a paragraph, a line, a sentence or a word ends. */
export function piecesOf(text: string, size = PIECE): Piece[] {
  const overlap = Math.floor(size * OVERLAP);
  const pieces: Piece[] = [];
  for (let start = 0; ; ) {
    const end = start + size >= text.length ? text.length : start + endIn(text.slice(start, start + size));
    pieces.push({ start, text: text.slice(start, end) });
    if (end === text.length) return pieces;
    const back = text.slice(end - overlap, end);
    const word = back.search(/\s\S/);
    start = whole(text, end - overlap + (word === -1 ? 0 : word + 1));
  }
}

/** The last good place to end in the second half. */
function endIn(text: string): number {
  const half = text.length / 2;
  const best = ENDS.map((end) => [...text.matchAll(end)].at(-1)).find((match) => match && match.index + match[0].length > half);
  return best ? best.index + best[0].length : whole(text, text.length);
}

/** Never between the two halves of one character. */
function whole(text: string, at: number): number {
  const before = text.charCodeAt(at - 1);
  return before >= 0xd800 && before < 0xdc00 ? at - 1 : at;
}

/** How a file is kept for searching: whole for a search that wants every word, and its name and pieces apart to find a place in it. */
export function inFound(name: string, text: string): { kind: 'file' | 'name' | 'piece'; start: number; text: string }[] {
  const pieces = text ? piecesOf(text) : [];
  return [{ kind: 'file', start: 0, text: `${name}\n${text}` }, { kind: 'name', start: 0, text: name }, ...pieces.map((piece) => ({ kind: 'piece' as const, ...piece }))];
}
