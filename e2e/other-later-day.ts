/**
 * A day of timers, reminders and set work, with a real model: how long, what time, repeating, a change, a cancelling, and
 * a few things that sound like a reminder and aren't. Like later-day.ts, with other words, written after that one had
 * changed the app and before the first run of this one.
 *
 *   EFFORT=none bun e2e/other-later-day.ts http://localhost:11434/v1 qwen3:4b
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, type Later } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wallOf } from '../core/src/time.ts';

const [url, model] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

const TZ = 'America/New_York';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const effort = process.env['EFFORT'] as Effort | undefined;
const folder = mkdtempSync(join(tmpdir(), 'paper-aero-other-later-day-'));
const open = () =>
  openHome({
    folder,
    connect: ({ url, key }, name) => {
      const behind = new CompatibleModel(url, key ?? undefined, name, true);
      return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
    },
    connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
  });
const home = open();

const results: [string, boolean][] = [];
const check = (what: string, right: boolean) => {
  results.push([what, right]);
  console.log(`${right ? '✓' : '✗'} ${what}`);
};
const describe = ({ kind, what, repeat, due }: Later) => `${kind} "${what}" ${new Date(wallOf(due, TZ)).toISOString().slice(0, 16)} ${repeat ?? 'once'}`;
const say = async (text: string): Promise<{ answer: string; added: Later[]; from: number }> => {
  const known = new Set(home.laters.all().map(({ id }) => id));
  const from = Date.now();
  const { id } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: TZ });
  while (home.store.message(id)!.state === 'answering' && Date.now() - from < 120_000) await Bun.sleep(100);
  const answer = home.store.answerTo(id)?.text ?? '';
  const added = home.laters.all().filter((later) => !known.has(later.id));
  console.log(`\nme: ${text}\n(${Math.round((Date.now() - from) / 1000)} s) ${answer || '(none)'}\nadded: ${added.map(describe).join(' | ') || 'nothing'}`);
  return { answer, added, from };
};
const wall = (later: Later | undefined) => new Date(later ? wallOf(later.due, TZ) : 0);
const isAt = (later: Later | undefined, hours: number, minutes = 0) => wall(later).getUTCHours() === hours && wall(later).getUTCMinutes() === minutes;
const today = Math.floor(wallOf(Date.now(), TZ) / DAY);
const dayOf = (later: Later | undefined) => Math.floor(wall(later).getTime() / DAY) - today;

const set = (words: RegExp) => home.laters.all().filter(({ what }) => words.test(what));

try {
  const laundry = await say('Laundry is in, give me a shout in 50 minutes');
  check('fifty minutes for the laundry', laundry.added.length === 1 && Math.abs(laundry.added[0]!.due - laundry.from - 50 * MINUTE) < MINUTE);

  const two = await say('Two things tomorrow: at noon remind me to pay the plumber, and at 6:15 in the evening to pick up Leo');
  check('two reminders from one message', two.added.length === 2 && two.added.every((later) => dayOf(later) === 1) && isAt(set(/plumber/i)[0], 12) && isAt(set(/leo/i)[0], 18, 15));

  const pills = await say('I need to take my pills every day at 8 in the evening, keep on at me about it');
  check('every day at eight in the evening', pills.added.length === 1 && pills.added[0]!.repeat === 'daily' && isAt(pills.added[0], 20));

  const later = await say('Tomorrow at 4 pm, compare three ways to seal a leaky window and tell me which is cheapest');
  check('work for tomorrow waits for tomorrow', later.added.length === 1 && later.added[0]!.kind === 'work' && isAt(later.added[0], 16) && dayOf(later.added[0]) === 1 && home.workers.all().length === 0);

  const told = await say('I called the plumber yesterday, he was friendly');
  check('talk about something that is set changes nothing', told.added.length === 0 && set(/plumber/i).length === 1);

  await say('Leo finishes earlier, so 5:30 for that one');
  check('Leo is moved, once', set(/leo/i).length === 1 && isAt(set(/leo/i)[0], 17, 30));

  await say('I paid him just now, so no need for the plumber reminder');
  check('the plumber is gone', set(/plumber/i).length === 0);

  await say('Give the laundry another 10 minutes on top');
  check('the laundry has one timer, for an hour', set(/laundry/i).length === 1 && Math.abs(set(/laundry/i)[0]!.due - laundry.from - 60 * MINUTE) < 3 * MINUTE);

  const when = await say('When do I have to get Leo?');
  check('it knows when', /5:30|17:30/.test(when.answer) && when.added.length === 0);

  await say('Cancel everything except the pills');
  check('everything but the pills is gone', home.laters.all().length === 1 && set(/pill/i).length === 1);

  const right = results.filter(([, ok]) => ok).length;
  console.log(`\nstill set: ${home.laters.all().map(describe).join(' | ') || 'nothing'}\n${right}/${results.length}`);
} finally {
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
