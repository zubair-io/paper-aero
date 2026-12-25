import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from '../src/capability.ts';
import type { Device } from '../src/handler.ts';
import type { Tool, Turn } from '../src/model.ts';
import type { Role } from '../src/roles.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, gate, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const owner: Device = { id: 'mac', mayConnect: true };
const guest: Device = { id: 'phone', mayConnect: false };

/** A lamp that is free to switch, as far as it's concerned. */
function lamp() {
  const done: unknown[] = [];
  const tool = (name: string): Tool => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
  const capability: Capability = {
    name: 'lamp',
    label: 'Lamp',
    summary: 'see and switch the lamp',
    about: 'You can see and switch the lamp.',
    readsOutside: false,
    acts: ['switch_lamp'],
    tools: [tool('see_lamp'), tool('switch_lamp')],
    doing: () => 'At the lamp',
    use: async (name, input) => (name === 'see_lamp' ? 'It is off.' : (done.push(input), 'Switched.')),
  };
  return { capability, done };
}

type Works = (turns: Turn[], tools: Tool[], write: (text: string) => void) => ReturnType<typeof call> | void | Promise<ReturnType<typeof call> | void>;

/** Hands one piece of work to a worker. `works` is what the worker does. */
const handing = (works: Works, handOff: object = {}, heard: string[] = []) =>
  scripted(async (turns, write, _, tools) => {
    const last = turns.at(-1)!;
    if (has(tools, 'hand_off')) {
      heard.push(JSON.stringify(tools.find((tool) => tool.function.name === 'hand_off')));
      return last.role === 'tool' ? write('A worker has it.') : call('hand_off', { ask_first: '', title: 'The lamp', task: 'Look after the lamp', difficulty: 1, needs: ['lamp'], ...handOff });
    }
    if (has(tools, 'plan')) return call('plan', { parts: ['The lamp'] });
    if (JSON.stringify(turns).includes('The work is finished')) return write('That is all.');
    return has(tools, 'ask_person') ? works(turns, tools, write) : write('Fine.');
  });

const asking = (home: ReturnType<typeof openWith>) => (method: string, path: string, body?: object, device = owner) =>
  home.handle(new Request(`http://home${path}`, { method, ...(body && { body: JSON.stringify(body) }) }), path, device);

/** Switches the lamp once, then says what came of it. */
const switches = (heard: string[], offered: string[][] = []): Works => (turns, tools, write) => {
  offered.push(tools.map((tool) => tool.function.name));
  const last = turns.at(-1)!;
  if (last.role !== 'tool') return call('switch_lamp', { to: 'on' });
  heard.push(String(last.content));
  write('I tried the lamp.');
};

describe('how much a worker may do', () => {
  test('as set, nothing is different', async () => {
    const { capability, done } = lamp();
    const home = openWith(handing(switches([])), undefined, { capabilities: [capability] });
    home.say('Lamp on.');
    await home.idle();
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', role: 'set', roleSet: 'set' });
    expect(done).toHaveLength(1);
  });

  test('asked first, what goes ahead by itself otherwise waits for a yes and is then done once', async () => {
    const { capability, done } = lamp();
    const heard: string[] = [];
    const home = openWith(handing(switches(heard)), undefined, { capabilities: [capability] });
    expect((await asking(home)('PUT', '/everywhere/role', { role: 'ask' })).status).toBe(200);
    home.say('Lamp on.');
    await home.idle();
    const [worker] = home.workers.all();
    expect(worker).toMatchObject({ state: 'needs_you', role: 'ask', asks: 'May I use Lamp to do “switch lamp”?' });
    expect(home.workers.detailOf(worker!.id, worker!.approval!.id)).toContain('"to": "on"');
    expect(done).toEqual([]);
    home.workers.decide(worker!.id, worker!.approval!.id, true);
    await home.idle();
    expect([done, heard[0]]).toEqual([[{ to: 'on' }], 'They said yes, just now and to exactly this. This came back: Switched.']);
  });

  test('only looking, it isn’t offered what changes something, and a call for it does nothing', async () => {
    const { capability, done } = lamp();
    const [heard, offered, told]: [string[], string[][], string[]] = [[], [], []];
    const home = openWith(handing(switches(heard, offered), {}, told), undefined, { capabilities: [capability] });
    await asking(home)('PUT', '/everywhere/role', { role: 'look' });
    home.say('Lamp on.');
    await home.idle();
    expect(offered[0]).toContain('see_lamp');
    expect(offered.flat()).not.toContain('switch_lamp');
    expect(done).toEqual([]);
    expect(heard[0]).not.toContain('Switched');
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', role: 'look' });
    // The main conversation knows, so it doesn't promise a change.
    expect(told[0]).toContain('only allows looking');
  });

  test('made stricter while it works, the next call counts, and the work goes on', async () => {
    const { capability, done } = lamp();
    const wait = gate();
    const offered: string[][] = [];
    const home = openWith(
      handing(async (turns, tools, write) => {
        offered.push(tools.map((tool) => tool.function.name));
        if (turns.at(-1)!.role === 'tool') return write('I tried the lamp.');
        if (offered.length === 1) await wait.opened;
        return call('switch_lamp', { to: 'on' });
      }),
      undefined,
      { capabilities: [capability] },
    );
    home.say('Lamp on.');
    await until('it works', () => offered.length === 1);
    const { id } = home.workers.all()[0]!;
    expect((await asking(home)('PUT', `/workers/${id}/role`, { role: 'look' })).status).toBe(204);
    wait.open();
    await home.idle();
    expect(done).toEqual([]);
    expect(offered.at(-1)).not.toContain('switch_lamp');
    expect(home.workers.get(id)).toMatchObject({ state: 'done', role: 'look', roleSet: 'set' });
  });

  test('a yes to something is no way around only looking', async () => {
    const { capability, done } = lamp();
    const heard: string[] = [];
    const home = openWith(handing(switches(heard)), undefined, { capabilities: [capability] });
    await asking(home)('PUT', '/everywhere/role', { role: 'ask' });
    home.say('Lamp on.');
    await home.idle();
    const { id, approval } = home.workers.all()[0]!;
    home.workers.hold(id, 'look');
    home.workers.decide(id, approval!.id, true);
    await home.idle();
    expect(done).toEqual([]);
    expect(heard[0]).toContain('only allows looking');
  });

  test('Chat can hold work to less than is set, and nobody but the person gives it more', async () => {
    const at = folder();
    const { capability } = lamp();
    const home = openWith(handing((_, __, write) => write('It is off.'), { may: 'only_look' }), at, { capabilities: [capability] });
    const ask = asking(home);
    home.say('Is the lamp on? Only look.');
    await home.idle();
    const { id } = home.workers.all()[0]!;
    const roles = () => [home.workers.get(id)!.role, home.workers.get(id)!.roleSet];
    expect(roles()).toEqual(['look', 'set']);
    await ask('PUT', `/workers/${id}/role`, { role: null });
    expect(roles()).toEqual(['set', 'set']);
    // A piece of work never gets more than is set for all work like it.
    await ask('PUT', '/everywhere/role', { role: 'ask' });
    await ask('PUT', `/workers/${id}/role`, { role: 'set' });
    expect(roles()).toEqual(['ask', 'ask']);
    await ask('PUT', `/workers/${id}/role`, { role: 'look' });
    for (const role of ['all', 1, undefined]) expect((await ask('PUT', `/workers/${id}/role`, { role })).status).toBe(400);
    expect((await ask('PUT', '/everywhere/role', { role: 'set' }, guest)).status).toBe(403);
    home.projects.refresh();
    home.close();
    expect(openWith(null, at).workers.get(id)).toMatchObject({ role: 'look', roleSet: 'ask' });
  });

  test('what isn’t one of these three can’t come from Chat', async () => {
    const { capability } = lamp();
    const home = openWith(handing((_, __, write) => write('It is off.'), { may: 'everything' }), undefined, { capabilities: [capability] });
    asking(home);
    home.projects.hold(null, 'ask' satisfies Role);
    home.say('Look after the lamp.');
    await home.idle();
    expect(home.workers.all()[0]).toMatchObject({ role: 'ask' });
  });
});

