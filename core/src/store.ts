import type { Database } from 'bun:sqlite';
import type { Card, InFront } from './card.ts';
import { picturesUnder, type Picture } from './pictures.ts';
import { inFound, PIECE } from './pieces.ts';
import { unescaped } from './plain.ts';

/** The main conversation. Any other place is a worker's id. */
export const MAIN = 'main';

export type MessageState =
  | 'answering'
  | 'answered'
  | 'writing'
  | 'done'
  | 'stopped'
  | 'failed'
  | 'replaced';

/**
 * What a worker's message is, when it isn't something to read: a question that waits for them, or only how the work is
 * going. The work itself says the rest.
 */
export type Tells = 'asks' | 'done' | 'failed' | 'going';

export interface FileInfo {
  id: string;
  name: string;
  kind: 'document' | 'photo';
  mime: string;
  bytes: number;
  pages: number | null;
}

export interface Message {
  id: string;
  ord: number;
  rev: number;
  at: number;
  place: string;
  /** `main` is the main conversation speaking to one of its workers. */
  author: 'me' | 'chat' | 'main';
  text: string;
  state: MessageState;
  replyTo: string | null;
  subject: string | null;
  error: string | null;
  model: string | null;
  /** The worker whose result or question this is. */
  worker: string | null;
  files: FileInfo[];
  /** Photos shown under an answer. */
  pictures: Picture[];
  /** What was kept from this message. */
  noted: string[];
  /** Said out loud and written down by speech recognition, so a word may be misheard. */
  spoken: boolean;
  /** How much of this answer, in characters, had been read out loud when they spoke over it. */
  heard: number | null;
  /** The question this answers, when something else was said in between. */
  answers: string | null;
  /** Live things that go with these words, each with words of its own for where it can't be drawn. */
  cards: Card[];
  /** What they had open next to the conversation when they wrote this. */
  inFront: InFront | null;
  /** The app around Paper Aero posted this. No model wrote it, and it may hold words from outside. */
  told: boolean;
  tells: Tells | null;
  /** What they said to the question in it, in their words or the ones they pressed. */
  settled: string | null;
  /** Where the news in it came from, such as "Mail". Null when it wasn't said because of something that came in. */
  because: string | null;
}

export interface Draft {
  place: string;
  text: string;
  files: FileInfo[];
  rev: number;
}

export interface Run {
  id: string;
  question: string;
  answer: string | null;
  tz: string;
}

export interface Hit {
  message: string;
  ord: number;
  at: number;
  place: string;
  author: Message['author'];
  file: string | null;
  fileId: string | null;
  /** The character in that document where the likeliest place starts. */
  from: number | null;
  snippet: string;
  /** Posted for the app around Paper Aero. */
  told: boolean;
}

/** Words of a text. When they are the name of a thing, with the other names it has had, in lower case and without punctuation. */
export interface Named {
  words: string[];
  others: string[];
}

type MessageRow = Omit<Message, 'replyTo' | 'files' | 'pictures' | 'noted' | 'spoken' | 'told' | 'cards' | 'inFront'> & { reply_to: string | null; notes_read: number; spoken: number; told: string | null; cards: string | null; in_front: string | null };

const COMMON = new Set(
  `am an as at be by do go he if in is it me my no of on or so to up us we
   about after again all also and any are back because been before being but can could did does doing done for from get
   going got had has have her here him his how into its just know like look make many more most much need not now off one
   only other our out over please really say see she should some something still such take tell than that the their them
   then there these they thing things think this those too use very want was way we were what when where which while who
   why will with would yes yet you your`.split(/\s+/),
);
export const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
/** Whether a name says anything by itself. "It" doesn't. */
export const isTelling = (name: string): boolean => name.split(' ').some((word) => word.length > 1 && !COMMON.has(word));
const quoted = (words: string) => `"${words}"`;

const HIT = 'm.id AS message, m.ord, m.at, m.place, m.author, m.told IS NOT NULL AND f.id IS NULL AS told, f.name AS file, f.id AS fileId';
/** All that can be found, with the message it was said in or came with. */
const FOUND_WHERE_SAID = `found
  LEFT JOIN files f ON found.kind != 'message' AND f.id = found.id
  JOIN messages m ON m.id = CASE found.kind WHEN 'message' THEN found.id ELSE f.message END`;
