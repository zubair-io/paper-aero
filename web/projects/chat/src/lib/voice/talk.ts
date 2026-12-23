import { readyToSpeak } from './speakable';
import type { Voice, VoiceEvents } from './voice';

export type Mood = 'off' | 'waking' | 'listening' | 'hearing' | 'thinking' | 'speaking';

/** An answer as far as it has been written. */
export interface Reply {
  id: string;
  text: string;
  done: boolean;
  failed: boolean;
}

/** The conversation, as talking needs it. */
export interface Talker {
  /** Sends what was said, and how much of the answer it spoke over had been read out. Returns its id. */
  send(text: string, heard?: Heard): Promise<string>;
  /** The answer to a message, once one has started. */
  reply(question: string): Reply | null;
}

/** How far into an answer, in characters of its text, the person had heard when they spoke over it. */
export interface Heard {
  message: string;
  upTo: number;
}

/** Sounds that keep a conversation going without asking for anything. */
const BACKCHANNEL = new Set([
  'mm',
  'mmm',
  'mhm',
  'mm-hmm',
  'mm hmm',
  'uh-huh',
  'uh huh',
  'hmm',
  'yeah',
  'yep',
  'yes',
  'ok',
  'okay',
  'right',
  'sure',
  'i see',
  'got it',
  'cool',
  'nice',
  'oh',
  'ah',
  'uh',
  'um',
]);
const HUSH = new Set(['stop', 'wait', 'hold on', 'hang on', 'pause', 'quiet', 'shush', 'be quiet', 'enough']);
/** Words heard while speaking that are mostly what was just said are the speaker, not the person. */
const ECHO_SHARE = 0.6;
const REMEMBERED = 3;
/** How long after it stops speaking its own words can still reach the microphone. */
const ECHO_TAIL_MS = 1500;
const FAILED = "That didn't work. The chat says why.";

export interface TalkState {
  mood: Mood;
  /** The last thing the person said. */
  heard: string;
  /** What is being spoken now. */
  saying: string;
  loading: number | null;
  problem: string | null;
}

/**
 * One spoken conversation. It sends what it hears to the chat, speaks the answer a sentence at a time
 * as it's written, and stops when the person talks over it. What it heard then goes in as the next
 * message, which the chat treats as a correction of the answer still being written.
 */
export class Talk {
  private state: TalkState = { mood: 'off', heard: '', saying: '', loading: null, problem: null };
  private question: string | null = null;
  private spokenUpTo = 0;
  private finished = false;
  /** Sentences given to the voice and not yet said in full. */
  private pending: string[] = [];
  /** Where in the answer each pending sentence ends, for the last sentence of each piece. */
  private ends: (number | null)[] = [];
  /** Sentences cut off by the person, kept in case it was only an "mm". */
  private held: string[] = [];
  private heldEnds: (number | null)[] = [];
  private answer: string | null = null;
  /** How much of the answer has been read out in full. */
  private heardUpTo = 0;
  private recent: string[] = [];
  private interrupted = false;
  private quietAt = 0;

  constructor(
    private readonly voice: Voice,
    private readonly talker: Talker,
    private readonly changed: (state: TalkState) => void,
  ) {}

  get now(): TalkState {
    return this.state;
  }

  async begin(): Promise<void> {
    this.set({ mood: 'waking', problem: null });
    const events: VoiceEvents = {
      loading: (share) => this.set({ loading: share }),
      ready: () => this.set({ mood: 'listening', loading: null }),
      speechStarted: () => this.speechStarted(),
      speechHeld: () => this.speechHeld(),
      heard: (text) => void this.heard(text),
      said: (sentence) => this.said(sentence),
      quiet: () => this.quiet(),
      problem: (text) => this.set({ problem: text }),
    };
    try {
      await this.voice.begin(events);
    } catch (error) {
      this.set({ mood: 'off', problem: error instanceof Error ? error.message : String(error) });
    }
  }

  end(): void {
    this.voice.end();
    this.question = null;
    this.clear();
    this.set({ mood: 'off', saying: '' });
  }

  /** Call whenever the conversation changes, so new words of the answer get spoken. */
  refresh(): void {
    if (!this.question || this.finished) return;
    const reply = this.talker.reply(this.question);
    if (!reply) return;
    const { said, upTo } = reply.failed
      ? { said: [FAILED], upTo: reply.text.length }
      : readyToSpeak(reply.text, this.spokenUpTo, reply.done);
    this.answer = reply.id;
    this.spokenUpTo = upTo;
    this.finished = reply.done || reply.failed;
    said.forEach((sentence, i) => this.speak(sentence, i === said.length - 1 ? upTo : null));
    if (this.finished && !this.pending.length && this.state.mood === 'thinking')
      this.set({ mood: 'listening' });
  }

