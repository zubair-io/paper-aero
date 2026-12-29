import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Unreadable, type Turn } from '../src/model.ts';
import { describeFiles, findFiles, namesOf, NEW_FILE, pathIn, splitUp } from '../src/step-files.ts';
import { workshop } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(() => {
  setSystemTime();
  cleanUp();
});

function filled(files: Record<string, string>): string {
  const at = realpathSync(folder());
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  });
  return at;
}

describe('which files a step needs', () => {
  test('a named file comes first, then its words in names and in texts, and rare words count more', async () => {
    const files = {
      'src/loader.ts': 'export const loadPhoto = () => 1;\n',
      'src/window.ts': 'export const open = () => 2;\n',
      'docs/colours.md': 'Which colours there are.\n',
      'deep/in/there.ts': 'const thumbnail = 1;\n',
      'package-lock.json': 'thumbnail '.repeat(50),
      'photo.bin': 'thumbnail\0\0',
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`many/${i}.ts`, 'export const photo = 1;\n'])),
    };
    const at = filled(files);
    const { count, found } = await findFiles(at, Object.keys(files), ['Thumbnail loading', 'Show the thumbnail of a photo, in the colours of colours.md']);
    expect(count).toBe(64);
    expect(found.slice(0, 3).map(({ path }) => path).toSorted()).toEqual(['deep/in/there.ts', 'docs/colours.md', 'src/loader.ts']);
    expect(found[0]!.path).toBe('docs/colours.md');
    expect(found).toHaveLength(40);
    expect(found.some(({ path }) => /lock|bin/.test(path))).toBe(false);
  });

  test('past changes with a title like the work point to files that its words don’t', async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/${i}.ts`, i < 45 ? 'export const colour = 1;\n' : 'export const x = 1;\n']));
    const at = filled(files);
    const text = ['Make the colour of the sidebar darker'];
    const past = [
      { title: 'Put the sidebar on the left', paths: ['src/59.ts', 'gone.ts'] },
      { title: 'Faster start', paths: ['src/58.ts'] },
    ];
    const names = async (...given: Parameters<typeof findFiles>) => (await findFiles(...given)).found.map(({ path }) => path);
    expect(await names(at, Object.keys(files), text)).not.toContain('src/59.ts');
    const found = await names(at, Object.keys(files), text, past);
    expect(found.slice(0, 2)).toContain('src/59.ts');
    expect(found).not.toContain('src/58.ts');
    expect(found).not.toContain('gone.ts');
    expect((await names(at, Object.keys(files), ['The sidebar in 3.ts'], past))[0]).toBe('src/3.ts');
  });

  test('paths that lead out of the folder are none', () => {
    expect(['./src/a.ts', '`/src/a.ts`', '../b.ts', 'src/../../b', 'src/', ''].map(pathIn)).toEqual(['src/a.ts', 'src/a.ts', '', '', '', '']);
  });

  test('what doesn’t fit together is done one after the other, and one that is too big is alone', () => {
    const sizes: Record<string, number> = { a: 3_000, b: 3_000, big: 50_000, c: 2_000, r: 1_000 };
    const steps = splitUp({ make: ['n'], change: ['a', 'b', 'big', 'c'], read: ['r'] }, (path) => sizes[path]!, 9_000, 10);
    expect(steps.map(({ make, change }) => [...make, ...change])).toEqual([['n', 'a'], ['b'], ['big'], ['c']]);
    expect(steps[1]).toMatchObject({ read: ['r', 'n', 'a'], apart: ['n', 'a', 'big', 'c'] });
    expect(splitUp({ make: ['n'], change: ['a', 'b', 'big', 'c'], read: ['r'] }, (path) => sizes[path]!, 200_000, 10)).toHaveLength(1);
    expect(splitUp({ make: [], change: ['a', 'b', 'big', 'c'], read: [] }, (path) => sizes[path]!, 3_000, 2).map(({ change }) => change)).toEqual([['a'], ['b', 'big', 'c']]);
    expect(NEW_FILE).toBeLessThan(4_000);
  });

  test('steps with files of the same name have names of their own', () => {
    const step = (path: string) => ({ make: [], change: [path], read: [], apart: [] });
    const names = namesOf('Photo loader '.repeat(9), [step('a/index.ts'), step('b/index.ts'), step('b/x/index.ts')]);
    expect(new Set(names).size).toBe(3);
    expect(names.every((name) => name.length <= 80)).toBe(true);
  });

  test('files are given whole while they fit, those to change first, and the rest only by name', () => {
    const now = [{ path: 'r', size: 60, text: 'read' }, { path: 'c', size: 60, text: 'change' }, { path: 'big', size: 900, text: null }, { path: 'n', size: null, text: null }];
    const said = describeFiles({ change: ['c', 'big'], make: ['n'], read: ['r'], apart: ['later'] }, now, 100);
    expect(said).toContain('Make `n`. Change `c`, `big`. Leave `later` for now');
    expect(said).toContain('FILE: c\nchange\nEND FILE');
    expect(said).not.toContain('FILE: r');
    expect(said).toContain('`big` (900 characters), `r` (60 characters)');
  });
});

/** A Mac's walls need two more sentences in what a worker is told, which leaves less room for the rest. */
const isMac = process.platform === 'darwin';
const MORE_TOLD = isMac ? 600 : 0;
const canShut = workshop({ folder: folder() }) !== null;

describe.skipIf(!canShut)('a step and its files', () => {
  /** Remembers each request, and does what `act` says once the files are chosen. */
  const run = async (context: number, chosen: object, act: (step: string, turns: Turn[], n: number) => ReturnType<typeof call> | string, files: Record<string, string>) => {
    const at = folder();
    const build = workshop({ folder: at })!;
    const place = join(realpathSync(at), '1-photos');
    Object.entries(files).forEach(([path, text]) => (mkdirSync(dirname(join(place, path)), { recursive: true }), writeFileSync(join(place, path), text)));
    const asked: string[] = [];
    const seen: { step: string; turns: Turn[]; size: number }[] = [];
    const model = scripted(async (turns, write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Photos', task: 'Build photos', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return asked.push(String(turns.at(-1)!.content)), call('plan', { parts: ['Loader'] });
      if (has(tools, 'choose_files')) return asked.push(String(turns.at(-1)!.content)), call('choose_files', chosen);
      if (!has(tools, 'run')) return write('It is there.');
      const step = /Do step \d+ now, "([^"]+)"/.exec(JSON.stringify(turns).replaceAll('\\"', '"'))![1]!;
      seen.push({ step, turns: structuredClone(turns), size: JSON.stringify(turns).length + JSON.stringify(tools).length });
      const does = act(step, turns, seen.filter((each) => each.step === step).length);
      return typeof does === 'string' ? write(does) : does;
    });
    const home = openWith(model, folder(), { capabilities: [build] });
    home.desk.changeModel(home.desk.models()[0]!.id, { context });
    home.say('Build something that loads photos.');
    await home.idle();
    return { asked, seen, worker: home.workers.all()[0]!, home: Object.assign(home, { place: realpathSync(at) }) };
  };
  const lines = (name: string, count: number) => Array.from({ length: count }, (_, i) => `const ${name}${i} = ${i}; // line ${i}\n`).join('');
  const three = { 'a.ts': lines('a', 130), 'b.ts': lines('b', 130), 'c.ts': lines('c', 130), 'unrelated.ts': lines('u', 130) };
  const all = { change: ['a.ts', 'b.ts', 'c.ts', '../../etc/passwd'], make: [], read: [] };
  const change = (step: string, _: Turn[], n: number) => {
    const name = /([abc])\.ts/.exec(step)?.[1] ?? 'a';
    return n === 1 ? call('change_file', { path: `${name}.ts`, old: `const ${name}7 = 7;`, new: `const ${name}7 = 700;` }) : 'Changed.';
  };

  test('with a small memory each file gets a step, holds only its own, and sees what it changed', async () => {
    const { asked, seen, worker } = await run(8_192, all, change, three);
    expect(asked[0]).toContain('- a.ts (');
    expect(worker.parts.map(({ title }) => title)).toEqual(['Loader: a.ts', 'Loader: b.ts', 'Loader: c.ts']);
    expect(worker.parts.every(({ state }) => state === 'done')).toBe(true);
    const [before, after] = seen.filter(({ step }) => step === 'Loader: b.ts').map(({ turns }) => turns);
    expect(before![1]!.content).toContain('const b7 = 7;');
    expect(before![1]!.content).toContain('Leave `c.ts` for now');
    expect(before![1]!.content).not.toContain('const c7');
    expect(before![1]!.content).not.toContain('const u7');
    expect(after!.slice(0, before!.length)).toEqual(before!);
    expect(JSON.stringify(after!.slice(before!.length))).toContain('const b7 = 700;');
    expect(Math.max(...seen.map(({ size }) => size))).toBeLessThan(8_192 * 3 * 0.65);
  });

  test('with a larger memory they are done together, and what isn’t needed stays out', async () => {
    const { seen, worker } = await run(32_768, all, change, three);
    expect(worker.parts.map(({ title }) => title)).toEqual(['Loader']);
    const told = String(seen[0]!.turns[1]!.content);
    for (const name of ['a7', 'b7', 'c7']) expect(told).toContain(`const ${name} = 7;`);
    expect(told).not.toContain('const u7');
  });

  test('a call that broke off for want of room is asked for again in pieces, with room for it', async () => {
    let broken = 0;
    const { seen, worker } = await run(8_192, { change: ['a.ts'], make: [], read: ['b.ts'] }, (_, turns, n) => {
      if (n <= 6) return call('run', { command: `seq 1 ${900 + n}` });
      const size = JSON.stringify(turns).length;
      if (size > 8_192 * 3 * 0.45) throw (broken++, new Unreadable());
      return String(turns.at(-1)!.content).startsWith('You ran out of room') ? call('change_file', { path: 'a.ts', old: 'const a7 = 7;', new: 'const a7 = 700;' }) : 'Changed.';
    }, three);
    expect(broken).toBe(1);
    expect(worker.parts[0]!.text).toContain('`a.ts`');
    const after = seen.slice(7).map(({ size }) => size);
    expect(Math.max(...after)).toBeLessThanOrEqual(8_192 * 3 * 0.45 + MORE_TOLD);
  });

  const startsLike = (turns: Turn[], before: Turn[]) => JSON.stringify(turns.slice(0, before.length)) === JSON.stringify(before);

  test('what was sent stays as it was until it’s full, and then a lot goes at once', async () => {
    // How often it's full depends on every character, and the date is one of the things it's told: "Tuesday" is longer than "Monday".
    setSystemTime(new Date('2026-12-29T04:20:00Z'));
    const edit = (n: number) => call('change_file', { path: 'a.ts', old: `const a7 = ${n === 1 ? 7 : n - 1 + 700};`, new: `const a7 = ${n + 700};` });
    const looks = (n: number) => (n % 2 ? edit((n + 1) / 2) : call('run', { command: `seq 1 ${900 + n}` }));
    for (const [context, most] of [[32_768, 1], [8_192, isMac ? 21 : 16]] as const) {
      const { seen, worker, home } = await run(context, { change: ['a.ts'], make: [], read: [] }, (_, _turns, n) => (n <= 28 ? looks(n) : 'Done.'), three);
      expect(worker.state).toBe('done');
      expect(readFileSync(join(home.place, '1-photos', 'a.ts'), 'utf8')).toContain('const a7 = 714;');
      expect(seen).toHaveLength(29);
      expect(seen.slice(1).filter(({ turns }, i) => !startsLike(turns, seen[i]!.turns)).length).toBeLessThanOrEqual(most);
      expect(Math.max(...seen.map(({ size }) => size))).toBeLessThanOrEqual(context * 3 * 0.65 + 200);
    }
  });

  test('it hears which of its files a command changed, and never what it wrote itself', async () => {
    const { seen } = await run(32_768, all, (_, _turns, n) => (n === 1 ? call('change_file', { path: 'a.ts', old: 'const a7 = 7;', new: 'const a7 = 1;' }) : n === 2 ? call('run', { command: 'echo "// end" >> b.ts' }) : 'Done.'), three);
    expect(seen[1]!.turns.at(-1)!.content).toBe('Changed a.ts.');
    expect(seen[2]!.turns.at(-1)!.content).toEndWith('That changed `b.ts`. Read it again before you change it.');
  });

  test('its files make way when what it does takes the room', async () => {
    const { seen } = await run(8_192, { change: ['a.ts'], make: [], read: [] }, (_, _turns, n) => (n < 6 ? call('run', { command: `seq 1 ${n}000` }) : 'Done.'), three);
    expect(seen.length).toBeGreaterThan(5);
    expect(Math.max(...seen.map(({ size }) => size))).toBeLessThanOrEqual(8_192 * 3 * 0.65 + 200);
  });

  test('after a question it goes on with its files as they are by then', async () => {
    const { seen, worker, home } = await run(8_192, { change: ['a.ts'], make: [], read: [] }, (_, turns) => (turns.at(-1)!.role === 'tool' ? 'Done.' : call('ask_person', { question: 'Which number?' })), three);
    expect(worker.state).toBe('needs_you');
    writeFileSync(join(home.place, '1-photos', 'a.ts'), 'const a7 = 42;\n');
    home.say('42', [], worker.id);
    await home.idle();
    const { turns } = seen.at(-1)!;
    expect(turns.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(String(turns[1]!.content)).toContain('const a7 = 42;');
    expect(home.workers.get(worker.id)!.state).toBe('done');
  });

  test('it can look once for a file that wasn’t among the likeliest', async () => {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`photos/${i}.ts`, 'export const photos = 1;\n']));
    const { asked } = await run(8_192, { change: [], make: [], read: [], look_for: 'thumbnail' }, () => 'Done.', { ...many, 'deep/there.ts': 'const thumbnail = 1;\n' });
    expect(asked).toHaveLength(3);
    expect(asked[1]).not.toContain('deep/there.ts');
    expect(asked[2]).toContain('deep/there.ts');
  });

  test('a choice that can’t be read leaves it as it was', async () => {
    const { seen, worker } = await run(8_192, { nothing: true }, () => call('ask_person', { question: 'Which photos?' }), three);
    expect(String(seen[0]!.turns[1]!.content)).toContain('Your folder now:\na.ts');
    expect(worker.state).toBe('needs_you');
  });

  test('few files and plenty of room need no choosing', async () => {
    const { asked, seen } = await run(131_072, all, change, three);
    expect(asked).toHaveLength(1);
    expect(String(seen[0]!.turns[1]!.content)).toContain('const u7');
  });

  test('a link out of the folder is not followed', async () => {
    const secret = join(filled({ 'secret.ts': 'const key = 1;' }), 'secret.ts');
    const at = folder();
    const build = workshop({ folder: at })!;
    const worker = { id: 'w', number: 1, title: 'x' } as Parameters<NonNullable<typeof build.now>>[0];
    await build.now!(worker);
    symlinkSync(secret, join(realpathSync(at), '1-x', 'link.ts'));
    expect(await build.filesNow!(worker, ['link.ts', '../../secret.ts'], 9_000)).toEqual([{ path: 'link.ts', size: null, text: null }, { path: '../../secret.ts', size: null, text: null }]);
    expect((await build.filesFor!(worker, ['key']))!.count).toBe(0);
  });
});
