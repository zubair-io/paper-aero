/** Where the reading of an answer is, in characters of its text with every run of spaces made one. */
export interface Place {
  /** The sentence being read, or null before the first. */
  from: number | null;
  /** Everything from here on hasn't been read out. */
  to: number;
}

/**
 * Finds the sentences she has started on, one after the other, in the text as it's shown. What is spoken
 * differs from that in places: a heading gets a full stop, and an address becomes "a link". Those are skipped,
 * and count as read once a later sentence is found.
 */
export function placeOf(shown: string, begun: readonly string[]): Place {
  return begun.reduce<Place>(
    (place, sentence) => {
      const words = collapse(sentence);
      const [found, length] = [words, words.replace(/\.$/, '')]
        .map((each) => [shown.indexOf(each, place.to), each.length] as const)
        .find(([at]) => at >= 0) ?? [-1, 0];
      return found < 0 || !length ? place : { from: found, to: found + length };
    },
    { from: null, to: 0 },
  );
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The text of an element as `placeOf` counts it, and where on the page each character is. */
class Shown {
  text = '';
  private readonly at: { node: Text; offset: number }[] = [];

  /** Returns where in the text the element ends. */
  add(element: Element | null): number {
    if (!element) return this.text.length;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      for (let offset = 0; offset < node.length; offset++) this.put(node, offset);
    }
    return this.text.length;
  }

  range(from: number, to: number): Range | null {
    if (from >= to) return null;
    const [first, last] = [this.at[from]!, this.at[to - 1]!];
    const range = new Range();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
    return range;
  }

  private put(node: Text, offset: number): void {
    const letter = /\s/.test(node.data[offset]!) ? ' ' : node.data[offset]!;
    if (letter === ' ' && (this.text === '' || this.text.endsWith(' '))) return;
    this.text += letter;
    this.at.push({ node, offset });
  }
}

/** Dims what hasn't been read out, until `forget`. A browser without highlights shows everything the same. */
export function followReading(
  said: Element | null,
  begun: readonly string[],
): { sentence: Range | null; forget: () => void } {
  const shown = new Shown();
  const end = shown.add(said);
  const { from, to } = placeOf(shown.text, begun);
  const unsaid = shown.range(to, end);
  const forget = unsaid ? highlight(unsaid) : () => {};
  return {
    sentence: from === null ? null : shown.range(from, to),
    forget,
  };
}

const UNSAID = 'aero-unsaid';

/** Other answers can have a part under the same name. */
function highlight(range: Range): () => void {
  if (!('highlights' in CSS)) return () => {};
  const all = CSS.highlights.get(UNSAID) ?? new Highlight();
  all.add(range);
  CSS.highlights.set(UNSAID, all);
  return () => void all.delete(range);
}
