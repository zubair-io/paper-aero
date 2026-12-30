import type { Desk } from './desk.ts';
import { asList, asText, fillIn, type Fields } from './form.ts';
import { SOON } from './lane.ts';
import { ModelError } from './model.ts';
import { isTelling, wordsOf, type Message, type Named, type Store } from './store.ts';

export interface Note {
  id: string;
  /** What it's about, and the other names that thing goes by. */
  about: string;
  alsoKnownAs: string[];
  text: string;
  /** Their own words. Empty when they wrote the note themselves. */
  quote: string;
  message: string | null;
  /** Where that message is, to go back to it. */
  place: string | null;
  ord: number | null;
  at: number;
  /** What it said before, newest first. */
  before: { text: string; at: number; until: number }[];
  /** They let it go for now. It's left out of answers until they mention it. */
  aside: boolean;
}

type Row = Omit<Note, 'about' | 'alsoKnownAs' | 'before' | 'aside' | 'place' | 'ord'> & {
  thing: string;
  confirms: string | null;
  replaces: string | null;
  ended: number | null;
  aside: number;
};

/** Words of a text, and the thing they name. */
interface Part {
  words: string[];
  thing?: string;
}

const ALL_FIT = 80;
const RECENT_NOTES = 30;
const TRIES = 4;
const AGREED = /\b(yes|yep|yeah|ok|okay|sure|agreed?|correct|exactly|right|perfect|good|great|do it|go with|let'?s|use that|first|second|both)\b/i;
const ONLY_ASKS = /^[^.!\n]{0,160}\?\s*$/;
const TELLS = /\b(remember|forget|rename|renamed|call|called|change|actually|instead|prefer|always|never|my|mine|our|i'?m|i am|we'?re|we are|i have|i use|i like|i hate|allergic|assume|only|scrap|final|no longer|after all)\b/i;

const READER = `You keep notes for one person, from a conversation they have with an assistant. The notes are how the assistant still knows things months later.

Keep only what will still matter in a month and what they said themselves: names and renames, decisions, targets and numbers, preferences, rules, facts about them, their people and their projects. What they tell you to assume for a piece of work is a fact about it. Don't keep questions, passing requests, feelings of the moment, or things the assistant said.

For each thing worth keeping:
- "about" is the thing it's about, by its current name: "Kitchen", "Trip to Rome", "You" for the person.
- "says" is one short, complete sentence that makes sense on its own later. Say exactly what they said and nothing more. They read these notes themselves, so write to them: "You live in Paris.", "All your apps are written in Swift."
- "quote" is copied word for word from their message.
- If it changes or contradicts a note you have, use "replace" with that note's number. Never keep two notes that disagree.
- If something was renamed, put the old name in "other_names".
- If they ask to forget something, use "forget" with the note's number.
- If they only agreed to something the assistant proposed, quote the assistant's words and set "agreed" to true.

Most messages have nothing worth keeping. Then send an empty list.`;

/** What's true now, kept from the person's own words. */
export class Notes {
  private queue: Promise<void> = Promise.resolve();
  private readonly stopped = new AbortController();

  constructor(
    private readonly store: Store,
    private readonly desk: Desk,
    private readonly changed: (message: Message | null) => void,
    private readonly retryMs = 15_000,
  ) {}

  private get db() {
    return this.store.db;
  }

  current(): Note[] {
    return this.rows('WHERE notes.ended IS NULL ORDER BY notes.at DESC, notes.rowid DESC').map((row) => this.describe(row));
  }

  note(id: string): Note | null {
    const [row] = this.rows('WHERE notes.id = ? AND notes.ended IS NULL', id);
    return row ? this.describe(row) : null;
  }

  /** All of them while they fit. After that, the newest and whatever this text touches. */
  forText(text: string): Note[] {
    const all = this.current();
    if (all.length <= ALL_FIT) return all;
    const words = new Set(plain(text).split(' ').filter((word) => word.length > 3));
    const touches = (note: Note) =>
      plain([note.about, ...note.alsoKnownAs, note.text].join(' ')).split(' ').some((word) => words.has(word));
    return all.filter((note, i) => i < RECENT_NOTES || touches(note)).slice(0, ALL_FIT);
  }

  /** What an answer gets to see: the same, without what they let go. */
  inMind(text: string): Note[] {
    return this.forText(text).filter(({ aside }) => !aside);
  }

  /** The text cut up into the things it names, each with the other names that thing has had, and the words in between. */
  naming(text: string): Named[] {
    const names = this.db
      .query(
        // The person is "You" in the notes, and in what they write the assistant is.
        `SELECT thing, name FROM thing_names WHERE thing IN (SELECT thing FROM notes WHERE ended IS NULL)
         AND thing NOT IN (SELECT thing FROM thing_names WHERE name = 'you')`,
      )
      .all() as { thing: string; name: string }[];
    // The longest go first, so that "garden plan" isn't taken for "garden".
    const parts = names
      .filter(({ name }) => isTelling(name))
      .toSorted((a, b) => b.name.length - a.name.length)
      .reduce<Part[]>((parts, named) => parts.flatMap((part) => (part.thing ? [part] : cutAt(part.words, named))), [{ words: wordsOf(text) }]);
    const said = new Set(parts.filter(({ thing }) => thing).map(({ words }) => words.join(' ').toLowerCase()));
    return parts.map(({ words, thing }) => ({
      words,
      others: thing ? names.filter((other) => other.thing === thing && isTelling(other.name) && !said.has(other.name)).map(({ name }) => name) : [],
    }));
  }

  /** Lets a note go for now, or brings it back. Only a press of theirs does this. */
  setAside(id: string, aside: boolean): boolean {
    const set = this.db.query('UPDATE notes SET aside = ? WHERE id = ? AND ended IS NULL').run(aside ? 1 : 0, id).changes === 1;
    if (set) this.changed(null);
    return set;
  }

  /** What they mention is wanted again. */
  mentioned(text: string): void {
    const back = this.current().filter(({ aside, about, alsoKnownAs }) => aside && [about, ...alsoKnownAs].some((name) => holds(text, name)));
    back.forEach(({ id }) => this.setAside(id, false));
  }

  /** The same for work that may not see a word the model wrote: only what they typed, and nothing they merely agreed to. */
  inTheirWords(text: string): string[] {
    return this.inMind(text).flatMap(({ id, about, quote, text: says, at }) => {
      const [row] = this.rows('WHERE notes.id = ?', id);
      if (!row || row.confirms) return [];
      const { text: message } = (this.db.query('SELECT text FROM messages WHERE id = ?').get(row.message) as { text: string } | null) ?? { text: '' };
      return [`${holds(message, about) ? `${about}: ` : ''}${quote || says} [${day(at)}]`];
    });
  }

  /** Reads a message once the ones before it have been read, so a correction always finds what it corrects. */
  read(message: string, answered?: Promise<void> | void): void {
    const read = async () => {
      // They're waiting for the answer, and a model on their own computer gives it later when it does both at once.
      await answered;
      if (!this.stopped.signal.aborted) await this.readOne(message);
    };
    this.queue = this.queue.then(read).catch((error: unknown) => {
      if (this.stopped.signal.aborted) return;
      console.error('Notes failed:', error instanceof ModelError ? error.message : error);
    });
  }

  resume(): void {
    this.store.unreadByNotes().forEach((id) => this.read(id));
  }

  idle(): Promise<void> {
    return this.queue;
  }

  stop(): void {
    this.stopped.abort();
  }

  /** You fixing a note by hand. */
  edit(id: string, text: string): Note | null {
    const [row] = this.rows('WHERE notes.id = ? AND notes.ended IS NULL', id);
    if (!row) return null;
    const next = this.write({ thing: row.thing, text, quote: '', message: null, confirms: null, replaces: row.id });
    this.changed(row.message ? this.store.touch(row.message) : null);
    return this.note(next);
  }

  /** Removes the note and everything it said before. The message it came from stays in the conversation. */
  forget(id: string): boolean {
    const chain = this.chain(id);
    this.db.transaction(() => chain.forEach((row) => this.db.query('DELETE FROM notes WHERE id = ?').run(row.id)))();
    chain.forEach(({ message }) => message && this.changed(this.store.touch(message)));
    if (chain.length) this.changed(null);
    return chain.length > 0;
  }

  private async readOne(id: string): Promise<void> {
    const message = this.store.message(id);
    if (!message) return;
    const worthReading = message.text.trim().length > 3 && !(ONLY_ASKS.test(message.text.trim()) && !TELLS.test(message.text));
    if (!worthReading) return this.store.markReadByNotes(id);
    // Right after something the app posted, a yes may be to that, and so it's to nothing.
    const answer = this.store
      .before(message.ord, 12, message.place)
      .findLast(({ author, state }) => author === 'chat' && state !== 'replaced');
    for (let tries = 1; ; tries++) {
      try {
        const kept = await this.ask(message, answer && !answer.told ? answer : null);
        this.store.markReadByNotes(id);
        if (kept) this.changed(this.store.touch(id));
        return;
      } catch (error) {
        if (this.stopped.signal.aborted) return;
        const later = !(error instanceof ModelError) || error.temporary;
        if (!later || tries >= TRIES) throw error;
        await Bun.sleep(this.retryMs * tries);
      }
    }
  }

  private async ask(message: Message, answer: Message | null): Promise<number> {
    const known = this.forText(message.text);
    const listed = known.map((note, i) => `${i + 1}. ${describeNote(note)}`).join('\n') || 'None yet.';
    const likely = sentences(message.text)
      .filter((sentence) => !sentence.endsWith('?') && (TELLS.test(sentence) || /\d/.test(sentence)))
      .slice(0, 12);
    const fields = await fillIn(
      this.desk,
      this.desk.forSmallJobs(),
      {
        name: 'keep_notes',
        description: 'Save what is worth keeping from their newest message. An empty list keeps nothing.',
        required: ['notes'],
        fields: {
          notes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                do: { type: 'string', enum: ['add', 'replace', 'forget'] },
                note: { type: 'integer', description: 'The number of the note to replace or forget' },
                about: { type: 'string' },
                other_names: { type: 'array', items: { type: 'string' } },
                says: { type: 'string' },
                quote: { type: 'string' },
                agreed: { type: 'boolean' },
              },
              required: ['do'],
            },
          },
        },
      },
      {
        purpose: 'notes',
        priority: SOON,
        effort: 'none',
        signal: this.stopped.signal,
        turns: [
          { role: 'system', content: READER },
          {
            role: 'user',
            content: [
              `Notes you have now:\n${listed}`,
              answer ? `The assistant said just before:\n"""\n${answer.text.slice(-3_000)}\n"""` : '',
              `Their newest message:\n"""\n${message.text.slice(0, 12_000)}\n"""`,
              likely.length ? `Check these sentences of it one by one. Each may need a note of its own:\n${likely.map((s) => `- ${s}`).join('\n')}` : '',
              'Call keep_notes.',
            ]
              .filter(Boolean)
              .join('\n\n'),
          },
        ],
      },
    );
    if (!fields) return 0;
    return this.db.transaction(
      () => asList(fields['notes']).filter((change) => this.apply(change as Fields, known, message, answer)).length,
    )();
  }

  /** Nothing is kept unless the words are really there, whatever the model claims. */
  private apply(change: Fields, known: Note[], message: Message, answer: Message | null): boolean {
    if (!change || typeof change !== 'object') return false;
    const target = known[Number(change['note']) - 1];
    const old = target && this.note(target.id);
    if (change['do'] === 'forget') {
      if (!old || !/\b(forget|delete|remove|drop|ignore)\b/i.test(message.text)) return false;
      this.chain(old.id).forEach(({ id }) => this.db.query('DELETE FROM notes WHERE id = ?').run(id));
      return true;
    }
    const says = capital(asText(change['says']).replace(/^(please )?remember( that)?[:,]? /i, '')).slice(0, 400);
    const quote = asText(change['quote']).slice(0, 1_000);
    const about = asText(change['about']).replace(/^(them|they|the person|the user|me)$/i, 'You').slice(0, 80);
    if (!says || !about || plain(quote).length < 3 || says.endsWith('?') || quote.endsWith('?')) return false;
    const theirs = holds(message.text, quote);
    const agreed = !theirs && answer !== null && holds(answer.text, quote) && message.text.length < 300 && AGREED.test(message.text);
    if (!theirs && !agreed) return false;
    const source = `${message.text} ${agreed ? answer.text : ''} ${old?.text ?? ''}`;
    if ((says.match(/\d+/g) ?? []).some((number) => !source.includes(number))) return false;
    if (this.current().some((note) => plain(note.text) === plain(says))) return false;

    const replaces = change['do'] === 'replace' && old ? old : null;
    const thing = this.thing(about, asList(change['other_names']).map(asText), replaces, message);
    this.write({ thing, text: says, quote, message: message.id, confirms: agreed ? answer.id : null, replaces: replaces?.id ?? null });
    return true;
  }

  private thing(name: string, others: string[], replaced: Note | null, message: Message): string {
    const known = (value: string) =>
      (this.db.query('SELECT thing FROM thing_names WHERE name = ?').get(plain(value)) as { thing: string } | null)?.thing;
    const really = others.filter((other) => other && holds(message.text, other)).map((other) => other.slice(0, 80));
    const row = replaced && (this.db.query('SELECT thing FROM notes WHERE id = ?').get(replaced.id) as { thing: string });
    const found = known(name) ?? really.map(known).find(Boolean) ?? row?.thing;
    const id = found ?? crypto.randomUUID();
    if (found) this.db.query('UPDATE things SET name = ? WHERE id = ?').run(name, id);
    else this.db.query('INSERT INTO things VALUES (?, ?, ?)').run(id, name, Date.now());
    [name, ...really].forEach((each) =>
      this.db.query('INSERT INTO thing_names VALUES (?, ?) ON CONFLICT (name) DO NOTHING').run(plain(each), id),
    );
    return id;
  }

  private write(note: Omit<Row, 'id' | 'at' | 'ended' | 'aside'>): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    if (note.replaces) this.db.query('UPDATE notes SET ended = ? WHERE id = ?').run(now, note.replaces);
    this.db
      .query('INSERT INTO notes (id, thing, text, quote, message, confirms, replaces, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, note.thing, note.text, note.quote, note.message, note.confirms, note.replaces, now);
    return id;
  }

  private rows(where: string, ...values: string[]): Row[] {
    return this.db.query(`SELECT notes.* FROM notes ${where}`).all(...values) as Row[];
  }

  private chain(id: string): Row[] {
    const [row] = this.rows('WHERE notes.id = ?', id);
    return row ? [row, ...(row.replaces ? this.chain(row.replaces) : [])] : [];
  }

  private describe(row: Row): Note {
    const { name } = this.db.query('SELECT name FROM things WHERE id = ?').get(row.thing) as { name: string };
    const names = this.db.query('SELECT name FROM thing_names WHERE thing = ?').all(row.thing) as { name: string }[];
    const said = this.db.query('SELECT place, ord FROM messages WHERE id = ?').get(row.message) as {
      place: string;
      ord: number;
    } | null;
    return {
      id: row.id,
      about: name,
      alsoKnownAs: names.map((n) => n.name).filter((other) => other !== plain(name)),
      text: row.text,
      quote: row.quote,
      message: row.message,
      place: said?.place ?? null,
      ord: said?.ord ?? null,
      at: row.at,
      before: this.chain(row.id)
        .slice(1)
        .map(({ text, at, ended }) => ({ text, at, until: ended ?? row.at })),
      aside: row.aside === 1,
    };
  }
}

