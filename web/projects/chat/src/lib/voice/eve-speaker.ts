import type { FromEve, ToEve } from './eve-messages';
import type { Speaker } from './speaker';

const RATE = 24_000;
const FILES = 'kyutai/pocket-tts-without-voice-cloning/languages/english_2026-10/';
const KEPT_IN = 'paper-aero-eve';
/** Sound is lined up this far ahead, so a piece that comes a little late isn't heard as a gap. */
const LEAD_S = 0.08;
/** Sentences in a row that took longer to make than to say, before this device counts as too slow. */
const MOST_SLOW = 2;

export interface EveFiles {
  /** Where the app serves the program that runs the model. */
  runtime: string;
  /** Where the server hands out the speech models. */
  models: string;
  /** Fetches the way the app does, with its sign-in. */
  fetch(url: string): Promise<ArrayBuffer>;
}

interface Sentence {
  text: string;
  finished: () => void;
  isMade: boolean;
  seconds: number;
  /** The pieces that haven't been heard to the end. */
  playing: Set<AudioBufferSourceNode>;
}

/** What was still to be said, for whoever speaks from here on. */
export type Unsaid = Pick<Sentence, 'text' | 'finished'>[];

/** Speaks as Eve, a Pocket TTS voice, with everything made on this device. */
export class EveSpeaker implements Speaker {
  private readonly worker = new Worker(new URL('./eve.worker', import.meta.url), { type: 'module' });
  private readonly sentences = new Map<number, Sentence>();
  private last = 0;
  /** When what is lined up ends, on the clock of `audio`. */
  private endsAt = 0;
  private slow = 0;

  /** Whether all of it is on this device already, so that starting takes seconds and not minutes. */
  static async isHere(models: string): Promise<boolean> {
    const kept = await keptFiles();
    return !!(await kept?.match(`${models}${FILES}model.gguf`));
  }

  /** `audio` has to be started from a tap. `lost` is called when it broke and can't speak any more. */
  static async load(
    audio: AudioContext,
    files: EveFiles,
    lost: (unsaid: Unsaid) => void,
  ): Promise<EveSpeaker> {
    const [model, tokenizer, voice] = await Promise.all(
      ['model.gguf', 'tokenizer.json', 'embeddings/eve.safetensors'].map((file) =>
        fetchOnce(`${files.models}${FILES}${file}`, files.fetch),
      ),
    );
    const eve = new EveSpeaker(audio, lost);
    return new Promise((resolve, reject) => {
      eve.worker.onerror = ({ message }) => {
        reject(new Error(message));
        eve.fail();
      };
      eve.worker.onmessage = ({ data }: MessageEvent<FromEve>) => {
        if (data.type === 'ready') resolve(eve);
        else if (data.type === 'problem') {
          reject(new Error(data.text));
          eve.fail();
        } else eve.take(data);
      };
      eve.tell(
        { type: 'load', runtime: files.runtime, model: model!, tokenizer: tokenizer!, voice: voice! },
        [model!, tokenizer!, voice!],
      );
    });
  }

  private constructor(
    private readonly audio: AudioContext,
    private readonly lost: (unsaid: Unsaid) => void,
  ) {}

  /** Making sound takes longer than saying it, so it would stutter all along. */
  get isTooSlow(): boolean {
    return this.slow >= MOST_SLOW;
  }

  say(sentence: string, finished: () => void): void {
    const id = ++this.last;
    this.sentences.set(id, { text: sentence, finished, isMade: false, seconds: 0, playing: new Set() });
    this.tell({ type: 'say', id, sentence });
  }

  hush(): void {
    this.tell({ type: 'hush' });
    const playing = [...this.sentences.values()].flatMap((sentence) => [...sentence.playing]);
    this.sentences.clear();
    playing.forEach((piece) => {
      piece.disconnect();
      piece.stop();
    });
    this.endsAt = 0;
    this.resume();
  }

  pause(): void {
    void this.audio.suspend();
  }

  resume(): void {
    void this.audio.resume();
  }

  close(): void {
    this.hush();
    this.worker.terminate();
  }

  private take(message: Extract<FromEve, { type: 'sound' | 'said' }>): void {
    const sentence = this.sentences.get(message.id);
    // Hushed since.
    if (!sentence) return;
    if (message.type === 'sound') return this.play(message.id, sentence, message.samples);
    sentence.isMade = true;
    this.slow = message.ms / 1000 > sentence.seconds ? this.slow + 1 : 0;
    this.settle(message.id, sentence);
  }

  private play(id: number, sentence: Sentence, samples: Float32Array<ArrayBuffer>): void {
    const buffer = this.audio.createBuffer(1, samples.length, RATE);
    buffer.copyToChannel(samples, 0);
    const piece = this.audio.createBufferSource();
    piece.buffer = buffer;
    piece.connect(this.audio.destination);
    piece.onended = () => {
      sentence.playing.delete(piece);
      this.settle(id, sentence);
    };
    const now = this.audio.currentTime;
    const at = this.endsAt > now ? this.endsAt : now + LEAD_S;
    piece.start(at);
    this.endsAt = at + buffer.duration;
    sentence.seconds += buffer.duration;
    sentence.playing.add(piece);
  }

  private settle(id: number, sentence: Sentence): void {
    if (!sentence.isMade || sentence.playing.size || !this.sentences.delete(id)) return;
    sentence.finished();
  }

  private fail(): void {
    const unsaid = [...this.sentences.values()];
    this.close();
    this.lost(unsaid);
  }

  private tell(message: ToEve, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }
}

/** Browsers don't keep a file this big in their ordinary cache. */
async function fetchOnce(url: string, get: EveFiles['fetch']): Promise<ArrayBuffer> {
  const kept = await keptFiles();
  const here = await kept?.match(url);
  if (here) return here.arrayBuffer();
  const bytes = await get(url);
  // Without room for it, it's fetched again next time.
  await kept?.put(url, new Response(bytes)).catch(() => undefined);
  return bytes;
}

/** Null where a browser has no such place, such as in a private window. */
function keptFiles(): Promise<Cache | null> {
  return 'caches' in window ? caches.open(KEPT_IN).catch(() => null) : Promise.resolve(null);
}
