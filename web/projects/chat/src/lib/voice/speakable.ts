const FENCE = /```[\s\S]*?(```|$)/g;
const TABLE_ROW = /^\s*\|.*$/gm;
const LINK = /\[([^\]]+)\]\([^)]*\)/g;
const BARE_URL = /\bhttps?:\/\/\S+/g;
const HEADING = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm;
const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/gm;
const EMPHASIS = /(\*\*|__|\*|_|~~|`)(\S(?:.*?\S)?)\1/g;
const SENTENCE_END = /(?<=[.!?]["')\]]*)\s+|\n+/;
/** Where a sentence can end in text still being written: after . ! ? and a space, or a blank line. */
const BOUNDARY = /[.!?]["')\]]*\s|\n\s*\n/g;

/** Words that read well aloud. Code and tables stay in the chat, and the person hears that they're there. */
export function speakable(markdown: string): string {
  const hasCode = markdown.includes('```');
  const hasTable = /^\s*\|/m.test(markdown);
  const plain = markdown
    .replace(FENCE, '\n')
    .replace(TABLE_ROW, '')
    .replace(LINK, '$1')
    .replace(BARE_URL, 'a link')
    .replace(HEADING, '$1.\n')
    .replace(LIST_MARK, '')
    .replace(EMPHASIS, '$2')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  const notes = [hasCode && "There's code in the chat.", hasTable && "There's a table in the chat."];
  return [plain, ...notes.filter(Boolean)].filter(Boolean).join('\n');
}

export function sentences(text: string): string[] {
  return text
    .split(SENTENCE_END)
    .map((one) => one.trim())
    .filter((one) => /\w/.test(one));
}

/**
 * The part of an answer that is ready to speak, from `from` on. While it's still being written, that
 * stops at the last finished sentence outside a code block, so nothing is spoken half done.
 */
export function readyToSpeak(text: string, from: number, done: boolean): { said: string[]; upTo: number } {
  const upTo = done ? text.length : lastBoundary(text, from);
  return { said: sentences(speakable(text.slice(from, upTo))), upTo };
}

function lastBoundary(text: string, from: number): number {
  const ends = [...text.slice(from).matchAll(BOUNDARY)]
    .map((match) => from + match.index + match[0].length)
    .filter((end) => !insideCode(text, end));
  return ends.at(-1) ?? from;
}

function insideCode(text: string, at: number): boolean {
  return (text.slice(0, at).match(/```/g)?.length ?? 0) % 2 === 1;
}
