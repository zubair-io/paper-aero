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

  /** What was said before `ord` that shares any telling word with this text, or uses another name for what it's about. */
  related(text: string, ord: number, limit: number): Hit[] {
    return this.store.related(this.notes.naming(text), ord, limit);
  }
}
