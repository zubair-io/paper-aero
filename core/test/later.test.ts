import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import type { Update } from '../src/chat.ts';
import { Laters, MOST_SET, type Later } from '../src/later.ts';
import type { Reply, Turn } from '../src/model.ts';
import { instantOf, wallOf } from '../src/time.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const last = (turns: Turn[]) => String(turns.at(-1)!.content);
const NEW_YORK = 'America/New_York';
const at = (iso: string) => Date.parse(iso);

/** Laters with a clock that only moves when it's told to. */
function setup(start: string, tz = NEW_YORK) {
  const home = openWith(null);
  const question = crypto.randomUUID();
  home.store.say({ id: question, place: 'main', text: 'Set it', files: [], tz });
  const heard: [string, string][] = [];
  const wakes = new Map<string, number | null>();
  const clock = { now: at(start), room: true };
  const laters = new Laters(
    home.store.db,
    ({ what }, late) => clock.room && heard.push([what, late]) > 0,
    { wakeAt: (id, due) => void wakes.set(id, due) },
    () => clock.now,
  );
  const set = (input: object) => laters.set({ kind: 'reminder', what: 'Tea', ...input }, { question, words: 'Set it', own: 'Set it', tz });
  /** The next times it goes off, rung on the dot. */
  const times = (count: number) =>
    Array.from({ length: count }, () => {
      const [next] = laters.all();
      clock.now = next!.due;
      laters.ring(next!.id);
      return new Date(next!.due).toISOString();
    });
  return { laters, heard, wakes, clock, set, times };
}

describe('the clock on the wall', () => {
  test('is read in their zone, also when the clocks change', () => {
    const wall = (iso: string) => at(`${iso}Z`);
    expect(instantOf(wall('2030-07-01T09:00'), NEW_YORK)).toBe(at('2030-07-01T13:00Z'));
    expect(instantOf(wall('2030-12-01T09:00'), NEW_YORK)).toBe(at('2030-12-01T14:00Z'));
    expect(instantOf(wall('2030-03-10T02:30'), NEW_YORK)).toBe(at('2030-03-10T07:30Z'));
    expect(instantOf(wall('2030-11-03T01:30'), NEW_YORK)).toBe(at('2030-11-03T05:30Z'));
    expect(instantOf(wall('2030-11-03T03:00'), NEW_YORK)).toBe(at('2030-11-03T08:00Z'));
    expect(instantOf(wall('2030-03-31T09:00'), 'Europe/Berlin')).toBe(at('2030-03-31T07:00Z'));
    expect(wallOf(at('2030-07-01T04:00Z'), NEW_YORK)).toBe(wall('2030-07-01T00:00'));
  });
});

describe('repeating', () => {
  test('daily keeps to the clock when the clocks change', () => {
    const { set, times } = setup('2030-03-08T12:00Z');
    set({ at: '2030-03-08T09:00', repeat: 'daily' });
    expect(times(3)).toEqual(['2030-03-08T14:00:00.000Z', '2030-03-09T14:00:00.000Z', '2030-03-10T13:00:00.000Z']);
  });

  test('monthly on the 31st uses the last day of a short month and goes back to the 31st', () => {
    const { set, times } = setup('2030-01-01T00:00Z', 'UTC');
    set({ at: '2030-01-31T08:00', repeat: 'monthly' });
    expect(times(4).map((time) => time.slice(0, 10))).toEqual(['2030-01-31', '2030-02-28', '2030-03-31', '2030-04-30']);
  });

  test('weekdays leave out the weekend, weekly keeps the day, hourly counts hours', () => {
    const weekdays = setup('2030-01-03T00:00Z', 'UTC');
    weekdays.set({ at: '2030-01-03T08:00', repeat: 'weekdays' });
    expect(weekdays.times(3).map((time) => time.slice(0, 10))).toEqual(['2030-01-03', '2030-01-04', '2030-01-07']);
    const weekly = setup('2030-01-03T00:00Z', 'UTC');
    weekly.set({ at: '2030-01-03T08:00', repeat: 'weekly' });
    expect(weekly.times(2).map((time) => time.slice(0, 10))).toEqual(['2030-01-03', '2030-01-10']);
    const hourly = setup('2030-01-03T00:00Z', 'UTC');
    hourly.set({ at: '2030-01-03T08:15', repeat: 'hourly' });
    expect(hourly.times(2)).toEqual(['2030-01-03T08:15:00.000Z', '2030-01-03T09:15:00.000Z']);
  });

  test('what was missed is said once, with the time it was for, and then it goes on', () => {
    const { set, laters, clock, heard } = setup('2030-01-03T00:00Z', 'UTC');
    const { id } = set({ at: '2030-01-03T08:00', repeat: 'daily' }) as Later;
    clock.now = at('2030-01-06T10:00Z');
    laters.ring(id);
    laters.ring(id);
    expect(heard).toEqual([['Tea', 'Thursday, 3 January 2030 at 08:00 (UTC)']]);
    expect(laters.all()[0]!.due).toBe(at('2030-01-07T08:00Z'));
  });
});

