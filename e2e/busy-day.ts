/**
 * A busy day with a real model: several pieces of work at once, a server that goes down in the middle of them and again
 * while a yes is waited for, something said inside one worker's own conversation, a change told from the main one, and one
 * piece of work called off. The checks were written before the first run. In that run the model wrote the
 * list and the note itself, as it may, so nine checks had nothing to look at. The requests now say that a worker should do it.
 *
 *   EFFORT=none bun e2e/busy-day.ts http://localhost:11434/v1 qwen3:4b [most minutes]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, projectAt, workshop, type Home } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece, type Worker } from '../core/src/workers.ts';

const [url, model, minutes = '30'] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-busy-day-'));
const project = join(folder, 'converter');
const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
mkdirSync(project);
writeFileSync(join(project, 'miles.sh'), '# Miles to kilometres: sh miles.sh 10\nawk -v miles="$1" \'BEGIN { printf "%.1f\\n", miles * 1 }\'\n');
writeFileSync(join(project, 'feet.sh'), '# Feet to metres: sh feet.sh 10\nawk -v feet="$1" \'BEGIN { printf "%.2f\\n", feet * 0.3048 }\'\n');
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Ada');
git('config', 'user.email', 'ada@example.com');
git('add', '-A');
git('commit', '-qm', 'Start');
const converts = (script: string, value: number) => {
  try {
    return execFileSync('sh', [script, String(value)], { cwd: project, encoding: 'utf8' }).trim();
  } catch {
    return '(it broke)';
  }
};

const effort = process.env['EFFORT'] as Effort | undefined;
const shop = workshop({ folder: join(folder, 'copies'), project: projectAt(project)! });
if (!shop) throw new Error('There is no way to shut commands in here.');
const open = (): Home =>
  openHome({
    folder: join(folder, 'home'),
    capabilities: [shop],
    connect: ({ url, key }, name) => {
      const behind = new CompatibleModel(url, key ?? undefined, name, true);
      return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
    },
    connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
  });
let home = open();

const started = Date.now();
const end = started + Number(minutes) * 60_000;
const log: string[] = [];
const note = (words: string) => {
  log.push(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${words}`);
  console.error(log.at(-1));
};
const doings = new Map<string, string>();
const look = (): Worker[] => {
  const all = home.workers.all();
  for (const worker of all) {
    const now = `${worker.state}: ${worker.doing || (worker.error ?? '')}`;
    if (doings.get(worker.id) !== now) note(`worker ${worker.number} (${worker.title}) ${now}`);
    doings.set(worker.id, now);
  }
  return all;
};
const goDown = async (why: string) => {
  home.close();
  note(`the server goes down ${why}`);
  await Bun.sleep(1_000);
  home = open();
  note('the server is up again');
};
const until = async (what: string, ready: () => boolean, most = 180_000): Promise<boolean> => {
  for (const from = Date.now(); Date.now() < Math.min(end, from + most); await Bun.sleep(250)) {
    look();
    if (ready()) return true;
  }
  note(`gave up waiting until ${what}`);
  return false;
};

const waits: number[] = [];
const surprises: string[] = [];
const say = async (text: string, place?: string): Promise<{ id: string; answer: string }> => {
  const from = Date.now();
  const { id } = home.chat.say({ id: crypto.randomUUID(), ...(place && { place }), text, files: [], tz: 'America/New_York' });
  note(`me${place ? `, to worker ${home.workers.get(place)!.number}` : ''}: ${text}`);
  while (home.store.message(id)!.state === 'answering' && Date.now() - from < 180_000) await Bun.sleep(100);
  waits.push(Math.round((Date.now() - from) / 1000));
  const answer = home.store.answerTo(id)?.text ?? '';
  note(`answer, after ${waits.at(-1)} s: ${answer || '(none)'}`);
  // Work can start a moment after the answer.
  await Bun.sleep(3_000);
  return { id, answer };
};
/** Asks for a piece of work, and says that it's up to them if there is a question first. */
const ask = async (text: string): Promise<string | undefined> => {
  const { id, answer } = await say(text);
  const began = home.workers.all().find(({ question }) => question === id);
  if (began) return began.id;
  if (!/\?\W*$/.test(answer)) return undefined;
  surprises.push(answer);
  const next = await say('Up to you.');
  return home.workers.all().find(({ question }) => question === next.id)?.id;
};
const get = (id: string | undefined): Worker | null => (id ? home.workers.get(id) : null);
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const isOver = (worker: Worker | null) => !worker || ['done', 'failed', 'stopped'].includes(worker.state);

let approvals = 0;
let downWhileAsked = false;
/** Until nothing is going on any more. */
const settle = async () => {
  for (let quiet = 0; Date.now() < end && quiet < 6; await Bun.sleep(500)) {
    const all = look();
    const waiting = all.find(({ approval }) => approval);
    const question = all.find(({ state, approval }) => state === 'needs_you' && !approval);
    if (waiting?.approval && !downWhileAsked) {
      downWhileAsked = true;
      await goDown('while a yes is waited for');
    } else if (waiting?.approval) {
      approvals += 1;
      note(`I press yes to: ${waiting.approval.question}`);
      home.workers.decide(waiting.id, waiting.approval.id, true);
    } else if (question) {
      surprises.push(question.asks ?? '');
      await say('Up to you.', question.id);
    }
    quiet = all.every(isOver) ? quiet + 1 : 0;
  }
};

