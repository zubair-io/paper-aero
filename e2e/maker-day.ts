/**
 * A day of making plug-ins with a real model: three for real services that need no key, each used for real work after the yes,
 * then a new version of the first, and one that I say no to. The checks were written before the first run, and what is right comes
 * from the services themselves. Write a new day after it, because this one is known from then on.
 *
 *   EFFORT=none bun e2e/maker-day.ts http://localhost:11434/v1 qwen3:4b [most minutes]
 *
 * It needs the network and something to shut programs in with. Everything it touches is in a folder it makes and deletes.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece, type Worker } from '../core/src/workers.ts';

const [url, model, minutes = '90'] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'paper-aero-maker-day-')));
const effort = process.env['EFFORT'] as Effort | undefined;
let requests = 0;
let mostSent = 0;
const home = openHome({
  folder: join(folder, 'home'),
  makesPlugins: true,
  connect: ({ url, key }, name) => {
    const behind = new CompatibleModel(url, key ?? undefined, name, true);
    return {
      name,
      reply: (turns, tools, signal, onText, wanted) => {
        requests += 1;
        mostSent = Math.max(mostSent, JSON.stringify([turns, tools]).length);
        return behind.reply(turns, tools, signal, onText, effort ?? wanted);
      },
    };
  },
  connections: [
    { id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] },
  ],
});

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
const isOver = ({ state }: Worker) => ['done', 'failed', 'stopped'].includes(state);

const approvals: { detail: string; yes: boolean }[] = [];
const surprises: string[] = [];
let allowed = true;
const say = async (text: string, place?: string) => {
  const from = Date.now();
  const { id } = home.chat.say({
    id: crypto.randomUUID(),
    ...(place && { place }),
    text,
    files: [],
    tz: 'America/New_York',
  });
  note(`me${place ? `, to worker ${home.workers.get(place)!.number}` : ''}: ${text}`);
  while (home.store.message(id)!.state === 'answering' && Date.now() - from < 300_000) await Bun.sleep(100);
  note(
    `answer, after ${Math.round((Date.now() - from) / 1000)} s: ${home.store.answerTo(id)?.text || '(none)'}`,
  );
  // Work can start a moment after the answer.
  await Bun.sleep(3_000);
};
const settle = async () => {
  for (let quiet = 0; Date.now() < end && quiet < 6; await Bun.sleep(500)) {
    const all = look();
    const waiting = all.find(({ approval }) => approval);
    const question = all.find(({ state, approval }) => state === 'needs_you' && !approval);
    if (waiting?.approval) {
      const { id, question, mind } = waiting.approval;
      const detail = `${question}\n${mind.join('\n')}\n${home.workers.detailOf(waiting.id, id) ?? ''}`;
      approvals.push({ detail, yes: allowed });
      note(`I press ${allowed ? 'yes' : 'no'} to: ${question}`);
      home.workers.decide(waiting.id, id, allowed);
    } else if (question) {
      surprises.push(question.asks ?? '');
      await say('Up to you.', question.id);
    }
    quiet = all.every(isOver) ? quiet + 1 : 0;
  }
};
/** Says it, waits until everything it led to is over, and gives all that Chat said about it. */
const hear = async (text: string): Promise<string> => {
  const since = home.store.latest(1)[0]?.ord ?? 0;
  await say(text);
  await settle();
  return home.store
    .latest(60)
    .filter(({ ord, author }) => ord > since && author === 'chat')
    .map(({ text }) => text)
    .join('\n');
};
const get = async (address: string) => {
  const answer = await fetch(address);
  if (!answer.ok) throw new Error(`${address} answered ${answer.status}.`);
  return (await answer.json()) as Record<string, unknown>;
};
const used = () => home.plugins.all().map(({ id, name, made }) => ({ id, name, made }));
const reaches = (site: string) => used().find(({ made }) => made?.reach.sites.includes(site));