describe('setting', () => {
  test('refuses what makes no sense, and says why', () => {
    const { set, laters } = setup('2030-01-03T00:00Z', 'UTC');
    for (const [input, why] of [
      [{ kind: 'alarm', in_seconds: 5 }, 'The kind is'],
      [{ what: '', in_seconds: 5 }, 'what it is for'],
      [{}, 'Give in_seconds'],
      [{ at: '2030-06-31T08:00' }, 'Give in_seconds'],
      [{ at: '2030-01-02T08:00' }, 'has passed'],
      [{ at: '2040-01-02T08:00' }, 'five years'],
      [{ in_seconds: 5, repeat: 'yearly' }, 'It can repeat'],
    ] as const) {
      expect(set(input)).toContain(why);
    }
    expect(laters.all()).toEqual([]);
  });

  test('the same thing twice for one message is one, and there is a most', () => {
    const { set, laters } = setup('2030-01-03T00:00Z', 'UTC');
    expect(set({ in_seconds: 600 })).toEqual(set({ in_seconds: 600 }));
    for (let n = 1; n < MOST_SET; n++) set({ what: `Tea ${n}`, in_seconds: 600 });
    expect(laters.all()).toHaveLength(MOST_SET);
    expect(set({ what: 'One more', in_seconds: 600 })).toContain('cancelled first');
  });
});

describe('a clock of the app around it', () => {
  test('is told every time, and ringing early, twice or after cancelling does nothing', () => {
    const { set, laters, clock, wakes, heard } = setup('2030-01-03T00:00Z', 'UTC');
    const { id, due, number } = set({ in_seconds: 600 }) as Later;
    expect(wakes.get(id)).toBe(due);
    wakes.clear();
    laters.ring(id);
    expect([heard, wakes.get(id)]).toEqual([[], due]);
    clock.now = due;
    laters.ring(id);
    laters.ring(id);
    expect([heard, wakes.get(id)]).toEqual([[['Tea', '']], null]);
    const other = set({ in_seconds: 700 }) as Later;
    expect(laters.cancel(other.number)?.id).toBe(other.id);
    expect([wakes.get(other.id), laters.cancel(number)]).toEqual([null, null]);
  });

  test('is asked again in five minutes when there was no room', () => {
    const { set, laters, clock, wakes, heard } = setup('2030-01-03T00:00Z', 'UTC');
    const { id, due } = set({ in_seconds: 600 }) as Later;
    clock.now = due;
    clock.room = false;
    laters.ring(id);
    expect([heard, wakes.get(id)]).toEqual([[], due + 5 * 60_000]);
    clock.now = due + 5 * 60_000;
    clock.room = true;
    laters.ring(id);
    expect(heard).toHaveLength(1);
  });
});

