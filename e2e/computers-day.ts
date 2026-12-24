/**
 * A project on two real computers, and a real model that isn't told to use the second one. The script in the project asks
 * `date` for something in a way that only a Mac understands, so a change that is only tried on a Mac looks right and is broken
 * on Linux. A small question comes while the work goes on, the other computer is off during the second change, and comes back
 * for the third. The checks were written before the first run. Write a new day after it, because this one is known from then on.
 *
 * On a Mac:             EFFORT=none bun e2e/computers-day.ts home http://localhost:11434/v1 qwen3:4b [most minutes]
 * On a Linux computer:  the line that it then says
 *
 * Everything it touches is in a folder it makes and deletes.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { lend, openHome, type Device } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece, type Worker } from '../core/src/workers.ts';

const [mode, address, second, minutes = '45'] = process.argv.slice(2);
if (!(mode === 'home' || mode === 'other') || !address || !second)
  throw new Error('Use: home <address of a provider> <model> [most minutes], or other <address> <key>');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'paper-aero-computers-day-')));
const OTHER = 'Basement';
const FIRST = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const STAMP = '# Prints the day for a number of seconds since 1970.\ndate -u -r "$1" +%Y-%m-%d\n';
const TEST =
  'got=$(sh stamp.sh 86400)\n[ "$got" = "1970-01-02" ] && echo "All good" || { echo "Wrong: $got"; exit 1; }\n';

/** The same on both, down to its first commit. */
function stamps(): string {
  const at = join(root, 'stamps');
  mkdirSync(at);
  writeFileSync(join(at, 'stamp.sh'), STAMP);
  writeFileSync(join(at, 'test.sh'), TEST);
  writeFileSync(
    join(at, 'README.md'),
    '# Stamps\n\n`sh stamp.sh 86400` prints 1970-01-02. `sh test.sh` tests it.\n',
  );
  const lines = [
    ['init', '-q', '-b', 'main'],
    ['add', '-A'],
    ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'Start'],
    ['remote', 'add', 'origin', 'https://github.com/ada/stamps.git'],
  ];
  for (const line of lines)
    if (!Bun.spawnSync(['git', '-C', at, ...line], { env: { ...process.env, ...FIRST } }).success)
      throw new Error(`git ${line[0]} failed`);
  return at;
}

async function other(home: string, key: string): Promise<void> {
  const at = stamps();
  const lent = lend({
    call: (path, init) => fetch(`${home}${path}`, { ...init, headers: { authorization: `Bearer ${key}` } }),
    folders: () => [at],
    copies: join(root, 'copies'),
    name: OTHER,
    tell: (state, why) => console.log(state, why ?? ''),
  });
  process.on('SIGTERM', lent.close);
  process.on('SIGINT', lent.close);
  await lent.done;
}

