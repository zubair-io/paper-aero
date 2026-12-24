import type { Database } from 'bun:sqlite';
import { asList, asText, type Fields } from './form.ts';
import { describeTime, instantOf, wallOf } from './time.ts';

export type Kind = 'timer' | 'reminder' | 'work';
export const REPEATS = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly'] as const;
type Repeat = (typeof REPEATS)[number];

/** Something they asked for that happens at a set time. */
export interface Later {
  id: string;
  number: number;
  kind: Kind;
  /** What to say, or for work, what to do. */
  what: string;
  /** Null when it happens once. */
  repeat: Repeat | null;
  due: number;
  tz: string;
  /** The message that asked for it. */
  question: string;
  /** The request, with what they were asked about it. */
  words: string;
  /** The same in only their own words, for a worker that reaches outside. */
  own: string;
  needs: string[];
  difficulty: number;
}

interface Row extends Omit<Later, 'needs'> {
  needs: string;
  /** When it was first due, on their clock. Repeats are counted from here, so they keep to the clock and the day. */
  first: number;
}

export const MOST_SET = 50;
const MOST_WORDS = 500;
/** A computer that slept wakes up late, so a long wait looks at the clock in between. */
const LONGEST_WAIT = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FARTHEST = 5 * 366 * DAY;
/** Later than this, it says when it should have been. */
const LATE_MS = 60_000;
const AGAIN_MS = 5 * 60_000;

export interface LaterClock {
  /** This is due at `at`, or was. Answer it with `later.ring(id)` then. A newer time replaces an older one, and null means never. */
  wakeAt(id: string, at: number | null): void;
}

/** Timers, reminders and work that wait for a time. The database is the record, so what was missed while this was off is caught up. */
export class Laters {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private readonly db: Database,
    /** Says it or starts it. False when there was no room, and then it's tried again. */
    private readonly happen: (later: Later, late: string) => boolean,
    /** Without one, this keeps the time itself. */
    private readonly clock?: LaterClock,
    private readonly now: () => number = Date.now,
  ) {}

  all(): Later[] {
    return (this.db.query('SELECT * FROM laters ORDER BY due, number').all() as Row[]).map(described);
  }

  /** Sets what the model asked for, or says what is wrong with it. */
  set(input: Fields, from: Pick<Later, 'question' | 'words' | 'own' | 'tz'>): Later | string {
    const kind = (['timer', 'reminder', 'work'] as const).find((each) => each === asText(input['kind']));
    const what = asText(input['what']).slice(0, kind === 'work' ? 4_000 : MOST_WORDS);
    if (!kind) return 'Not set. The kind is timer, reminder or work.';
    if (!what && kind !== 'timer') return 'Not set. Say what it is for.';
    const asked = asText(input['repeat']);
    const repeat = REPEATS.find((each) => each === asked) ?? null;
    if (asked && asked !== 'no' && asked !== 'none' && !repeat) return `Not set. It can repeat ${REPEATS.join(', ')}, and nothing else. Tell them what you can do instead.`;
    const first = this.firstOf(input, from.tz);
    if (typeof first === 'string') return first;
    const already = this.all();
    const same = already.find((each) => each.question === from.question && each.kind === kind && each.what === what && each.repeat === repeat && Math.abs(each.due - first) < LATE_MS);
    if (same) return same;
    if (already.length >= MOST_SET) return `Not set. There are already ${MOST_SET}, so one has to be cancelled first.`;
    const { value: number } = this.db.query("INSERT INTO counters VALUES ('later', 1) ON CONFLICT (name) DO UPDATE SET value = value + 1 RETURNING value").get() as { value: number };
    const id = crypto.randomUUID();
    this.db
      .query('INSERT INTO laters (id, number, kind, what, repeat, due, first, tz, question, words, own, needs, difficulty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        number,
        kind,
        what,
        repeat,
        first,
        wallOf(first, from.tz),
        from.tz,
        from.question,
        from.words,
        from.own,
        JSON.stringify(asList(input['needs']).map(asText)),
        Math.min(5, Math.max(1, Math.round(Number(input['difficulty'])) || 3)),
      );
    this.keepTime(id, first);
    return this.get(id)!;
  }

  /** Takes off the one that `later` was set instead of, if that is plainly what it was. A model can name the wrong one. */
  replace(number: number, later: Later): Later | null {
    const old = this.all().find((each) => each.number === number);
    const alike = old && old.id !== later.id && old.kind === later.kind && (!old.what || !later.what || sharesWord(old.what, later.what));
    return alike ? this.cancel(number) : null;
  }

  cancel(number: number): Later | null {
    const row = this.db.query('DELETE FROM laters WHERE number = ? RETURNING *').get(number) as Row | null;
    if (!row) return null;
    this.keepTime(row.id, null);
    return described(row);
  }

  /** Does it if it's due, once, however often it is asked. */
  ring(id: string): void {
    const row = this.closed ? null : this.row(id);
    if (!row) return;
    const now = this.now();
    if (row.due > now) return this.keepTime(id, row.due);
    const next = nextAfter(row, now);
    // Doing it and moving on are saved together, so a restart in between can't do it twice or never.
    const due = this.db.transaction(() => {
      const done = this.happen(described(row), now - row.due > LATE_MS ? describeTime(new Date(row.due), row.tz) : '');
      const then = done ? next : now + AGAIN_MS;
      if (then === null) this.db.query('DELETE FROM laters WHERE id = ?').run(id);
      else this.db.query('UPDATE laters SET due = ? WHERE id = ?').run(then, id);
      return then;
    })();
    this.keepTime(id, due);
  }

  resume(): void {
    if (this.clock) this.all().forEach(({ id, due }) => this.clock!.wakeAt(id, due));
    else this.keepOwnTime();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private get(id: string): Later | null {
    const row = this.row(id);
    return row && described(row);
  }

  private row(id: string): Row | null {
    return this.db.query('SELECT * FROM laters WHERE id = ?').get(id) as Row | null;
  }

  private keepTime(id: string, at: number | null): void {
    if (this.clock) this.clock.wakeAt(id, at);
    else this.keepOwnTime();
  }

  private keepOwnTime(atLeast = 0): void {
    if (this.timer) clearTimeout(this.timer);
    const [next] = this.all();
    if (!next || this.closed) return;
    this.timer = setTimeout(
      () => {
        try {
          const now = this.now();
          this.all().filter(({ due }) => due <= now).forEach(({ id }) => this.ring(id));
          this.keepOwnTime();
        } catch (error) {
          console.error('What was set for now failed:', error);
          this.keepOwnTime(LONGEST_WAIT);
        }
      },
      Math.min(Math.max(atLeast, next.due - this.now()), LONGEST_WAIT),
    );
    this.timer.unref?.();
  }

  private firstOf(input: Fields, tz: string): number | string {
    const now = this.now();
    const clock = `It is ${describeTime(new Date(now), tz)}.`;
    const seconds = Number(asText(input['in_seconds']));
    const at = readClock(asText(input['at']));
    const first = seconds > 0 ? now + Math.round(seconds) * 1000 : at === null ? null : instantOf(at, tz);
    if (first === null) return `Not set. Give in_seconds, or at as 2030-12-31T17:30. ${clock}`;
    if (first < now - LATE_MS) return `Not set. That time has passed. ${clock}`;
    if (first > now + FARTHEST) return 'Not set. That is more than five years away.';
    return first;
  }
}

