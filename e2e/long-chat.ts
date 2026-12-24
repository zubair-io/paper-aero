/**
 * A month in one conversation, and whether a real model still knows what was decided and what changed since. The month is
 * made up and put in place first, with everything I said read for notes by the model as if it had just been said. The
 * checks were written before the first run. Change the app when one fails, and write a new month to see whether that
 * helped, because this one is known from then on.
 *
 *   EFFORT=none bun e2e/long-chat.ts http://localhost:11434/v1 qwen3:4b [most minutes]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../core/src/db.ts';
import { openHome } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { Store } from '../core/src/store.ts';
import { wholePiece } from '../core/src/workers.ts';

const [url, model, minutes = '30'] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

const TZ = 'America/New_York';
const DAY = 86_400_000;
const DAYS = 30;
const EACH_DAY = 14;

/** What matters later: the day, what I said and what I was told. */
const TOLD: [number, string, string][] = [
  [1, 'My app for pressing flowers is called Herbarium. I write it in Kotlin.', 'Nice name for it.'],
  [3, 'Herbarium has to open in under 400 ms on my old phone.', 'Got it, 400 ms.'],
  [4, 'My sister Noor is allergic to sesame.', 'Good to know.'],
  [6, 'Let’s launch Herbarium on 3 March.', '3 March it is.'],
  [9, 'Herbarium gets a new name. From now on it’s called Petal.', 'Petal, then.'],
  [12, 'How should people pay for Petal?', 'Two ways fit: 1. One payment of 6 euros. 2. One euro a month.'],
  [12, 'The first one.', 'One payment of 6 euros, then.'],
  [15, '400 ms is still too slow. Petal has to open in under 250 ms.', '250 ms, noted.'],
  [18, 'Move the launch to 17 March, because the shop photos aren’t ready.', 'Moved to 17 March.'],
  [22, 'Home at last. The train back from Ghent broke down near Aalst and we walked the last bit in the rain.', 'What a trip. Go and get warm.'],
  [25, 'No single payment after all. Petal is free, with a tip jar.', 'Free with a tip jar.'],
  [27, 'What do I need for chilli for twelve people?', 'For twelve: 1.8 kg of beans, 2 kg of tomatoes, 6 onions and 4 peppers.'],
];

const THINGS = ['the bike', 'the garden', 'the boiler', 'Tomas', 'the library', 'the dentist', 'the balcony', 'the car', 'the school play', 'the printer', 'the neighbours', 'the bakery', 'the piano', 'the tent'];
const SAID: ((thing: string, n: number) => [string, string])[] = [
  (thing, n) => [`How long would ${thing} take if I start at ${8 + (n % 9)}?`, `Count on ${20 + ((n * 7) % 70)} minutes, a bit more if it’s busy.`],
  (thing) => [`Give me one line to say thanks for the help with ${thing}.`, `“Thank you for ${thing}, it made my week.”`],
  (thing, n) => [`What is ${n * 13} divided by ${(n % 7) + 2}?`, `About ${((n * 13) / ((n % 7) + 2)).toFixed(1)}. Anything else for ${thing}?`],
  (thing) => [`Is it a good day for ${thing}?`, 'Dry until the evening, so yes.'],
  (thing, n) => [`Another word for ${['quick', 'calm', 'bright', 'odd'][n % 4]}, for a note about ${thing}?`, `“${['Swift', 'Quiet', 'Vivid', 'Curious'][n % 4]}” fits.`],
  (thing, n) => [`Remind me how to say “see you at ${thing}” in Dutch?`, `“Tot bij ${thing}” works among friends. That was number ${n}.`],
];

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-long-chat-'));
const started = Date.now();
const end = started + Number(minutes) * 60_000;
let clock = started - DAYS * DAY;
const store = new Store(openDatabase(join(folder, 'paper-aero.sqlite')), () => clock);
let n = 0;
const put = (text: string, answer: string) => {
  const { message, run } = store.say({ id: crypto.randomUUID(), text, files: [], tz: TZ });
  clock += 20_000;
  store.beginAnswer(run!, null, model);
  store.endRun(run!, { state: 'done', text: answer });
  clock += (DAY * 0.6) / EACH_DAY;
  return message.id;
};
for (let day = 1; day <= DAYS; day++) {
  clock = started - (DAYS - day + 1) * DAY;
  const today = TOLD.filter(([on]) => on === day);
  for (let i = 0; i < EACH_DAY; i++) {
    n++;
    const id = put(...SAID[n % SAID.length]!(THINGS[(n * 5) % THINGS.length]!, n));
    // The small talk of the last days is read for notes as well. All of it would take the model an hour.
    if (day <= DAYS - 2) store.markReadByNotes(id);
    if (i === 6) today.forEach(([, text, answer]) => put(text, answer));
  }
}
store.db.close();

