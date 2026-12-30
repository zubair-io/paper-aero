import { unescaped } from './plain.ts';
import type { Message, Store } from './store.ts';
import { instantOf, wallOf } from './time.ts';

/** Something worth a notification. How it gets to them is up to the app around Paper Aero. */
export interface Notice {
  /** The message it is about, so the same one is never shown twice. */
  id: string;
  title: string;
  text: string;
  /** What to open: `main`, or a worker's id. */
  place: string;
  why: Why;
}

/** A worker that can't go on without them, one that is finished, what they set for this time, or something that came in. */
export type Why = 'needs_you' | 'finished' | 'set' | 'news';

export interface NoticeSettings {
  /** Whether it brings up what came in by itself. */
  speaksUp: boolean;
  /** `needed` is only what they set for a time and what can't go on without them. */
  notify: 'all' | 'needed' | 'none';
  /** Whether a notification says what happened. Off, it only says what kind of thing it is, for a screen that others may see. */
  details: boolean;
  /** No notifications between these times on their clock, such as 22:00 and 07:00. Null for none. */
  quiet: { from: string; to: string } | null;
}

const DEFAULTS: NoticeSettings = { speaksUp: true, notify: 'all', details: true, quiet: { from: '22:00', to: '07:00' } };
const SETTINGS = 'notices';
const HELD = 'notices held';
const DAY = 24 * 3_600_000;
const LONGEST_WAIT = 60_000;
/** An open page says again and again that it's being looked at, so one that vanished stops counting. */
const LOOKING_MS = 90_000;
/** What a phone shows without cutting it off. */
const MOST_WORDS = 150;
/** Shorter than this, such as "Done.", the first sentence doesn't say enough by itself. */
const FEWEST_WORDS = 20;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const PLAIN: Record<Why, string> = {
  needs_you: 'A worker can’t go on without your answer.',
  finished: 'A worker has finished its job.',
  set: 'A timer or reminder you set is due.',
  news: 'There’s news from the app.',
};

/** Decides what is worth a notification, and when. */
export class Notices {
  private readonly lookers = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly notify?: (notice: Notice) => void,
    private readonly seen?: (places: string[]) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get canNotify(): boolean {
    return this.notify !== undefined;
  }

  /** The zone they last wrote from. */
  get tz(): string {
    const row = this.store.db.query('SELECT tz FROM runs ORDER BY started DESC LIMIT 1').get() as { tz: string } | null;
    return row?.tz ?? 'UTC';
  }

  settings(): NoticeSettings {
    const kept = this.store.setting(SETTINGS);
    return kept ? { ...DEFAULTS, ...(JSON.parse(kept) as Partial<NoticeSettings>) } : DEFAULTS;
  }

  /** Null when the change makes no sense. */
  change(change: Record<string, unknown>): NoticeSettings | null {
    const next = { ...this.settings(), ...change } as NoticeSettings;
    const { speaksUp, notify, details, quiet } = next;
    const times = quiet === null || (typeof quiet === 'object' && TIME.test(String(quiet?.from)) && TIME.test(String(quiet?.to)) && quiet.from !== quiet.to);
    if (typeof speaksUp !== 'boolean' || typeof details !== 'boolean' || !['all', 'needed', 'none'].includes(notify) || !times) return null;
    this.store.saveSetting(SETTINGS, JSON.stringify({ speaksUp, notify, details, quiet: quiet && { from: quiet.from, to: quiet.to } }));
    this.keepTime();
    return this.settings();
  }

  /** This time, or the end of the quiet hours it falls in. */
  afterQuiet(at: number): number {
    const { quiet } = this.settings();
    if (!quiet) return at;
    const wall = wallOf(at, this.tz);
    const midnight = Math.floor(wall / DAY) * DAY;
    const [from, to] = [midnight + msOf(quiet.from), midnight + msOf(quiet.to)];
    if (from < to) return wall >= from && wall < to ? instantOf(to, this.tz) : at;
    return wall >= from ? instantOf(to + DAY, this.tz) : wall < to ? instantOf(to, this.tz) : at;
  }

  /**
   * A window that shows Paper Aero says so for as long as it's in front. What they see there needs no
   * notification. `places` are the conversations in view: `main`, a worker's id, both, or none on another page. Null when it stopped.
   */
  looks(window: string, places: string[] | null, ms = LOOKING_MS): void {
    if (!places) {
      this.lookers.delete(window);
      return;
    }
    this.lookers.set(window, this.now() + ms);
    this.hold([]);
    if (!places.length) return;
    try {
      this.seen?.(places);
    } catch (error) {
      console.error('Saying what was seen failed:', error);
    }
  }

