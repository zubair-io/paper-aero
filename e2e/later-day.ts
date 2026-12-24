/**
 * A day of timers, reminders and set work, with a real model: how long, what time, repeating, a change, a cancelling, and
 * a few things that sound like a reminder and aren't. The checks were written before the first run. Change the app when
 * one fails, and write a new day to see whether that helped, because this one is known from then on.
 *
 *   EFFORT=none bun e2e/later-day.ts http://localhost:11434/v1 qwen3:4b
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
const folder = mkdtempSync(join(tmpdir(), 'paper-aero-later-day-'));
const open = () =>
  openHome({
    folder,
    connect: ({ url, key }, name) => {
      const behind = new CompatibleModel(url, key ?? undefined, name, true);
      return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
    },
    connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
  });
let home = open();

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

try {
  const short = await say('Start a timer for 45 seconds');
  check('a timer for 45 seconds is set', short.added.length === 1 && short.added[0]!.kind === 'timer' && Math.abs(short.added[0]!.due - short.from - 45_000) < 40_000);

  const pasta = await say('The pasta needs 11 minutes, can you time it?');
  check('eleven minutes for the pasta, without the word timer', pasta.added.length === 1 && Math.abs(pasta.added[0]!.due - pasta.from - 11 * MINUTE) < MINUTE);

  const tomorrow = await say('Remind me tomorrow at 9 in the morning to call the dentist');
  check('tomorrow at nine, on their clock', tomorrow.added.length === 1 && tomorrow.added[0]!.kind === 'reminder' && dayOf(tomorrow.added[0]) === 1 && isAt(tomorrow.added[0], 9) && /dentist/i.test(tomorrow.added[0]!.what));

  const monday = await say('Every Monday at 8:30 remind me to put the bins out');
  check('every Monday at half past eight', monday.added.length === 1 && monday.added[0]!.repeat === 'weekly' && wall(monday.added[0]).getUTCDay() === 1 && isAt(monday.added[0], 8, 30));

  const work = await say('Every weekday at 7am, write me a short plan for the day from what we talked about');
  check('work every weekday at seven', work.added.length === 1 && work.added[0]!.kind === 'work' && work.added[0]!.repeat === 'weekdays' && isAt(work.added[0], 7));
  check('and it does not start now', home.workers.all().length === 0);

  const fact = await say('Remember that Ann is allergic to walnuts');
  check('something to remember is not a reminder', fact.added.length === 0);

  const list = await say('What do you have set for me?');
  check('it can say what is set', /dentist/i.test(list.answer) && /bins/i.test(list.answer) && list.added.length === 0);

  const moved = await say('Make the dentist one at 10 instead');
  const dentist = home.laters.all().filter(({ what }) => /dentist/i.test(what));
  check('a changed time leaves one, at ten', dentist.length === 1 && isAt(dentist[0], 10) && dayOf(dentist[0]) === 1);
  void moved;

  await say('Forget about the bins');
  check('one that is cancelled is gone, and the rest is there', !home.laters.all().some(({ what }) => /bins/i.test(what)) && home.laters.all().some(({ kind }) => kind === 'work'));

  const never = await say('Remind me every second Tuesday to water the cactus');
  check('what it can’t repeat is not set as something else in silence', never.added.length === 0 || /week|tuesday/i.test(never.answer));

  for (const end = Date.now() + 90_000; Date.now() < end && !home.store.latest(50).some(({ text }) => /^Your timer is up/.test(text)); ) await Bun.sleep(500);
  check('the first timer went off by itself', home.store.latest(50).some(({ text }) => /^Your timer is up/.test(text)));

  const soon = await say('Remind me in 10 seconds to stretch');
  home.close();
  await Bun.sleep(12_000);
  home = open();
  await Bun.sleep(1_000);
  check('one that came due while it was off is said when it is back, once', soon.added.length === 1 && home.store.latest(50).filter(({ text }) => /^Reminder: .*stretch/i.test(text)).length === 1);

  const right = results.filter(([, ok]) => ok).length;
  console.log(`\nstill set: ${home.laters.all().map(describe).join(' | ') || 'nothing'}\n${right}/${results.length}`);
} finally {
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
