import { acknowledge, asksHowItGoes, STILL_THINKING } from './ready-lines';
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
  /** How the work is going, when that is all these words ask. Null leaves them to the chat. */
  status?(text: string): string | null;
}

/** When to fill a silence, in milliseconds. */
export interface Pace {
  /** From the end of their words to a sign that they were understood. A quick answer comes first. */
  acknowledge: number;
  /** From there to the one line that says it's still going. */
  still: number;
  /** How long it has to have been quiet before news is told. */
  gap: number;
}

const PACE: Pace = { acknowledge: 300, still: 2500, gap: 800 };

/** Something being spoken, or about to be. */
interface Line {
  text: string;
  /** Where in the answer it ends, for the last sentence of each piece. Null for the others. */
  end: number | null;
  kind: 'answer' | 'aside' | 'news';
  /** The answer it's from, when it can be read there too. */
  message?: string;
}

/** How far the reading of an answer has come. */
export interface Reading {
  /** The sentences she has started on, in order. */
  begun: readonly string[];
  /** Cut off, the rest stays unheard. */
  state: 'reading' | 'cut' | 'done';
}

/** How far into an answer, in characters of its text, the person had heard when they spoke over it. */
export interface Heard {
  message: string;
  upTo: number;
}

/** An answer that came by itself, from a message in the chat. It's read out like any other. */
export interface Told {
  message: string;
  text: string;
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
/** Of those, the ones that answer a question when one was just asked. */
const ANSWERS = new Set(['yeah', 'yep', 'yes', 'ok', 'okay', 'right', 'sure']);
const HUSH = new Set(['stop', 'wait', 'hold on', 'hang on', 'pause', 'quiet', 'shush', 'be quiet', 'enough']);
/** Words heard while speaking that are mostly what was just said are the speaker, not the person. */
const ECHO_SHARE = 0.6;
const REMEMBERED = 3;
/** How long after it stops speaking its own words can still reach the microphone. */
const ECHO_TAIL_MS = 1500;
/** After this many pauses for nothing but noise or itself, it waits to be sure before it stops. */
const MOST_FALSE_STARTS = 2;
const FAILED = "That didn't work. The chat says why.";

export interface TalkState {
  mood: Mood;
  /** The person's words that aren't in the chat: being said, on their way there, or answered without it. */
  yours: { text: string; isDone: boolean } | null;
  /** The spoken answer to those last ones. */
  told: string;
  /** What is being spoken now, or where it goes on when paused. */
  saying: string;
  /** The answers read out in this talk, by message. */
  read: Readonly<Record<string, Reading>>;
  loading: number | null;
  /** How much of the voice has arrived, while that is all it waits for. */
  voiceShare: number | null;
  /** Whose voice speaks, in words to show. */
  speaksAs: string;
  isMuted: boolean;
  /** Asked to be quiet for now. */
  isPaused: boolean;
  problem: string | null;
}

export const SILENT: TalkState = {
  mood: 'off',
  yours: null,
  told: '',
  saying: '',
  read: {},
  loading: null,
  voiceShare: null,
  speaksAs: '',
  isMuted: false,
  isPaused: false,
  problem: null,
};

/**
 * One spoken conversation. It sends what it hears to the chat, speaks the answer a sentence at a time
 * as it's written, and stops when the person talks over it. What it heard then goes in as the next
 * message, which the chat treats as a correction of the answer still being written.
 */
export class Talk {
  private state = SILENT;
  private question: string | null = null;
  /** From the end of their words until the answer starts. */
  private awaiting = false;
  private spokenUpTo = 0;
  private finished = false;
  /** Given to the voice and not yet said in full. */
  private pending: Line[] = [];
  /** Cut off by the person, or ready while they were speaking. Kept in case it was only an "mm". */
  private held: Line[] = [];
  private answer: string | null = null;
  /** How much of the answer has been read out in full. */
  private heardUpTo = 0;
  private recent: string[] = [];
  private started = new WeakSet<Line>();
  private lastSaid: Line | null = null;
  private interrupted = false;
  /** Between the start of a turn and its words. */
  private isHearing = false;
  /** Counts what was asked for, so that words still on their way know when something else came after. */
  private asked = 0;
  private paused = false;
  private falseStarts = 0;
  private quietAt = 0;
  private acknowledged: string | null = null;
  private saidStill = false;
  /** Each says what is true when its turn comes, or nothing if that has passed. */
  private news: (() => string | Told | null)[] = [];
  private silence: ReturnType<typeof setTimeout> | undefined;
  private newsTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly voice: Voice,
    private readonly talker: Talker,
    private readonly changed: (state: TalkState) => void,
    private readonly pace: Pace = PACE,
  ) {}

