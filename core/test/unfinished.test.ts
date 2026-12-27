import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelError, TooLong, type Turn } from '../src/model.ts';
import { projectAt } from '../src/project.ts';
import { pathsIn } from '../src/step-files.ts';
import { workshop } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const canShut = workshop({ folder: folder() }) !== null;
const git = (at: string, ...args: string[]) => Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);

function project() {
  const at = realpathSync(folder());
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'config', 'user.name', 'Ada');
  git(at, 'config', 'user.email', 'ada@example.com');
  writeFileSync(join(at, 'add.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  return at;
}

test('only what looks like a file of the project counts as one', () => {
  expect(pathsIn('Made `src/menu.ts` and `./b.css:12`, called `Math.max` and `console.log()`, read `../up.ts` and `/etc/a.json`, ran `bun a.ts`.\n```ts\n`in.ts`\n```\nThen `src/menu.ts` again.')).toEqual(['src/menu.ts', 'b.css']);
});

describe.skipIf(!canShut)('work that stops early', () => {
  /** Fixes adding in its first step. `second` is what its next one does, by how often it was asked. */
  const start = async (second: (n: number, turns: Turn[]) => ReturnType<typeof call> | string, more: { change?: boolean; cannotLook?: boolean; record?: string; short?: () => string } = {}) => {
    const at = project();
    const shop = workshop({ folder: folder(), project: projectAt(at)! })!;
    const look = shop.filesNow!;
    if (more.cannotLook) shop.filesNow = (worker, paths, room) => (room ? look(worker, paths, room) : Promise.reject(new ModelError('This computer’s Paper Aero is too old for that.', false)));
    const asked: Turn[][] = [];
    const model = scripted(async (turns, write, _, tools) => {
      const last = turns.at(-1)!;
      const all = JSON.stringify(turns);
      if (has(tools, 'hand_off')) return last.role !== 'tool' && /Fix/.test(String(last.content)) ? call('hand_off', { ask_first: '', title: 'Fix adding', task: 'add is wrong', difficulty: 2, needs: [shop.name] }) : write('Subject: Adding\n\nOkay.');
      if (has(tools, 'plan')) return call('plan', { parts: ['Fix it', 'Test it'] });
      if (has(tools, 'revise')) return call('revise', { rewrite: [] });
      if (all.includes('Now write the record')) return write(more.record ?? 'Fixed.');
      if (!has(tools, 'run')) return write((more.short ?? (() => 'It adds now.'))());
      if (/Do step 1 now/.test(all)) {
        if (last.role === 'tool') return write('Done.');
        return more.change === false ? call('run', { command: 'true' }) : call('change_file', { path: 'add.ts', old: 'a - b', new: 'a + b' });
      }
      asked.push(structuredClone(turns));
      const does = second(asked.length, turns);
      return typeof does === 'string' ? write(does) : does;
    });
    const home = openWith(model, folder(), { capabilities: [shop] });
    home.say('Fix adding.');
    await home.idle();
    const last = () => home.store.before(Number.MAX_SAFE_INTEGER, 1, 'main')[0]!.text;
    return { at, home, asked, last, worker: () => home.workers.all()[0]!, added: () => readFileSync(join(at, 'add.ts'), 'utf8').includes('a + b') };
  };
  const stuck = () => {
    throw new ModelError('The model can’t do this.', false);
  };

  test('what is made so far is offered, says it isn’t finished, and goes in with a press', async () => {
    const { home, worker, last, added } = await start(stuck);
    expect(worker()).toMatchObject({ state: 'needs_you', approval: { yes: 'Save changes', unfinished: true } });
    expect(worker().approval!.question).toStartWith('This isn’t finished. Save this change to 1 file in ');
    expect(worker().approval!.mind[0]).toBe('1 of 2 steps are done. Not done: Test it.');
    expect(last()).toStartWith('I had to stop. The model can’t do this. 1 of 2 steps are done.');
    home.say('Okay');
    await home.idle();
    expect(added()).toBe(false);
    expect(worker().approval).not.toBeNull();
    expect(home.workers.decide(worker().id, worker().approval!.id, true)).toBe(true);
    await home.idle();
    expect(added()).toBe(true);
    expect(worker().state).toBe('done');
  });

  test('a no leaves it stopped, and it can carry on from there', async () => {
    let works = false;
    const { home, worker, added } = await start((n, turns) => (works ? (turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' })) : stuck()));
    home.workers.decide(worker().id, worker().approval!.id, false);
    await home.idle();
    expect(worker()).toMatchObject({ state: 'stopped', approval: null });
    works = true;
    expect(home.workers.again(worker().id)).toBe(true);
    await home.idle();
    expect(worker()).toMatchObject({ state: 'needs_you', summary: 'It adds now.' });
    expect(worker().approval!.unfinished).toBeUndefined();
    expect(added()).toBe(false);
  });

  test('a typed no stops it too, and starts nothing', async () => {
    const { home, worker, asked } = await start(stuck);
    const before = asked.length;
    home.chat.say({ id: crypto.randomUUID(), place: worker().id, text: 'Not now', files: [], tz: 'UTC' });
    await home.idle();
    expect(worker()).toMatchObject({ state: 'stopped', approval: null });
    expect(asked).toHaveLength(before);
  });

  test('told to carry on, it does', async () => {
    let works = false;
    const { home, worker } = await start((_, turns) => (works ? (turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' })) : stuck()));
    works = true;
    home.chat.say({ id: crypto.randomUUID(), place: worker().id, text: 'Carry on', files: [], tz: 'UTC' });
    await home.idle();
    expect(worker().parts.every(({ state }) => state === 'done')).toBe(true);
    expect(worker().approval!.unfinished).toBeUndefined();
  });

  test('nothing is offered when nothing changed, or when the model was only away', async () => {
    const same = await start(stuck, { change: false });
    expect(same.worker()).toMatchObject({ state: 'failed', approval: null, error: 'The model can’t do this.' });
    const away = await start(() => {
      throw new ModelError('The model can’t be reached.', true);
    });
    expect(away.worker()).toMatchObject({ state: 'failed', approval: null });
  });

  test('a step that ran out of room starts over from its files, once', async () => {
    const tooLong = 'x'.repeat(9_000);
    const { worker, asked } = await start((_, turns) => {
      if (JSON.stringify(turns).includes(tooLong)) throw new TooLong();
      if (JSON.stringify(turns).includes('there was no more room')) return turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' });
      return call('write_file', { path: 'big.ts', text: tooLong });
    });
    expect(worker()).toMatchObject({ state: 'needs_you', summary: 'It adds now.' });
    expect(asked.at(-1)!.length).toBe(5);
    const never = await start(() => {
      throw new TooLong();
    });
    expect(never.worker().approval!.unfinished).toBe(true);
    expect(never.asked.length).toBeLessThan(10);
  });

  test('no room for the short version loses nothing', async () => {
    const { worker } = await start((_, turns) => (turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' })), { short: () => { throw new TooLong(); } });
    expect(worker()).toMatchObject({ state: 'needs_you', summary: 'Fixed.' });
    expect(worker().approval!.unfinished).toBeUndefined();
  });

  test('a record that names a file that isn’t there is put right', async () => {
    const { worker } = await start((_, turns) => (turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' })), { record: 'Fixed `add.ts` and tested it in `test/add.test.ts`.' });
    expect(worker().parts[0]!.text).toContain('there is no `test/add.test.ts` in the folder now');
    expect(worker().parts[0]!.text).not.toContain('no `add.ts`');
    const old = await start((_, turns) => (turns.at(-1)!.role === 'tool' ? 'Done.' : call('run', { command: 'true' })), { cannotLook: true, record: 'Tested it in `test/add.test.ts`.' });
    expect(old.worker()).toMatchObject({ state: 'needs_you', summary: 'It adds now.' });
  });
});
