import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Computer, DataSource } from '../src/connected.ts';
import type { Device } from '../src/handler.ts';
import { openHome } from '../src/home.ts';
import { remoteOf } from '../src/project.ts';
import type { KnownProject, ProjectsOptions } from '../src/projects.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const owner: Device = { id: 'mac', mayConnect: true };
const guest: Device = { id: 'phone', mayConnect: false };

function repository(at: string, remote?: string): string {
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'read.me'), 'Hello\n');
  const git = (...args: string[]) => Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'Start');
  if (remote) git('remote', 'add', 'origin', remote);
  return at;
}

interface Answer {
  mayAdd: boolean;
  computers: Computer[];
  projects: KnownProject[];
  everywhere: { harness: string; minutes: number; role: string };
  data: DataSource[];
}

function open(projects?: Omit<ProjectsOptions, 'copies'>, at = folder(), capabilities = {}) {
  const home = openHome({ folder: at, computer: 'Study', ...(projects ? { projects: { copies: join(at, 'copies'), ...projects } } : {}), ...capabilities });
  const ask = (method: string, path: string, body?: object, device = owner) => home.handle(new Request(`http://home${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), path, device);
  const all = async (device = owner) => (await (await ask('GET', '/connected', undefined, device)).json()) as Answer;
  return { home, at, ask, all };
}

describe('what is connected', () => {
  test('without projects, it shows this computer and why nothing can be changed on it', async () => {
    const { all, ask, home } = open();
    expect(await all()).toMatchObject({ mayAdd: true, computers: [{ id: 'home', name: 'Study', isHome: true, on: true, works: false, why: 'Projects aren’t switched on here.' }], projects: [], data: [] });
    expect(await (await ask('GET', '/projects/found')).json()).toEqual({ within: false, picked: false, found: [] });
    expect((await ask('POST', '/projects', { folder: repository(join(folder(), 'a')) })).status).toBe(422);
    home.close();
  });

  test('a project in a folder that may be looked in is found, added, and taken away again', async () => {
    const within = realpathSync(folder());
    const calculator = repository(join(within, 'work/calculator'), 'https://ada:fake-token@github.com/ada/calculator.git');
    mkdirSync(join(within, 'photos'));
    const { all, ask, home } = open({ within: [within] });
    const updates: string[] = [];
    home.listen(({ type }) => updates.push(type));
    expect(await (await ask('GET', '/projects/found')).json()).toEqual({ within: true, picked: false, found: [{ folder: calculator, name: 'calculator' }] });
    expect((await ask('POST', '/projects', { folder: calculator })).status).toBe(200);
    const text = JSON.stringify(await all());
    expect(text).not.toContain('fake-token');
    const { projects } = JSON.parse(text) as Answer;
    expect(projects).toMatchObject([{ name: 'calculator', remote: 'github.com/ada/calculator', places: [{ computer: 'home', folder: calculator, works: canShut(), fromSettings: false }] }]);
    expect(home.projects.capabilities().map(({ name }) => name)).toEqual(canShut() ? ['project:calculator'] : []);
    expect(await (await ask('GET', '/projects/found')).json()).toMatchObject({ found: [] });
    expect((await ask('DELETE', `/projects/${projects[0]!.id}/places/home`)).status).toBe(200);
    expect((await all()).projects).toEqual([]);
    expect(home.projects.capabilities()).toEqual([]);
    expect(updates).toEqual(['connected', 'connected']);
    home.close();
  });

  test('where folders are picked in the app, any of them can be added there, and none from a page', async () => {
    const at = folder();
    const engine = repository(join(realpathSync(folder()), 'engine'));
    const app = { ...owner, mayPick: true };
    const { all, ask, home } = open({ anywhere: true }, at);
    expect(await (await ask('GET', '/projects/found')).json()).toEqual({ within: false, picked: true, found: [] });
    for (const path of ['/projects/look', '/projects']) {
      const refused = await ask('POST', path, { folder: engine });
      expect(refused.status).toBe(422);
      expect(await refused.text()).not.toContain('PROJECTS_IN');
    }
    for (const wrong of ['/', '', 'nowhere', homedir(), at]) expect((await ask('POST', '/projects', { folder: wrong }, app)).status).toBe(422);
    expect((await ask('POST', '/projects/look', { folder: engine }, app)).status).toBe(200);
    expect((await ask('POST', '/projects', { folder: engine }, app)).status).toBe(200);
    home.close();
    // It's still there the next time.
    const again = open({ anywhere: true }, at);
    expect((await again.all()).projects).toMatchObject([{ name: 'engine', places: [{ computer: 'home', folder: engine, works: canShut() }] }]);
    again.home.close();
  });

  test('picking on a device gives nothing where only named folders may be used', async () => {
    const { ask, home } = open({ within: [realpathSync(folder())] });
    expect((await ask('POST', '/projects', { folder: repository(join(folder(), 'engine')) }, { ...owner, mayPick: true })).status).toBe(422);
    home.close();
  });

  test('a project’s installed packages may be used only after the person says so', async () => {
    const within = realpathSync(folder());
    const { all, ask, home } = open({ within: [within] });
    await ask('POST', '/projects', { folder: repository(join(within, 'engine')) });
    const { id, packages } = (await all()).projects[0]!;
    expect(packages).toBe(false);
    const told = () => home.projects.capabilities()[0]?.about;
    if (canShut()) expect(told()).not.toContain('node_modules');
    for (const packages of ['yes', 1, null]) await ask('PUT', `/projects/${id}/packages`, { packages });
    expect((await all()).projects[0]!.packages).toBe(false);
    expect((await ask('PUT', `/projects/${id}/packages`, { packages: true })).status).toBe(200);
    expect((await all()).projects[0]!.packages).toBe(true);
    if (canShut()) expect(told()).toContain('node_modules');
    await ask('PUT', `/projects/${id}/packages`, { packages: false });
    expect((await all()).projects[0]!.packages).toBe(false);
    await ask('PUT', `/projects/${id}/packages`, { packages: true });
    await ask('DELETE', `/projects/${id}/places/home`);
    expect(home.store.db.query("SELECT count(*) AS n FROM settings WHERE name LIKE 'packages %'").get()).toEqual({ n: 0 });
    home.close();
  });

  test('how a project is checked can be seen, and changed to a command of the person’s own', async () => {
    const within = realpathSync(folder());
    const { ask, all, home } = open({ within: [within] });
    const at = repository(join(within, 'engine'));
    mkdirSync(join(at, 'core'));
    writeFileSync(join(at, 'core/Cargo.toml'), '');
    Bun.spawnSync(['git', '-C', at, 'add', '-A']);
    Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'Core']);
    await ask('POST', '/projects', { folder: at });
    const { id } = (await all()).projects[0]!;
    const check = async () => (await ask('GET', `/projects/${id}/check`)).json();
    const found = '(cd core && cargo test --offline --quiet)';
    expect(await check()).toEqual({ picked: null, found });
    expect((await ask('PUT', `/projects/${id}/check`, { command: ' make all ' })).status).toBe(200);
    expect(await check()).toEqual({ picked: 'make all', found });
    for (const command of [undefined, 3, 'x'.repeat(2_001)]) expect((await ask('PUT', `/projects/${id}/check`, { command })).ok).toBe(false);
    expect((await ask('PUT', `/projects/${id}/check`, { command: 'true' }, guest)).status).toBe(403);
    expect((await ask('GET', `/projects/${id}/check`, undefined, guest)).status).toBe(403);
    expect(await check()).toEqual({ picked: 'make all', found });
    await ask('PUT', `/projects/${id}/check`, { command: null });
    expect(await check()).toEqual({ picked: null, found });
    await ask('PUT', `/projects/${id}/check`, { command: 'true' });
    await ask('DELETE', `/projects/${id}/places/home`);
    expect(home.store.db.query("SELECT count(*) AS n FROM settings WHERE name LIKE 'check %'").get()).toEqual({ n: 0 });
    home.close();
  });

  test('a project can be given more time for a command, and starts with two minutes', async () => {
    const within = realpathSync(folder());
    const { all, ask, home } = open({ within: [within] });
    await ask('POST', '/projects', { folder: repository(join(within, 'engine')) });
    const { id, minutes } = (await all()).projects[0]!;
    expect(minutes).toBe(2);
    const told = () => home.projects.capabilities()[0]?.tools.find((tool) => tool.function.name === 'run')?.function.description;
    if (canShut()) expect(told()).toContain('stopped after 2 minutes');
    expect((await ask('PUT', `/projects/${id}/minutes`, { minutes: 30 })).status).toBe(200);
    expect((await all()).projects[0]!.minutes).toBe(30);
    if (canShut()) expect(told()).toContain('stopped after 30 minutes');
    for (const minutes of [0, 31, 600, 'x']) expect((await ask('PUT', `/projects/${id}/minutes`, { minutes })).status).toBe(422);
    expect((await ask('PUT', '/projects/nothing/minutes', { minutes: 30 })).ok).toBe(false);
    expect((await all()).projects[0]!.minutes).toBe(30);
    await ask('DELETE', `/projects/${id}/places/home`);
    expect(home.store.db.query('SELECT count(*) AS n FROM choices').get()).toEqual({ n: 0 });
    home.close();
  });

  test('what is picked for everything holds for every project that has no pick of its own', async () => {
    const within = realpathSync(folder());
    const { all, ask, home } = open({ within: [within] });
    for (const name of ['boat', 'engine']) await ask('POST', '/projects', { folder: repository(join(within, name)) });
    const minutes = async () => (await all()).projects.map((project) => [project.minutes, project.own.minutes]);
    const { id } = (await all()).projects[1]!;
    expect((await all()).everywhere).toEqual({ harness: '', minutes: 2, role: 'set' });
    expect((await ask('PUT', '/everywhere/minutes', { minutes: 30 })).status).toBe(200);
    expect(await minutes()).toEqual([[30, false], [30, false]]);
    // Its own pick stays, also when it's the same as what everything starts with.
    await ask('PUT', `/projects/${id}/minutes`, { minutes: 2 });
    await ask('PUT', '/everywhere/minutes', { minutes: 60 });
    expect(await minutes()).toEqual([[60, false], [2, true]]);
    const told = () => home.projects.capabilities().map(({ tools }) => /stopped after (\d+) minutes/.exec(tools.find((tool) => tool.function.name === 'run')!.function.description!)![1]);
    if (canShut()) expect(told()).toEqual(['60', '2']);
    await ask('PUT', `/projects/${id}/minutes`, { minutes: null });
    expect(await minutes()).toEqual([[60, false], [60, false]]);
    home.projects.use(null, 'pi');
    home.projects.use(id, '');
    expect((await all()).projects.map(({ harness, own }) => [harness, own.harness])).toEqual([['pi', false], ['', true]]);
    if (canShut()) expect(home.projects.capabilities().map(({ harness }) => harness)).toEqual(['pi', '']);
    expect((await ask('PUT', '/everywhere/harness', { harness: 'made-up' })).status).toBe(400);
    expect((await ask('PUT', '/everywhere/packages', { packages: true })).status).toBe(404);
    expect((await ask('PUT', '/everywhere/minutes', { minutes: 2 }, guest)).status).toBe(403);
    home.close();
  });

  test('nothing outside those folders gets in, not by a link or a step up either', async () => {
    const within = realpathSync(folder());
    const secret = repository(join(realpathSync(folder()), 'secret'));
    symlinkSync(secret, join(within, 'link'));
    const beside = repository(`${within}-beside`);
    const { ask, all, home } = open({ within: [within] });
    for (const at of [secret, join(within, 'link'), `${within}/../${basename(beside)}`, beside, '/', '', 'nowhere']) {
      expect((await ask('POST', '/projects', { folder: at })).status).toBe(422);
    }
    expect(await (await ask('GET', '/projects/found')).json()).toMatchObject({ found: [] });
    expect((await all()).projects).toEqual([]);
    Bun.spawnSync(['rm', '-rf', beside]);
    home.close();
  });

  test('a folder in a repository adds the repository, and one without a commit is looked at like any other', async () => {
    const within = realpathSync(folder());
    const at = repository(join(within, 'app'));
    mkdirSync(join(at, 'src'));
    mkdirSync(join(within, 'empty'));
    Bun.spawnSync(['git', '-C', join(within, 'empty'), 'init', '-q']);
    const { ask, all, home } = open({ within: [within] });
    writeFileSync(join(within, 'empty/.env'), 'KEY=fake-secret-1234');
    writeFileSync(join(within, 'empty/a.md'), 'a');
    expect(await (await ask('POST', '/projects/look', { folder: join(at, 'src') })).json()).toMatchObject({ folder: at, repository: { name: 'app' } });
    expect((await ask('POST', '/projects', { folder: join(at, 'src') })).status).toBe(200);
    const empty = join(within, 'empty');
    expect(await (await ask('POST', '/projects/look', { folder: empty })).json()).toMatchObject({ files: 1, leftOut: [{ path: '.env', may: true }] });
    expect((await ask('POST', '/projects', { folder: empty, bring: 'all' })).status).toBe(400);
    expect((await all()).projects.map(({ name }) => name)).toEqual(['app']);
    expect((await ask('POST', '/projects', { folder: empty, bring: ['.env'] })).status).toBe(200);
    expect((await all()).projects.map(({ name, places }) => [name, places[0]!.works, places[0]!.why])).toEqual([['app', true, null], ['empty', true, null]]);
    // The repository around a folder is only used when Paper Aero may look there too.
    const narrow = open({ within: [join(at, 'src')] });
    expect((await narrow.ask('POST', '/projects', { folder: join(at, 'src') })).status).toBe(422);
    expect((await narrow.ask('POST', '/projects/look', { folder: within })).status).toBe(422);
    narrow.home.close();
    home.close();
  });

  test('a device that may not connect things sees them, without folders, and changes nothing', async () => {
    const within = realpathSync(folder());
    const at = repository(join(within, 'app'));
    const { ask, all, home } = open({ within: [within], listed: [at] });
    const seen = await all(guest);
    expect(seen).toMatchObject({ mayAdd: false, projects: [{ name: 'app', places: [{ folder: '' }] }] });
    expect(JSON.stringify(seen)).not.toContain(within);
    expect((await ask('GET', '/projects/found', undefined, guest)).status).toBe(403);
    expect((await ask('POST', '/projects', { folder: at }, guest)).status).toBe(403);
    expect((await ask('DELETE', `/projects/${seen.projects[0]!.id}/places/home`, undefined, guest)).status).toBe(403);
    home.close();
  });

  test('projects from the settings come and go with the settings, and can’t be taken away here', async () => {
    const [one, two] = [repository(join(realpathSync(folder()), 'app')), repository(join(realpathSync(folder()), 'app'))];
    const first = open({ listed: [one, two] });
    const { projects } = await first.all();
    expect(projects).toHaveLength(2);
    expect(new Set(projects.map(({ name }) => name)).size).toBe(2);
    expect((await first.ask('DELETE', `/projects/${projects[0]!.id}/places/home`)).status).toBe(422);
    first.home.close();
    const later = open({ listed: [one] }, first.at);
    expect((await later.all()).projects).toMatchObject([{ places: [{ folder: one, fromSettings: true }] }]);
    later.home.close();
  });

  test('a project says why it can’t be used, and works again when its folder is back', async () => {
    const within = realpathSync(folder());
    const at = repository(join(within, 'app'));
    const { ask, all, home, at: data } = open({ within: [within] });
    await ask('POST', '/projects', { folder: at });
    renameSync(at, `${at}-away`);
    if (canShut()) expect((await all()).projects[0]!.places[0]).toMatchObject({ works: false, why: 'Its folder isn’t there now.' });
    expect(home.projects.capabilities()).toEqual([]);
    renameSync(`${at}-away`, at);
    expect((await all()).projects[0]!.places[0]!.works).toBe(canShut());
    home.close();
    const narrower = open({ within: [] }, data);
    expect((await narrower.all()).projects[0]!.places[0]!.works).toBe(false);
    expect(narrower.home.projects.capabilities()).toEqual([]);
    narrower.home.close();
  });

  test('a remote is shown without its sign-in', () => {
    const remote = (address: string) => remoteOf(repository(join(folder(), 'a'), address));
    expect(remote('git@GitHub.com:ada/app.git')).toBe('github.com/ada/app');
    expect(remote('ssh://git@git.example.com:2222/ada/app.git')).toBe('git.example.com/ada/app');
    expect(remote('https://token@git.example.com/ada/app/?key=1')).toBe('git.example.com/ada/app');
    expect(remote('/somewhere/app.git')).toBeNull();
    expect(remoteOf(repository(join(folder(), 'a')))).toBeNull();
  });
});

describe.skipIf(!canShut())('giving projects to workers', () => {
  test('one worker never gets two projects', async () => {
    const said: string[] = [];
    let times = 0;
    const model = scripted(async (turns, say, _signal, tools) => {
      if (!has(tools, 'hand_off')) return say('Nothing to do.');
      said.push(JSON.stringify(turns.at(-1)));
      if (times++ === 0) return call('hand_off', { title: 'Fix both', task: 'Fix both of them.', difficulty: 2, needs: ['project:one', 'project:two'], ask_first: '' });
      say('I’ll do them one at a time.');
    });
    const { shop } = { shop: (name: string) => ({ name: `project:${name}`, summary: `change ${name}`, about: '', tools: [], readsOutside: false, isPrivate: true, handsOn: true, doing: () => '', use: async () => '' }) };
    const home = openWith(model, folder(), { capabilities: [shop('one'), shop('two')] });
    home.say('Please fix the readme in one and in two.');
    await until('it was told', () => said.some((each) => each.includes('A worker changes one project')));
    expect(home.workers.all().filter(({ can }) => can.length > 1)).toEqual([]);
  });
});