/** More would let one long document push out what was said. */
export const PLACES_IN_ONE = 2;
/** It stands in one line beside the question. All of it is in the work. */
const MOST_SETTLED = 200;
const FILE_COLUMNS = 'id, name, kind, mime, bytes, pages';

const WAS_SAID = "(state != 'replaced' OR heard > 0)";

const named = (text: string | Named[]): Named[] => (typeof text === 'string' ? [{ words: wordsOf(text), others: [] }] : text).filter(({ words }) => words.length);

/** Whether a text has a word in it that is worth looking for. */
export const saysSomething = (text: string): boolean => anyOf(named(text)) !== '';

const anyOf = (parts: Named[]): string => {
  const words = parts.flatMap(({ words }) => words.map((word) => word.toLowerCase())).filter((word) => word.length > 2 && !COMMON.has(word));
  return [...new Set([...parts.flatMap(({ others }) => others), ...words])].slice(0, 40).map(quoted).join(' OR ');
};

/** Everything the conversation remembers. Each change takes the next `rev`, so a device that was away asks for what it missed. */
export class Store {
  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  get rev(): number {
    return (this.db.query("SELECT value FROM counters WHERE name = 'rev'").get() as { value: number }).value;
  }

  next(name: 'rev' | 'ord' | 'worker'): number {
    const row = this.db.query('UPDATE counters SET value = value + 1 WHERE name = ? RETURNING value').get(name);
    return (row as { value: number }).value;
  }

  answerTo(question: string): Message | null {
    const row = this.db.query("SELECT id FROM messages WHERE reply_to = ? AND author = 'chat' ORDER BY ord DESC LIMIT 1").get(question) as { id: string } | null;
    return row && this.message(row.id);
  }

