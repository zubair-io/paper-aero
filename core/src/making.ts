import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { Ask, Capability } from './capability.ts';
import type { Checked } from './check.ts';
import { NAMES, PLAN, runMade, TESTS, TOOLS, type Code, type Version } from './made.ts';
import { Mcp, type McpTool } from './mcp.ts';
import { ModelError } from './model.ts';
import { PluginProblem, visible, type Plugins } from './plugins.ts';
import { named, whereTo, type KeyPlace, type Reach } from './way-out.ts';
import { cleaned } from './web.ts';
import { tryAlone, workshop } from './workshop.ts';
import type { Worker } from './workers.ts';

const TRY = 'test_plugin';
const TRY_MS = 60_000;
const MOST_FILE = 60_000;
const MOST_LINES = 1_500;
/** Beyond the edge of the screen something could go unseen. */
const MOST_WIDE = 400;
const MOST_TOOLS = 20;
const MOST_SITES = 5;
const MOST_SCHEMA = 10_000;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,59}$/;
const QUERY_NAME = /^[\w.-]{1,60}$/;

const ABOUT = `You make a plug-in: tools that workers can use from then on, once the person has seen it and said yes. Your folder holds exactly three files, and there can be no others.

${PLAN} says what it is and where it may go:
{"name": "Train times", "about": "when the next trains leave", "sites": ["api.trains.example"], "changes": false, "key": {"site": "api.trains.example", "header": "Authorization", "before": "Bearer "}}
- "sites": only the exact names it has to reach, https only. Everything else is shut.
- "changes": true only if a tool has to add, change or delete something there. With false only GET works.
- "key": leave it out if the service needs none. "header" can be "query" instead, with the name of the field in the address. Paper Aero adds the key itself. The person types it in after their yes, so never ask for it, write one down or send one.

${TOOLS} has the tools:
export const tools = {
  next_train: {
    about: 'The next trains from a station, with time and platform.',
    input: { station: 'Name of the station', most: { type: 'number', description: 'How many', optional: true } },
    run: async ({ station, most = 3 }: { station: string; most?: number }) => {
      const answer = await fetch('https://api.trains.example/next?from=' + encodeURIComponent(station));
      if (!answer.ok) throw new Error('The train service answered ' + answer.status + '.');
      const { trains } = (await answer.json()) as { trains: { time: string; platform: string }[] };
      return trains.slice(0, most);
    },
  },
};
- Give back only what is needed, short, with the links where there are any. Say in plain words what went wrong.
- It can use fetch and plain TypeScript. No packages, files or other programs, and it remembers nothing between two pieces of work.
- Make only the tools they asked for, and as few as do the job.
- Every address has to be one they gave you, or one that the service’s own pages name. Never guess one, nor the names of the fields in an answer.
- When the service answers with an error, 404 too, the tool throws and says which. It’s never a “no” or an empty list, unless the service’s own pages say so.

${TESTS} tests them. There is no network here, so put an answer in the place of fetch:
import { expect, test } from 'bun:test';
import { tools } from './tools.ts';
test('gives the first trains', async () => {
  globalThis.fetch = (async () => Response.json({ trains: [{ time: '14:05', platform: '2' }] })) as unknown as typeof fetch;
  expect(await tools.next_train.run({ station: 'Delft' })).toEqual([{ time: '14:05', platform: '2' }]);
});

A test with an answer you made up proves little. If you can read web pages, first read how the service works, and open an address like the one your tool will ask, to see what a real answer looks like. Use that answer in your test.
When all three files are there, call ${TRY}. It has to pass before the person is asked.`;

const text = (description: string) => ({ type: 'string', description });

class Wrong extends Error {}

/**
 * Lets workers make plug-ins, and new versions of the ones that were made here. What they write is only ever run shut in,
 * and nothing can use it until the person has seen what it can reach and said yes. Null where nothing can be shut in.
 */