  get now(): TalkState {
    return this.state;
  }

  async begin(): Promise<void> {
    this.set({ ...SILENT, mood: 'waking' });
    const events: VoiceEvents = {
      loading: (share) => this.set({ loading: share }),
      voiceArriving: (voiceShare) => {
        if (this.state.mood === 'waking') this.set({ voiceShare });
      },
      ready: () => this.set({ mood: 'listening', loading: null, voiceShare: null }),
      speaksAs: (speaksAs) => this.set({ speaksAs }),
      speechStarted: () => this.speechStarted(),
      speechHeld: () => this.speechHeld(),
      speechPassed: () => this.resume(),
      hearing: (text) => this.hearing(text),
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

  /** Begins with the voice there is, instead of waiting for the right one. */
  beginWithout(): void {
    this.voice.beginWithout?.();
  }

  mute(isMuted: boolean): void {
    this.voice.mute(isMuted);
    this.set({ isMuted });
  }

  /** Goes quiet, and keeps what is left to say for when it goes on, from the start of the sentence it was in. */
  pause(): void {
    if (this.state.isPaused) return;
    const left = [...this.held, ...this.pending];
    // By the time it goes on, "let me look" is no longer true.
    this.held = this.awaiting ? left.filter(({ kind }) => kind !== 'aside') : left;
    // The turn being heard may be its own words, however late they arrive.
    if (this.isHearing && this.pending.length) this.interrupted = true;
    this.pending = [];
    this.quietAt = Date.now();
    this.hush();
    this.set({ isPaused: true });
    if (this.state.mood !== 'hearing') this.rest();
  }

  goOn(): void {
    if (!this.state.isPaused) return;
    this.held = this.held.filter(({ kind }) => kind !== 'aside');
    this.set({ isPaused: false });
    if (this.state.mood !== 'hearing') this.carryOn();
  }

  end(): void {
    this.voice.end();
    this.question = null;
    this.clear();
    this.news = [];
    this.falseStarts = 0;
    this.interrupted = false;
    this.isHearing = false;
    this.set(SILENT);
  }

  /** Something was typed instead. That comes first now, and its answer is read out too. */
  follow(question: string): void {
    if (this.state.mood === 'off' || this.isWaking) return;
    // Its last sentence may still be on its way to the microphone.
    const [cut] = [...this.held, ...this.pending];
    if (cut) this.remember(cut.text);
    if (this.pending.length) {
      this.quietAt = Date.now();
      if (this.isHearing) this.interrupted = true;
    }
    this.makeWay();
    this.set({ mood: this.state.mood === 'hearing' ? 'hearing' : 'thinking', saying: '' });
    this.startWaiting();
    this.expect(question);
    this.keepCompany();
  }

  /** Call whenever the conversation changes, so new words of the answer get spoken. */
  refresh(): void {
    if (!this.question || this.finished) return;
    const reply = this.talker.reply(this.question);
    if (!reply) return;
    const { said, upTo } = reply.failed
      ? { said: [FAILED], upTo: reply.text.length }
      : readyToSpeak(reply.text, this.spokenUpTo, reply.done);
    if (this.answer !== reply.id) this.setReading(reply.id, { begun: [], state: 'reading' });
    this.answer = reply.id;
    this.spokenUpTo = upTo;
    this.finished = reply.done || reply.failed;
    if (said.length || this.finished) this.stopWaiting();
    this.speak(
      said.map((text, i) => ({
        text,
        end: i === said.length - 1 ? upTo : null,
        kind: 'answer' as const,
        ...(reply.failed ? {} : { message: reply.id }),
      })),
    );
    this.noticeEnd();
    if (this.finished && !this.pending.length && this.state.mood === 'thinking')
      this.set({ mood: 'listening' });
  }

  /**
   * Tells something that isn't part of an answer, such as work that finished. It waits for a pause, so it
   * never talks over anyone, and `line` is asked only then, so what it says is still true.
   */
  tell(line: () => string | Told | null): void {
    if (this.state.mood === 'off' || this.state.mood === 'waking') return;
    this.news = [...this.news, line];
    this.tellNews();
  }

  /** Nothing said before it's ready is meant for the chat. */
  private get isWaking(): boolean {
    return this.state.mood === 'waking';
  }

  private tellNews(): void {
    clearTimeout(this.newsTimer);
    if (!this.news.length || this.state.isPaused || this.state.mood !== 'listening') return;
    const wait = this.pace.gap - (Date.now() - this.quietAt);
    if (wait > 0) {
      this.newsTimer = setTimeout(() => this.tellNews(), wait);
      return;
    }
    const texts: string[] = [];
    while (this.news.length) {
      const [line, ...rest] = this.news;
      const said = line!();
      if (said !== null && typeof said === 'object') {
        // An answer is told on its own, after a pause.
        if (texts.length) break;
        this.news = rest;
        return this.readOut(said);
      }
      this.news = rest;
      if (said) texts.push(said);
    }
    this.speak(texts.map((text) => ({ text, end: null, kind: 'news' })));
  }

  /** The conversation is quiet now, so this takes the place of the answer before it. */
  private readOut({ message, text }: Told): void {
    this.question = null;
    this.answer = message;
    this.heardUpTo = 0;
    this.finished = true;
    this.setReading(message, { begun: [], state: 'reading' });
    this.speak(linesOf(message, text));
    this.noticeEnd();
  }

  private speak(lines: Line[]): void {
    if (!lines.length) return;
    if (this.state.mood === 'hearing' && !this.pending.length) {
      this.held = [...this.held, ...lines];
      return;
    }
    if (this.state.isPaused) {
      this.held = [...this.held, ...lines];
      return this.rest();
    }
    this.pending = [...this.pending, ...lines];
    lines.forEach(({ text }) => this.voice.say(text));
    this.startOn(this.pending[0]);
    if (this.state.mood !== 'hearing') this.set({ mood: 'speaking', saying: this.pending[0]!.text });
  }

  private startOn(line: Line | undefined): void {
    if (!line?.message || this.started.has(line)) return;
    this.started.add(line);
    const { begun } = this.state.read[line.message]!;
    this.setReading(line.message, { begun: [...begun, line.text], state: 'reading' });
  }

  private noticeEnd(): void {
    const id = this.answer;
    if (!id || !this.finished || this.state.read[id]?.state !== 'reading') return;
    if ([...this.held, ...this.pending].some(({ message }) => message === id)) return;
    this.setReading(id, { ...this.state.read[id]!, state: 'done' });
  }

  private setReading(id: string, reading: Reading): void {
    this.set({ read: { ...this.state.read, [id]: reading } });
  }

  /** What it does while paused, and nobody speaks. */
  private rest(): void {
    this.set({
      mood: !this.held.length && this.waiting() ? 'thinking' : 'listening',
      saying: this.held[0]?.text ?? '',
    });
  }

  private speechStarted(): void {
    if (this.isWaking) return;
    this.isHearing = true;
    if (this.state.mood === 'listening' || this.state.mood === 'thinking') this.set({ mood: 'hearing' });
    if (!this.pending.length || !this.voice.pause || this.falseStarts >= MOST_FALSE_STARTS) return;
    this.paused = true;
    this.voice.pause();
  }

  private resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.voice.resume?.();
  }

  private speechHeld(): void {
    if (this.isWaking) return;
    if (!this.pending.length) return this.set({ mood: 'hearing' });
    this.held = this.pending;
    this.pending = [];
    this.interrupted = true;
    this.hush();
    this.set({ mood: 'hearing', saying: '' });
  }

  /** The turn so far. What may be its own voice, or only an "mm", isn't shown as theirs. */
  private hearing(text: string): void {
    const words = normalise(text);
    if (this.isWaking || !words || this.isEcho(words, this.interrupted)) return;
    if (BACKCHANNEL.has(words) && !(ANSWERS.has(words) && this.justAsked(words))) return;
    this.set({ yours: { text, isDone: false }, told: '' });
  }

  private async heard(raw: string): Promise<void> {
    if (this.isWaking) return;
    const text = raw.trim();
    const words = normalise(text);
    const wasInterrupted = this.interrupted;
    this.interrupted = false;
    this.isHearing = false;
    if (this.state.yours && !this.state.yours.isDone) this.set({ yours: null });
    const isAnswer = ANSWERS.has(words) && this.justAsked(words);
    if (!words || (!isAnswer && this.isEcho(words, wasInterrupted))) {
      if (this.paused || wasInterrupted) this.falseStarts++;
      return this.carryOn();
    }
    this.falseStarts = 0;
    if (BACKCHANNEL.has(words) && !isAnswer) return this.carryOn();
    if (HUSH.has(words)) {
      this.stop();
      return this.set({ mood: 'listening', yours: null, told: '', saying: '' });
    }
    const status =
      this.talker.status?.(text) ?? (this.awaiting && asksHowItGoes(text) ? STILL_THINKING : null);
    if (status) return this.answerBetween(text, status);
    const unheard = [...this.held, ...this.pending];
    // Paused, the rest was there to read.
    const cutShort =
      !this.state.isPaused && this.answer !== null && unheard.some(({ kind }) => kind === 'answer');
    const heard = cutShort ? { message: this.answer!, upTo: this.heardUpTo } : undefined;
    this.makeWay();
    const { asked } = this;
    const yours = { text, isDone: true };
    this.set({ mood: 'thinking', yours, told: '', saying: '', problem: null });
    this.startWaiting();
    this.waitFor(this.pace.acknowledge, () => this.acknowledge(text));
    try {
      const id = await this.talker.send(text, heard);
      // The chat shows them now.
      if (this.state.yours === yours) this.set({ yours: null });
      if (asked === this.asked) this.expect(id);
    } catch (error) {
      if (asked !== this.asked) return;
      this.stopWaiting();
      this.set({ mood: 'listening', problem: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Leaves the answer it was in, which can be read on in the chat. */
  private stop(): void {
    const reading = this.answer === null ? undefined : this.state.read[this.answer];
    if (reading?.state === 'reading') this.setReading(this.answer!, { ...reading, state: 'cut' });
    this.hush();
    this.clear();
    this.question = null;
    this.answer = null;
  }

  /** Drops what it was saying for something new, except news nobody has heard yet. */
  private makeWay(): void {
    // The one being said was heard to start. The rest hasn't been told yet.
    const untold = [...this.held, ...this.pending].slice(1).filter(({ kind }) => kind === 'news');
    this.news = [...untold.map((line) => () => line.text), ...this.news];
    this.stop();
  }

  private expect(question: string): void {
    this.question = question;
    this.heardUpTo = 0;
    this.spokenUpTo = 0;
    this.finished = false;
    this.refresh();
  }

  private startWaiting(): void {
    this.awaiting = true;
    this.saidStill = false;
  }

  private acknowledge(text: string): void {
    if (this.state.isPaused) return;
    const line = acknowledge(text, this.acknowledged);
    if (!line) return this.waitFor(this.pace.still, () => this.sayStill());
    this.acknowledged = line;
    this.speak([{ text: line, end: null, kind: 'aside' }]);
  }

  /** Once for each wait. Saying it again and again is worse than the silence. */
  private sayStill(): void {
    if (this.state.isPaused) return;
    this.saidStill = true;
    this.speak([{ text: STILL_THINKING, end: null, kind: 'aside' }]);
  }

  private waitFor(ms: number, then: () => void): void {
    clearTimeout(this.silence);
    this.silence = setTimeout(() => {
      if (this.awaiting && this.state.mood === 'thinking') then();
    }, ms);
  }

  private stopWaiting(): void {
    this.awaiting = false;
    clearTimeout(this.silence);
  }

  /** Answers at once, and leaves the chat's own answer as it was: still coming, or carried on with after. */
  private answerBetween(text: string, status: string): void {
    this.set({ yours: { text, isDone: true }, told: status });
    const rest = [...this.held, ...this.pending];
    this.hush();
    this.held = [{ text: status, end: null, kind: 'aside' }, ...rest];
    this.pending = [];
    this.carryOn();
  }

  /** Whether the last thing it said was a question, so that "yes" is an answer to it, and not that question heard back. */
  private justAsked(answer: string): boolean {
    const left = [...this.held, ...this.pending];
    const last = left.length ? left[0]! : this.lastSaid;
    if (left.length > 1 || last?.kind !== 'answer' || !/\?\W*$/.test(last.text)) return false;
    return !normalise(last.text).split(' ').includes(answer);
  }

  /** Picks up where it was cut off, or goes back to whatever it was doing. */
  private carryOn(): void {
    this.resume();
    if (this.state.isPaused) return this.rest();
    if (this.held.length) {
      const again = this.held;
      this.held = [];
      this.set({ mood: 'speaking' });
      return this.speak(again);
    }
    this.set({ mood: this.pending.length ? 'speaking' : this.waiting() ? 'thinking' : 'listening' });
    if (!this.pending.length) this.keepCompany();
  }

  private waiting(): boolean {
    return this.awaiting || (this.question !== null && !this.finished);
  }

  private keepCompany(): void {
    if (this.awaiting && !this.saidStill) this.waitFor(this.pace.still, () => this.sayStill());
  }

  private said(sentence: string): void {
    this.remember(sentence);
    const [line, ...rest] = this.pending;
    if (line?.end != null) this.heardUpTo = line.end;
    this.lastSaid = line ?? null;
    this.pending = rest;
    this.startOn(rest[0]);
    this.noticeEnd();
    if (this.state.mood === 'speaking') this.set({ saying: rest[0]?.text ?? '' });
  }

  private remember(sentence: string): void {
    this.recent = [...this.recent, normalise(sentence)].slice(-REMEMBERED);
  }

  private quiet(): void {
    this.pending = [];
    this.quietAt = Date.now();
    if (this.state.mood !== 'speaking') return;
    this.set({ mood: this.waiting() ? 'thinking' : 'listening', saying: '' });
    this.keepCompany();
  }

  private isEcho(words: string, wasInterrupted: boolean): boolean {
    const speakingLately =
      wasInterrupted || this.pending.length > 0 || Date.now() - this.quietAt < ECHO_TAIL_MS;
    if (!speakingLately) return false;
    const spoken = new Set(
      [...this.recent, ...[...this.held, ...this.pending].map(({ text }) => normalise(text))].flatMap((s) =>
        s.split(' '),
      ),
    );
    const heard = words.split(' ');
    return spoken.size > 0 && heard.filter((word) => spoken.has(word)).length / heard.length >= ECHO_SHARE;
  }

  private hush(): void {
    this.paused = false;
    this.voice.hush();
  }

  private clear(): void {
    this.asked++;
    this.pending = [];
    this.held = [];
    this.lastSaid = null;
    this.stopWaiting();
    clearTimeout(this.newsTimer);
  }

  private set(change: Partial<TalkState>): void {
    this.state = { ...this.state, ...change };
    this.changed(this.state);
    if (change.mood === 'listening') this.tellNews();
  }
}

/** Each sentence on its own, so that being cut off costs no more than the one she was in. */
function linesOf(message: string, text: string): Line[] {
  const { said, upTo } = readyToSpeak(text, 0, true);
  return said.map((one, i) => ({
    text: one,
    end: i === said.length - 1 ? upTo : null,
    kind: 'answer',
    message,
  }));
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
