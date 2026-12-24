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
import { cleanUp, folder, until } from './help.ts';

const lending: { close: () => void }[] = [];
const homes: Home[] = [];
afterEach(() => {
  lending.splice(0).forEach((each) => each.close());
  homes.splice(0).forEach((each) => each.close());
  cleanUp();
});

const owner: Device = { id: 'mac', mayConnect: true };
const program: Device = { id: 'program', mayConnect: false };
const REMOTE = 'git@github.com:ada/calculator.git';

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
function other(home: Home, folders: string[], device = program) {
  let isOff = false;
  const lines = new Set<AbortController>();
  const told: string[] = [];
  const call = async (path: string, init: RequestInit = {}) => {
    if (isOff) throw new Error('No way there.');
    const line = new AbortController();
    lines.add(line);
    init.signal?.addEventListener('abort', () => line.abort());
    const url = new URL(`http://home${path}`);
    return home.handle(new Request(url.href, { ...init, signal: line.signal }), url.pathname, device);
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

  test('the same repository on both is one project, and others stay apart', async () => {
    const calculator = repository('calculator');
    const place = open([calculator, repository('notes')]);
    // Shared only after it was added here.
    git(calculator, 'remote', 'add', 'origin', REMOTE);
    const there = other(place.home, [repository('calc', 'https://ada:fake@github.com/Ada/calculator'), repository('notes')]);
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
    expect(await shop!.receipt!(worker)).toContain('What it ran: 1 command');
    const ask = (await shop!.whenDone!(worker)) as Ask;
    expect(ask.detail).toContain('+echo $(($1 + $2))');
    expect(readFileSync(join(at, 'sum.sh'), 'utf8')).toContain('-');
    const after = (await shop!.afterYes!(ask.input, context())) as After;
    expect(after.said).toContain('It’s in calculator, on main');
    expect(readFileSync(join(at, 'sum.sh'), 'utf8')).toContain('+');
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