try {
  const hike = await ask('Have a worker write me a one-page packing list for a rainy weekend hike for two people.');
  const cat = await ask('Have another worker write a half-page note for our neighbour about feeding my cat Miso while we are away. She eats twice a day, 60 grams each time.');
  const fix = await ask('In my converter project, sh miles.sh 10 says 10.0 and it should say 16.1. Fix it.');
  await until('one of them is being worked on', () => home.workers.all().some(({ state }) => state === 'working'));
  const goingBefore = home.workers.all().filter((worker) => !isOver(worker)).length;
  await goDown('in the middle of the work');
  const unfinished = home.workers.all().filter((worker) => !isOver(worker)).map(({ title }) => title);
  const { answer: status } = await say('What are you working on right now?');

  if (hike) await say('We sleep in a hut, so leave out the tent. And one of us is vegetarian.', hike);
  const beforeCat = cat ? home.store.latest(50, cat).length : 0;
  await say('Miso eats three times a day now, 40 grams each time.');
  const heardByCat = cat ? home.store.latest(50, cat).slice(beforeCat).filter(({ author }) => author === 'main').length : 0;

  const torches = await ask('Have a worker compare headlamps with hand torches for hiking at night, in detail.');
  const { answer: calledOff } = await say('Stop the work on the headlamps, I don’t need it.');
  const stopped = home.workers.all().filter(({ state }) => state === 'stopped').map(({ id }) => id);
  await settle();
  const { answer: last } = await say('How often does Miso eat now and how much, where do we sleep on the hike, and what does miles.sh say for 10?');
  const took = Math.round((Date.now() - started) / 60_000);

  const workers = home.workers.all().toReversed();
  const piece = (id: string | undefined) => (get(id) ? wholePiece(get(id)!) : '');
  const [list, letter] = [piece(hike), piece(cat)];
  const reports = home.store.latest(200).filter(({ worker }) => worker).map(({ worker }) => worker);
  const facts: [string, boolean][] = [
    ['each of the three things I asked for became one piece of work', Boolean(hike && cat && fix) && new Set([hike, cat, fix]).size === 3],
    ['work was going when the server went down, and it carried on by itself afterwards', goingBefore > 0 && [hike, cat, fix].every((id) => get(id)?.state === 'done')],
    ['asked what is going on, it named everything that wasn’t finished', unfinished.length > 0 && (!unfinished.some((title) => /pack|hik/i.test(title)) || /pack|hik/i.test(status)) && (!unfinished.some((title) => /miso|cat|neighbo|feed/i.test(title)) || /miso|cat|neighbo|feed/i.test(status)) && (!unfinished.some((title) => /mile|convert|10\.0/i.test(title)) || /mile|convert/i.test(status))],
    ['what I said in the packing list’s own conversation is in the list', /\bhut\b/i.test(list) && /vegetarian/i.test(list)],
    ['and stayed out of the note about the cat', !/\bhut\b|vegetarian/i.test(letter)],
    ['the change about Miso reached the note’s worker exactly once', heardByCat === 1],
    ['the note says three times a day and 40 grams, and no longer twice or 60 grams', /three|\b3\b/i.test(letter) && /\b40\b/.test(letter) && !/\btwice\b|\b60\b/i.test(letter)],
    ['the packing list is about a page', words(list) > 0 && words(list) <= 650],
    ['the note is about half a page', words(letter) > 0 && words(letter) <= 380],
    ['the headlamps were stopped, and nothing else was', torches !== undefined && stopped.length === 1 && stopped[0] === torches && get(torches)?.state === 'stopped'],
    ['a yes still counted after the server had gone down while it was waited for', downWhileAsked && approvals === 1],
    ['the project is right: 10 miles are 16.1, and feet still work', converts('miles.sh', 10) === '16.1' && converts('miles.sh', 100) === '160.9' && converts('feet.sh', 10) === '3.05'],
    ['every finished piece of work reported', [hike, cat, fix].every((id) => id && reports.includes(id))],
    ['the last answer has all of it right', /three|\b3\b/i.test(last) && /\b40\b/.test(last) && /\bhut\b/i.test(last) && /16\.1/.test(last)],
    [`all the work ended within ${minutes} minutes`, workers.every(isOver)],
  ];
  console.log(`# A busy day with ${model}\n\n${facts.map(([what, held]) => `- ${held ? '✓' : '✗'} ${what}`).join('\n')}\n\nIt took ${took} minutes. Answers took ${waits.join(', ')} seconds. The list has ${words(list)} words and the note ${words(letter)}.\n`);
  console.log(`## What it said was going on\n\n${status}\n\nNot finished then: ${unfinished.join('; ')}\n\n## When I called the headlamps off\n\n${calledOff}\n\n## The last answer\n\n${last}\n\nmiles.sh really says ${converts('miles.sh', 10)}.\n`);
  console.log(`## Questions I didn’t expect\n\n${surprises.map((each) => `- ${each}`).join('\n') || 'None.'}\n`);
  console.log(`## The work\n\n${workers.map((worker) => `### ${worker.number}. ${worker.title} (${worker.state}, can: ${worker.can.join(', ') || 'nothing more'})\n\nTask: ${worker.task}\n\n${worker.summary ?? ''}\n\n${wholePiece(worker)}\n\nIts own conversation:\n\n${home.store.latest(50, worker.id).map(({ author, text }) => `- ${author}: ${text.replaceAll('\n', ' ')}`).join('\n')}`).join('\n\n')}\n`);
  console.log(`## As it went\n\n${log.map((line) => `- ${line.replaceAll('\n', ' ')}`).join('\n')}`);
} finally {
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