  /** `brief` is what happened in one sentence, when whoever wrote the message also wrote that. */
  about(message: Message, why: Why, brief = ''): void {
    const { notify, details } = this.settings();
    if (!this.notify || notify === 'none' || (notify === 'needed' && why !== 'needs_you' && why !== 'set') || this.isLooking()) return;
    const notice: Notice = {
      id: message.id,
      title: details ? (message.subject ?? 'Paper Aero') : 'Paper Aero',
      text: details ? saying(message, why, brief) : keptBack(message, why),
      place: message.worker ?? message.place,
      why,
    };
    // They chose the time for this one themselves.
    if (why === 'set' || this.afterQuiet(this.now()) <= this.now()) return this.send(notice);
    this.hold([...this.held(), notice]);
    this.keepTime();
  }

  resume(): void {
    this.keepTime();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private isLooking(): boolean {
    const now = this.now();
    this.lookers.forEach((until, window) => until <= now && this.lookers.delete(window));
    return this.lookers.size > 0;
  }

  private send(notice: Notice): void {
    try {
      this.notify!(notice);
    } catch (error) {
      console.error('A notification failed:', error);
    }
  }

  private held(): Notice[] {
    return JSON.parse(this.store.setting(HELD) ?? '[]') as Notice[];
  }

  private hold(notices: Notice[]): void {
    if (notices.length || this.store.setting(HELD) !== null) this.store.saveSetting(HELD, notices.length ? JSON.stringify(notices) : null);
  }

  /** One notification for everything that came during the quiet hours. */
  private release(): void {
    const held = this.held();
    this.hold([]);
    const last = held.at(-1);
    if (!last || this.settings().notify === 'none') return;
    if (held.length === 1) return this.send(last);
    const { details } = this.settings();
    const needed = held.find(({ why }) => why === 'needs_you');
    this.send({
      id: last.id,
      title: details ? 'While it was quiet' : 'Paper Aero',
      text: details ? cut([...new Set(held.map(({ title }) => title))].join(', ')) : `${held.length} things came in during your quiet hours.`,
      place: 'main',
      why: (needed ?? last).why,
    });
  }

  private keepTime(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.closed || !this.notify || !this.held().length) return;
    const due = this.afterQuiet(this.now());
    if (due <= this.now()) return this.release();
    this.timer = setTimeout(() => this.keepTime(), Math.min(due - this.now(), LONGEST_WAIT));
    this.timer.unref?.();
  }
}

function msOf(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return (hours! * 60 + minutes!) * 60_000;
}

/** Why it was sent, with nothing of what it says. */
function keptBack({ tells, because }: Message, why: Why): string {
  if (tells === 'failed') return 'A worker had to stop.';
  return why === 'news' && because ? `Something in your ${because} may need you.` : PLAIN[why];
}

/** What happened, in one sentence. */
function saying({ text, told, tells }: Message, why: Why, brief: string): string {
  // What was posted for the app has every mark written out, and those count as what they are.
  const first = told ? unescaped(sentence(text)) : sentence(brief || text);
  if (why === 'needs_you') return `Needs your answer: ${first}`;
  if (why !== 'finished') return first;
  return tells === 'failed' ? first : `Finished: ${first}`;
}

/** The first sentence that says something, without the marks that make it look like something on a page. */
function sentence(text: string): string {
  const lines = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?(?<!\\)\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split('\n');
  const spoken = lines.filter((line) => !/^\s*(#{1,6}\s|\||([-*_]\s*){3,}$)/.test(line));
  const plain = (spoken.some((line) => line.trim()) ? spoken : lines)
    .map((line) =>
      line
        .replace(/^\s*(#{1,6}|[-*+>]|\d+\.)\s+/, '')
        .replace(/(?<!\\)[*_`]{1,3}(?=\S)|(?<=[^\s\\])[*_`]{1,3}/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
  // A line ends a sentence too, unless it leads up to what follows.
  const ends = [...plain.matchAll(/(?<!\b(?:[ap]\.m|Mr|Mrs|Ms|Dr|St|vs|e\.g|i\.e))[.!?…]["”’)]*(?=\s+["“‘(]?[\p{Lu}\p{N}]|$)|(?<=[^:,;])(?=\n)/gu)].map((end) => end.index + end[0].length);
  return cut(plain.slice(0, ends.find((at) => at >= FEWEST_WORDS) ?? plain.length).replaceAll('\n', ' '));
}

const cut = (text: string): string => (text.length > MOST_WORDS ? `${text.slice(0, MOST_WORDS).replace(/\s+\S*$/, '')}…` : text);