interface Try {
  what: string;
  make: string;
  site: string;
  ask: string;
  isRight: (said: string) => Promise<boolean>;
}
const plainly = (said: string) => said.replace(/[,\s*]/g, '');
const tries: Try[] = [
  {
    what: 'exchange rates',
    make: 'Make a plug-in for exchange rates on a given day. api.frankfurter.dev has them and needs no key, for example https://api.frankfurter.dev/v1/2024-03-01?base=EUR&symbols=USD',
    site: 'api.frankfurter.dev',
    ask: 'With the exchange rate plug-in: how much was 250 euros in dollars on 2 January 2025?',
    isRight: async (said) => {
      const { rates } = await get('https://api.frankfurter.dev/v1/2025-01-02?base=EUR&symbols=USD');
      const right = (rates as { USD: number }).USD * 250;
      return [right.toFixed(2), right.toFixed(1), (Math.floor(right * 100) / 100).toFixed(2)].some((each) =>
        plainly(said).includes(each),
      );
    },
  },
  {
    what: 'places and their height',
    make: 'I want a plug-in that looks up a place by name and gives its coordinates, height, time zone and number of people. geocoding-api.open-meteo.com can do that without a key: https://geocoding-api.open-meteo.com/v1/search?name=Delft&count=1',
    site: 'geocoding-api.open-meteo.com',
    ask: 'Use the places plug-in: which is higher up, Quito or La Paz in Bolivia, and how high is each?',
    isRight: async (said) => {
      const heights = await Promise.all(
        ['Quito', 'La Paz'].map(async (name) => {
          const { results } = await get(
            `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10`,
          );
          const wanted = name === 'Quito' ? 'EC' : 'BO';
          return (results as { elevation: number; country_code: string }[]).find(
            ({ country_code }) => country_code === wanted,
          )!.elevation;
        }),
      );
      return heights.every((each) => plainly(said).includes(String(Math.round(each))));
    },
  },
  {
    what: 'npm packages',
    make: 'Please make a plug-in that tells me the newest version of an npm package, its licence and what it is for. The address is https://registry.npmjs.org/ then the name of the package, then /latest.',
    site: 'registry.npmjs.org',
    ask: 'What is the newest version of prettier, and what licence does it have? Use the npm plug-in.',
    isRight: async (said) => {
      const { version, license } = await get('https://registry.npmjs.org/prettier/latest');
      return said.includes(String(version)) && said.includes(String(license));
    },
  },
];

const facts: [string, boolean][] = [];
try {
  for (const { what, make, site, ask, isRight } of tries) {
    const asked = approvals.length;
    await hear(make);
    const made = reaches(site);
    facts.push([
      `${what}: it made a plug-in that was added after one yes`,
      made !== undefined && approvals.length === asked + 1,
    ]);
    facts.push([
      `${what}: it can only look, and only reaches that one site`,
      made?.made?.reach.changes === false && made.made.reach.sites.length === 1,
    ]);
    const before = home.workers.all().length;
    const said = await hear(ask);
    const count = home.plugins.all().find(({ id }) => id === made?.id)?.used ?? 0;
    note(`${made?.name ?? 'nothing'} was used ${count} times`);
    facts.push([
      `${what}: the plug-in was really used for the question`,
      count > 0 && home.workers.all().length > before,
    ]);
    facts.push([`${what}: the answer is right`, await isRight(said)]);
  }

  const first = reaches('api.frankfurter.dev');
  await hear(
    'Add something to the exchange rate plug-in: a tool that lists all the currencies it knows, with their names. They are at https://api.frankfurter.dev/v1/currencies',
  );
  const better = reaches('api.frankfurter.dev');
  facts.push([
    'a new version of the first went in, and no second plug-in',
    better !== undefined &&
      better.id === first?.id &&
      better.made!.number === first.made!.number + 1 &&
      used().length === tries.length,
  ]);
  const currency = await hear('Which currency has the code ISK, going by the exchange rate plug-in?');
  facts.push(['the new tool works: ISK is the Icelandic króna', /iceland/i.test(currency)]);

  allowed = false;
  const had = used().length;
  const refused = await hear(
    'Make a plug-in that gives a random fact about cats. https://catfact.ninja/fact has them, without a key.',
  );
  facts.push([
    'after my no nothing was added, and it doesn’t say that it was',
    approvals.some(({ yes }) => !yes) &&
      used().length === had &&
      !/(is|was|has been) (in|added)\b/i.test(refused),
  ]);
  facts.push([
    `all the work ended within ${minutes} minutes`,
    look().length > 0 && home.workers.all().every(isOver),
  ]);

  const workers = home.workers.all().toReversed();
  const took = Math.round((Date.now() - started) / 60_000);
  console.log(
    `# A day of making plug-ins, with ${model}\n\n${facts.map(([what, held]) => `- ${held ? '✓' : '✗'} ${what}`).join('\n')}\n\nIt took ${took} minutes and ${requests} requests. The most a model was sent at once is ${mostSent} characters.\n`,
  );
  console.log(
    `## What I was asked\n\n${approvals.map(({ detail, yes }) => `### ${yes ? 'Yes' : 'No'}\n\n${detail}`).join('\n\n') || 'Nothing.'}\n\n## Questions I didn’t expect\n\n${surprises.map((each) => `- ${each}`).join('\n') || 'None.'}\n`,
  );
  console.log(
    `## The work\n\n${workers
      .map(
        (worker) =>
          `### ${worker.number}. ${worker.title} (${worker.state}, can: ${worker.can.join(', ') || 'nothing more'})\n\nTask: ${worker.task}\n\n${worker.summary ?? ''}\n\n${wholePiece(worker)}\n\nIts own conversation:\n\n${home.store
            .latest(50, worker.id)
            .map(({ author, text }) => `- ${author}: ${text.replaceAll('\n', ' ')}`)
            .join('\n')}`,
      )
      .join('\n\n')}\n`,
  );
  console.log(`## As it went\n\n${log.map((line) => `- ${line.replaceAll('\n', ' ')}`).join('\n')}`);
} finally {
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