  /** Says something that isn't part of an answer, such as a worker waiting for a yes on the screen. */
  tell(sentence: string): void {
    if (this.state.mood === 'off' || this.state.mood === 'waking') return;
    this.speak(sentence, null);
  }

  private speak(sentence: string, end: number | null): void {
    this.pending = [...this.pending, sentence];
    this.ends = [...this.ends, end];
    this.voice.say(sentence);
    if (this.state.mood !== 'hearing') this.set({ mood: 'speaking', saying: this.pending[0] ?? '' });
  }

  private speechStarted(): void {
    if (this.state.mood === 'listening' || this.state.mood === 'thinking') this.set({ mood: 'hearing' });
  }

  private speechHeld(): void {
    if (!this.pending.length) return this.set({ mood: 'hearing' });
    this.held = this.pending;
    this.heldEnds = this.ends;
    this.pending = [];
    this.ends = [];
    this.interrupted = true;
    this.voice.hush();
    this.set({ mood: 'hearing', saying: '' });
  }

  private async heard(raw: string): Promise<void> {
    const text = raw.trim();
    const words = normalise(text);
    const wasInterrupted = this.interrupted;
    this.interrupted = false;
    if (!words || this.isEcho(words, wasInterrupted)) return this.carryOn(wasInterrupted);
    if (BACKCHANNEL.has(words)) return this.carryOn(wasInterrupted);
    if (HUSH.has(words)) {
      this.voice.hush();
      this.clear();
      this.question = null;
      return this.set({ mood: 'listening', heard: text, saying: '' });
    }
    const cutShort = this.answer !== null && (this.pending.length > 0 || this.held.length > 0);
    const heard = cutShort ? { message: this.answer!, upTo: this.heardUpTo } : undefined;
    this.voice.hush();
    this.clear();
    this.question = null;
    this.set({ mood: 'thinking', heard: text, saying: '' });
    try {
      const id = await this.talker.send(text, heard);
      this.question = id;
      this.answer = null;
      this.heardUpTo = 0;
      this.spokenUpTo = 0;
      this.finished = false;
      this.refresh();
    } catch (error) {
      this.set({ mood: 'listening', problem: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Picks up where it was cut off, or goes back to whatever it was doing. */
  private carryOn(wasInterrupted: boolean): void {
    if (wasInterrupted && this.held.length) {
      const again = this.held;
      const againEnds = this.heldEnds;
      this.held = [];
      this.heldEnds = [];
      this.set({ mood: 'speaking' });
      again.forEach((sentence, i) => this.speak(sentence, againEnds[i] ?? null));
      return;
    }
    const mood = this.pending.length
      ? 'speaking'
      : this.question && !this.finished
        ? 'thinking'
        : 'listening';
    this.set({ mood });
  }

  private said(sentence: string): void {
    this.recent = [...this.recent, normalise(sentence)].slice(-REMEMBERED);
    const end = this.ends[0];
    if (end != null) this.heardUpTo = end;
    this.pending = this.pending.slice(1);
    this.ends = this.ends.slice(1);
    if (this.state.mood === 'speaking') this.set({ saying: this.pending[0] ?? '' });
  }

  private quiet(): void {
    this.pending = [];
    this.ends = [];
    this.quietAt = Date.now();
    if (this.state.mood !== 'speaking') return;
    this.set({ mood: this.question && !this.finished ? 'thinking' : 'listening', saying: '' });
  }

  private isEcho(words: string, wasInterrupted: boolean): boolean {
    const speakingLately =
      wasInterrupted || this.pending.length > 0 || Date.now() - this.quietAt < ECHO_TAIL_MS;
    if (!speakingLately) return false;
    const spoken = new Set(
      [...this.recent, ...this.held.map(normalise), ...this.pending.map(normalise)].flatMap((s) =>
        s.split(' '),
      ),
    );
    const heard = words.split(' ');
    return spoken.size > 0 && heard.filter((word) => spoken.has(word)).length / heard.length >= ECHO_SHARE;
  }

  private clear(): void {
    this.pending = [];
    this.ends = [];
    this.held = [];
    this.heldEnds = [];
  }

  private set(change: Partial<TalkState>): void {
    this.state = { ...this.state, ...change };
    this.changed(this.state);
  }
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
