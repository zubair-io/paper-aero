import type { EveParts } from './eve-files';
import type { FromEve, ToEve } from './eve-messages';
import type { Speaker } from './speaker';

const RATE = 24_000;
/** Sound is lined up this far ahead, so a piece that comes a little late isn't heard as a gap. */
const LEAD_S = 0.08;
/** Sentences in a row that took longer to make than to say, before this device counts as too slow. */
const MOST_SLOW = 2;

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

  /**
   * `audio` has to be started from a tap, and `runtime` is where the app serves the program that runs the
   * model. The parts go to that program. `lost` is called when it broke and can't speak any more.
   */
  static load(
    audio: AudioContext,
    runtime: string,
    { model, tokenizer, voice }: EveParts,
    lost: (unsaid: Unsaid) => void,
  ): Promise<EveSpeaker> {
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
      eve.tell({ type: 'load', runtime, model, tokenizer, voice }, [model, tokenizer, voice]);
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
