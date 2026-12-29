import type { Notes } from './notes.ts';
import type { Hit, Store } from './store.ts';

/** Looks through all that was said, under every name the notes know a thing by. */
export class Finder {
  constructor(
    private readonly store: Store,
    private readonly notes: Notes,
  ) {}

  /** What has all of these words, or another name in place of one. */
  search(words: string, limit: number): Hit[] {
    return this.store.search(this.notes.naming(words), limit);
  }

  /** What was said before `ord` that shares any telling word with this text, or uses another name for what it's about. Documents can be from later on, before `filesBefore`. */
  related(text: string, ord: number, limit: number, filesBefore = ord): Hit[] {
    return this.store.related(this.notes.naming(text), ord, limit, filesBefore);
  }

  /** Where a document says something about this text, from a character on. */
  placesIn(file: string, text: string, from: number, limit: number): Hit[] {
    return this.store.placesIn(file, this.notes.naming(text), from, limit);
  }
}