/** One line for a model: what's true, and what was true before that. */
export function describeNote({ about, alsoKnownAs, text, at, before }: Note): string {
  const names = alsoKnownAs.length ? ` (also called ${alsoKnownAs.join(', ')})` : '';
  const history = before.map((old) => ` Until ${day(old.until)} it was: "${old.text}"`).join('');
  return `${about}${names}: ${text} [since ${day(at)}]${history}`;
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n{2,}|\n(?=[-*•\d])/)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter((sentence) => sentence.length > 8 && sentence.length < 400);
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function day(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace('T', ' ');
}

/** These words with every place where they say this name cut out. */
function cutAt(words: string[], { thing, name }: { thing: string; name: string }): Part[] {
  const wanted = name.split(' ');
  const parts: Part[] = [];
  let from = 0;
  for (let i = 0; i + wanted.length <= words.length; ) {
    if (!wanted.every((word, j) => words[i + j]!.toLowerCase() === word)) {
      i++;
      continue;
    }
    if (i > from) parts.push({ words: words.slice(from, i) });
    parts.push({ words: words.slice(i, i + wanted.length), thing });
    from = i += wanted.length;
  }
  return from < words.length ? [...parts, { words: words.slice(from) }] : parts;
}

function holds(text: string, words: string): boolean {
  return ` ${plain(text)} `.includes(` ${plain(words)} `);
}

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