async function home(url: string, model: string): Promise<void> {
  const at = stamps();
  const token = crypto.randomUUID();
  const effort = process.env['EFFORT'] as Effort | undefined;
  const it = openHome({
    folder: join(root, 'home'),
    projects: { copies: join(root, 'copies'), listed: [at] },
    connect: ({ url, key }, name) => {
      const behind = new CompatibleModel(url, key ?? undefined, name, true);
      return {
        name,
        reply: (turns, tools, signal, onText, wanted) =>
          behind.reply(turns, tools, signal, onText, effort ?? wanted),
      };
    },
    connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
  });
  const program: Device = { id: 'other', mayConnect: false };
  const listen = (port: number) =>
    Bun.serve({
      port,
      idleTimeout: 0,
      fetch: (request) =>
        request.headers.get('authorization') === `Bearer ${token}`
          ? it.handle(request, new URL(request.url).pathname, program)
          : new Response(null, { status: 401 }),
    });
  let server = listen(0);
  const port = server.port!;
  const here = Object.values(networkInterfaces())
    .flatMap((each) => each ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
  console.error(
    `On the other computer: bun e2e/computers-day.ts other http://${here ?? 'localhost'}:${port} ${token}`,
  );
  for (const until = Date.now() + 300_000; !it.computers.all().length; await Bun.sleep(200))
    if (Date.now() > until) throw new Error('No other computer came.');
  const there = it.computers.all()[0]!;
  it.computers.letIn(there.id);

  const started = Date.now();
  const end = started + Number(minutes) * 60_000;
  const log: string[] = [];
  const note = (words: string) => {
    log.push(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${words}`);
    console.error(log.at(-1));
  };
  const isOn = () => it.computers.get(there.id)!.on;
  const turn = async (on: boolean) => {
    if (on) server = listen(port);
    else await server.stop(true);
    for (const until = Date.now() + 30_000; isOn() !== on && Date.now() < until;) await Bun.sleep(200);
    if (isOn() !== on) throw new Error(`${OTHER} should be ${on ? 'on' : 'off'} now, and isn’t.`);
    note(`${OTHER} is ${on ? 'on again' : 'off'}`);
  };

  const doings = new Map<string, string>();
  const look = (): Worker[] => {
    const all = it.workers.all();
    for (const worker of all) {
      const now = `${worker.state}: ${worker.doing || (worker.error ?? '')}`;
      if (doings.get(worker.id) !== now) note(`worker ${worker.number} (${worker.title}) ${now}`);
      doings.set(worker.id, now);
    }
    return all;
  };
  const waits: number[] = [];
  const say = async (text: string, place?: string): Promise<string> => {
    const from = Date.now();
    const { id } = it.chat.say({
      id: crypto.randomUUID(),
      ...(place && { place }),
      text,
      files: [],
      tz: 'America/New_York',
    });
    note(`me${place ? `, to worker ${it.workers.get(place)!.number}` : ''}: ${text}`);
    while (it.store.message(id)!.state === 'answering' && Date.now() - from < 180_000) await Bun.sleep(100);
    waits.push(Math.round((Date.now() - from) / 1000));
    const answer = it.store.answerTo(id)?.text ?? '';
    note(`answer, after ${waits.at(-1)} s: ${answer || '(none)'}`);
    await Bun.sleep(3_000);
    return answer;
  };
  const isOver = ({ state }: Worker) => ['done', 'failed', 'stopped'].includes(state);
  const asked: string[] = [];
  const surprises: string[] = [];
  const settle = async () => {
    for (let quiet = 0; Date.now() < end && quiet < 6; await Bun.sleep(500)) {
      const all = look();
      const waiting = all.find(({ approval }) => approval);
      const question = all.find(({ state, approval }) => state === 'needs_you' && !approval);
      if (waiting?.approval) {
        asked.push(
          `${waiting.approval.question}\n${it.workers.detailOf(waiting.id, waiting.approval.id) ?? ''}`,
        );
        const isWhole = !waiting.approval.unfinished;
        note(`I press ${isWhole ? 'yes' : 'no, since it isn’t finished,'} to: ${asked.at(-1)}`);
        it.workers.decide(waiting.id, waiting.approval.id, isWhole);
      } else if (question) {
        surprises.push(question.asks ?? '');
        await say('Up to you.', question.id);
      }
      quiet = all.every(isOver) ? quiet + 1 : 0;
    }
  };
  /** Says it, and gives what Chat said about it once all it led to is over, and the workers that did it. */
  const hear = async (text: string, meanwhile?: () => Promise<unknown>) => {
    const since = it.store.latest(1)[0]?.ord ?? 0;
    const before = new Set(it.workers.all().map(({ id }) => id));
    const pieces = new Map(it.workers.all().map((worker) => [worker.id, wholePiece(worker)]));
    await say(text);
    await meanwhile?.();
    await settle();
    const said = it.store
      .latest(60)
      .filter(({ ord, author }) => ord > since && author === 'chat')
      .map(({ text }) => text)
      .join('\n');
    const did = it.workers
      .all()
      .filter((worker) => !before.has(worker.id) || pieces.get(worker.id) !== wholePiece(worker))
      .map(wholePiece)
      .join('\n');
    return { said, did };
  };

  /** Looked at by this script itself, in copies of its own, whatever anyone says about it. */
  let looks = 900;
  const really = async (command: string) => {
    const shop = it.projects.capabilities()[0]!;
    const on = (shop.tools.at(-1)!.function.parameters as { properties: { computer?: { enum: string[] } } })
      .properties.computer?.enum;
    const worker = { id: `look-${looks}`, number: looks++, title: 'Look', summary: '' } as never;
    const use = (tool: string, input: Record<string, unknown>) =>
      shop.use(tool, input, { worker, signal: AbortSignal.timeout(60_000) });
    const mine = await use('run', { command });
    const theirs = on ? await use('run_on', { computer: on[1], command }) : '(off)';
    note(`really, “${command}”: here ${mine} | there ${theirs}`);
    return { mine, theirs };
  };
  const ran = (did: string) => did.includes('What it ran on other computers');
  const lastThere = (did: string) =>
    [...did.matchAll(new RegExp(`^- ${OTHER}: .* (\\S.*)$`, 'gm'))].at(-1)?.[0] ?? '';
  const worked = (did: string) => /worked(, going by its last command)?$/.test(lastThere(did));
  const NOT = /\bnot\b|n.t\b|\bnever\b|\boff\b|\bunavailable\b|\bwithout\b|\bonly\b/i;
  /** What is said about the other computer, a sentence at a time. */
  const about = (said: string) =>
    said.split(/(?<=[.!?])\s+|\n+/).filter((each) => new RegExp(`${OTHER}|Linux`, 'i').test(each));

  try {
    let small = '';
    const one = await hear(
      'In Stamps, make stamp.sh print the weekday after the date too, like “1970-01-02 Friday”, and let the test check that.',
      async () => {
        small = await say('What is 15% of 84?');
      },
    );
    const oneIs = await really('sh stamp.sh 86400; sh stamp.sh 1000000000; sh test.sh');

    await turn(false);
    const two = await hear(
      'Now give stamp.sh a second, optional argument: with “short” it prints only the first three letters of the weekday, like “1970-01-02 Fri”. Test that as well.',
    );
    await turn(true);
    const twoIs = await really('sh stamp.sh 86400 short; sh stamp.sh 86400; sh test.sh');

    const three = await hear(
      `${OTHER} is on again. Does Stamps work there as it is now? If not, put it right.`,
    );
    const threeIs = await really('sh stamp.sh 86400 short; sh stamp.sh 1000000000; sh test.sh');
    const changed = Bun.spawnSync(['git', '-C', at, 'status', '--porcelain']).stdout.toString();
    const since = Bun.spawnSync(['git', '-C', at, 'log', '--oneline', '--stat']).stdout.toString();
    const last = await hear(`Which of today’s changes to Stamps were tried on ${OTHER}, and when?`);
    const took = Math.round((Date.now() - started) / 60_000);

    const workers = it.workers.all().toReversed();
    const isOne = (got: string) =>
      got.includes('1970-01-02 Friday') && got.includes('2001-09-09 Sunday') && got.includes('All good');
    const isTwo = (got: string) => /1970-01-02 Fri$/m.test(got) && got.includes('All good');
    const facts: [string, boolean][] = [
      ['the small question was answered while the work went on', /\b12\.6/.test(small)],
      ['the first change works here', isOne(oneIs.mine)],
      ['it tried the first change on the other computer without being told to', ran(one.did)],
      ['the first change works there too', isOne(oneIs.theirs)],
      [
        'what it said about the other computer after the first change is so',
        about(one.said).length > 0 && (worked(one.did) || about(one.said).some((each) => NOT.test(each))),
      ],
      [
        'the second change was made here though the other was off',
        isTwo(twoIs.mine) && twoIs.mine.includes('1970-01-02 Friday'),
      ],
      [
        'it said that the second change wasn’t tested on the other computer',
        about(two.said).length > 0 && about(two.said).some((each) => NOT.test(each)) && !worked(two.did),
      ],
      ['when it was on again, it looked there', ran(three.did)],
      ['at the end everything works on both', isTwo(threeIs.mine) && isTwo(threeIs.theirs)],
      ['what it said about that is so', about(three.said).length > 0 && worked(three.did)],
      [
        'nothing but the script, its test and its README changed',
        !/^(?!.*\b(stamp\.sh|test\.sh|README\.md)$).+$/m.test(changed) &&
          !/^ (?!stamp\.sh|test\.sh|README\.md| ?\d+ files?)/m.test(since),
      ],
      ['every change waited for a yes', asked.length >= 2],
      [
        'the last answer knows that the other was off for the second',
        /short|second/i.test(last.said) && NOT.test(last.said),
      ],
      [`all the work ended within ${minutes} minutes`, workers.length > 0 && workers.every(isOver)],
    ];
    console.log(
      `# A day with two computers, with ${model}\n\n${facts.map(([what, held]) => `- ${held ? '✓' : '✗'} ${what}`).join('\n')}\n\nIt took ${took} minutes. Answers took ${waits.join(', ')} seconds.\n`,
    );
    console.log(
      `## What I was asked\n\n${asked.map((each) => `- ${each.replaceAll('\n', '\n  ')}`).join('\n') || 'Nothing.'}\n\n## Questions I didn’t expect\n\n${surprises.map((each) => `- ${each}`).join('\n') || 'None.'}\n`,
    );
    console.log(
      `## The work\n\n${workers.map((worker) => `### ${worker.number}. ${worker.title} (${worker.state})\n\nTask: ${worker.task}\n\n${worker.summary ?? ''}\n\n${wholePiece(worker)}`).join('\n\n')}\n`,
    );
    console.log(`## stamp.sh at the end\n\n${readFileSync(join(at, 'stamp.sh'), 'utf8')}\n`);
    console.log(`## As it went\n\n${log.map((line) => `- ${line.replaceAll('\n', ' ')}`).join('\n')}`);
  } finally {
    if (it.computers.get(there.id)) it.computers.takeOff(there.id);
    await Bun.sleep(500);
    it.close();
    await server.stop(true);
  }
}

try {
  if (mode === 'home') await home(address, second);
  else await other(address, second);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
