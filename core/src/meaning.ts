import { PIECE, piecesOf } from './pieces.ts';
import { PLACES_IN_ONE, type Hit, type Store } from './store.ts';

/** Turns texts into rows of numbers, which are close to each other when the texts mean about the same. */
export interface Meaning {
  /** Which model it is. When another one takes its place, everything is read again. */
  name: string;
  /** One row for each text, in the same order. `question` is something looked for, `said` is where it could be. */
  of: (texts: string[], as: 'question' | 'said', signal: AbortSignal) => Promise<ArrayLike<number>[]>;
}

/** Some models were made to be told which of the two it is, in these words. */
const TOLD: [RegExp, Record<'question' | 'said', string>][] = [
  [/embedding-?gemma/i, { question: 'task: search result | query: ', said: 'title: none | text: ' }],
  [/nomic-embed/i, { question: 'search_query: ', said: 'search_document: ' }],
  [/(^|[/-])e5-/i, { question: 'query: ', said: 'passage: ' }],
  [/qwen3-embedding/i, { question: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:', said: '' }],
];

/** A model at any server that speaks the OpenAI embeddings format, Ollama included. */
export function meaningFrom({ url, model, key }: { url: string; model: string; key?: string | undefined }): Meaning {
  const told = TOLD.find(([name]) => name.test(model))?.[1];
  return {
    name: model,
    async of(texts, as, signal) {
      const response = await fetch(`${url.trim().replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        // Following one could take the key, or the words, somewhere nobody chose.
        redirect: 'error',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, input: texts.map((text) => (told?.[as] ?? '') + text), encoding_format: 'float' }),
        signal,
      });
      if (!response.ok) throw new Error(`The model for meaning answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const { data } = (await response.json()) as { data?: { index?: number; embedding: number[] }[] };
      return (data ?? []).toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(({ embedding }) => embedding);
    },
  };
}

/** What an answer shows of a place, so also how much is read at once. */
const LENGTH = 700;
const AT_ONCE = 16;
/** Somebody waits for the answer, and words alone do too. */
const WAIT_MS = 1_500;
const READ_MS = 120_000;
const AGAIN_MS = 60_000;
const BUSY_MS = 200;
/** How far something has to stand out from everything else that was said, in standard deviations. */
const STANDS_OUT = 3.75;
/** With less than this nothing can stand out, and a model sees most of it anyway. */
const FEW = 30;

interface Vector {
  numbers: Int8Array;
  length: number;
}

/** Finds what means about the same in other words. It reads what was said while nobody waits for an answer. */
export class Meanings {
  private reading: Promise<void> | null = null;
  private more = false;
  private again: ReturnType<typeof setTimeout> | undefined;
  private readonly closed = new AbortController();
  /** Not asked before this time, because it couldn't. */
  private restsUntil = 0;
  /** It's taking long, such as when it has to be loaded first. Nobody waits for it twice. */
  private isLate = false;

  constructor(
    private readonly store: Store,
    private readonly meaning: Meaning | null,
    private readonly isBusy: () => boolean,
    private readonly againMs = AGAIN_MS,
  ) {}

  private get db() {
    return this.store.db;
  }

  /** Reads what is new, or everything when the model is. */
  catchUp(): void {
    if (!this.meaning || this.closed.signal.aborted) return;
    this.more = true;
    if (this.reading) return;
    clearTimeout(this.again);
    const { meaning } = this;
    // What was just said is to be answered first, and only counts as being answered in a moment.
    this.reading = Bun.sleep(0)
      .then(() => this.readAll(meaning))
      .catch((error: unknown) => {
        if (this.closed.signal.aborted) return;
        console.error('Reading for meaning failed:', error instanceof Error ? error.message : error);
        this.again = setTimeout(() => this.catchUp(), this.againMs);
      })
      .finally(() => (this.reading = null));
  }

  async idle(): Promise<void> {
    await this.reading;
  }

  close(): void {
    this.closed.abort();
    clearTimeout(this.again);
  }

  /** Null when there is no model, or it doesn't answer in time. Then there are still the words. */
  async understand(text: string): Promise<Vector | null> {
    if (!this.meaning || this.isLate || Date.now() < this.restsUntil || !text.trim()) return null;
    let isDone = false;
    const asked = this.ask(this.meaning, [text.slice(0, 2_000)], 'question')
      .then(([vector]) => vector!)
      .catch(() => {
        this.restsUntil = Date.now() + this.againMs;
        return null;
      })
      .finally(() => {
        isDone = true;
        this.isLate = false;
      });
    const late = Bun.sleep(WAIT_MS).then(() => {
      if (!isDone) this.isLate = true;
      return null;
    });
    return Promise.race([asked, late]);
  }

  /** What was said before `ord` that is close in meaning, the closest first. Documents can be from before `filesBefore`. */
  near(asked: Vector, ord: number, limit: number, filesBefore = ord): Hit[] {
    const rows = this.db.query('SELECT row, start, numbers FROM meanings WHERE model = ?').values(this.meaning!.name) as [number, number, Uint8Array][];
    const all = rows.flatMap(([row, start, bytes]) => (bytes.byteLength === asked.numbers.length ? [{ row, start, close: closeness(asked, bytes) }] : []));
    if (all.length < FEW) return [];
    // How far things usually are apart is told by the farther half, which what the question is about hardly moves.
    const sorted = Float64Array.from(all, ({ close }) => close).sort();
    const farther = sorted.subarray(0, Math.ceil(sorted.length / 2));
    const usual = farther.at(-1)!;
    const deviation = Math.sqrt(farther.reduce((sum, close) => sum + (close - usual) ** 2, 0) / farther.length);
    const likely = all.filter(({ close }) => close > usual + STANDS_OUT * deviation).sort((a, b) => b.close - a.close);
    const hits: Hit[] = [];
    for (const { row, start } of likely) {
      if (hits.length === limit) break;
      const hit = this.store.hitAt(row, start, LENGTH);
      if (!hit || hit.ord >= (hit.fileId ? filesBefore : ord)) continue;
      const fromFiles = hits.filter(({ fileId }) => fileId);
      const same = fromFiles.filter(({ fileId }) => fileId === hit.fileId);
      const fits = hit.fileId
        ? fromFiles.length < limit / 2 && same.length < PLACES_IN_ONE && same.every(({ from }) => Math.abs(from! - hit.from!) >= PIECE)
        : hits.every(({ message, fileId }) => fileId || message !== hit.message);
      if (fits) hits.push(hit);
    }
    return hits;
  }

  /** Never waits longer than it may, also when what the app handed in doesn't listen to that. */
  private async ask(meaning: Meaning, texts: string[], as: 'question' | 'said'): Promise<Vector[]> {
    const signal = AbortSignal.any([this.closed.signal, AbortSignal.timeout(READ_MS)]);
    signal.throwIfAborted();
    const ended = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const rows = await Promise.race([meaning.of(texts, as, signal), ended]);
    if (rows.length !== texts.length) throw new Error(`It gave ${rows.length} rows of numbers for ${texts.length} texts.`);
    return rows.map(pack);
  }

  /** What each of these means. Null for one that it can't read though it reads others, so that this one doesn't hold up the rest. */
  private async understandAll(meaning: Meaning, texts: string[]): Promise<(Vector | null)[]> {
    try {
      return await this.ask(meaning, texts, 'said');
    } catch {
      await this.ask(meaning, ['Hello'], 'said');
      const each: (Vector | null)[] = [];
      for (const text of texts) each.push(await this.ask(meaning, [text], 'said').then(([vector]) => vector!, () => null));
      // When none could be read after all, it went off in between.
      if (each.every((vector) => !vector)) await this.ask(meaning, ['Hello'], 'said');
      return each;
    }
  }

  private async readAll(meaning: Meaning): Promise<void> {
    this.db.query('DELETE FROM meanings WHERE model != ?').run(meaning.name);
    while (this.more) {
      this.more = false;
      for (let unread = this.unread(); unread.length; unread = this.unread()) {
        const pieces = unread.flatMap(({ row, text }) => piecesOf(text, LENGTH).map((piece) => ({ row, ...piece })));
        const read: (Vector | null)[] = [];
        for (let i = 0; i < pieces.length; i += AT_ONCE) {
          while (this.isBusy() && !this.closed.signal.aborted) await Bun.sleep(BUSY_MS);
          read.push(...(await this.understandAll(meaning, pieces.slice(i, i + AT_ONCE).map(({ text }) => text))));
        }
        this.closed.signal.throwIfAborted();
        this.keep(meaning.name, unread, pieces.map(({ row, start }, i) => ({ row, start, numbers: read[i]?.numbers ?? new Int8Array() })));
      }
    }
  }

  private unread(): { row: number; text: string }[] {
    return this.db
      .query("SELECT rowid AS row, text FROM found WHERE kind IN ('message', 'piece') AND rowid NOT IN (SELECT row FROM meanings) ORDER BY rowid DESC LIMIT ?")
      .all(AT_ONCE) as { row: number; text: string }[];
  }

  private keep(model: string, texts: { row: number; text: string }[], pieces: { row: number; start: number; numbers: Int8Array }[]): void {
    this.db.transaction(() => {
      // It can have been taken away while it was being read, and its number given to something else.
      const same = new Set(texts.filter(({ row, text }) => (this.db.query('SELECT text FROM found WHERE rowid = ?').get(row) as { text: string } | null)?.text === text).map(({ row }) => row));
      const add = this.db.query('INSERT INTO meanings (row, start, model, numbers) VALUES (?, ?, ?, ?)');
      pieces.filter(({ row }) => same.has(row)).forEach(({ row, start, numbers }) => add.run(row, start, model, numbers));
    })();
  }
}

/** One byte for each number is as good for telling what is close, and takes a quarter of the room. */
function pack(row: ArrayLike<number>): Vector {
  const most = Array.from(row).reduce((most, each) => Math.max(most, Math.abs(each)), 0);
  if (!(most > 0 && most < Infinity)) throw new Error('The model for meaning gave no numbers.');
  const numbers = Int8Array.from(row, (each) => Math.round((each / most) * 127));
  return { numbers, length: Math.sqrt(numbers.reduce((sum, each) => sum + each * each, 0)) };
}

function closeness({ numbers, length }: Vector, bytes: Uint8Array): number {
  const other = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let product = 0;
  let square = 0;
  for (let i = 0; i < other.length; i++) {
    product += numbers[i]! * other[i]!;
    square += other[i]! * other[i]!;
  }
  return product / (length * Math.sqrt(square));
}
