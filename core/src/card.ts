/** Something live in an answer, such as a thing that was just made. The app around Paper Aero draws the kinds it knows. */
export interface Card {
  /** What it is, for whoever draws it: `chart`. */
  kind: string;
  /** Which one, as whoever draws it knows it. */
  id: string;
  title: string;
  /** The same in plain words, for a place that can't draw it. */
  words: string;
}

/** What the person has open next to the conversation while they write. */
export type InFront = Pick<Card, 'kind' | 'id' | 'title'>;

const NAME = /^[\w-]{1,80}$/;
const LONGEST_TITLE = 120;
const LONGEST_WORDS = 2_000;
const MOST_CARDS = 6;

const oneLine = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, LONGEST_TITLE) : '');

/** Null when it doesn't say which thing it is. */
export function asInFront(value: unknown): InFront | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, id, title } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || typeof id !== 'string' || !NAME.test(kind) || !NAME.test(id)) return null;
  return { kind, id, title: oneLine(title) || kind };
}

export function asCard(value: unknown): Card | null {
  const which = asInFront(value);
  if (!which) return null;
  const { words } = value as Record<string, unknown>;
  return { ...which, words: typeof words === 'string' ? words.trim().slice(0, LONGEST_WORDS) : '' };
}

/** Shown twice, only the last way it was shown counts. */
export function withCard(cards: Card[], card: Card): Card[] {
  return [...cards.filter(({ kind, id }) => kind !== card.kind || id !== card.id), card].slice(-MOST_CARDS);
}

export const nameOfThing = ({ kind, id, title }: InFront): string => `the ${kind} ${JSON.stringify(title)}, id ${id}`;