describe.skipIf(!canShut())('work on a project that may only be looked at', () => {
  const boat = () => {
    const within = realpathSync(folder());
    const at = join(within, 'boat');
    const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-C', at, ...args]);
    Bun.spawnSync(['git', 'init', '-q', '-b', 'main', at]);
    writeFileSync(join(at, 'hull.ts'), 'export const length = 12;\n');
    git('add', '-A');
    git('commit', '-qm', 'Start');
    return { within, at };
  };

  test('reads its files, changes nothing, runs nothing, and is done without a question', async () => {
    const { within, at } = boat();
    const offered: string[][] = [];
    const heard: string[] = [];
    const data = folder();
    const SCRIPT = `const text = await tools.read_file({ path: 'hull.ts' });
      const no = (error) => error.message.slice(0, 16);
      return [text.includes('length = 12'), await tools.write_file({ path: 'hull.ts', text: 'x' }).catch(no), await tools.run({ command: 'touch ran' }).catch(no)];`;
    const home = openWith(
      handing((turns, tools, write) => {
        offered.push(tools.map((tool) => tool.function.name));
        const said = turns.filter(({ role }) => role === 'tool');
        heard.push(...said.slice(-1).map(({ content }) => String(content)));
        return [() => call('read_file', { path: 'hull.ts' }), () => call('write_file', { path: 'hull.ts', text: 'x' }), () => call('run', { command: 'touch ran' }), () => call('run_script', { script: SCRIPT }), () => write('The hull is 12 long, in hull.ts line 1.')][said.length]!();
      }, { title: 'The hull', task: 'How long is the hull?', needs: ['project:boat'] }),
      data,
      { options: { projects: { copies: join(data, 'copies'), within: [within] } } },
    );
    const ask = asking(home);
    await ask('POST', '/projects', { folder: at });
    const { id } = home.projects.all()[0]!;
    expect((await ask('PUT', `/projects/${id}/role`, { role: 'look' })).status).toBe(200);
    expect(home.projects.all()[0]).toMatchObject({ role: 'look', own: { role: true } });
    home.say('How long is the hull of the boat?');
    await home.idle();
    expect(offered[0]).toEqual(expect.arrayContaining(['list_files', 'search_files', 'read_file']));
    expect(offered.flat().filter((name) => /write|change|run/.test(name) && name !== 'run_script')).toEqual([]);
    expect(heard[0]).toContain('length = 12');
    expect(heard[3]).toContain('[true,"There is no tool","There is no tool"]');
    expect(heard.slice(1).join()).not.toMatch(/worked|Saved|Wrote/);
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', role: 'look', approval: null });
    expect(home.workers.all()[0]!.parts[0]!.text).toBe('The hull is 12 long, in hull.ts line 1.');
    expect(existsSync(join(at, 'ran'))).toBe(false);
    expect(Bun.file(join(at, 'hull.ts')).text()).resolves.toContain('12');
    expect((await ask('PUT', `/projects/${crypto.randomUUID()}/role`, { role: 'look' })).ok).toBe(false);
  });
});