function sharesWord(one: string, other: string): boolean {
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const known = new Set(words(one));
  return words(other).some((word) => known.has(word));
}

/** One line for the list of what is set. */
export function describeLater({ number, kind, what, repeat, due, tz }: Later, now = Date.now()): string {
  const when = describeTime(new Date(due), tz);
  const minutes = Math.round((due - now) / 60_000);
  const left = kind === 'timer' && minutes < 120 ? `, ${minutes < 1 ? 'less than a minute' : `${minutes} min`} left` : '';
  return `${number}. ${kind}${what ? ` ${JSON.stringify(what)}` : ''}: ${when}${left}${repeat ? `, then ${repeat}` : ''}`;
}

/** What they read when a timer or reminder is due. */
export function ringing({ kind, what }: Later, late: string): string {
  const said = kind === 'timer' ? `Your timer is up${what ? `: ${what}` : ''}.` : `Reminder: ${what.replace(/[.\s]+$/, '')}.`;
  return late ? `${said} This was for ${late}, but I wasn’t running then.` : said;
}

function described({ needs, first: _, ...row }: Row): Later {
  return { ...row, needs: JSON.parse(needs) as string[] };
}

/** A date and time without a zone, as the clock on the wall shows it. */
function readClock(at: string): number | null {
  const [, date, time] = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/.exec(at) ?? [];
  const wall = Date.parse(`${date}T${time}Z`);
  // A day that doesn't exist, such as 31 June, turns into another one.
  return Number.isNaN(wall) || !new Date(wall).toISOString().startsWith(date!) ? null : wall;
}

/** The next time after now. What was missed in between is left out. */
function nextAfter({ repeat, first, tz }: Row, now: number): number | null {
  if (!repeat) return null;
  if (repeat === 'hourly') {
    const begun = instantOf(first, tz);
    return begun + (Math.floor((now - begun) / HOUR) + 1) * HOUR;
  }
  const time = (n: number): number => {
    if (repeat !== 'monthly') return first + n * (repeat === 'weekly' ? 7 : 1) * DAY;
    const day = new Date(first);
    const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + n + 1, 0));
    return Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), Math.min(day.getUTCDate(), last.getUTCDate())) + (first % DAY);
  };
  // Starts a little before now, because a month and a day in spring can be shorter.
  const length = { daily: DAY, weekdays: DAY, weekly: 7 * DAY, monthly: 31 * DAY }[repeat];
  for (let n = Math.max(0, Math.floor((wallOf(now, tz) - first) / length) - 1); ; n++) {
    const next = instantOf(time(n), tz);
    const isWeekend = [0, 6].includes(new Date(time(n)).getUTCDay());
    if (next > now && !(repeat === 'weekdays' && isWeekend)) return next;
  }
}
