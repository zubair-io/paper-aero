import type { Meanings } from './meaning.ts';
import type { Notes } from './notes.ts';
import { PIECE } from './pieces.ts';
import { PLACES_IN_ONE, saysSomething, type Hit, type Store } from './store.ts';

/** What a text means, to look with. Null when only its words are known. */
export type Asked = Awaited<ReturnType<Meanings['understand']>>;

/** How many each way of looking may put forward. */
const EACH = 24;
/** Keeps the first few of one list from outweighing what both have. */
const EVEN = 60;

/** Looks through all that was said: by words, under every name the notes know a thing by, and by meaning when there is a model for that. */
export class Finder {
  constructor(
    private readonly store: Store,
    private readonly notes: Notes,
    private readonly meanings: Meanings,
  ) {}

  /** What it means, for `related` and `near`. A text that says nothing, like "ok", is not worth asking about. */
  async understand(text: string): Promise<Asked> {
    return saysSomething(text) ? this.meanings.understand(text) : null;
  }

  /** What has all of these words, or another name in place of one. */
  search(words: string, limit: number): Hit[] {
    return this.store.search(this.notes.naming(words), limit);
  }

  /** What was said before `ord` that shares any telling word with this text, or means about the same. Documents can be from later on, before `filesBefore`. */
  related(text: string, asked: Asked, ord: number, limit: number, filesBefore = ord): Hit[] {
    const byWords = this.store.related(this.notes.naming(text), ord, asked ? EACH : limit, filesBefore);
    return asked ? together([this.meanings.near(asked, ord, EACH, filesBefore), byWords], limit) : byWords;
  }

  /** What means about the same as this, besides what was found already. */
  near(asked: Asked, limit: number, besides: Hit[]): Hit[] {
    const hits = asked ? this.meanings.near(asked, Number.MAX_SAFE_INTEGER, EACH) : [];
    return hits.filter((hit) => !besides.some((other) => isSame(hit, other))).slice(0, limit);
  }

  /** Where a document says something about this text, from a character on. */
  placesIn(file: string, text: string, from: number, limit: number): Hit[] {
    return this.store.placesIn(file, this.notes.naming(text), from, limit);
  }
}

/** One list out of more, in which being high in one counts, and being in both counts more. */
function together(lists: Hit[][], limit: number): Hit[] {
  const all: { hit: Hit; score: number }[] = [];
  lists.forEach((hits) =>
    hits.forEach((hit, place) => {
      const known = all.find((other) => isSame(other.hit, hit));
      if (known) {
        known.score += 1 / (EVEN + place);
        // The name of a document alone doesn't say where in it to look.
        if (known.hit.fileId && known.hit.from === null) known.hit = hit;
      } else all.push({ hit, score: 1 / (EVEN + place) });
    }),
  );
  const picked: Hit[] = [];
  for (const { hit } of all.sort((a, b) => b.score - a.score)) {
    if (picked.length === limit) break;
    const fromFiles = picked.filter(({ fileId }) => fileId);
    if (!hit.fileId || (fromFiles.length < limit / 2 && fromFiles.filter(({ fileId }) => fileId === hit.fileId).length < PLACES_IN_ONE)) picked.push(hit);
  }
  return picked;
}

/** The same message, or about the same place in a document. */
function isSame(one: Hit, other: Hit): boolean {
  return one.message === other.message && one.fileId === other.fileId && (one.from === null || other.from === null || Math.abs(one.from - other.from) < PIECE);
}