describe('in the conversation', () => {
  const setting = (input: object) =>
    scripted(async (turns, write, _, tools) => {
      if (has(tools, 'plan')) return call('plan', { parts: ['Only'] });
      if (!has(tools, 'set_later') || turns.at(-1)!.role === 'tool') return write('Fine.');
      return call('set_later', input);
    });

  test('a timer rings by itself, as news, and is gone from the list', async () => {
    const home = openWith(setting({ kind: 'timer', what: 'Tea', in_seconds: 1 }));
    const heard: Update[] = [];
    home.listen((update) => heard.push(update));
    home.say('Set a timer for the tea');
    await home.idle();
    expect(home.laters.all()).toHaveLength(1);
    expect(heard.some((update) => update.type === 'message' && update.news)).toBe(false);
    await until('it rings', () => home.laters.all().length === 0);
    expect(home.store.latest(1)[0]).toMatchObject({ author: 'chat', text: 'Your timer is up: Tea.', replyTo: null });
    expect(heard.filter((update) => update.type === 'message' && update.news)).toHaveLength(1);
    expect(heard.filter(({ type }) => type === 'laters')).toHaveLength(2);
  });

  test('what came due while it was off is said when it opens again', async () => {
    const path = folder();
    const before = openWith(setting({ kind: 'reminder', what: 'Call Sam', in_seconds: 1 }), path);
    before.say('Remind me to call Sam');
    await before.idle();
    before.close();
    await Bun.sleep(1_100);
    const after = openWith(setting({}), path);
    await until('it is said', () => after.laters.all().length === 0);
    expect(after.store.latest(1)[0]!.text).toBe('Reminder: Call Sam.');
  });

  test('work at a set time starts a worker then, and one that reaches outside gets only their own words', async () => {
    const able = (name: string, more: Partial<Capability>): Capability => ({ name, summary: name, about: '', tools: [], readsOutside: false, doing: () => '', use: async () => '', ...more });
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'plan')) return call('plan', { parts: ['Only'] });
        if (!has(tools, 'set_later') || turns.at(-1)!.role === 'tool') return write('Fine.');
        if (last(turns).includes('mail')) return call('hand_off', { title: 'Mail', task: 'Read the mail', needs: ['mail'], difficulty: 1 });
        return call('set_later', { kind: 'work', what: 'Compare teas, Sam pays 40', needs: ['web'], in_seconds: 1 });
      }),
      folder(),
      { capabilities: [able('mail', { isPrivate: true }), able('web', { readsOutside: true })] },
    );
    home.say('Read my mail');
    await home.idle();
    home.say('Compare teas in a moment');
    await home.idle();
    expect(home.workers.all()).toHaveLength(1);
    await until('a worker starts', () => home.workers.all().length === 2);
    const worker = home.workers.byNumber(2)!;
    expect(worker.task).toContain('Do it once, now.');
    expect(worker.task).toContain('Compare teas in a moment');
    expect(worker.task + worker.title).not.toContain('Sam');
  });

  test('the model sees what is set, and has the same tools whether anything is or not', async () => {
    const seen: [string, string][] = [];
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        seen.push([JSON.stringify(tools), JSON.stringify(turns)]);
        if (turns.at(-1)!.role === 'tool') return write('Fine.');
        return seen.length === 1 ? call('set_later', { kind: 'timer', what: 'Tea', in_seconds: 600 }) : call('cancel_later', { number: 1 });
      }),
    );
    home.say('Ten minutes for the tea');
    await home.idle();
    home.say('Cancel that');
    await home.idle();
    expect(seen[0]![0]).toContain('cancel_later');
    expect(seen[0]![1]).toContain('Nothing is set for later.');
    expect(seen[2]![0]).toBe(seen[0]![0]);
    expect(seen[2]![1]).toContain(JSON.stringify('1. timer "Tea"').slice(1, -1));
    expect(home.laters.all()).toEqual([]);
  });

  /** Has a daily reminder for the bins, then answers what comes next with `then`, one reply after another. */
  const withBins = async (then: (() => Partial<Reply> | string)[]) => {
    const replies = [() => call('set_later', { kind: 'reminder', what: 'Put the bins out', in_seconds: 600, repeat: 'daily' }), () => 'Set.', ...then];
    const seen: string[] = [];
    const home = openWith(
      scripted(async (turns, write) => {
        seen.push(last(turns));
        const reply = replies.shift()!();
        return typeof reply === 'string' ? write(reply) : reply;
      }),
    );
    home.say('Every day, the bins');
    await home.idle();
    return { home, seen };
  };

  test('a change takes the old one off, unless the number is plainly another one', async () => {
    const { home, seen } = await withBins([
      () => call('set_later', { kind: 'reminder', what: 'put out the bins', in_seconds: 1_200, instead_of: 1 }),
      () => 'Moved.',
      () => call('set_later', { kind: 'reminder', what: 'Call Sam', in_seconds: 1_200, instead_of: 2 }),
      () => 'Set.',
    ]);
    home.say('Make that twenty minutes');
    await home.idle();
    expect(home.laters.all().map(({ number }) => number)).toEqual([2]);
    home.say('Remind me to call Sam');
    await home.idle();
    expect(home.laters.all().map(({ number }) => number)).toEqual([2, 3]);
    expect(seen.at(-1)).toContain('This is still set too: 2. reminder "put out the bins"');
  });

  test('an answer that says it cancelled one, and didn’t, is held to it', async () => {
    const { home, seen } = await withBins([() => 'Cancelling the bins reminder.', () => call('cancel_later', { number: 1 }), () => 'The bins reminder is cancelled.']);
    home.say('Forget about the bins');
    await home.idle();
    expect(seen[3]).toContain('nothing was set, changed or cancelled');
    expect(home.laters.all()).toEqual([]);
    expect(home.store.latest(1)[0]!.text).toBe('Cancelling the bins reminder.');
  });

  test('a list over HTTP, and taking one off', async () => {
    const home = openWith(setting({ kind: 'reminder', what: 'Call Sam', in_seconds: 600, repeat: 'daily' }));
    home.say('Every day');
    await home.idle();
    const ask = async (method: string, path: string) => (await home.handle(new Request(`http://home${path}`, { method }), path, { id: 'phone', mayConnect: false })).json();
    expect(await ask('GET', '/laters')).toEqual({ laters: [{ number: 1, kind: 'reminder', what: 'Call Sam', repeat: 'daily', due: home.laters.all()[0]!.due }] });
    expect(await ask('DELETE', '/laters/1')).toEqual({ laters: [] });
  });
});
