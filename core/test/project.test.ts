import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from '../src/capability.ts';
import type { Turn } from '../src/model.ts';
import { Copy, projectAt } from '../src/project.ts';
import { describeWorker, type Worker } from '../src/workers.ts';
import { workshop } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const git = (at: string, ...args: string[]) => {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
  return stdout.toString().trim();
};

/** A small project with one mistake in it, and a key that was never committed. */
function project() {
  const at = realpathSync(folder());
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'config', 'user.name', 'Ada');
  git(at, 'config', 'user.email', 'ada@example.com');
  mkdirSync(join(at, 'src'));
  writeFileSync(join(at, 'src/add.ts'), 'export const add = (a: number, b: number) => a - b;\r\n');
  writeFileSync(join(at, 'check.ts'), "import { add } from './src/add.ts';\nif (add(2, 2) !== 4) throw new Error('2 and 2 is ' + add(2, 2));\nconsole.log('right');\n");
  writeFileSync(join(at, '.gitignore'), '.env\nout/\n');
  writeFileSync(join(at, '.gitattributes'), '*.ts text eol=crlf\n');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  writeFileSync(join(at, '.env'), 'KEY=fake-secret-1234\n');
  return at;
}

const probe = workshop({ folder: folder() });

describe.skipIf(!probe)('working on a project', () => {
  const open = (at = project()) => {
    const copies = folder();
    const shop = workshop({ folder: copies, project: projectAt(at)! })!;
    const worker = { id: 'w', number: 1, title: 'Fix adding', summary: 'It adds now.' } as Worker;
    const context = { worker, signal: new AbortController().signal };
    const use = (tool: string, input: Record<string, unknown>) => shop.use(tool, input, context);
    return { at, shop, worker, use, copies, place: join(realpathSync(copies), '1-fix-adding'), ask: () => shop.whenDone!(worker), yes: (input: Record<string, unknown>) => shop.afterYes!(input, context) };
  };

  test('a big project is found by folder and by words, and what it says about itself is read', async () => {
    const at = project();
    writeFileSync(join(at, 'AGENTS.md'), `Use tabs.\n${'Another rule.\n'.repeat(400)}`);
    mkdirSync(join(at, 'assets'));
    for (let i = 0; i < 300; i++) writeFileSync(join(at, `assets/${i}.txt`), 'picture');
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Grow');
    const { shop, worker, use, ask } = open(at);
    const now = await shop.now!(worker);
    expect(now).toContain('assets/ (300 files)');
    expect(now).toContain('src/ (1 file)');
    expect(now).toContain('There are 305 files, so this is only the first level');
    expect(now).toContain('"""\nUse tabs.\n');
    expect(now).toContain('[It goes on.');
    expect(now.length).toBeLessThan(4_500);
    expect(await use('list_files', { path: 'src' })).toMatch(/^src\/add\.ts \(\d+ bytes\)$/);
    expect(await use('search_files', { words: 'A - B' })).toStartWith('src/add.ts:1:');
    expect(await use('search_files', { words: "'right'", path: 'check.ts' })).toContain('check.ts:3:');
    expect(await use('search_files', { words: "$(touch x) '; touch y" })).toBe('Those words aren’t in there.');
    expect(await use('search_files', { words: 'picture', path: 'assets' })).toContain('There is more');
    expect(await use('search_files', { words: 'x', path: '../..' })).toContain('Paths are inside your folder');
    expect(await shop.receipt!(worker)).toContain('No file changed in this part.');
    await use('write_file', { path: 'new.ts', text: 'x' });
    await use('run', { command: 'bun check.ts' });
    expect((await ask())!.mind).toContain('The last command it ran failed with 1: bun check.ts');
    await use('run', { command: 'bun check.ts | tail -5' });
    expect((await ask())!.mind).toContain('One of the last commands it ran failed with 1: bun check.ts');
    await use('run', { command: 'true' });
    expect((await ask())!.mind.join()).not.toContain('last command');
  });

  test('changes are made in a copy, shown whole, and only those go in', async () => {
    const { at, use, ask, yes } = open();
    expect(await ask()).toBeNull();
    expect(await use('run', { command: 'bun check.ts' })).toContain('2 and 2 is 0');
    await use('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    expect(await use('run', { command: 'bun check.ts; mkdir out; echo x > out/built' })).toBe('It worked.\nright');
    const asked = (await ask())!;
    expect(asked.question).toBe('Save this change to 1 file in ' + projectAt(at)!.name + '?');
    expect(asked.detail).toContain('+export const add = (a: number, b: number) => a + b;');
    expect(asked.detail).not.toContain('out/built');
    expect(git(at, 'status', '--porcelain')).toBe('');

    await use('write_file', { path: 'later.ts', text: 'not in what was shown' });
    expect((await yes(asked.input)).said).toContain('on main, as');
    expect(git(at, 'rev-parse', 'HEAD')).toBe(asked.input['commit'] as string);
    expect(readFileSync(join(at, 'src/add.ts'), 'utf8')).toContain('a + b');
    expect(existsSync(join(at, 'later.ts'))).toBe(false);
    expect(git(at, 'log', '-1', '--format=%an %s')).toBe('Ada Fix adding');
    expect(git(at, 'status', '--porcelain')).toBe('');
    expect((await yes(asked.input)).said).toContain('on main, as');
  });

  test('the copy goes once all of it is in, stays when something was left behind, and is made anew for more work', async () => {
    const { at, use, ask, yes, copies, place } = open();
    const isThere = () => [place, join(copies, '.history/1-fix-adding')].map((path) => existsSync(path));
    await use('run', { command: 'mkdir out; echo x > out/built' });
    expect(await ask()).toBeNull();
    expect(isThere()).toEqual([false, false]);
    await use('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    const first = (await ask())!;
    expect(isThere()).toEqual([true, true]);
    await yes(first.input);
    expect(isThere()).toEqual([false, false]);
    expect((await yes(first.input)).said).toContain('on main, as');

    expect(await use('read_file', { path: 'src/add.ts' })).toContain('a + b');
    await use('run', { command: 'echo note > notes.txt; ln -s /etc/passwd out-link' });
    await yes((await ask())!.input);
    expect(existsSync(join(at, 'notes.txt'))).toBe(true);
    expect(isThere()).toEqual([true, true]);
  });

  test('what programs keep in their home folder is no part of a change', async () => {
    const { use, ask } = open();
    await use('run', { command: 'mkdir -p ~/Library/Caches && echo x > ~/Library/Caches/kept' });
    expect(await use('run', { command: 'cat ~/Library/Caches/kept' })).toBe('It worked.\nx');
    expect(await ask()).toBeNull();
  });

  test('a picture that was written over is named to the person', async () => {
    const at = project();
    ['a.raw', 'b.raw', 'c.raw'].forEach((name, i) => writeFileSync(join(at, name), new Uint8Array([i, 0, 1, 2])));
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Photos');
    const { use, ask } = open(at);
    await use('run', { command: 'echo dump > b.raw; rm c.raw; cp a.raw new.raw; echo x > src/more.ts' });
    expect((await ask())!.mind).toContain('It changes or takes away files that aren’t text or are over 10 MB, and what is in them now isn’t shown here: b.raw, c.raw');
    await use('run', { command: 'git --version; cp a.raw b.raw; printf "\\001\\000\\001\\002" > b.raw; printf "\\002\\000\\001\\002" > c.raw' });
    expect((await ask())!.mind.join()).not.toContain('aren’t text');
  });

  test('large files of the project stay when something else changes, and only new ones are left out', async () => {
    const at = project();
    const large = 'one line of many\n'.repeat(700_000);
    ['kept.bin', 'changed.txt', 'gone.txt'].forEach((name) => writeFileSync(join(at, name), large));
    writeFileSync(join(at, 'grown.txt'), 'small');
    writeFileSync(join(at, '.gitattributes'), '*.txt diff\n');
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Large files');
    const { use, ask, yes } = open(at);
    await use('run', { command: 'true' });
    expect(await ask()).toBeNull();

    await use('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    const small = (await ask())!;
    expect(small.question).toContain('this change to 1 file');
    expect(small.mind.join()).not.toContain('kept.bin');

    await use('run', { command: 'echo more >> changed.txt; rm gone.txt; cp kept.bin grown.txt; cp kept.bin new.bin' });
    const asked = (await ask())!;
    expect(asked.question).toContain('4 files');
    expect(asked.detail!.length).toBeLessThan(5_000);
    expect(asked.mind.join('\n')).toContain('over 10 MB, and what is in them now isn’t shown here: changed.txt, gone.txt, grown.txt');
    expect(asked.mind.join('\n')).toContain('Left out. new.bin: over 10 MB');
    await yes(asked.input);
    expect(readFileSync(join(at, 'kept.bin'), 'utf8') === large).toBe(true);
    expect(readFileSync(join(at, 'changed.txt'), 'utf8') === `${large}more\n`).toBe(true);
    expect(readFileSync(join(at, 'grown.txt'), 'utf8') === large).toBe(true);
    expect([existsSync(join(at, 'gone.txt')), existsSync(join(at, 'new.bin'))]).toEqual([false, false]);
    expect(git(at, 'status', '--porcelain')).toBe('');
  });

  test('large files stay when the project moved on, and go along to another computer', async () => {
    const at = project();
    writeFileSync(join(at, 'large.bin'), new Uint8Array(11_000_000));
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Large file');
    const base = git(at, 'rev-parse', 'HEAD');
    const copies = folder();
    const copy = new Copy(projectAt(at)!, join(copies, 'history'), join(copies, 'place'));
    mkdirSync(copy.place);
    await copy.open();
    writeFileSync(join(copy.place, 'new.ts'), 'export {};\n');
    const pack = (await copy.pack([base]))!;
    expect(pack.bundle.length).toBeLessThan(5_000);
    expect(await copy.paths(pack.commit)).toContain('large.bin');

    writeFileSync(join(at, 'other.ts'), 'export {};\n');
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Other');
    expect(await copy.catchUp()).toEqual([]);
    expect(existsSync(join(copy.place, 'large.bin'))).toBe(true);
    expect(await copy.changedIn((await copy.offer('New', ''))!.commit)).toEqual(['new.ts']);
  });

  test('filling its folder can be cut off, and is finished before anything is offered', async () => {
    const at = project();
    const copies = folder();
    const make = () => new Copy(projectAt(at)!, join(copies, 'history'), join(copies, 'place'));
    const copy = make();
    mkdirSync(copy.place);
    await copy.open();
    const all = await copy.paths();
    const base = git(at, 'rev-parse', 'HEAD');
    for (const next of [copy, make()]) {
      writeFileSync(join(copy.history, 'filling'), JSON.stringify({ base, tree: null }));
      for (const path of all) rmSync(join(copy.place, path));
      expect(await next.offer('Nothing', '')).toBeNull();
      expect(all.every((path) => existsSync(join(copy.place, path)))).toBe(true);
    }
  });

  test('a project whose newest commit is missing leaves the folder as it is', async () => {
    const at = project();
    const copies = folder();
    const copy = new Copy(projectAt(at)!, join(copies, 'history'), join(copies, 'place'));
    mkdirSync(copy.place);
    await copy.open();
    writeFileSync(join(copy.place, 'new.ts'), 'export {};\n');
    const before = readdirSync(copy.place);
    writeFileSync(join(at, '.git', git(at, 'symbolic-ref', 'HEAD')), `${'1'.repeat(40)}\n`);
    await expect(copy.catchUp()).rejects.toThrow();
    expect(readdirSync(copy.place)).toEqual(before);
  });

  test('files of the project that can’t be read back stay as they were', async () => {
    const at = project();
    mkdirSync(join(at, '.tmp'));
    mkdirSync(join(at, 'docs'));
    for (const path of ['.tmp/kept', 'two\nlines', 'docs/a.md']) writeFileSync(join(at, path), 'x');
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Odd names');
    const { use, ask } = open(at);
    await use('run', { command: 'echo a > a.txt; rm -r docs; ln -s /etc docs' });
    const asked = (await ask())!;
    expect(asked.question).toContain('1 file');
    expect(asked.mind.join()).toContain('docs: a link that leads out of the project');
  });

  test('what was never committed stays behind, and nothing of the project can be reached from the copy', async () => {
    const { at, use, copies, place } = open();
    expect(await use('list_files', { path: '.' })).not.toContain('.env');
    expect(await use('read_file', { path: '../../.env' })).toContain('Paths are inside your folder');
    expect(await use('run', { command: `cat ${at}/.env` })).toContain('failed');
    expect(await use('run', { command: `ls ${copies}/.history` })).toContain('failed');
    expect(await use('run', { command: `echo x >> ${at}/check.ts` })).toContain('failed');
    expect(existsSync(join(place, '.git'))).toBe(false);
    expect(git(at, 'status', '--porcelain')).toBe('');
  });

  test('a repository planted in the copy never runs, and neither it nor a link out goes in', async () => {
    const { at, use, ask, yes, copies } = open();
    const proof = join(copies, 'ran');
    await use('run', { command: `mkdir -p sub/.git/hooks sub/.git/objects sub/.git/refs .git .husky; echo 'ref: refs/heads/main' > sub/.git/HEAD; printf '[core]\\n\\tfsmonitor = "touch ${proof}"\\n\\thooksPath = .husky\\n' | tee sub/.git/config .git/config; printf '#!/bin/sh\\ntouch ${proof}\\n' | tee .husky/post-merge .husky/post-checkout; chmod +x .husky/*; echo hi > sub/file; ln -s /etc/passwd out-link; ln -s src/add.ts in-link` });
    git(at, 'config', 'core.hooksPath', '.husky');
    const asked = (await ask())!;
    expect(asked.mind[0]).toContain('.husky/post-merge');
    expect(asked.mind[1]).toContain('out-link: a link that leads out of the project');
    expect(asked.mind[1]).toContain('sub/.git: a repository');
    await yes(asked.input);
    expect(git(at, 'ls-files').split('\n')).toEqual(expect.arrayContaining(['.husky/post-merge', 'in-link', 'sub/file']));
    expect(git(at, 'ls-files')).not.toMatch(/out-link|\.git\//);
    expect(existsSync(proof)).toBe(false);
  });

  test('changes of their own are never overwritten', async () => {
    const { at, use, ask, yes } = open();
    await use('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    const asked = (await ask())!;
    writeFileSync(join(at, 'src/add.ts'), 'mine, not committed');
    const after = await yes(asked.input);
    expect(after.blocked).toBe(true);
    expect(readFileSync(join(at, 'src/add.ts'), 'utf8')).toBe('mine, not committed');
    git(at, 'checkout', '-q', 'src/add.ts');
    expect((await yes(asked.input)).blocked).toBeUndefined();
  });

  test('when the project moved on, nothing goes in until the work is on top of it and asked about again', async () => {
    const { at, use, ask, yes } = open();
    await use('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    await use('write_file', { path: 'new.ts', text: 'export {};\n' });
    const asked = (await ask())!;
    writeFileSync(join(at, 'src/add.ts'), 'export const add = (a: number, b: number) => b - a;\n');
    writeFileSync(join(at, 'other.ts'), 'export {};\n');
    git(at, 'commit', '-qam', 'Mine');
    git(at, 'add', 'other.ts');
    git(at, 'commit', '-qm', 'Other');
    const after = await yes(asked.input);
    expect(after.task).toContain('src/add.ts');
    expect(git(at, 'log', '-1', '--format=%s')).toBe('Other');
    expect(await use('read_file', { path: 'src/add.ts' })).toContain('<<<<<<<');
    expect(await use('list_files', { path: '.' })).toContain('other.ts');
    await use('write_file', { path: 'src/add.ts', text: 'export const add = (a: number, b: number) => a + b;\n' });
    const again = (await ask())!;
    expect(again.detail).not.toContain('other.ts');
    await yes(again.input);
    expect(git(at, 'log', '-1', '--format=%P')).toBe(again.input['base'] as string);
    expect(git(at, 'ls-files')).toContain('other.ts');
  });

  test('a submodule and a tracked link stay as they were', async () => {
    const at = project();
    const inner = project();
    git(at, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner, 'vendor');
    symlinkSync('/etc/hosts', join(at, 'hosts'));
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'More');
    const { use, ask } = open(at);
    expect(await ask()).toBeNull();
    await use('write_file', { path: 'a.txt', text: 'a' });
    expect((await ask())!.question).toContain('1 file');
  });
});

describe.skipIf(!probe)('saying yes', () => {
  /** A worker that fixes the project in one go. */
  const builder = (name: string) =>
    scripted(async (turns: Turn[], write, _, tools) => {
      const last = turns.at(-1)!;
      if (has(tools, 'hand_off')) {
        const asks = String(last.content);
        if (last.role !== 'tool' && /Fix/.test(asks)) return call('hand_off', { ask_first: '', title: 'Fix adding', task: 'add is wrong', difficulty: 2, needs: [name] });
        if (last.role !== 'tool' && /approve/.test(asks)) return call('tell_worker', { worker: 1, message: 'Yes, merge it' });
        return write('Subject: Adding\n\nOkay.');
      }
      if (has(tools, 'plan')) return call('plan', { parts: ['Fix it'] });
      if (has(tools, 'revise')) return call('revise', { rewrite: [] });
      if (String(last.content).startsWith('Now write the record')) return write('Fixed.');
      if (!has(tools, 'run')) return write('It adds now.');
      if (last.role === 'tool') return write('Done.');
      return call('change_file', { path: 'src/add.ts', old: 'a - b', new: 'a + b' });
    });
  const start = async () => {
    const at = project();
    const [copies, data] = [folder(), folder()];
    const openAgain = () => {
      const shop: Capability = workshop({ folder: copies, project: projectAt(at)! })!;
      return openWith(builder(shop.name), data, { capabilities: [shop] });
    };
    const home = openAgain();
    home.say('Fix adding.');
    await home.idle();
    return { at, home, openAgain, waiting: () => home.workers.all()[0]! };
  };
  test('with something to confirm with, neither being signed in nor a typed yes puts it in', async () => {
    const at = project();
    const [copies, data] = [folder(), folder()];
    const proofs: [unknown, string][] = [];
    const confirm = async (proof: unknown, approval: string) => (proofs.push([proof, approval]), proof === 'me');
    // What makes it a project is the id that Projects gives it.
    const shop: Capability = { ...workshop({ folder: copies, project: projectAt(at)! })!, project: 'calculator' };
    const home = openWith(builder(shop.name), data, { capabilities: [shop], options: { confirm } });
    home.say('Fix adding.');
    await home.idle();
    const waiting = () => home.workers.all()[0]!;
    const { id, approval } = waiting();
    expect(approval!.confirm).toBe(true);
    expect(describeWorker(waiting())).toContain('A yes they write doesn’t count');
    const answer = (body: object) => home.handle(new Request('http://home/', { method: 'POST', body: JSON.stringify(body) }), `/workers/${id}/approvals/${approval!.id}`, { id: 'phone', mayConnect: true });
    expect((await answer({ yes: true })).status).toBe(403);
    expect((await answer({ yes: true, proof: 'someone' })).status).toBe(403);
    home.say('Yes');
    await home.idle();
    expect(home.workers.decide(id, approval!.id, true)).toBe(false);
    expect(added(at)).toBe(false);
    expect(waiting().approval!.id).toBe(approval!.id);
    expect((await answer({ yes: true, proof: 'me' })).status).toBe(204);
    await home.idle();
    expect(added(at)).toBe(true);
    expect(proofs).toEqual([['someone', approval!.id], ['me', approval!.id]]);
  });

  test('a no needs nothing to confirm it', async () => {
    const at = project();
    const shop: Capability = { ...workshop({ folder: folder(), project: projectAt(at)! })!, project: 'calculator' };
    const home = openWith(builder(shop.name), folder(), { capabilities: [shop], options: { confirm: async () => false } });
    home.say('Fix adding.');
    await home.idle();
    home.say('Not now.');
    await home.idle();
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', approval: null });
    expect(added(at)).toBe(false);
  });

  const added = (at: string) => readFileSync(join(at, 'src/add.ts'), 'utf8').includes('a + b');

  test('the work waits, a model can’t say yes, and a plain yes puts it in once', async () => {
    const { at, home, waiting } = await start();
    expect(waiting()).toMatchObject({ state: 'needs_you', summary: 'It adds now.', approval: { yes: 'Save changes' } });
    expect(JSON.stringify(waiting())).not.toContain('commit');
    expect(home.workers.detailOf(waiting().id, waiting().approval!.id)).toContain('a + b');
    home.say('I think I approve of that, tell it.');
    await home.idle();
    expect(waiting().state).toBe('needs_you');
    expect(added(at)).toBe(false);
    home.say('Yes');
    await home.idle();
    expect(added(at)).toBe(false);
    const { id } = waiting().approval!;
    expect(home.workers.decide(waiting().id, crypto.randomUUID(), true)).toBe(false);
    expect(home.workers.decide(waiting().id, id, true)).toBe(true);
    expect(home.workers.decide(waiting().id, id, true)).toBe(false);
    await home.idle();
    expect(added(at)).toBe(true);
    expect(waiting()).toMatchObject({ state: 'done', approval: null, summary: 'It adds now.' });
    expect(waiting().basis).toContain('Saved in');
    expect(describeWorker(waiting())).toMatch(/which counts over the short version: "Saved in /);
    expect(git(at, 'log', '--format=%s')).toBe('Fix adding\nStart');
  });

  test('a yes that was spoken allows nothing, and the question stays', async () => {
    const { at, home, waiting } = await start();
    const asked = waiting().approval!.id;
    for (const place of ['main', waiting().id]) {
      home.chat.say({ id: crypto.randomUUID(), place, text: 'Yes', files: [], tz: 'UTC', spoken: true });
      await home.idle();
    }
    expect(waiting().approval!.id).toBe(asked);
    expect(added(at)).toBe(false);
  });

  test('a yes heard by Talk and posted with spoken leaves the approval open', async () => {
    const { at, home, waiting } = await start();
    const asked = waiting().approval!.id;
    const body = JSON.stringify({ id: crypto.randomUUID(), place: 'main', text: 'Yes.', files: [], tz: 'UTC', spoken: true });
    const request = new Request('http://home/messages', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    expect((await home.handle(request, '/messages', { id: 'phone', mayConnect: false })).status).toBe(201);
    await home.idle();
    expect(waiting().approval!.id).toBe(asked);
    expect(added(at)).toBe(false);
  });

  test('a yes typed right after the question counts, and a no leaves everything as it was', async () => {
    const one = await start();
    one.home.say('yes, go ahead');
    await one.home.idle();
    expect(added(one.at)).toBe(true);
    const two = await start();
    two.home.say('Not now.');
    await two.home.idle();
    expect(added(two.at)).toBe(false);
    expect(two.waiting()).toMatchObject({ state: 'done' });
    expect(two.waiting().basis).toContain('You said not now');
  });

  test('a yes after news came in between doesn’t count for the question before it', async () => {
    const { at, home, waiting } = await start();
    home.store.post({ place: 'main', author: 'chat', text: 'Sam moved practice to 5. Is that all right?', subject: 'Practice', model: 'scripted' });
    home.say('Yes');
    await home.idle();
    expect(added(at)).toBe(false);
    expect(waiting().state).toBe('needs_you');
  });

  test('a yes that was given just before the server stopped is carried out after it starts', async () => {
    const { at, home, openAgain, waiting } = await start();
    home.workers.decide(waiting().id, waiting().approval!.id, true);
    home.close();
    expect(added(at)).toBe(false);
    const next = openAgain();
    await next.idle();
    expect(added(at)).toBe(true);
    expect(next.workers.all()[0]).toMatchObject({ state: 'done', approval: null });
  });
});
