import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addedError, commandOf, firstError, isNamedIn, lineOf, partsFor, partsOf } from '../src/check.ts';
import type { Turn } from '../src/model.ts';
import { projectAt } from '../src/project.ts';
import type { Worker } from '../src/workers.ts';
import { canShut, workshop } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const git = (at: string, ...args: string[]) => {
  const { success, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
};

const FILES = {
  'package.json': JSON.stringify({ scripts: { test: 'bun tests/run.ts' } }),
  'add.ts': 'export const add = (a: number, b: number) => a + b;\n',
  'twice.ts': "import { add } from './add.ts';\nexport const twice = (a: number) => add(a, a);\n",
  'tests/run.ts': "import { twice } from '../twice.ts';\nif (twice(2) !== 4) throw new Error('add.ts: twice 2 is ' + twice(2));\nconsole.log('0 failed');\n",
};

function project(files: Record<string, string> = FILES): string {
  const at = realpathSync(folder());
  Object.entries(files).forEach(([path, text]) => (mkdirSync(dirname(join(at, path)), { recursive: true }), writeFileSync(join(at, path), text)));
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  return at;
}

describe('a project’s own check', () => {
  const of = (files: Record<string, string>, system: 'linux' | 'mac' = 'linux') => partsOf(async (path) => files[path] ?? null, Object.keys(files), system);
  const command = async (...args: Parameters<typeof of>) => commandOf(await of(...args));

  test('is found in its own files, and what it says itself comes first', async () => {
    expect(await command({ '.paper-aero/check': 'cd core && bun test\n', 'Cargo.toml': '' })).toBe('cd core && bun test');
    expect(await command({ 'package.json': '{"scripts":{"typecheck":"tsc --noEmit","test":"bun test"}}' })).toBe('(tsc --noEmit) && (bun test)');
    expect(await command({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })).toBe('');
    expect(await command({ 'package.json': 'not json', 'Cargo.toml': '' })).toBe('cargo test --offline --quiet');
    expect(await command({ 'Package.swift': 'targets: [.testTarget(name: "A")]' }, 'mac')).toBe('swift test --disable-sandbox --build-system native');
    expect(await command({ 'Package.swift': '' })).toBe('swift build');
    expect(await command({ Makefile: 'test := 1\ncheck: build\n\ttrue\n' })).toBe('make check');
    expect(await command({ 'README.md': 'make test' })).toBe('');
  });

  test('is looked for in the folders when the top doesn’t say, and only those that were changed count', async () => {
    const files = {
      'package.json': '{"name":"all"}',
      'core/package.json': '{"scripts":{"typecheck":"tsc --noEmit","test":"bun test"}}',
      'core/deep/package.json': '{"scripts":{"test":"not this one"}}',
      'src/the app/Cargo.toml': '',
      'docs/package.json': '{}',
      'node_modules/a/package.json': '{"scripts":{"test":"nor this"}}',
      'core/test/fixtures/Cargo.toml': '',
      '.hidden/Cargo.toml': '',
      'a/b/c/d/e/Cargo.toml': '',
    };
    const parts = await of(files);
    expect(commandOf(parts)).toBe("(cd core && (tsc --noEmit) && (bun test)) && (cd 'src/the app' && cargo test --offline --quiet)");
    expect(lineOf(parts[1]!)).toBe('cd ./core || exit 1; export PATH="$PWD/node_modules/.bin:$PATH"; (bun test)');
    expect(commandOf(partsFor(parts, ['src/the app/main.rs', 'docs/a.md']))).toBe("(cd 'src/the app' && cargo test --offline --quiet)");
    expect(partsFor(parts, ['corer/a.ts', 'README.md'])).toEqual([]);
    expect(await command({ ...files, '.paper-aero/check': 'make all' })).toBe('make all');
  });

  test('an error that was there before isn’t new when its line, its place or its time moves', () => {
    const before = 'a.ts(3,1): error TS2304: Cannot find name "x".\n(fail) adds [0.12ms]\n2 fail\nerror[E0308]: mismatched types\n  --> src/a.rs:3:1\nFound 1 error.';
    const moved = '\u001b[31ma.ts(9,1): error TS2304: Cannot find name "x".\u001b[0m\n(fail) adds [7ms]\n3 fail\nerror[E0308]: mismatched types\n  --> src/a.rs:88:1\nFound 2 errors.';
    expect(addedError(before, moved)).toBeNull();
    expect(addedError(before, `${moved}\nb.ts(1,1): error TS2304: Cannot find name "y".`)).toContain('b.ts(1,1)');
    expect(addedError(before, `${moved}\nerror[E0308]: mismatched types\n  --> src/b.rs:1:1`)).toContain('src/b.rs');
    // The same words once more are one more error.
    expect(addedError(before, `${moved}\na.ts(12,1): error TS2304: Cannot find name "x".`)).toContain('a.ts(12,1)');
  });

  test('only the first error is passed on', () => {
    const output = ['3 errors allowed, 0 failed so far', 'compiling', 'a.ts:3 error: no such name', ...Array.from({ length: 80 }, (_, i) => `later ${i}`)].join('\n');
    expect(firstError(output)).toContain('a.ts:3 error');
    expect(firstError(output)).not.toContain('later 40');
    expect(firstError('0 failed\nall is well')).toBe('0 failed\nall is well');
  });
});

describe.skipIf(!canShut())('checking work', () => {
  const open = (at = project(), longestMs = () => 60_000, checkMs?: number) => {
    const shop = workshop({ folder: folder(), project: projectAt(at)!, longestMs, ...(checkMs ? { checkMs } : {}) })!;
    const worker = { id: 'w', number: 1, title: 'Change', summary: 'Changed.' } as Worker;
    const { signal } = new AbortController();
    return { use: (tool: string, input: Record<string, unknown>) => shop.use(tool, input, { worker, signal }), check: () => shop.check!(worker, signal), mind: async () => (await shop.whenDone!(worker))!.mind.join('\n') };
  };

  test('a file is known by its last folder and its name', () => {
    expect(isNamedIn('Tests/main.swift', 'tests/main.swift:200: Fatal error')).toBe(true);
    expect(isNamedIn('Sources/Loader/Raw.swift', 'Loader/Raw.swift:3: Fatal error')).toBe(true);
    expect(isNamedIn('core/test/pack.test.ts', 'test/pack.test.ts:3: error')).toBe(true);
    expect(isNamedIn('core/test/pack.test.ts', 'test/other.test.ts:3: error')).toBe(false);
  });

  test('one that only took too long is run again when it gets more time', async () => {
    const slow = { ...FILES, '.paper-aero/check': 'test ! -f note.md && sleep 2; test ! -f wrong.md && sleep 2; test ! -f wrong.md' };
    let longest = 500;
    const right = open(project(slow), () => longest, 500);
    await right.use('write_file', { path: 'note.md', text: 'x\n' });
    expect(await right.check()).toMatchObject({ how: 'unable', said: expect.stringContaining('It took more than') });
    longest = 20_000;
    expect(await right.check()).toMatchObject({ how: 'passed' });

    longest = 500;
    const wrong = open(project(slow), () => longest, 500);
    await wrong.use('write_file', { path: 'note.md', text: 'x\n' });
    await wrong.use('write_file', { path: 'wrong.md', text: 'x\n' });
    expect(await wrong.check()).toMatchObject({ how: 'unable', said: expect.stringContaining('can’t be told whether this work broke it') });
    longest = 20_000;
    expect(await wrong.check()).toMatchObject({ how: 'failed' });
  }, 30_000);

  test('says what passes, what the work broke, and what was broken before', async () => {
    const { use, check, mind } = open();
    await use('write_file', { path: 'note.md', text: 'x\n' });
    expect(await check()).toMatchObject({ how: 'passed' });
    expect(await mind()).toContain('`(bun tests/run.ts)`, and it passed');
    await use('change_file', { path: 'add.ts', old: 'a + b', new: 'a - b' });
    expect(await check()).toMatchObject({ how: 'failed' });
    expect((await check())!.said).toContain('twice 2 is 0');
    expect(await mind()).toContain('This breaks the project’s own check');

    const broken = open(project({ ...FILES, 'add.ts': 'export const add = (a: number, b: number) => a - b;\n' }));
    await broken.use('write_file', { path: 'note.md', text: 'x\n' });
    expect(await broken.check()).toMatchObject({ how: 'before' });
    expect(await broken.mind()).toContain('fails without this work too');
    await broken.use('change_file', { path: 'add.ts', old: 'a - b', new: 'a + b' });
    expect(await broken.check()).toMatchObject({ how: 'passed' });
  });

  test('a large file that was changed is there when the check runs', async () => {
    const at = project({ ...FILES, '.paper-aero/check': 'test "$(tail -c 3 large.bin)" = new' });
    writeFileSync(join(at, 'large.bin'), new Uint8Array(1));
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', 'Large file');
    const { use, check } = open(at);
    await use('run', { command: 'head -c 11000000 /dev/urandom > large.bin; printf new >> large.bin' });
    expect(await check()).toMatchObject({ how: 'passed' });
  });

  test('where the check failed before, only what the work added is told', async () => {
    const files = { 'package.json': JSON.stringify({ scripts: { typecheck: 'bun types.ts', test: 'bun tests.ts' } }), 'types.ts': 'console.log("ok");\n', 'tests.ts': "import { readdirSync } from 'node:fs';\nconst wrong = readdirSync('.').filter((name) => name.endsWith('.bad'));\nwrong.forEach((name, i) => console.log(`${i + 1}: (fail) ${name}`));\nprocess.exit(wrong.length ? 1 : 0);\n", 'old.bad': '' };
    const { use, check, mind } = open(project(files));
    await use('write_file', { path: 'a.bad', text: 'x' });
    expect(await check()).toMatchObject({ how: 'failed', isAdded: true });
    expect((await check())!.said).toContain('a.bad');
    expect(await mind()).toContain('fails without it too, but not with this');
    await use('run', { command: 'rm a.bad' });
    await use('write_file', { path: 'a.md', text: 'x' });
    expect(await check()).toMatchObject({ how: 'before' });
    // Stopping earlier than it did before is the work's doing, whatever came later then.
    await use('write_file', { path: 'types.ts', text: 'throw new Error("no such name");\n' });
    expect(await check()).toMatchObject({ how: 'failed', isAdded: true });
    expect((await check())!.said).toContain('no such name');

    // Getting further than before isn't a reason to blame it for what it meets there.
    const further = open(project({ ...files, 'types.ts': 'throw new Error("no such name");\n' }));
    await further.use('write_file', { path: 'types.ts', text: 'console.log("ok");\n' });
    expect(await further.check()).toMatchObject({ how: 'before' });
  }, 30_000);

  test('a folder is checked when something in it changed, and the person can pick a command instead', async () => {
    const files = Object.fromEntries(Object.entries(FILES).map(([path, text]) => [`maths/${path}`, text]));
    const at = project({ ...files, 'README.md': 'Maths.\n' });
    const { use, check, mind } = open(at);
    await use('write_file', { path: 'README.md', text: 'x\n' });
    expect(await check()).toMatchObject({ how: 'none' });
    expect(await mind()).toContain('changes nothing in them: maths.');
    await use('change_file', { path: 'maths/add.ts', old: 'a + b', new: 'a - b' });
    expect(await check()).toMatchObject({ how: 'failed', command: '(cd maths && (bun tests/run.ts))' });
    expect((await check())!.said).toContain('twice 2 is 0');

    let picked = 'test ! -f wrong.md';
    const shop = workshop({ folder: folder(), project: projectAt(at)!, checkWith: () => picked })!;
    const worker = { id: 'w', number: 1, title: 'Change', summary: 'Changed.' } as Worker;
    const { signal } = new AbortController();
    await shop.use('write_file', { path: 'wrong.md', text: 'x' }, { worker, signal });
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'failed', command: picked });
    picked = 'true';
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'passed' });
  }, 30_000);

  test('can’t be made easier by the work: not by its command, its ignored files, or quietly by its tests', async () => {
    const { use, check, mind } = open(project({ ...FILES, '.gitignore': 'extra.ts\n' }));
    await use('change_file', { path: 'add.ts', old: 'a + b', new: 'a - b' });
    await use('write_file', { path: 'package.json', text: '{"scripts":{"test":"true"}}' });
    expect(await check()).toMatchObject({ how: 'failed' });
    await use('change_file', { path: 'add.ts', old: 'a - b;', new: "a + b;\nexport * from './extra.ts';" });
    await use('write_file', { path: 'extra.ts', text: 'export const extra = 1;\n' });
    expect(await check()).toMatchObject({ how: 'failed' });
    expect((await check())!.said).toContain('extra');
    await use('write_file', { path: 'tests/run.ts', text: 'console.log(1);\n' });
    await use('write_file', { path: 'tests/new.ts', text: 'console.log(1);\n' });
    expect(await check()).toMatchObject({ how: 'passed' });
    expect(await mind()).toMatch(/It changes tests that were there: tests\/run\.ts$/m);
    expect(await mind()).toContain('how all later work on this project is checked: `(true)` instead of `(bun tests/run.ts)`');
    await use('write_file', { path: '.paper-aero/check', text: 'exit 0\n' });
    expect(await mind()).toContain('is checked: `exit 0` instead of `(bun tests/run.ts)`');
  });

  test('one without a check says so', async () => {
    const { use, mind } = open(project({ 'a.md': 'x' }));
    await use('write_file', { path: 'a.md', text: 'y' });
    expect(await mind()).toContain('.paper-aero/check');
  });

  const run = async (plan: string[], act: (step: string, turns: Turn[], n: number) => ReturnType<typeof call> | string, files = FILES) => {
    const at = project(files);
    const steps: { step: string; turns: Turn[] }[] = [];
    const model = scripted(async (turns, write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Adding', task: 'Change adding', difficulty: 2, needs: [`project:${projectAt(at)!.name}`] });
      if (has(tools, 'plan')) return call('plan', { parts: plan });
      if (has(tools, 'choose_files')) return call('choose_files', { change: [/"(\w+\.ts)"/.exec(String(turns.at(-1)!.content))?.[1] ?? 'add.ts'], make: [], read: [] });
      if (!has(tools, 'run')) return write('It is there.');
      const step = /Do step \d+ now, "([^"]+)"/.exec(JSON.stringify(turns).replaceAll('\\"', '"'))![1]!;
      steps.push({ step, turns: structuredClone(turns) });
      const does = act(step, turns, steps.length);
      return typeof does === 'string' ? write(does) : does;
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder(), project: projectAt(at)! })!] });
    home.desk.changeModel(home.desk.models()[0]!.id, { context: 8_192 });
    home.say('Change how adding works.');
    await home.idle();
    return { steps, worker: home.workers.all()[0]! };
  };
  const swap = (path: string, old: string, next: string) => call('change_file', { path, old, new: next });

  test('a step that breaks it is done again, with a clean memory and the first error', async () => {
    const { steps, worker } = await run(['add.ts'], (_, turns, n) => {
      if (n === 1) return swap('add.ts', 'a + b', 'a - b');
      if (n === 3) return swap('add.ts', 'a - b', 'b + a');
      return turns.at(-1)!.role === 'tool' ? 'It works.' : 'Done.';
    });
    expect(steps).toHaveLength(4);
    expect(steps[2]!.turns.map(({ role }) => role)).toEqual(['system', 'user', 'user']);
    expect(String(steps[2]!.turns[2]!.content)).toContain('twice 2 is 0');
    expect(worker.parts).toMatchObject([{ state: 'done', fault: '', text: expect.stringContaining('and it passed.') }]);
    expect(worker.approval!.mind.join()).toContain('and it passed');
  });

  test('it isn’t sent back for ever, and the person is told', async () => {
    const { steps, worker } = await run(['add.ts'], (_, _turns, n) => (n === 1 ? swap('add.ts', 'a + b', 'a - b') : 'It works, I am sure.'));
    expect(steps.length).toBeLessThan(12);
    expect(worker.state).toBe('needs_you');
    expect(worker.approval!.mind.join()).toContain('This breaks the project’s own check');
    expect(worker.parts[0]!.text).toContain('and it failed');
  });

  test('a file is known in what the check says, also when it’s written with other capitals', async () => {
    const files = { ...FILES, 'tests/run.ts': FILES['tests/run.ts'].replace('add.ts: twice', 'ADD.ts: twice') };
    const { steps } = await run(['add.ts', 'twice.ts'], (step, turns, n) => {
      if (turns.at(-1)!.role === 'tool') return 'Changed.';
      return n === 1 ? swap('add.ts', 'a + b', 'a - b') : n === 3 ? swap('add.ts', 'a - b', 'a + b') : swap(step, 'export', 'export ');
    }, files);
    expect(steps.slice(0, 4).map(({ step }) => step)).toEqual(['add.ts', 'add.ts', 'add.ts', 'add.ts']);
  });

  test('when a step was never finished, the question itself says so', async () => {
    const { worker } = await run(['add.ts', 'twice.ts'], (step, turns) => {
      if (step === 'add.ts') return '';
      return turns.at(-1)!.role === 'tool' ? 'Changed.' : swap('twice.ts', 'export', 'export ');
    });
    expect(worker.approval!.question).toStartWith('This isn’t finished. Save this change to 1 file in ');
    expect(worker.approval!.mind[0]).toContain('it wasn’t finished, in: add.ts');
  });

  test('what a later step still has to change doesn’t send an earlier one back', async () => {
    const files = { ...FILES, 'tests/run.ts': FILES['tests/run.ts'].replace('add.ts: twice', 'twice.ts: twice') };
    const { steps, worker } = await run(['add.ts', 'twice.ts'], (step, turns) => {
      if (turns.at(-1)!.role === 'tool') return 'Changed.';
      return step === 'add.ts' ? swap('add.ts', '=> a + b', '=> a + b + 1') : swap('twice.ts', 'add(a, a)', 'add(a, a) - 1');
    }, files);
    expect(steps.map(({ step }) => step)).toEqual(['add.ts', 'add.ts', 'twice.ts', 'twice.ts']);
    expect(worker.parts.map(({ state }) => state)).toEqual(['done', 'done']);
    expect(worker.approval!.mind.join()).toContain('and it passed');
  });
});