export function making(folder: string, plugins: Plugins): (() => Capability[]) | null {
  const shop = workshop({ folder });
  if (!shop) return null;

  const filesOf = async (worker: Worker): Promise<Partial<Code>> => {
    const found = await shop.filesNow!(worker, [...NAMES], Infinity);
    return Object.fromEntries(found.flatMap(({ path, text }) => (text === null ? [] : [[path, text]])));
  };

  /** What it's a new version of. Someone who goes on with a plug-in they made earlier in this work makes that one better. */
  const before = (worker: Worker, id: string | null) => plugins.madeNow(id ?? plugins.madeBy(worker.id));

  const begin = async (worker: Worker, id: string | null): Promise<void> => {
    const old = before(worker, id);
    if (!old || Object.keys(await filesOf(worker)).length) return;
    const signal = new AbortController().signal;
    for (const path of NAMES) await shop.use('write_file', { path, text: old.code[path] }, { worker, signal });
  };

  /** Tried by this program, so none of it is the model's word. Throws with what is wrong. */
  const tried = async (worker: Worker, id: string | null, signal: AbortSignal): Promise<Version> => {
    const files = await filesOf(worker);
    const missing = NAMES.filter((name) => !files[name]?.trim());
    if (missing.length) throw new Wrong(`${missing.join(' and ')} ${missing.length > 1 ? 'aren’t' : 'isn’t'} there yet.`);
    const code = files as Code;
    const long = NAMES.find((name) => code[name].length > MOST_FILE || code[name].split('\n').length > MOST_LINES);
    if (long) throw new Wrong(`${long} is too long. The most is ${MOST_LINES.toLocaleString('en-US')} lines and ${MOST_FILE.toLocaleString('en-US')} characters.`);
    const wide = NAMES.find((name) => code[name].split('\n').some((line) => line.length > MOST_WIDE));
    if (wide) throw new Wrong(`${wide} has a line of more than ${MOST_WIDE} characters. The person reads this, so break it up.`);
    const plan = planIn(code[PLAN]);
    const old = before(worker, id);
    const [name, about] = old ? [old.name, old.about] : [plan.name, plan.about];
    if (!old && plugins.isTaken(name)) throw new Wrong(`There is a plug-in called ${name} already. Give this one another name in ${PLAN}.`);

    const at = realpathSync(mkdtempSync(join(tmpdir(), 'aero-try-')));
    try {
      NAMES.forEach((name) => writeFileSync(join(at, name), code[name]));
      const mcp = new Mcp(runMade({ folder: at, file: TOOLS, reach: { sites: [], changes: false, key: null } }, { key: null }), null);
      const tools = await mcp.tools(signal).catch((error: unknown) => {
        signal.throwIfAborted();
        throw new Wrong(`It doesn’t start. ${error instanceof Error ? error.message.replaceAll(`${at}/`, '') : ''}`);
      }).finally(() => mcp.close());
      checkTools(tools);
      const { worked, output } = await tryAlone([process.execPath, '--no-install', 'test', join(at, TESTS)], [at], TRY_MS, signal);
      if (!worked) throw new Wrong(`Its tests don’t pass.\n${output.replaceAll(`${at}/`, '')}`);
      return { name, about, code, reach: plan.reach, tools: tools.map(({ name, description, schema }) => ({ name, description, schema })) };
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  };

  const capability = (id: string | null, slug: string, name: string): Capability => ({
    ...pick(shop),
    name: id ? `change-plugin:${slug}` : 'make-plugin',
    makesPlugins: true,
    summary: id
      ? `make a new version of ${name}, a plug-in that was made here, to put it right or add to it`
      : 'make a new plug-in: tools for a web service that nothing here can use yet. Only when they ask for one. They are shown it and say yes, without anyone asking for that',
    about: ABOUT,
    tools: [
      ...shop.tools.filter(({ function: { name } }) => ['list_files', 'read_file', 'write_file', 'change_file'].includes(name)),
      { type: 'function', function: { name: TRY, description: 'Start the plug-in the way it will be started, list its tools and run its tests. Says what is wrong.', parameters: { type: 'object', properties: { why: text('What you want to know from it') }, required: ['why'] } } },
    ],
    checking: 'Trying the plug-in',
    doing: (input) => ('why' in input ? 'Trying the plug-in' : shop.doing(input)),
    async now(worker) {
      await begin(worker, id);
      const files = Object.entries(await filesOf(worker));
      if (!files.length) return 'Your folder is empty.';
      const old = before(worker, id);
      return `${old ? `${old.name} is in use as it is in your folder, unless you changed that already. Keep its tools working for whoever uses them now, and change only what was asked.\n\n` : ''}Your folder now:\n${files.map(([path, words]) => `${path}:\n"""\n${words}\n"""`).join('\n\n')}`;
    },
    async use(tool, input, context) {
      const { worker, signal } = context;
      await begin(worker, id);
      if (tool === TRY) {
        const said = await tried(worker, id, signal).then(({ tools }) => ({ how: 'worked', said: `It starts, and its tests pass. Its tools: ${tools.map(({ name }) => name).join(', ')}.` }), (error: unknown) => {
          if (!(error instanceof Wrong)) throw error;
          return { how: 'failed', said: error.message };
        });
        (await shop.house!(worker))!.ran(TRY, said.how);
        return said.said;
      }
      const path = String(input['path'] ?? '').replace(/^\.?\//, '');
      if (tool.endsWith('_file') && !(NAMES as readonly string[]).includes(path)) return `Nothing was done. A plug-in is only ${NAMES.join(', ')}, with nothing beside them.`;
      return shop.use(tool, { ...input, ...(tool.endsWith('_file') && { path }) }, context);
    },
    async check(worker, signal): Promise<Checked | null> {
      const command = 'the plug-in';
      return tried(worker, id, signal).then((): Checked => ({ how: 'passed', command, said: '', isOurs: true }), (error: unknown): Checked => {
        if (!(error instanceof Wrong)) throw error;
        return { how: 'failed', command, said: error.message, isOurs: true };
      });
    },
    async whenDone(worker, signal = new AbortController().signal) {
      const files = await filesOf(worker);
      const old = before(worker, id);
      if (!Object.keys(files).length || (old && NAMES.every((name) => old.code[name] === files[name]))) return null;
      const version = await tried(worker, id, signal).catch((error: unknown) => {
        if (!(error instanceof Wrong)) throw error;
        throw new ModelError(`The plug-in isn’t ready, so there’s nothing to say yes to yet. ${error.message.split('\n')[0]} Tell me to go on, and I’ll try to put it right.`, false);
      });
      return asking(version, old, worker.project === null ? null : plugins.nameOfProject(worker.project));
    },
    async afterYes(input, { worker }) {
      const { version, from } = input as { version: Version; from: { id: string; number: number } | null };
      try {
        const { name, needsKey } = plugins.putIn(version, from, worker);
        const where = from ? 'The new version is in' : `${name} is in, and workers can use it${worker.project === null ? '' : ` for work on ${plugins.nameOfProject(worker.project)}`}`;
        return { said: `${where}. ${needsKey ? 'It needs its key first. Type it in under Plug-ins.' : 'It hasn’t been tried with the real service yet, so ask for something small first.'}` };
      } catch (error) {
        if (!(error instanceof PluginProblem)) throw error;
        return { said: `Nothing was changed. ${error.message}`, blocked: true };
      }
    },
  });
  // Whoever holds one of these compares it with what is there later, so it has to stay the same one.
  const made = new Map<string, Capability>();
  const once = (id: string | null, slug: string, name: string): Capability => {
    const at = `${id} ${name}`;
    const known = made.get(at) ?? capability(id, slug, name);
    made.set(at, known);
    return known;
  };
  return () => [once(null, '', ''), ...plugins.madeHere().map(({ id, slug, name }) => once(id, slug, name))];
}

/** What it shares with a worker that builds something. Nothing of it runs a command, so there is no way out of the three files. */
function pick({ looks, readsOutside, handsOn, receipt, inWords, fromWords }: Capability): Pick<Capability, 'looks' | 'readsOutside' | 'handsOn' | 'receipt' | 'inWords' | 'fromWords'> {
  return { looks: looks!, readsOutside, handsOn: handsOn!, receipt: receipt!, inWords: inWords!.replace('src/main.ts', TOOLS), fromWords: fromWords! };
}

const line = (value: unknown, most: number): string => (typeof value === 'string' ? cleaned(value).replace(/\s+/g, ' ').trim().slice(0, most) : '');

/** Reads what it says about itself. Whatever isn't exactly right is told, never guessed. */
export function planIn(words: string): { name: string; about: string; reach: Reach } {
  const plan = (() => {
    try {
      return JSON.parse(words) as unknown;
    } catch (error) {
      throw new Wrong(`${PLAN} isn’t JSON: ${error instanceof Error ? error.message : ''}`);
    }
  })();
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Wrong(`${PLAN} has to be one object.`);
  const { name, about, sites = [], changes = false, key = null } = plan as Record<string, unknown>;
  const called = line(name, 40);
  if (!/[a-z0-9]/i.test(called)) throw new Wrong(`${PLAN} needs a "name", in at most 40 characters.`);
  if (!line(about, 200)) throw new Wrong(`${PLAN} needs "about": what it’s for, in a few words.`);
  if (!Array.isArray(sites) || sites.length > MOST_SITES || !sites.every(isSite)) throw new Wrong(`"sites" in ${PLAN} is a list of at most ${MOST_SITES} exact names, such as "api.example.com", without https:// or a path. It can’t be an address on this computer or in the home.`);
  if (typeof changes !== 'boolean') throw new Wrong(`"changes" in ${PLAN} is true or false.`);
  return { name: called, about: line(about, 200), reach: { sites: [...new Set((sites as string[]).map((site) => site.toLowerCase()))], changes, key: key === null ? null : keyIn(key, sites as string[]) } };
}

/** A name on the internet, and nothing that looks like one but isn't. */
const isSite = (site: unknown): boolean =>
  typeof site === 'string' && site.length <= 200 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(site) && !isIP(site) && URL.canParse(`https://${site}`) && new URL(`https://${site}`).host === site.toLowerCase();

function keyIn(key: unknown, sites: string[]): KeyPlace {
  const { site, header, before, query } = (key && typeof key === 'object' ? key : {}) as Record<string, unknown>;
  const at = typeof site === 'string' ? site.toLowerCase() : '';
  if (!sites.some((each) => each.toLowerCase() === at)) throw new Wrong(`The "site" of "key" in ${PLAN} has to be one of its sites.`);
  if (typeof header === 'string' && query === undefined && HEADER_NAME.test(header) && (before === undefined || (typeof before === 'string' && /^[\x20-\x7e]{0,40}$/.test(before)))) return { site: at, header, ...(before ? { before: before as string } : {}) };
  if (typeof query === 'string' && header === undefined && QUERY_NAME.test(query)) return { site: at, query };
  throw new Wrong(`"key" in ${PLAN} needs either "header", the name of a header, or "query", the name of a field in the address.`);
}

function checkTools(tools: McpTool[]): void {
  if (!tools.length) throw new Wrong(`${TOOLS} has no tools. It has to say: export const tools = { … }`);
  if (tools.length > MOST_TOOLS) throw new Wrong(`It has ${tools.length} tools. The most is ${MOST_TOOLS}, and fewer is better.`);
  const odd = tools.find(({ name }) => !TOOL_NAME.test(name));
  if (odd) throw new Wrong(`The tool “${cleaned(odd.name).slice(0, 60)}” needs a name like next_train: small letters, numbers and _.`);
  const silent = tools.find(({ description }) => !description.trim());
  if (silent) throw new Wrong(`The tool ${silent.name} needs “about”: what it does, in one sentence.`);
  const long = tools.find(({ schema, description }) => JSON.stringify(schema).length > MOST_SCHEMA || description.length > 1_000);
  if (long) throw new Wrong(`What the tool ${long.name} says about itself is too long.`);
}

const keyWords = ({ key }: Reach): string => (key ? `It needs a key, which you type in under Plug-ins. Paper Aero sends it to ${key.site} only, and the plug-in never sees it.` : '');

function asking(version: Version, old: (Version & { id: string; number: number }) | null, project: string | null): Ask {
  const { name, about, code, reach, tools } = version;
  const had = old?.tools.map((tool) => tool.name) ?? [];
  const has = tools.map((tool) => tool.name);
  const [added, gone] = [has.filter((each) => !had.includes(each)), had.filter((each) => !has.includes(each))];
  const inWords = (each: string[]) => named(each.map((tool) => `“${tool.replace(/_+/g, ' ')}”`));
  const isSameReach = old && JSON.stringify(old.reach) === JSON.stringify(reach);
  return {
    question: old ? `May the new version of ${name} go in?` : `May I add the plug-in ${name}?`,
    detail: [
      `${name}: ${about}`,
      `What it can do:\n${tools.map((tool) => `- ${tool.name}: ${line(tool.description, 1_000)}`).join('\n')}`,
      `${whereTo(reach)}${reach.key ? ` ${keyWords(reach)} It goes in the ${'header' in reach.key ? `header ${reach.key.header}` : `address, as ${reach.key.query}`}.` : ''}`,
      ...(old ? [`What changes in its code since version ${old.number}:`] : ['All of its code:']),
      NAMES.map((path) => diffOf(path, old?.code[path] ?? '', code[path])).filter(Boolean).join('\n'),
    ].join('\n\n'),
    mind: old
      ? [
          ...(added.length ? [`New: ${inWords(added)}.`] : []),
          ...(gone.length ? [`No longer there: ${inWords(gone)}.`] : []),
          isSameReach ? `What it can reach stays the same. ${whereTo(reach)}` : `What it can reach changes. ${whereTo(reach)} Before: ${whereTo(old.reach)}`,
          ...(!isSameReach && reach.key ? [keyWords(reach)] : []),
          'The version you have now is kept, so you can go back to it under Plug-ins.',
        ]
      : [
          `It can do ${inWords(has)}.`,
          whereTo(reach),
          ...(reach.changes ? ['Its tools ask you each time, until you decide otherwise under Plug-ins.'] : []),
          ...(reach.key ? [keyWords(reach)] : []),
          project === null ? 'It will be on for all work.' : `It will be on for work on ${project} only.`,
          'Paper Aero started it and its own tests pass. It hasn’t been tried with the real service.',
        ],
    yes: old ? 'Use the new version' : 'Add it',
    no: 'Not now',
    input: { version, from: old && { id: old.id, number: old.number } },
  };
}

const AROUND = 3;

/** Line by line, in the form git shows it. Empty when nothing changed. */
export function diffOf(path: string, old: string, next: string): string {
  if (old === next) return '';
  const linesOf = (text: string) => (text ? visible(text.replace(/\r\n/g, '\n')).replace(/\n$/, '').split('\n') : []);
  const [a, b] = [linesOf(old), linesOf(next)];
  const start = a.findIndex((line, i) => line !== b[i]);
  const from = start === -1 ? a.length : start;
  let end = 0;
  while (end < Math.min(a.length, b.length) - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [was, is] = [a.slice(from, a.length - end), b.slice(from, b.length - end)];
  const lines = [...a.slice(0, from).map((line) => ` ${line}`), ...middle(was, is), ...a.slice(a.length - end).map((line) => ` ${line}`)];
  const isNear = lines.map((_, i) => lines.slice(Math.max(0, i - AROUND), i + AROUND + 1).some((line) => line[0] !== ' '));
  const shown = lines.flatMap((line, i) => (isNear[i] ? (i > 0 && !isNear[i - 1] ? ['@@', line] : [line]) : []));
  return [`diff --git a/${path} b/${path}`, ...(isNear[0] ? ['@@'] : []), ...shown].join('\n');
}

/** What both have, in the same order, stays. The rest went or came. */
function middle(a: string[], b: string[]): string[] {
  const same = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) same[i]![j] = a[i] === b[j] ? same[i + 1]![j + 1]! + 1 : Math.max(same[i + 1]![j]!, same[i]![j + 1]!);
  const lines: string[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) (lines.push(` ${a[i++]}`), j++);
    else if (i < a.length && (j === b.length || same[i + 1]![j]! >= same[i]![j + 1]!)) lines.push(`-${a[i++]}`);
    else lines.push(`+${b[j++]}`);
  }
  return lines;
}
