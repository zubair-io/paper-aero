import { askPatiently } from './ask-patiently';

const FILES = 'kyutai/pocket-tts-without-voice-cloning/languages/english_2026-10/';
const KEPT_IN = 'paper-aero-eve';
/** Small enough that a phone that locks its screen loses little of what had arrived. */
const PIECE = 4 * 1024 * 1024;
const TOTAL = 'x-total';

export interface EveParts {
  model: ArrayBuffer;
  tokenizer: ArrayBuffer;
  voice: ArrayBuffer;
}

/** Bytes of a file, from the place asked for, and how long the whole file is. */
export interface Piece {
  bytes: ArrayBuffer;
  total: number;
}

/** Asks for the bytes `from` up to, and without, `to`. The whole file is a fine answer to the first piece. */
export type AskForPiece = (url: string, from: number, to: number) => Promise<Piece>;

/** Eve's files on this device. They arrive once, in pieces, so a download that was cut off goes on where it was. */
export class EveFiles {
  private arriving: Promise<EveParts> | null = null;
  private arrived = 0;

  /** `models` is where the server hands out the speech models. */
  constructor(
    private readonly models: string,
    private readonly ask: AskForPiece,
    private readonly cache: () => Promise<Cache | null> = keptFiles,
  ) {}

  /** How much of her has arrived, from 0 to 1. */
  get share(): number {
    return this.arrived;
  }

  /** Whether all of her is on this device already, so that starting takes seconds and not minutes. */
  async areHere(): Promise<boolean> {
    const kept = await this.cache();
    const url = this.url('model.gguf');
    if (await kept?.match(url)) return true;
    const total = totalOf(await kept?.match(pieceOf(url, 0)));
    if (!total) return false;
    for (let from = PIECE; from < total; from += PIECE)
      if (!(await kept!.match(pieceOf(url, from)))) return false;
    return true;
  }

  /** Goes on until it's done, whoever still waits for it. Asking again meanwhile joins in. */
  load(): Promise<EveParts> {
    this.arriving ??= this.fetchAll().finally(() => (this.arriving = null));
    return this.arriving;
  }

  private async fetchAll(): Promise<EveParts> {
    const [model, tokenizer, voice] = await Promise.all([
      this.fetchOnce(this.url('model.gguf'), (share) => (this.arrived = share)),
      this.fetchOnce(this.url('tokenizer.json')),
      this.fetchOnce(this.url('embeddings/eve.safetensors')),
    ]);
    return { model, tokenizer, voice };
  }

  /** Browsers don't keep a file this big in their ordinary cache. */
  private async fetchOnce(
    url: string,
    arrived: (share: number) => void = () => undefined,
  ): Promise<ArrayBuffer> {
    const kept = await this.cache();
    const whole = await kept?.match(url);
    if (whole) return whole.arrayBuffer();
    const first = await this.piece(kept, url, 0);
    const file = new Uint8Array(first.total);
    file.set(new Uint8Array(first.bytes));
    for (let from = first.bytes.byteLength; from < first.total;) {
      arrived(from / first.total);
      const { bytes } = await this.piece(kept, url, from);
      if (!bytes.byteLength) throw new Error('Part of the voice is missing on the server.');
      file.set(new Uint8Array(bytes), from);
      from += bytes.byteLength;
    }
    arrived(1);
    return file.buffer;
  }

  private async piece(kept: Cache | null, url: string, from: number): Promise<Piece> {
    const here = await kept?.match(pieceOf(url, from));
    if (here) return { bytes: await here.arrayBuffer(), total: totalOf(here) };
    const piece = await askPatiently(() => this.ask(url, from, from + PIECE));
    const isWhole = piece.bytes.byteLength === piece.total;
    // Without room for it, it's fetched again next time.
    await kept
      ?.put(
        isWhole ? url : pieceOf(url, from),
        new Response(piece.bytes, { headers: { [TOTAL]: String(piece.total) } }),
      )
      .catch(() => undefined);
    return piece;
  }

  private url(file: string): string {
    return `${this.models}${FILES}${file}`;
  }
}

function pieceOf(url: string, from: number): string {
  return `${url}?piece=${from}-${from + PIECE}`;
}

function totalOf(kept: Response | undefined): number {
  return Number(kept?.headers.get(TOTAL) ?? 0);
}

/** Null where a browser has no such place, such as in a private window. */
function keptFiles(): Promise<Cache | null> {
  return 'caches' in window ? caches.open(KEPT_IN).catch(() => null) : Promise.resolve(null);
}
