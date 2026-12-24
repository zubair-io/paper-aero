import type { Store } from './store.ts';

/** Something they were asked before work could start. Until they answer it, that work hasn't begun. */
export interface Unanswered {
  /** The message that asked it. */
  id: string;
  ord: number;
  /** What the work is about. */
  title: string;
  asks: string;
  at: number;
}

/** What Chat asked and still waits for. Kept, so that work never gets lost behind other talk. */
export class UnansweredQuestions {
  constructor(
    private readonly store: Store,
    readonly changed: () => void,
  ) {}

  /** The ones that wait, oldest first. */
  all(): Unanswered[] {
    return this.store.db
      .query(
        `SELECT messages.id, messages.ord, unanswered.title, messages.text AS asks, messages.at
         FROM unanswered JOIN messages ON messages.id = unanswered.answer WHERE unanswered.state = 'open' ORDER BY messages.ord`,
      )
      .all() as Unanswered[];
  }

  isOpen(id: string): boolean {
    return this.store.db.query("SELECT 1 FROM unanswered WHERE answer = ? AND state = 'open'").get(id) !== null;
  }

  /** Its words may still be on their way, so whoever adds it says when it can be shown. */
  add(answer: string, title: string): void {
    this.store.db.query("INSERT INTO unanswered (answer, title, state) VALUES (?, ?, 'open') ON CONFLICT (answer) DO NOTHING").run(answer, title);
  }

  settle(id: string, how: 'answered' | 'dropped'): boolean {
    const settled = this.store.db.query("UPDATE unanswered SET state = ? WHERE answer = ? AND state = 'open'").run(how, id).changes === 1;
    if (settled) this.changed();
    return settled;
  }
}