  message(id: string): Message | null {
    const row = this.db.query('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | null;
    return row && this.withFiles([row])[0]!;
  }

  latest(limit: number, place = MAIN): Message[] {
    return this.before(Number.MAX_SAFE_INTEGER, limit, place);
  }

  before(ord: number, limit: number, place = MAIN): Message[] {
    return this.withFiles(
      this.db
        .query('SELECT * FROM messages WHERE place = ? AND ord < ? ORDER BY ord DESC LIMIT ?')
        .all(place, ord, limit) as MessageRow[],
    ).reverse();
  }

  /** The same without answers that were replaced before any of them was heard. */
  saidBefore(ord: number, limit: number, place: string): Message[] {
    return this.withFiles(this.db.query(`SELECT * FROM messages WHERE place = ? AND ord < ? AND ${WAS_SAID} ORDER BY ord DESC LIMIT ?`).all(place, ord, limit) as MessageRow[]).reverse();
  }

  /** How many messages came before this one, and how long they are together when none counts for more than `most`. */
  sizeBefore(ord: number, place: string, most: number): { count: number; size: number } {
    return this.db
      .query(
        `SELECT COUNT(*) AS count, COALESCE(SUM(MIN(LENGTH(text), ?)), 0) AS size
         FROM messages WHERE place = ? AND ord < ? AND ${WAS_SAID}`,
      )
      .get(most, place, ord) as { count: number; size: number };
  }

  between(from: number, before: number, place = MAIN): Message[] {
    return this.withFiles(
      this.db
        .query('SELECT * FROM messages WHERE place = ? AND ord >= ? AND ord < ? ORDER BY ord')
        .all(place, from, before) as MessageRow[],
    );
  }

  changedSince(rev: number): Message[] {
    return this.withFiles(
      this.db.query('SELECT * FROM messages WHERE rev > ? ORDER BY rev').all(rev) as MessageRow[],
    );
  }

  private withFiles(rows: MessageRow[]): Message[] {
    const files = this.db.query(`SELECT ${FILE_COLUMNS} FROM files WHERE message = ? ORDER BY position`);
    const notes = this.db.query('SELECT text FROM notes WHERE message = ? ORDER BY at, rowid');
    return rows.map(({ reply_to, notes_read: _, spoken, told, cards, in_front, ...row }) => ({
      ...row,
      cards: cards === null ? [] : (JSON.parse(cards) as Card[]),
      inFront: in_front === null ? null : (JSON.parse(in_front) as InFront),
      spoken: spoken === 1,
      told: told !== null,
      replyTo: reply_to,
      files: row.author === 'me' ? (files.all(row.id) as FileInfo[]) : [],
      pictures: row.author === 'chat' ? picturesUnder(this.db, row.id) : [],
      noted: row.author === 'me' ? (notes.all(row.id) as { text: string }[]).map(({ text }) => text) : [],
    }));
  }

  /** Saves what you said and queues its answer in one step. Sending the same id again changes nothing. */
  say(input: {
    id: string;
    place?: string;
    text: string;
    files: string[];
    tz: string;
    spoken?: boolean;
    heard?: { message: string; upTo: number };
    answers?: string;
    inFront?: InFront;
  }): { message: Message; run: Run | null } {
    return this.db.transaction(() => {
      const existing = this.message(input.id);
      if (existing) return { message: existing, run: null };
      this.db
        .query(
          `INSERT INTO messages (id, ord, rev, at, place, author, text, state, spoken, answers, in_front) VALUES (?, ?, ?, ?, ?, 'me', ?, 'answering', ?, ?, ?)`,
        )
        .run(input.id, this.next('ord'), this.next('rev'), this.now(), input.place ?? MAIN, input.text, input.spoken ? 1 : 0, input.answers ?? null, input.inFront ? JSON.stringify(input.inFront) : null);
      if (input.heard) {
        this.db
          .query("UPDATE messages SET heard = ?, rev = ? WHERE id = ? AND author = 'chat' AND place = ?")
          .run(input.heard.upTo, this.next('rev'), input.heard.message, input.place ?? MAIN);
      }
      input.files.forEach((file, position) => {
        const claimed = this.db
          .query('UPDATE files SET message = ?, position = ? WHERE id = ? AND message IS NULL')
          .run(input.id, position, file);
        if (claimed.changes !== 1) throw new MissingFile(file);
        const { text, name } = this.db.query('SELECT text, name FROM files WHERE id = ?').get(file) as {
          text: string;
          name: string;
        };
        this.indexFile(file, name, text);
      });
      this.index(input.id, input.text);
      const run = this.startRun(input.id, input.tz);
      return { message: this.message(input.id)!, run };
    })();
  }

  /** Adds a finished message that isn't an answer: a task or change for a worker, or a worker's news for the main conversation. */
  post(input: { place: string; author: 'chat' | 'main'; text: string; subject?: string; worker?: string; model?: string; pictures?: string[]; told?: string; tells?: Tells; because?: string; cards?: Card[] }): Message {
    return this.db.transaction(() => {
      const id = crypto.randomUUID();
      this.db
        .query(
          `INSERT INTO messages (id, ord, rev, at, place, author, text, state, subject, worker, model, told, tells, because, cards)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          this.next('ord'),
          this.next('rev'),
          this.now(),
          input.place,
          input.author,
          input.text,
          input.subject ?? null,
          input.worker ?? null,
          input.model ?? null,
          input.told ?? null,
          input.tells ?? null,
          input.because ?? null,
          input.cards?.length ? JSON.stringify(input.cards) : null,
        );
      input.pictures?.forEach((picture, position) => this.db.query('INSERT INTO message_pictures VALUES (?, ?, ?)').run(id, position, picture));
      this.index(id, input.text);
      return this.message(id)!;
    })();
  }

  /** Keeps what they said to the last thing this worker asked them, next to the question. */
  settle(worker: string, words: string): Message | null {
    const row = this.db
      .query(
        `UPDATE messages SET settled = ?, rev = ? WHERE settled IS NULL
         AND id = (SELECT id FROM messages WHERE worker = ? AND tells = 'asks' ORDER BY ord DESC LIMIT 1) RETURNING id`,
      )
      .get(words.trim().slice(0, MOST_SETTLED), this.next('rev'), worker) as { id: string } | null;
    return row && this.message(row.id);
  }

  /** Whether the app around Paper Aero posted this already. */
  hasTold(id: string): boolean {
    return this.db.query('SELECT 1 FROM messages WHERE told = ?').get(id) !== null;
  }

  /** Puts photos under an answer, instead of any that were there. */
  showPictures(message: string, pictures: string[]): void {
    this.db.transaction(() => {
      this.db.query('DELETE FROM message_pictures WHERE message = ?').run(message);
      pictures.forEach((picture, position) => this.db.query('INSERT INTO message_pictures VALUES (?, ?, ?)').run(message, position, picture));
    })();
  }

  /** Marks a message as changed, so every device picks it up again. */
  touch(id: string): Message | null {
    this.db.query('UPDATE messages SET rev = ? WHERE id = ?').run(this.next('rev'), id);
    return this.message(id);
  }

  unreadByNotes(): string[] {
    const rows = this.db.query("SELECT id FROM messages WHERE author = 'me' AND notes_read = 0 ORDER BY ord").all();
    return (rows as { id: string }[]).map(({ id }) => id);
  }

  markReadByNotes(id: string): void {
    this.db.query('UPDATE messages SET notes_read = 1 WHERE id = ?').run(id);
  }

  setting(name: string): string | null {
    const row = this.db.query('SELECT value FROM settings WHERE name = ?').get(name) as { value: string } | null;
    return row?.value ?? null;
  }

  settingsNamed(start: string): { name: string; value: string }[] {
    return this.db.query('SELECT name, value FROM settings WHERE substr(name, 1, length(?1)) = ?1 ORDER BY rowid').all(start) as { name: string; value: string }[];
  }

  saveSetting(name: string, value: string | null): void {
    if (value === null) this.db.query('DELETE FROM settings WHERE name = ?').run(name);
    else {
      this.db
        .query('INSERT INTO settings VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value')
        .run(name, value);
    }
  }

  startRun(question: string, tz: string): Run {
    const run: Run = { id: crypto.randomUUID(), question, answer: null, tz };
    this.db
      .query(`INSERT INTO runs (id, question, state, tz, started) VALUES (?, ?, 'working', ?, ?)`)
      .run(run.id, question, tz, this.now());
    return run;
  }

  lastRun(question: string): Run | null {
    return this.db
      .query('SELECT id, question, answer, tz FROM runs WHERE question = ? ORDER BY started DESC, rowid DESC LIMIT 1')
      .get(question) as Run | null;
  }

  workingRuns(): Run[] {
    return this.db
      .query("SELECT id, question, answer, tz FROM runs WHERE state = 'working' ORDER BY started, rowid")
      .all() as Run[];
  }

  /** The answer takes its place in the conversation when its first words arrive. */
  beginAnswer(run: Run, subject: string | null, model: string | null): Message {
    return this.db.transaction(() => {
      const id = crypto.randomUUID();
      const { place } = this.message(run.question)!;
      this.db
        .query(
          `INSERT INTO messages (id, ord, rev, at, place, author, text, state, reply_to, subject, model)
           VALUES (?, ?, ?, ?, ?, 'chat', '', 'writing', ?, ?, ?)`,
        )
        .run(id, this.next('ord'), this.next('rev'), this.now(), place, run.question, subject, model);
      this.db.query('UPDATE runs SET answer = ? WHERE id = ?').run(id, run.id);
      return this.message(id)!;
    })();
  }

  /** Gives an answer its subject when the model left it out. One that has a subject keeps it. */
  nameAnswer(id: string, subject: string): Message | null {
    const named = this.db
      .query('UPDATE messages SET subject = ?, rev = ? WHERE id = ? AND subject IS NULL')
      .run(subject, this.next('rev'), id);
    return named.changes ? this.message(id) : null;
  }

  writeAnswer(id: string, text: string): void {
    this.db.query('UPDATE messages SET text = ?, rev = ? WHERE id = ?').run(text, this.next('rev'), id);
  }

  /** Closes a run, its answer and its question together, and returns the messages that changed. */
  endRun(
    run: Run,
    end: {
      state: 'done' | 'stopped' | 'failed' | 'replaced';
      text?: string;
      error?: string;
      model?: string;
      tokensIn?: number;
      tokensOut?: number;
    },
  ): Message[] {
    return this.db.transaction(() => {
      const closed = this.db
        .query(
          `UPDATE runs SET state = ?, ended = ?, model = ?, tokens_in = ?, tokens_out = ? WHERE id = ? AND state = 'working'`,
        )
        .run(end.state, this.now(), end.model ?? null, end.tokensIn ?? 0, end.tokensOut ?? 0, run.id);
      if (closed.changes !== 1) return [];
      const { answer } = this.db.query('SELECT answer FROM runs WHERE id = ?').get(run.id) as { answer: string | null };
      if (answer) {
        const text = end.text ?? this.message(answer)!.text;
        this.db
          .query('UPDATE messages SET text = ?, state = ?, error = ?, rev = ? WHERE id = ?')
          .run(text, end.state, end.error ?? null, this.next('rev'), answer);
        if (end.state === 'done' || end.state === 'stopped') this.index(answer, text);
      }
      const questionState = end.state === 'done' || end.state === 'replaced' ? 'answered' : end.state;
      this.db
        .query('UPDATE messages SET state = ?, error = ?, rev = ? WHERE id = ?')
        .run(questionState, end.error ?? null, this.next('rev'), run.question);
      return [run.question, answer].flatMap((id) => (id ? [this.message(id)!] : []));
    })();
  }

  /** Starts an answer over, keeping its place. Used after a restart and for Try again. */
  reopen(question: string, tz: string): { run: Run; changed: Message[] } | null {
    return this.db.transaction(() => {
      const asked = this.message(question);
      if (!asked || asked.author !== 'me' || !['stopped', 'failed'].includes(asked.state)) return null;
      const previous = this.lastRun(question);
      const run = this.startRun(question, tz);
      if (previous?.answer) {
        this.db
          .query("UPDATE messages SET state = 'replaced', rev = ? WHERE id = ?")
          .run(this.next('rev'), previous.answer);
        this.unindex(previous.answer);
      }
      this.db
        .query("UPDATE messages SET state = 'answering', error = NULL, rev = ? WHERE id = ?")
        .run(this.next('rev'), question);
      const changed = [question, previous?.answer].flatMap((id) => (id ? [this.message(id)!] : []));
      return { run, changed };
    })();
  }

  addFile(file: FileInfo & { text: string }): FileInfo {
    this.db
      .query(
        `INSERT INTO files (id, name, kind, mime, bytes, pages, text, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(file.id, file.name, file.kind, file.mime, file.bytes, file.pages, file.text, this.now());
    return this.file(file.id)!;
  }

  file(id: string): (FileInfo & { text: string }) | null {
    return this.db.query(`SELECT ${FILE_COLUMNS}, text FROM files WHERE id = ?`).get(id) as
      | (FileInfo & { text: string })
      | null;
  }

  draft(place = MAIN): Draft {
    const row = this.db.query('SELECT text, files, rev FROM drafts WHERE place = ?').get(place) as {
      text: string;
      files: string;
      rev: number;
    } | null;
    if (!row) return { place, text: '', files: [], rev: 0 };
    const files = (JSON.parse(row.files) as string[]).flatMap((id) => {
      const file = this.db.query(`SELECT ${FILE_COLUMNS} FROM files WHERE id = ? AND message IS NULL`).get(id);
      return file ? [file as FileInfo] : [];
    });
    return { place, text: row.text, files, rev: row.rev };
  }

  drafts(): Draft[] {
    const rows = this.db.query('SELECT place FROM drafts').all() as { place: string }[];
    return rows.map(({ place }) => this.draft(place));
  }

  saveDraft(text: string, files: string[], place = MAIN): Draft {
    this.db
      .query(
        `INSERT INTO drafts VALUES (?, ?, ?, ?)
         ON CONFLICT (place) DO UPDATE SET text = excluded.text, files = excluded.files, rev = excluded.rev`,
      )
      .run(place, text, JSON.stringify(files), this.next('rev'));
    return this.draft(place);
  }

  /** What has all of these words, or another name in place of one. */
  search(text: string | Named[], limit: number): Hit[] {
    const parts = named(text).map(({ words, others }) => ({ words: words.map((word) => `${quoted(word)}*`), others: others.map(quoted) }));
    const all = parts.map(({ words, others }) => (others.length ? `((${words.join(' AND ')}) OR ${others.join(' OR ')})` : words.join(' AND '))).join(' AND ');
    if (!all) return [];
    const hits = this.match(all, "found.kind IN ('message', 'file')", [], 18, limit);
    const any = parts.flatMap(({ words, others }) => [...words, ...others]).join(' OR ');
    const files = hits.flatMap(({ fileId }) => fileId ?? []);
    const places = new Map(files.length ? this.places(any, files, 0, files.length, 18, 1).map((hit) => [hit.fileId, hit]) : []);
    return hits.map((hit) => {
      const place = places.get(hit.fileId);
      return place ? { ...hit, from: place.from, snippet: place.snippet } : hit;
    });
  }

  /** Where a document says something about this text, from this character on, the likeliest place first. */
  placesIn(file: string, text: string | Named[], from: number, limit: number): Hit[] {
    const query = anyOf(named(text));
    return query ? this.places(query, [file], from, limit, 48, limit) : [];
  }

  private places(query: string, files: string[], from: number, limit: number, words: number, each: number): Hit[] {
    return this.match(query, "found.kind = 'piece' AND found.id IN (SELECT value FROM json_each(?)) AND found.start >= ?", [JSON.stringify(files), from], words, limit, { each, all: limit });
  }

  /**
   * What was said before `ord` that shares any telling word with this text, or uses another name for what it's about.
   * Documents can be from later on, before `filesBefore`. They leave half of the places to what was said.
   */
  related(text: string | Named[], ord: number, limit: number, filesBefore = ord): Hit[] {
    const query = anyOf(named(text));
    const before = "found.kind != 'file' AND m.ord < CASE found.kind WHEN 'message' THEN ? ELSE ? END";
    return query ? this.match(query, before, [ord, filesBefore], 48, limit, { each: PLACES_IN_ONE, all: Math.ceil(limit / 2) }) : [];
  }

  /** The words at one place, as if they were found there. */
  hitAt(row: number, start: number, length: number): Hit | null {
    const hit = this.db
      .query(
        `SELECT ${HIT}, CASE found.kind WHEN 'piece' THEN found.start + ?1 END AS "from", found.text AS snippet
         FROM ${FOUND_WHERE_SAID} WHERE found.rowid = ?2 AND m.state != 'replaced'`,
      )
      .get(start, row) as Hit | null;
    if (!hit) return null;
    const text = hit.snippet.slice(start, start + length);
    const whole = `${start ? '…' : ''}${text.trim()}${start + length < hit.snippet.length ? '…' : ''}`;
    return { ...hit, told: Boolean(hit.told), snippet: hit.told ? unescaped(whole) : whole };
  }

  /** The best first. From documents it takes at most so many places in each, and in all of them together. */
  private match(query: string, where: string, values: (string | number)[], words: number, limit: number, inFiles = { each: 1, all: limit }): Hit[] {
    const picked: { row: number; id: string; kind: string; start: number }[] = [];
    const found = this.db
      .query(
        `SELECT found.rowid AS row, found.id, found.kind, found.start
         FROM ${FOUND_WHERE_SAID}
         WHERE found MATCH ? AND m.state != 'replaced' AND ${where}
         ORDER BY bm25(found)`,
      )
      .iterate(query, ...values) as Iterable<(typeof picked)[number]>;
    for (const each of found) {
      const same = picked.filter(({ id }) => id === each.id);
      const fits =
        each.kind === 'message' ||
        (same.length < inFiles.each &&
          picked.filter(({ kind }) => kind !== 'message').length < inFiles.all &&
          same.every(({ kind, start }) => each.kind === 'piece' && (kind !== 'piece' || Math.abs(start - each.start) >= PIECE)));
      if (fits && picked.push(each) === limit) break;
    }
    const describe = this.db.query(
      `SELECT ${HIT},
              CASE found.kind WHEN 'piece' THEN found.start END AS "from",
              snippet(found, 3, char(2), char(3), '…', ?) AS snippet
       FROM ${FOUND_WHERE_SAID}
       WHERE found MATCH ? AND found.rowid = ?`,
    );
    return picked.map(({ row }) => {
      const hit = describe.get(words, query, row) as Hit;
      return { ...hit, told: Boolean(hit.told), snippet: hit.told ? unescaped(hit.snippet) : hit.snippet };
    });
  }

  private index(id: string, text: string): void {
    this.unindex(id);
    if (text) this.db.query("INSERT INTO found (kind, id, start, text) VALUES ('message', ?, 0, ?)").run(id, text);
  }

  private indexFile(id: string, name: string, text: string): void {
    this.unindex(id);
    const add = this.db.query('INSERT INTO found (kind, id, start, text) VALUES (?, ?, ?, ?)');
    inFound(name, text).forEach((row) => add.run(row.kind, id, row.start, row.text));
  }

  private unindex(id: string): void {
    const rows = this.db.query('SELECT rowid AS row FROM found WHERE id = ?').all(id) as { row: number }[];
    rows.forEach(({ row }) => {
      this.db.query('DELETE FROM meanings WHERE row = ?').run(row);
      this.db.query('DELETE FROM found WHERE rowid = ?').run(row);
    });
  }
}

export class MissingFile extends Error {
  constructor(readonly file: string) {
    super(`The file ${file} hasn't arrived yet.`);
  }
}
