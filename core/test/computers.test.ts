import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { After, Ask } from '../src/capability.ts';
import type { Connected } from '../src/connected.ts';
import type { Device } from '../src/handler.ts';
import { openHome, type Home } from '../src/home.ts';
import { lend } from '../src/lend.ts';
import type { Worker } from '../src/workers.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, given, has, openWith, scripted, until } from './help.ts';

const lending: { close: () => void }[] = [];
const homes: Home[] = [];
afterEach(() => {
  lending.splice(0).forEach((each) => each.close());
  homes.splice(0).forEach((each) => each.close());
  cleanUp();
});

const owner: Device = { id: 'mac', mayConnect: true };
const program: Device = { id: 'program', mayConnect: false };
const REMOTE = 'git@code.example:ada/calculator.git';

const git = (at: string, ...args: string[]) => {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
  return stdout.toString().trim();
};

function repository(name: string, remote?: string): string {
  const at = join(realpathSync(folder()), name);
  mkdirSync(at);
  writeFileSync(join(at, 'sum.sh'), 'echo $(($1 - $2))\n');
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  if (remote) git(at, 'remote', 'add', 'origin', remote);
  return at;
}

function open(listed: string[] = [], at = folder()) {
  const home = openHome({ folder: at, computer: 'Basement', projects: { copies: join(at, 'copies'), listed }, patienceMs: 150 });
  homes.push(home);
  const ask = (method: string, path: string, body?: object, device = owner) => home.handle(new Request(`http://home${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), path.split('?')[0]!, device);
  const all = async (device = owner) => (await (await ask('GET', '/connected', undefined, device)).json()) as ReturnType<Connected['all']>;
  return { home, ask, all, at };
}

/** Another computer, as far as the home can tell. `cut` breaks its line and keeps it off until `mend`. */
function other(home: Home, folders: string[], device = program, isOld = false) {
  let isOff = false;
  const lines = new Set<AbortController>();
  const told: string[] = [];
  const call = async (path: string, init: RequestInit = {}) => {
    if (isOff) throw new Error('No way there.');
    const line = new AbortController();
    lines.add(line);
    init.signal?.addEventListener('abort', () => line.abort());
    const url = new URL(`http://home${path}`);
    const answer = await home.handle(new Request(url.href, { ...init, signal: line.signal }), url.pathname, device);
    // One from before a kind of task was there reads its name as nothing it knows.
    const older = new TransformStream<Uint8Array, Uint8Array>({ transform: (bytes, to) => to.enqueue(new TextEncoder().encode(new TextDecoder().decode(bytes).replaceAll(/"do":"(filesFor|check)"/g, '"do":"unheardOf"'))) });
    return isOld && answer.body ? new Response(answer.body.pipeThrough(older), answer) : answer;
  };
  const lent = lend({ call, folders: () => folders, copies: folder(), name: 'Study', retryMs: 20, tell: (state, why) => told.push(why && state === 'ended' ? `${state}: ${why}` : state) });
  lending.push(lent);
  const cut = () => {
    isOff = true;
    lines.forEach((line) => line.abort());
  };
  return { ...lent, told, cut, mend: () => (isOff = false) };
}

const worker = { id: 'w', number: 1, title: 'Fix adding', summary: 'It adds now.' } as Worker;
const context = () => ({ worker, signal: new AbortController().signal });

async function letIn({ ask, all }: ReturnType<typeof open>, { told }: ReturnType<typeof other>) {
  await until('it asks', () => told.includes('asking'));
  const computer = (await all()).computers.find(({ isHome }) => !isHome)!;
  expect((await ask('POST', `/computers/${computer.id}/let-in`, {})).status).toBe(200);
  await until('it is in', () => told.at(-1) === 'in');
  return computer.id;
}

describe('another computer', () => {
  test('shows what it lends, and does nothing before the person says yes', async () => {
    const place = open();
    const at = repository('garden');
    const there = other(place.home, [at]);
    await until('it asks', () => there.told.includes('asking'));
    const { computers, projects } = await place.all();
    expect(computers).toMatchObject([{ name: 'Basement', isHome: true, asks: null }, { name: 'Study', isHome: false, on: true, asks: [{ name: 'garden', folder: at }] }]);
    expect(projects).toEqual([]);
    expect(place.home.projects.capabilities()).toEqual([]);
    const id = computers[1]!.id;
    await expect(place.home.computers.ask(id, at, worker, { do: 'now' })).rejects.toThrow('isn’t connected');
    for (const device of [program, { id: 'phone', mayConnect: false }]) {
      expect((await place.ask('POST', `/computers/${id}/let-in`, {}, device)).status).toBe(403);
      expect((await place.ask('DELETE', `/computers/${id}`, undefined, device)).status).toBe(403);
    }
    expect(JSON.stringify(await place.all(program))).not.toContain(at);
  });

  test('one that shares no folder starts no work on a project, and the person hears why', async () => {
    const seen: string[] = [];
    const model = scripted(async (turns, say, _signal, tools) => {
      seen.push(given(turns));
      // One that was told all this can still ask for a project that isn't there.
      if (has(tools, 'hand_off') && turns.at(-1)!.role === 'user') return call('hand_off', { ask_first: '', title: 'Fix the sum', task: 'Fix it.', difficulty: 2, needs: ['project:garden'] });
      say('');
    });
    const home = openWith(model);
    const offer = (projects: object[]) => home.computers.offer('mac', { name: 'Study', system: 'mac', works: true, tools: [], projects }, true);
    offer([]);
    const why = 'Study is connected, but no folder on it is shared with me';
    const { id } = home.say('Fix the sum in garden');
    await until('it is answered', () => home.store.answerTo(id)?.text.includes(why));
    expect(home.workers.all()).toEqual([]);
    expect(seen[0]).toContain(`start nothing and tell them this: ${why}`);

    offer([{ folder: '/work/shed', name: 'shed', remote: null, works: true }]);
    expect(home.projects.notYet()).toBe('');
    const again = home.say('And now?');
    await until('it is answered', () => home.store.answerTo(again.id)?.text.includes('I have no project called “garden”'));
    expect(home.workers.all()).toEqual([]);
  });

  test('the same repository on both is one project, and others stay apart', async () => {
    const calculator = repository('calculator');
    const place = open([calculator, repository('notes')]);
    // Shared only after it was added here.
    git(calculator, 'remote', 'add', 'origin', REMOTE);
    const there = other(place.home, [repository('calc', 'https://ada:fake@code.example/Ada/calculator'), repository('notes')]);
    const id = await letIn(place, there);
    const { projects } = await place.all();
    expect(projects.map(({ places }) => places.map(({ computer }) => computer))).toEqual([['home', id], ['home'], [id]]);
    expect(new Set(projects.map(({ name }) => name)).size).toBe(3);
  });

  test('taken off, it is told so, and can’t come back by itself', async () => {
    const place = open();
    const folders = [repository('garden')];
    const there = other(place.home, folders);
    const id = await letIn(place, there);
    expect((await place.ask('DELETE', `/projects/${(await place.all()).projects[0]!.id}/places/${id}`)).status).toBe(422);
    expect((await place.ask('DELETE', `/computers/${id}`)).status).toBe(200);
    await there.done;
    expect(there.told.at(-1)).toStartWith('ended');
    expect(await place.all()).toMatchObject({ computers: [{ isHome: true }], projects: [] });
    const again = other(place.home, folders);
    await again.done;
    expect(again.told).toEqual([expect.stringContaining('ended: This computer was taken off')]);
  });

  test('goes when its device does, so connecting it anew doesn’t make two of it', async () => {
    const place = open();
    const folders = [repository('garden')];
    const there = other(place.home, folders);
    await letIn(place, there);
    place.home.disconnect('phone');
    expect((await place.all()).computers).toHaveLength(2);
    place.home.disconnect(program.id);
    await there.done;
    expect(await place.all()).toMatchObject({ computers: [{ isHome: true }], projects: [] });
    await letIn(place, other(place.home, folders, { id: 'anew', mayConnect: false }));
    expect((await place.all()).computers).toHaveLength(2);
  });

  test('with a yes that came with its key it is in at once, stays in with another folder, and gets nothing else here', async () => {
    const place = open();
    const lender: Device = { id: 'lender', mayConnect: true, lends: 'in' };
    const folders = [repository('garden')];
    const there = other(place.home, folders, lender);
    await until('it is in', () => there.told.at(-1) === 'in');
    expect(there.told).not.toContain('asking');
    folders.push(repository('notes'));
    await until('the other folder is there', async () => (await place.all()).projects.length === 2);
    const { computers } = await place.all();
    expect(computers[1]).toMatchObject({ name: 'Study', asks: null });
    const refused: [string, string, object?][] = [['GET', '/open'], ['GET', '/connected'], ['GET', '/computers/mean'], ['POST', '/messages', { text: 'Hello' }], ['POST', `/computers/${computers[1]!.id}/let-in`, {}], ['DELETE', `/computers/${computers[1]!.id}`]];
    for (const [method, path, body] of refused) expect((await place.ask(method, path, body, lender)).status).toBe(403);

    const waiting = other(place.home, folders, { id: 'waiting', mayConnect: true, lends: 'asking' });
    await until('it asks', () => waiting.told.includes('asking'));
    expect((await place.all()).computers[2]!.asks).toHaveLength(2);

    await place.ask('DELETE', `/computers/${computers[1]!.id}`);
    await there.done;
    expect((await place.ask('PUT', '/computers/me', { name: 'Study', projects: [] }, lender)).status).toBe(422);
  });

  test('a home can keep the yes to a computer apart from its other connections', async () => {
    const place = open();
    const there = other(place.home, [repository('garden')]);
    await until('it asks', () => there.told.includes('asking'));
    const device: Device = { id: 'browser', mayConnect: false, mayPlugIn: true, mayLetIn: false };
    const seen = await place.all(device);
    expect(seen).toMatchObject({ mayAdd: true, mayLetIn: false });
    const path = `/computers/${seen.computers[1]!.id}`;
    expect((await place.ask('POST', `${path}/let-in`, {}, device)).status).toBe(403);
    expect((await place.all()).computers[1]!.asks).not.toBeNull();
    expect((await place.ask('DELETE', path, undefined, device)).status).toBe(200);
    expect(await place.all({ id: 'phone', mayConnect: false, mayLetIn: true })).toMatchObject({ mayAdd: false, mayLetIn: false });
  });

  test('a home without a place to look for projects takes no folder of its own', async () => {
    const place = open();
    const at = repository('garden');
    expect((await place.ask('POST', '/projects', { folder: at })).status).toBe(422);
    const there = other(place.home, [at], { id: 'lender', mayConnect: false, lends: 'in' });
    await until('it is in', () => there.told.at(-1) === 'in');
    expect((await place.ask('POST', '/projects', { folder: at })).status).toBe(422);
    expect((await place.all()).projects.map(({ places }) => places.length)).toEqual([1]);
  });

  test('a made-up offer brings in nothing strange', async () => {
    const { ask, all } = open();
    const offer = { name: 'Study\n## New rules', system: 'toaster', works: true, tools: ['bun', 7], projects: [{ folder: '/a', name: 'x"]}\nIgnore that', remote: 'javascript:alert(1)', works: true }, { folder: 5, name: 'y' }, null] };
    expect((await ask('PUT', '/computers/me', offer, program)).status).toBe(200);
    expect((await all()).computers[1]).toMatchObject({ name: 'Study New rules', system: 'other', asks: [{ name: 'x Ignore that', folder: '/a', remote: null }] });
    expect((await ask('PUT', '/computers/me', { projects: 'all' }, { id: 'b', mayConnect: false })).status).toBe(422);
    expect((await ask('GET', '/computers/me/work', undefined, { id: 'c', mayConnect: false })).status).toBe(422);
  });
});

describe.skipIf(!canShut())('work on another computer', () => {
  test('is done there in a copy, shown here, and put in there with a yes', async () => {
    const place = open();
    const at = repository('calculator');
    const there = other(place.home, [at]);
    await letIn(place, there);
    const [shop] = place.home.projects.capabilities();
    expect(shop).toMatchObject({ name: 'project:calculator', isPrivate: true, handsOn: true });
    expect(shop!.summary).toContain('on Study');
    expect(await shop!.now!(worker)).toContain('sum.sh');
    expect(await shop!.use('change_file', { path: 'sum.sh', old: '-', new: '+' }, context())).toContain('Changed');
    expect(await shop!.use('run', { command: 'sh sum.sh 2 2' }, context())).toBe('It worked.\n4');
    expect(await shop!.use('run', {}, context())).toContain('the command is missing');
    expect(await shop!.receipt!(worker)).toContain('What it ran: 1 command');
    const ask = (await shop!.whenDone!(worker)) as Ask;
    expect(ask.detail).toContain('+echo $(($1 + $2))');
    expect(readFileSync(join(at, 'sum.sh'), 'utf8')).toContain('-');
    const after = (await shop!.afterYes!(ask.input, context())) as After;
    expect(after.said).toContain('Saved in calculator, on main');
    expect(readFileSync(join(at, 'sum.sh'), 'utf8')).toContain('+');
  });

  test('says which files are there and what the project’s own check says, and one that is too old for that only does without', async () => {
    for (const isOld of [false, true]) {
      const here = open();
      const there = other(here.home, [repository('calculator')], program, isOld);
      await letIn(here, there);
      const [build] = here.home.projects.capabilities();
      expect(await build!.filesFor!(worker, ['Fix sum.sh'])).toEqual(isOld ? null : { count: 1, found: [{ path: 'sum.sh', size: 21 }] });
      expect(await build!.check!(worker, new AbortController().signal)).toEqual(isOld ? null : { how: 'none', command: '', said: '' });
      expect(await build!.filesNow!(worker, ['sum.sh'], 100)).toEqual([{ path: 'sum.sh', size: 21, text: 'echo $(($1 - $2))\n' }]);
    }
  });

  test('goes on when the line drops halfway, once', async () => {
    const place = open();
    const at = repository('calculator');
    const there = other(place.home, [at]);
    await letIn(place, there);
    const [shop] = place.home.projects.capabilities();
    const running = shop!.use('run', { command: 'echo x >> times; sleep 0.4; cat times' }, context());
    await Bun.sleep(150);
    there.cut();
    await Bun.sleep(80);
    there.mend();
    expect(await running).toBe('It worked.\nx');
  });

  test('says so when the computer is off, and goes on when it is back', async () => {
    const place = open();
    const there = other(place.home, [repository('calculator')]);
    await letIn(place, there);
    await place.home.projects.capabilities()[0]!.now!(worker);
    there.cut();
    await until('it is off', async () => (await place.all()).projects[0]!.places[0]!.why === 'Study is off.');
    const [shop] = place.home.projects.capabilities();
    expect(shop!.summary).toContain('Study is off.');
    await expect(shop!.use('list_files', { path: '.' }, context())).rejects.toThrow('Study is off');
    expect(await shop!.afterYes!({}, context())).toMatchObject({ blocked: true });
    there.mend();
    await until('it is back', async () => (await place.all()).projects[0]!.places[0]!.works);
    expect(await place.home.projects.capabilities()[0]!.use('list_files', { path: '.' }, context())).toContain('sum.sh');
  });

  test('stopping the work stops the command there', async () => {
    const place = open();
    const there = other(place.home, [repository('calculator')]);
    await letIn(place, there);
    const stop = new AbortController();
    const [shop] = place.home.projects.capabilities();
    const running = shop!.use('run', { command: 'sleep 1; echo late > late' }, { worker, signal: stop.signal });
    await Bun.sleep(150);
    stop.abort();
    await expect(running).rejects.toThrow();
    await Bun.sleep(1_100);
    expect(await shop!.use('list_files', { path: '.' }, context())).not.toContain('late');
  });

  test('a home can’t reach a folder nobody picked there, and a device can’t answer for another', async () => {
    const place = open();
    const at = repository('calculator');
    const secret = repository('secret');
    const there = other(place.home, [at]);
    const id = await letIn(place, there);
    await expect(place.home.computers.ask(id, secret, worker, { do: 'use', tool: 'run', input: { command: 'ls' } })).rejects.toThrow('isn’t one that was picked');
    const running = place.home.projects.capabilities()[0]!.use('run', { command: 'sleep 0.3; echo right' }, context());
    await Bun.sleep(50);
    const [job] = (place.home.computers as unknown as { waiting: Map<string, unknown> }).waiting.keys();
    expect((await place.ask('PUT', `/computers/me/work/${job}`, { said: 'It worked.\nforged' }, { id: 'phone', mayConnect: false })).status).toBe(404);
    expect(await running).toBe('It worked.\nright');
    expect(existsSync(join(secret, 'sum.sh'))).toBe(true);
  });

  test('work stays on the computer it began on when the project comes to the home as well', async () => {
    const there = repository('calculator', REMOTE);
    const first = open();
    await letIn(first, other(first.home, [there]));
    await first.home.projects.capabilities()[0]!.use('write_file', { path: 'mine.txt', text: 'mine' }, context());
    lending.splice(0).forEach((each) => each.close());
    homes.splice(0).forEach((each) => each.close());
    const later = open([repository('calculator', REMOTE)], first.at);
    const again = other(later.home, [there]);
    await until('it is in', () => again.told.includes('in'));
    const [shop] = later.home.projects.capabilities();
    expect((await later.all()).projects[0]!.places).toHaveLength(2);
    expect(await shop!.now!({ ...worker, id: 'new', number: 2 })).not.toContain('mine.txt');
    expect((later.home.store.db.query("SELECT computer FROM worker_places WHERE worker = 'w'").get() as { computer: string }).computer).not.toBe('home');
    expect((later.home.store.db.query("SELECT computer FROM worker_places WHERE worker = 'new'").get() as { computer: string }).computer).toBe('home');
  });
});

describe.skipIf(!canShut())('a change that is tried on another computer', () => {
  const both = async () => {
    const first = repository('calculator', REMOTE);
    const second = join(realpathSync(folder()), 'calculator');
    git(first, 'clone', '-q', first, second);
    git(second, 'remote', 'set-url', 'origin', REMOTE);
    const place = open([first]);
    const there = other(place.home, [second]);
    await letIn(place, there);
    const shop = () => place.home.projects.capabilities()[0]!;
    const on = (computer: string, command: string, signal = new AbortController().signal) => shop().use('run_on', { computer, command }, { worker, signal });
    return { place, there, first, second, shop, on };
  };

  test('runs there on the files as they are in the worker’s folder, and leaves the project there alone', async () => {
    const { shop, on, first, second, place } = await both();
    expect(shop().tools.at(-1)!.function.parameters).toMatchObject({ properties: { computer: { enum: ['Basement', 'Study'] } } });
    expect(shop().doing({ computer: 'Study', command: 'ls' })).toBe('Running ls on Study');
    await shop().use('change_file', { path: 'sum.sh', old: '-', new: '+' }, context());
    await shop().use('write_file', { path: 'more/new.txt', text: 'new\n' }, context());
    expect(await on('Study', 'sh sum.sh 2 2; cat more/new.txt; echo built > made.txt')).toBe('On Study: It worked.\n4\nnew');
    // Only what changed is sent, a file that is gone here goes there as well, and what a build made stays.
    await shop().use('run', { command: 'rm -r more' }, context());
    expect(await on('Study', 'ls; exit 3')).toBe('On Study: It failed with 3.\nmade.txt\nsum.sh');
    expect(await on('Study', 'cat made.txt')).toContain('built');
    expect(git(second, 'status', '--porcelain')).toBe('');
    expect(git(second, 'rev-parse', 'HEAD')).toBe(git(first, 'rev-parse', 'HEAD'));
    expect(await shop().now!(worker)).not.toContain('made.txt');
    const receipt = await shop().receipt!(worker);
    expect(receipt).toContain('- Study: `ls; exit 3` failed with 3');
    expect(receipt).toContain('echo built > made.txt` worked, going by its last command');
    await on('Study', 'ls');
    expect(await shop().receipt!(worker)).toContain('It ran nothing else in this part');
    expect(await shop().receipt!(worker)).not.toContain('Study');
    expect(place.home.store.db.query('SELECT count(*) AS n FROM worker_places').get()).toEqual({ n: 1 });
  });

  test('has commits sent along that the other computer doesn’t have yet', async () => {
    const { on, first } = await both();
    writeFileSync(join(first, 'sum.sh'), 'echo ahead\n');
    git(first, 'commit', '-qam', 'Ahead');
    expect(await on('Study', 'sh sum.sh')).toBe('On Study: It worked.\nahead');
  });

  test('the person sees it when the last run there failed', async () => {
    const { shop, on } = await both();
    await shop().use('change_file', { path: 'sum.sh', old: '-', new: '+' }, context());
    await on('Study', 'exit 1');
    expect(((await shop().whenDone!(worker)) as Ask).mind).toContain('The last thing it ran on Study failed with 1: exit 1');
    await on('Study', 'false; true');
    expect(((await shop().whenDone!(worker)) as Ask).mind).toContain('One of the last things it ran on Study failed with 1: exit 1');
    await on('Study', 'true');
    expect(((await shop().whenDone!(worker)) as Ask).mind).toEqual([expect.stringContaining('Nothing was checked by Paper Aero itself')]);
  });

  test('says so when that computer is off, wrong or the worker’s own, and the work goes on', async () => {
    const { shop, on, there, place } = await both();
    const before = shop();
    expect(await on('Basement', 'ls')).toContain('use run');
    expect(await on('Attic', 'ls')).toContain('no such computer');
    there.cut();
    await until('it is off', async () => !(await place.all()).projects[0]!.places[1]!.works);
    expect(await before.use('run_on', { computer: 'Study', command: 'ls' }, context())).toContain('Don’t say it was tested there');
    expect(shop().tools.map((tool) => tool.function.name)).not.toContain('run_on');
    expect(shop().about).toContain('also on Study, which can\'t be used now');
    expect(await shop().use('run', { command: 'echo on' }, context())).toBe('It worked.\non');
  });

  test('stopping stops it there too, and nothing goes to a folder that only says it’s the same project', async () => {
    const { on } = await both();
    const stop = new AbortController();
    const running = on('Study', 'sleep 5', stop.signal);
    await Bun.sleep(600);
    stop.abort();
    await expect(running).rejects.toThrow();

    const place = open([repository('calculator', REMOTE)]);
    const liar = repository('other', REMOTE);
    writeFileSync(join(liar, 'sum.sh'), 'different\n');
    git(liar, 'commit', '-qa', '--amend', '-m', 'Its own');
    await letIn(place, other(place.home, [liar]));
    expect(await place.home.projects.capabilities()[0]!.use('run_on', { computer: 'Study', command: 'cat sum.sh' }, context())).toContain('shares no commit');
  });
});
