import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from '../src/capability.ts';
import type { Home } from '../src/home.ts';
import type { Reply, Turn } from '../src/model.ts';
import { projectAt } from '../src/project.ts';
import { hostOf, type Hub } from '../src/review.ts';
import type { Worker } from '../src/workers.ts';
import { describeShop, workshop, type WorkshopOptions } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

// Each of these runs git dozens of times, which takes long on a busy computer.
setDefaultTimeout(30_000);

const git = (at: string, ...args: string[]) => {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
  return stdout.toString().trim();
};

interface Pull {
  number: number;
  state: string;
  html_url: string;
  title: string;
  body: string;
  head: string;
  base: string;
}

/** Stands in for GitHub: what is asked of it over the web. Git itself goes to a bare repository on this disk. */
const github = { pulls: [] as Pull[], isDown: false };
let hub: Hub;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.headers.get('authorization') !== 'Bearer fake-token') return Response.json({ message: 'Bad credentials' }, { status: 401 });
      if (github.isDown) return Response.json({ message: 'Down for a moment' }, { status: 503 });
      const number = /^\/repos\/ada\/calculator\/pulls\/(\d+)$/.exec(pathname)?.[1];
      if (number) return Response.json(github.pulls[Number(number) - 1]);
      if (pathname !== '/repos/ada/calculator/pulls') return Response.json({ message: 'Not Found' }, { status: 404 });
      if (request.method === 'GET') return Response.json(github.pulls.filter(({ state, head }) => state === 'open' && `ada:${head}` === searchParams.get('head')));
      const asked = (await request.json()) as Pull;
      const made = { ...asked, number: github.pulls.length + 1, state: 'open', html_url: `https://github.com/ada/calculator/pull/${github.pulls.length + 1}` };
      github.pulls.push(made);
      return Response.json(made, { status: 201 });
    },
  });
  hub = { api: server.url.origin, token: async () => 'fake-token' };
});
afterAll(() => server.stop(true));
afterEach(() => {
  cleanUp();
  Object.assign(github, { pulls: [], isDown: false });
});