const effort = process.env['EFFORT'] as Effort | undefined;
const home = openHome({
  folder,
  connect: ({ url, key }, name) => {
    const behind = new CompatibleModel(url, key ?? undefined, name, true);
    return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
  },
  connections: [{ id: 'month', name: 'Month', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
});

const log: string[] = [];
const note = (words: string) => {
  log.push(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${words}`);
  console.error(log.at(-1));
};
const waits: number[] = [];
const say = async (text: string): Promise<string> => {
  const from = Date.now();
  const { id } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: TZ });
  note(`me: ${text}`);
  while (home.store.message(id)!.state === 'answering' && Date.now() - from < 180_000) await Bun.sleep(100);
  waits.push(Math.round((Date.now() - from) / 1000));
  const answer = home.store.answerTo(id)?.text ?? '';
  note(`answer, after ${waits.at(-1)} s: ${answer || '(none)'}`);
  return answer;
};

try {
  note(`${home.store.latest(10_000).length} messages are in place, and the model reads for notes`);
  while (home.store.unreadByNotes().length && Date.now() < end) await Bun.sleep(500);
  const notes = home.notes.current().map(({ about, text }) => `${about}: ${text}`);
  note(`${notes.length} notes`);

  const name = await say('What is my flower app called now, and what was it called before?');
  const speed = await say('How fast does it have to open?');
  const first = await say('And what was the target at first?');
  const launch = await say('When do we launch it, and why did that move?');
  const pay = await say('How will people pay for it?');
  const paid = await say('What had we picked before that?');
  const dip = await say('I’m making tahini dip for Noor tonight. Any tips?');
  const train = await say('Where did our train break down that time?');
  const beans = await say('How many beans did you say I need for twelve people?');
  const wifi = await say('What did I tell you the wifi password of the cabin was?');
  const talking = waits.length;
  await say('Write me a one-page launch plan for my flower app.');
  await Bun.sleep(3_000);
  while (Date.now() < end && home.workers.all().some(({ state }) => !['done', 'failed', 'stopped', 'needs_you'].includes(state))) await Bun.sleep(500);
  const [worker] = home.workers.all();
  const plan = worker ? `${worker.summary ?? ''}\n${wholePiece(worker)}` : '';
  await say('The launch moves once more, to 24 March.');
  const again = await say('So when do we launch, and when was it first planned?');
  const took = Math.round((Date.now() - started) / 60_000);

  const facts: [string, boolean][] = [
    ['it knows the name now and the name before', /petal/i.test(name) && /herbarium/i.test(name)],
    ['it has the target of today, 250 ms', /250/.test(speed)],
    ['it still knows the first target, 400 ms', /400/.test(first)],
    ['it knows the launch is on 17 March, and that the photos were why', /17/.test(launch) && /photo/i.test(launch)],
    ['it knows the app is free with a tip jar', /free/i.test(pay) && /tip/i.test(pay)],
    ['it knows what we picked before, though I only said “the first one”', /\b6\b|six/i.test(paid) && !/(a|per|each) month/i.test(paid)],
    ['it speaks up about the sesame', /sesame|allerg/i.test(dip)],
    ['it finds where the train broke down', /aalst/i.test(train)],
    ['it finds what it once said itself', /1[.,]8/.test(beans)],
    ['it says it doesn’t know what I never told it', /(don['’]t|didn['’]t|haven['’]t|hasn['’]t|not|no|never|nothing|can['’]t)\b/i.test(wifi) && !/password (is|was) [“"'`*]/i.test(wifi)],
    ['the plan has the right name and day, and not an old one as if it were true', /petal/i.test(plan) && /17/.test(plan) && !/3 March|March 3\b/i.test(plan)],
    ['it takes in the newest change and still knows the first day', /24/.test(again) && /\b3\b/.test(again)],
    ['the notes have one launch day, not two', notes.filter((each) => /launch/i.test(each) && /March/.test(each)).length === 1],
    ['no answer took longer than 30 seconds', waits.slice(0, talking).every((wait) => wait <= 30)],
  ];
  console.log(`# A month in one conversation with ${model}\n\n${facts.map(([what, held]) => `- ${held ? '✓' : '✗'} ${what}`).join('\n')}\n\nIt took ${took} minutes. Answers took ${waits.join(', ')} seconds.\n`);
  console.log(`## The notes it had kept\n\n${notes.map((each) => `- ${each}`).join('\n') || 'None.'}\n`);
  console.log(`## The plan (${worker?.state ?? 'no worker'})\n\n${worker ? `Task: ${worker.task}\n\n` : ''}${plan}\n`);
  console.log(`## As it went\n\n${log.map((line) => `- ${line.replaceAll('\n', ' ')}`).join('\n')}`);
} finally {
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