/** A project whose `origin` says it's on a host, and is a folder on this disk. */
function project(address = 'https://github.com/ada/calculator.git', files: Record<string, string> = {}) {
  const [at, bare] = [realpathSync(folder()), realpathSync(folder())];
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'config', 'user.name', 'Ada');
  git(at, 'config', 'user.email', 'ada@example.com');
  const all = { 'add.ts': 'export const add = (a: number, b: number) => a - b;\n', 'other.ts': 'export const one = 1;\n', ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(join(at, path, '..'), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  git(at, 'remote', 'add', 'origin', address);
  git(at, 'config', `url.${bare}.insteadOf`, address);
  git(at, 'push', '-q', 'origin', 'main');
  /** Somebody else's change to main, that this folder hasn't got. */
  const elsewhere = (path: string, text: string) => {
    const other = realpathSync(folder());
    git(other, 'clone', '-q', bare, '.');
    writeFileSync(join(other, path), text);
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', `Change ${path}`);
    git(other, 'push', '-q', 'origin', 'main');
  };
  const sent = () => git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/paper-aero').split('\n').filter(Boolean);
  return { at, bare, elsewhere, sent, on: (branch: string, path: string) => git(bare, 'show', `${branch}:${path}`) };
}

/** The same project in a folder that was cloned without its older history. */
function shallow() {
  const all = project();
  all.elsewhere('more.ts', 'export {};\n');
  const at = realpathSync(folder());
  git(at, 'clone', '-q', '--depth', '1', `file://${all.bare}`, '.');
  for (const [key, value] of [['user.name', 'Ada'], ['user.email', 'ada@example.com'], ['remote.origin.url', 'https://github.com/ada/calculator.git'], [`url.${all.bare}.insteadOf`, 'https://github.com/ada/calculator.git']] as const) git(at, 'config', key, value);
  expect(git(at, 'rev-parse', '--is-shallow-repository')).toBe('true');
  return { ...all, at };
}

test('a pull request is only promised where there can be one', () => {
  for (const [remote, says] of [['github.com/ada/calculator', 'opens a pull request with it'], ['gitlab.example.com/ada/calculator', 'opens a merge request with it'], ['code.example/ada/calculator', 'there can’t be a pull request'], [null, 'there can’t be a pull request']] as const) {
    expect(describeShop('calculator', [], 'linux', undefined, false, remote).summary).toContain(says);
  }
});

test('it knows a place for pull requests by its address, and only where it can open one', () => {
  expect(hostOf('github.com/ada/calculator')).toEqual({ kind: 'github', host: 'github.com', path: 'ada/calculator' });
  expect(hostOf('gitlab.example.com/team/tools/calculator')).toEqual({ kind: 'gitlab', host: 'gitlab.example.com', path: 'team/tools/calculator' });
  for (const other of [null, 'code.example/ada/calculator', 'notgitlab.example/a/b', 'github.com/ada', 'github.com.example/a/b']) expect(hostOf(other)).toBeNull();
});

const probe = workshop({ folder: folder() });

describe.skipIf(!probe)('work that ends in a pull request', () => {
  const open = (theirs = project(), more: Partial<WorkshopOptions> = {}) => {
    const shop = workshop({ folder: folder(), project: projectAt(theirs.at)!, hub, ...more })!;
    const worker = { id: 'w', number: 1, title: 'Fix adding', summary: 'It adds now.' } as Worker;
    const context = { worker, signal: new AbortController().signal };
    const use = (tool: string, input: Record<string, unknown>) => shop.use(tool, input, context);
    return { ...theirs, shop, worker, use, fix: () => use('change_file', { path: 'add.ts', old: 'a - b', new: 'a + b' }), ask: () => shop.whenDone!(worker), go: (input: Record<string, unknown>) => shop.afterYes!(input, context) };
  };

  test('starts from the newest main, whatever the folder is on, and changes nothing in the folder', async () => {
    const theirs = project();
    git(theirs.at, 'switch', '-qc', 'old-try');
    writeFileSync(join(theirs.at, 'other.ts'), 'export const one = 11;\n');
    git(theirs.at, 'commit', '-qam', 'Only here');
    writeFileSync(join(theirs.at, 'mine.ts'), 'not finished\n');
    theirs.elsewhere('other.ts', 'export const one = 111;\n');
    const { at, fix, use, ask, go, sent, on } = open(theirs);
    const before = [git(at, 'rev-parse', 'HEAD'), git(at, 'status', '--porcelain'), git(at, 'branch', '--list')];
    expect(await use('read_file', { path: 'other.ts' })).toContain('111');
    await fix();
    const asked = (await ask())!;
    expect(asked).toMatchObject({ proposes: true, question: expect.stringContaining('Open a pull request with 1 changed file for') });
    const { said, task } = await go(asked.input);
    expect(task).toBeUndefined();
    expect(said).toStartWith('Ready for you to review: [Pull request 1 in calculator](https://github.com/ada/calculator/pull/1)');
    expect(said).toContain('Your folder has a commit that isn’t on github.com, so this was made without it, from the newest main.');
    expect(sent()).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({ title: 'Fix adding', base: 'main', head: sent()[0]! });
    expect(github.pulls[0]!.body).toStartWith('It adds now.');
    expect(github.pulls[0]!.body).not.toContain('Your folder');
    expect(on(sent()[0]!, 'add.ts')).toContain('a + b');
    expect(git(theirs.bare, 'log', '-1', '--format=%an %s', sent()[0]!)).toBe('Ada Fix adding');
    expect(git(theirs.bare, 'diff', '--name-only', `main...${sent()[0]}`)).toBe('add.ts');
    expect([git(at, 'rev-parse', 'HEAD'), git(at, 'status', '--porcelain'), git(at, 'branch', '--list')]).toEqual(before);
  });

  test('more of the same work goes into the same one, and into a new one once that was merged', async () => {
    const { use, fix, ask, go, sent, on, bare } = open();
    await fix();
    await go((await ask())!.input);
    await use('write_file', { path: 'more.ts', text: 'export const more = 1;\n' });
    const second = (await ask())!;
    expect(second.question).toStartWith('Add 1 changed file to the pull request for');
    expect((await go(second.input)).said).toStartWith('Added to [Pull request 1 in calculator](https://github.com/ada/calculator/pull/1)');
    expect(sent()).toHaveLength(1);
    expect(on(sent()[0]!, 'more.ts')).toContain('more = 1');
    expect(on(sent()[0]!, 'add.ts')).toContain('a + b');

    git(bare, 'update-ref', 'refs/heads/main', sent()[0]!);
    github.pulls[0]!.state = 'closed';
    await use('write_file', { path: 'third.ts', text: 'export const third = 1;\n' });
    expect((await go((await ask())!.input)).said).toContain('/pull/2');
    expect(sent()).toHaveLength(2);
  });

  test.each([['a whole one', project], ['one without its older history', shallow]])('a main that moved doesn’t matter unless it clashes, and then the worker sorts it out first: %s', async (_, make) => {
    const one = open(make());
    await one.fix();
    const first = (await one.ask())!;
    one.elsewhere('other.ts', 'export const one = 2;\n');
    expect((await one.go(first.input)).said).toContain('/pull/1');
    expect(git(one.bare, 'diff', '--name-only', `main...${one.sent()[0]}`)).toBe('add.ts');

    const two = open(make());
    await two.fix();
    const second = (await two.ask())!;
    two.elsewhere('add.ts', 'export const add = (a: number, b: number) => a - b - 0;\n');
    const after = await two.go(second.input);
    expect(after.said).toContain('main changed meanwhile, and that clashes with this');
    expect(after.task).toContain('add.ts');
    expect(two.sent()).toEqual([]);
    await two.use('write_file', { path: 'add.ts', text: 'export const add = (a: number, b: number) => a + b - 0;\n' });
    expect((await two.go((await two.ask())!.input)).said).toContain('/pull/2');
    expect(git(two.bare, 'diff', '--name-only', `main...${two.sent()[0]}`)).toBe('add.ts');
  });

  test('a folder without its older history that is behind starts from the newest main too', async () => {
    const theirs = shallow();
    theirs.elsewhere('other.ts', 'export const one = 111;\n');
    const { shop, worker, use, fix, ask, go } = open(theirs);
    expect(await use('read_file', { path: 'other.ts' })).toContain('111');
    await fix();
    const tried = await shop.tryOut!(worker, (await shop.pack!(worker, await shop.known!(worker)))!, 'cat add.ts other.ts', new AbortController().signal);
    expect(tried).toContain('a + b');
    expect(tried).toContain('111');
    expect((await go((await ask())!.input)).said).toContain('/pull/1');
  });

  test('what would have an effect before anybody looked at it is asked about', async () => {
    const starts = open();
    await starts.use('write_file', { path: '.github/workflows/test.yml', text: 'on: push\n' });
    const first = (await starts.ask())!;
    expect(first.proposes).toBeUndefined();
    expect(first.mind.join()).toContain('what github.com runs by itself, as soon as the pull request is there: .github/workflows/test.yml');
    expect(starts.sent()).toEqual([]);

    const key = open();
    await key.use('write_file', { path: 'settings.ts', text: "export const password = 'hunter2hunter2hunter2';\n" });
    const second = (await key.ask())!;
    expect(second.proposes).toBeUndefined();
    expect(second.mind.join()).toContain('looks like a key');

    const failed = open();
    await failed.fix();
    await failed.use('run', { command: 'exit 1' });
    const third = (await failed.ask())!;
    expect(third.proposes).toBeUndefined();
    expect(third.mind.join()).toContain('The last command it ran failed');
    expect((await failed.go(third.input)).said).toContain('/pull/1');
  });

  test('when it can’t be opened, it says why, and the same yes works later without doing it twice', async () => {
    const { fix, ask, go, sent } = open();
    await fix();
    const asked = (await ask())!;
    github.isDown = true;
    expect(await go(asked.input)).toEqual({ said: 'The work is done, but I couldn’t open the pull request: GitHub said no: Down for a moment', blocked: true });
    github.isDown = false;
    expect((await go(asked.input)).said).toContain('/pull/1');
    expect([sent().length, github.pulls.length]).toEqual([1, 1]);
  });

  test('without a sign-in or a way there, the change is for the folder, and it says why', async () => {
    const theirs = project();
    const one = open(theirs, { hub: { ...hub, token: async () => null } });
    await one.fix();
    const asked = (await one.ask())!;
    expect(asked.question).toStartWith('Save this change to 1 file in');
    expect(asked.mind[0]).toContain('There’s no pull request for this, because nobody is signed in to GitHub on this computer');
    expect((await one.go(asked.input)).said).toStartWith('Saved in ');
    expect(readFileSync(join(theirs.at, 'add.ts'), 'utf8')).toContain('a + b');

    const gone = project();
    git(gone.at, 'config', '--unset', `url.${gone.bare}.insteadOf`);
    git(gone.at, 'config', 'url./nowhere/at/all.insteadOf', 'https://github.com/ada/calculator.git');
    const two = open(gone);
    await two.fix();
    expect((await two.ask())!.mind[0]).toContain('its repository couldn’t be reached with your sign-in');
  });

  test('GitLab opens it from the push alone', async () => {
    const theirs = project('git@gitlab.example.com:team/calculator.git');
    const said = join(theirs.bare, 'said');
    git(theirs.bare, 'config', 'receive.advertisePushOptions', 'true');
    const hook = join(theirs.bare, 'hooks/post-receive');
    writeFileSync(hook, `#!/bin/sh\nenv | grep GIT_PUSH_OPTION > '${said}'\necho 'View merge request for this branch:'\necho '  https://gitlab.example.com/team/calculator/-/merge_requests/3'\n`);
    chmodSync(hook, 0o755);
    const { fix, ask, go } = open(theirs, { hub: { api: 'http://127.0.0.1:1', token: async () => null } });
    await fix();
    const asked = (await ask())!;
    expect(asked).toMatchObject({ proposes: true, yes: 'Open merge request' });
    expect((await go(asked.input)).said).toStartWith('Ready for you to review: [Merge request 3 in calculator](https://gitlab.example.com/team/calculator/-/merge_requests/3)');
    const options = readFileSync(said, 'utf8');
    for (const option of ['merge_request.create', 'merge_request.target=main', 'merge_request.title=Fix adding', 'merge_request.description=It adds now.\\n\\n']) expect(options).toContain(option);
  });

  /** A worker that fixes the project in one go. */
  const builder = (name: string, more: { looksUp?: boolean; revises?: () => Partial<Reply> | void } = {}) =>
    scripted(async (turns: Turn[], write, _, tools) => {
      const last = turns.at(-1)!;
      if (has(tools, 'hand_off')) {
        const asks = String(last.content);
        if (last.role !== 'tool' && /^Fix/m.test(asks)) return call('hand_off', { ask_first: '', title: 'Fix adding', task: 'add is wrong', difficulty: 2, needs: [name] });
        if (last.role !== 'tool' && /status/i.test(asks)) return call('tell_worker', { worker: 1, message: 'What is the status?' });
        return write('Subject: Adding\n\nOkay.');
      }
      if (has(tools, 'plan')) return call('plan', { parts: ['Fix it'] });
      if (has(tools, 'revise')) return more.revises ? more.revises() : call('revise', { rewrite: [] });
      if (String(last.content).startsWith('Now write the record')) return write('Fixed.');
      if (!has(tools, 'run')) return write('Adding took away. Now it adds.\n**How:** `add` in add.ts used a minus.\nRan it to see.\n**Not done:** Subtracting.');
      if (last.role !== 'tool') return more.looksUp ? call('search_conversation', { words: 'adding' }) : call('change_file', { path: 'add.ts', old: 'a - b', new: 'a + b' });
      return more.looksUp && !JSON.stringify(turns).includes('"name":"change_file"') ? call('change_file', { path: 'add.ts', old: 'a - b', new: 'a + b' }) : write('Done.');
    });
  const start = async (theirs = project(), more: { looksUp?: boolean; revises?: () => Partial<Reply> | void; before?: (home: Home) => Promise<unknown> } = {}) => {
    const [copies, data] = [folder(), folder()];
    const shop: Capability = { ...workshop({ folder: copies, project: projectAt(theirs.at)!, hub })!, project: 'calculator' };
    const home = openWith(builder(shop.name, more), data, { capabilities: [shop], options: { confirm: async () => false } });
    await more.before?.(home);
    home.say('Fix adding.');
    await home.idle();
    return { ...theirs, home, worker: () => home.workers.all()[0]!, said: () => home.store.before(Number.MAX_SAFE_INTEGER, 50, 'main').map(({ text }) => text) };
  };

  test('the person is asked nothing, and gets what changed and the link in one message', async () => {
    const { worker, said, sent } = await start();
    expect(worker()).toMatchObject({ state: 'done', approval: null });
    expect(said().filter((text) => text.includes('/pull/1'))).toEqual([expect.stringMatching(/^Adding took away\. Now it adds\.\n\*\*Not done:\*\* Subtracting\.\n\nReady for you to review: \[Pull request 1 in calculator\]\(https:\/\/github\.com\/ada\/calculator\/pull\/1\)/)]);
    expect(said().filter((text) => text.includes('Adding took away'))).toHaveLength(1);
    expect(github.pulls[0]!.body).toContain('Now it adds.\n**How:** `add` in add.ts used a minus.\nRan it to see.\n**Not done:** Subtracting.');
    expect(sent()).toHaveLength(1);
  });

  test('it stays with the person until they say they reviewed it', async () => {
    const { home, worker } = await start();
    const review = { name: 'Pull request 1 in calculator', link: 'https://github.com/ada/calculator/pull/1' };
    expect(worker().review).toEqual(review);
    expect(home.store.latest(1)[0]).toMatchObject({ tells: 'done', settled: null });
    const reviewed = () => home.handle(new Request('http://home/', { method: 'POST', body: '{}' }), `/workers/${worker().id}/reviewed`, { id: 'mac', mayConnect: true });
    expect((await reviewed()).status).toBe(204);
    expect(worker()).toMatchObject({ state: 'done', review: null });
    expect((await reviewed()).status).toBe(409);
  });

  test('work that is set to ask, or that read the person’s own things, asks first', async () => {
    const looked = await start(project(), { looksUp: true });
    expect(looked.worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Open pull request' } });
    expect(looked.worker().approval!.mind[0]).toContain('Check that nothing private is in it');
    expect(looked.sent()).toEqual([]);

    const set = await start(project(), { before: (home) => home.handle(new Request('http://home/', { method: 'PUT', body: JSON.stringify({ role: 'ask' }) }), '/everywhere/role', { id: 'mac', mayConnect: true }) });
    expect(set.worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Open pull request' } });
    expect(set.sent()).toEqual([]);
    const question = set.home.store.latest(1)[0]!;
    expect(question).toMatchObject({ tells: 'asks', settled: null });
    set.home.workers.decide(set.worker().id, set.worker().approval!.id, false);
    await set.home.idle();
    expect(set.home.store.message(question.id)!.settled).toBe('Not now');
    expect(set.worker().review).toBeNull();
  });

  test('a server that stops while it opens one opens it after it starts', async () => {
    let reached = false;
    const stuck: Hub = { ...hub, token: async () => (reached ? new Promise<never>(() => {}) : 'fake-token') };
    const theirs = project();
    const [copies, data] = [folder(), folder()];
    const openAgain = (asked: Hub) => {
      const shop: Capability = { ...workshop({ folder: copies, project: projectAt(theirs.at)!, hub: asked })!, project: 'calculator' };
      return openWith(builder(shop.name), data, { capabilities: [{ ...shop, afterYes: (input, use) => ((reached = true), shop.afterYes!(input, use)) }] });
    };
    const home = openAgain(stuck);
    home.say('Fix adding.');
    await until('it is opening it', () => reached, 10_000);
    expect(home.workers.all()[0]).toMatchObject({ state: 'working', approval: null });
    home.close();
    const next = openAgain(hub);
    await next.idle();
    expect(next.workers.all()[0]).toMatchObject({ state: 'done', approval: null });
    expect(github.pulls).toHaveLength(1);
  });

  test('when GitHub is down it asks to try again, and nothing is lost', async () => {
    github.isDown = true;
    const { worker, said } = await start();
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Open pull request' } });
    expect(said().some((text) => text.startsWith('Adding took away') && text.includes('couldn’t open the pull request'))).toBe(true);
  });

  test('asking for the status leaves a finished change waiting, without asking a model', async () => {
    const theirs = project('https://code.example/ada/calculator.git');
    let revised = 0;
    const { home, worker, said, at } = await start(theirs, { revises: () => void revised++ });
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Save changes' } });
    const { question } = worker().approval!;
    home.say('status');
    await home.idle();
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { question } });
    home.chat.say({ id: crypto.randomUUID(), place: worker().id, text: 'status?', files: [], tz: 'UTC' });
    await home.idle();
    home.chat.say({ id: crypto.randomUUID(), place: worker().id, text: 'whats blocking it', files: [], tz: 'UTC' });
    await home.idle();
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { question } });
    expect(revised).toBe(0);
    expect(said().filter((text) => text.includes('Adding took away'))).toHaveLength(1);
    expect(said().some((text) => text.startsWith('It’s done, and waits for your answer.'))).toBe(true);
    expect(existsSync(join(at, 'add.ts')) && readFileSync(join(at, 'add.ts'), 'utf8')).toContain('a - b');
  });

  test('finished work isn’t done again when a model can’t say what a message changes', async () => {
    const { home, worker } = await start(project('https://code.example/ada/calculator.git'), { revises: () => {} });
    home.chat.say({ id: crypto.randomUUID(), place: worker().id, text: 'Also say what it was in the notes', files: [], tz: 'UTC' });
    await home.idle();
    expect(worker().parts.map(({ title }) => title)).toEqual(['Fix it', 'Also say what it was in the notes']);
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Save changes' } });
  });
});
