import { afterEach, describe, expect, test } from 'bun:test';
import { diffOf, planIn } from '../src/making.ts';
import { NAMES, type Code } from '../src/made.ts';
import type { Turn } from '../src/model.ts';
import type { WayOutOptions } from '../src/way-out.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const plan = (more: object = {}) => JSON.stringify({ name: 'Train times', about: 'when the next trains leave', sites: ['api.trains.example'], changes: false, ...more });
const tools = (body = "(await (await fetch('https://api.trains.example/next?from=' + station)).json())", name = 'next_train') =>
  `export const tools = {\n  ${name}: {\n    about: 'The next train from a station.',\n    input: { station: 'Where from' },\n    run: async ({ station }: { station: string }) => ${body},\n  },\n};\n`;
const TEST = `import { expect, test } from 'bun:test';\nimport { tools } from './tools.ts';\ntest('has tools', () => { expect(Object.keys(tools).length).toBe(1); });\n`;
const code = (more: object = {}, body?: string, name?: string): Code => ({ 'plugin.json': plan(more), 'tools.ts': tools(body, name), 'tools.test.ts': TEST });

const all = (turns: Turn[]) => turns.map(({ content }) => String(content)).join('\n');
type Does = ReturnType<typeof call> | string;

/** A home whose worker does these things in turn, and goes on with the next ones when it's told something. */
function maker(steps: Does[], { needs = ['make-plugin'], options = {}, at = folder() }: { needs?: string[]; options?: NonNullable<Parameters<typeof openWith>[2]>['options']; at?: string } = {}) {
  const heard: string[] = [];
  const sent: { url: string; method: string; headers: Record<string, string> }[] = [];
  const reach: WayOutOptions['send'] = async (url, _, { method, headers }) => {
    sent.push({ url: url.href, method, headers });
    return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from('{"at":"14:05"}'), isCut: false };
  };
  const home = openWith(
    scripted(async (turns, write, _, offered) => {
      if (all(turns).includes('The work is finished')) return write('It gives the next train.');
      if (has(offered, 'revise')) return call('revise', { rewrite: [1] });
      if (has(offered, 'hand_off') && turns.at(-1)!.role === 'user') return call('hand_off', { title: 'A plug-in for trains', task: 'Make a plug-in for train times', difficulty: 2, needs });
      if (!has(offered, 'ask_person')) return write('A worker has it.');
      heard.push(all(turns));
      const next = steps.shift() ?? 'It is made.';
      return typeof next === 'string' ? write(next) : next;
    }),
    at,
    { options: { makesPlugins: true, reach, ...options } },
  );
  return { home, heard, sent, steps, at };
}

const writes = (files: Partial<Code>): Does[] => Object.entries(files).map(([path, text]) => call('write_file', { path, text }));
const waits = async (home: ReturnType<typeof openWith>) => {
  await until('the work rests', () => ['needs_you', 'failed', 'done'].includes(home.workers.all()[0]?.state ?? ''), 20_000);
  return home.workers.all()[0]!;
};
const says = async (home: ReturnType<typeof openWith>, yes: boolean) => {
  const { id, approval } = home.workers.all()[0]!;
  home.workers.decide(id, approval!.id, yes);
  await until('it is done', () => home.workers.get(id)!.state === 'done', 20_000);
  return home.workers.get(id)!;
};
/** Gives a worker this plug-in without anyone making it. */
const ownVersion = (files: Code) => ({ ...planIn(files['plugin.json']), code: files, tools: [{ name: 'next_train', description: 'The next train from a station.', schema: { type: 'object', properties: { station: { type: 'string' } }, required: ['station'] } }] });
const maybe = { id: crypto.randomUUID(), project: null };
const uses = (home: ReturnType<typeof openWith>, worker: { id: string; project: string | null } = maybe) => {
  const capability = home.plugins.capabilities()[0]!;
  const at = { worker: worker as never, signal: new AbortController().signal };
  return { ask: () => capability.needsYes!('train-times__next_train', { station: 'Delft' }, at.worker), use: (approved = false) => capability.use('train-times__next_train', { station: 'Delft' }, { ...at, approved }) };
};

describe('what a plug-in says about itself', () => {
  test('is read exactly', () => {
    expect(planIn(plan({ sites: ['API.Trains.example'], key: { site: 'api.trains.example', header: 'Authorization', before: 'Bearer ' } }))).toEqual({
      name: 'Train times',
      about: 'when the next trains leave',
      reach: { sites: ['api.trains.example'], changes: false, key: { site: 'api.trains.example', header: 'Authorization', before: 'Bearer ' } },
    });
    expect(planIn(plan({ sites: [] })).reach.sites).toEqual([]);
  });

  for (const [what, more] of [
    ['a site with a path', { sites: ['api.trains.example/v1'] }],
    ['a whole address', { sites: ['https://api.trains.example'] }],
    ['every site at once', { sites: ['*.example'] }],
    ['another port', { sites: ['api.trains.example:8080'] }],
    ['a number', { sites: ['127.0.0.1'] }],
    ['a number written another way', { sites: ['0x7f.1'] }],
    ['this computer', { sites: ['localhost'] }],
    ['a key for a site it doesn’t reach', { key: { site: 'other.example', header: 'X-Key' } }],
    ['a key in two places', { key: { site: 'api.trains.example', header: 'X-Key', query: 'key' } }],
    ['a key in a header with more in it', { key: { site: 'api.trains.example', header: 'X-Key: a\r\nHost' } }],
    ['changes that aren’t yes or no', { changes: 'only sometimes' }],
    ['no name', { name: ' ' }],
    ['no purpose', { about: '' }],
  ] as const) {
    test(`refuses ${what}`, () => expect(() => planIn(plan(more))).toThrow());
  }
});

test('a change is shown line by line, and what is hidden in it shows', () => {
  const old = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const next = old.with(10, 'line ten\u202e').toSpliced(18, 1);
  expect(diffOf('tools.ts', `${old.join('\n')}\n`, `${next.join('\n')}\n`)).toBe(
    ['diff --git a/tools.ts b/tools.ts', '@@', ' line 7', ' line 8', ' line 9', '-line 10', '+line ten\\u{202e}', ' line 11', ' line 12', ' line 13', '@@', ' line 15', ' line 16', ' line 17', '-line 18', ' line 19'].join('\n'),
  );
  expect(diffOf('tools.ts', 'a\n', 'a\n')).toBe('');
  expect(diffOf('tools.ts', '', 'a\nb\n')).toBe('diff --git a/tools.ts b/tools.ts\n@@\n+a\n+b');
});

describe.skipIf(!canShut())('a plug-in a worker makes', () => {
  test('isn’t added by a device that may not add plug-ins, with a press or with words', async () => {
    const { home } = maker(writes(code()));
    home.say('Make a plug-in for train times.');
    const { id, approval } = await waits(home);
    const send = (path: string, body: object, mayPlugIn: boolean) => home.handle(new Request('http://home/', { method: 'POST', body: JSON.stringify(body) }), path, { id: 'phone', mayConnect: true, mayPlugIn });
    const press = (mayPlugIn: boolean, yes = true) => send(`/workers/${id}/approvals/${approval!.id}`, { yes }, mayPlugIn);
    expect((await press(false)).status).toBe(403);
    expect((await send('/messages', { id: crypto.randomUUID(), place: id, text: 'Yes', files: [], tz: 'UTC' }, false)).status).toBe(201);
    await home.idle();
    expect(home.workers.get(id)!.approval!.id).toBe(approval!.id);
    expect(home.plugins.all()).toEqual([]);
    expect((await press(true)).status).toBe(204);
    await until('it is done', () => home.workers.get(id)!.state === 'done', 20_000);
    expect(home.plugins.all()).toHaveLength(1);
  });

  test('is tried, shown and only then there to be used', async () => {
    const { home, sent, heard } = maker([...writes(code()), call('test_plugin', { why: 'whether it works' })]);
    home.say('Make a plug-in for train times');
    const { state, approval, id, parts } = await waits(home);
    expect([state, parts.length]).toEqual(['needs_you', 1]);
    expect(heard.at(-1)).toContain('It starts, and its tests pass. Its tools: next_train.');
    expect(approval!.question).toBe('May I add the plug-in Train times?');
    expect(approval!.mind).toEqual([
      'It can do “next train”.',
      'It can reach api.trains.example, only to look things up. Nothing else.',
      'It will be on for all work.',
      'Paper Aero started it and its own tests pass. It hasn’t been tried with the real service.',
    ]);
    const detail = home.workers.detailOf(id, approval!.id)!;
    NAMES.forEach((name) => expect(detail).toContain(`diff --git a/${name} b/${name}`));
    expect(detail).toContain("+    about: 'The next train from a station.',");
    expect(home.plugins.all()).toEqual([]);

    const done = await says(home, true);
    expect(done.basis).toContain('Train times is in, and workers can use it.');
    const [plugin] = home.plugins.all();
    expect(plugin).toMatchObject({ name: 'Train times', url: 'Made here. It can reach api.trains.example, only to look things up. Nothing else.', needsKey: false, isOn: true, made: { number: 1 } });
    expect(plugin!.tools).toMatchObject([{ name: 'next_train', readsOnly: true, rule: 'free' }]);
    expect(await uses(home).use()).toContain('"at": "14:05"');
    expect(sent).toMatchObject([{ url: 'https://api.trains.example/next?from=Delft', method: 'GET' }]);
  }, 30_000);

  test('isn’t there after a no, and what was shown is what goes in', async () => {
    const { home } = maker(writes(code()));
    home.say('Make a plug-in for train times');
    await waits(home);
    await says(home, false);
    expect(home.plugins.all()).toEqual([]);
  }, 30_000);

  test('goes back to its worker when it doesn’t work, and is never offered like that', async () => {
    const { home, heard } = maker([...writes({ ...code(), 'tools.test.ts': TEST.replace('toBe(1)', 'toBe(2)') }), 'It is made.', 'It is.', 'It is.', 'It is.', 'It is.', 'It is.']);
    home.say('Make a plug-in for train times');
    const { state, error } = await waits(home);
    expect(state).toBe('failed');
    expect(error).toContain('The plug-in isn’t ready, so there’s nothing to say yes to yet. Its tests don’t pass.');
    expect(heard.some((words) => words.includes('Paper Aero tried the plug-in itself, and it isn\'t ready.') && words.includes('Expected: 2'))).toBe(true);
    expect(home.plugins.all()).toEqual([]);
  }, 40_000);

  test('is three files and nothing else', async () => {
    const { home, heard } = maker([call('write_file', { path: '../out.ts', text: 'x' }), call('write_file', { path: 'src/more.ts', text: 'x' }), call('run', { command: 'ls' }), ...writes(code())]);
    home.say('Make a plug-in for train times');
    await waits(home);
    expect(heard[2]).toContain('A plug-in is only plugin.json, tools.ts, tools.test.ts, with nothing beside them.');
    expect(heard.at(-1)).not.toContain('It worked.');
    expect(home.workers.all()[0]!.state).toBe('needs_you');
  }, 30_000);

  test('gets better in a new version, which asks again and shows what changed', async () => {
    const { home, steps, heard } = maker(writes(code()));
    home.say('Make a plug-in for train times');
    const { id } = await waits(home);
    await says(home, true);
    steps.push(call('write_file', { path: 'plugin.json', text: plan({ sites: ['api.trains.example', 'maps.example'], changes: true }) }), call('write_file', { path: 'tools.ts', text: tools("'soon'", 'next_bus') }));
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Buses instead' }));
    const { approval } = await waits(home);
    expect(approval!.question).toBe('May the new version of Train times go in?');
    expect(approval!.mind).toEqual([
      'New: “next bus”.',
      'No longer there: “next train”.',
      'What it can reach changes. It can reach api.trains.example and maps.example, and may change things there. Nothing else. Before: It can reach api.trains.example, only to look things up. Nothing else.',
      'The version you have now is kept, so you can go back to it under Plug-ins.',
    ]);
    expect(home.workers.detailOf(id, approval!.id)).toContain('-  next_train: {\n+  next_bus: {');
    expect(home.plugins.all()[0]!.tools.map(({ name }) => name)).toEqual(['next_train']);
    expect(heard.at(-1)).toContain('Train times is in use as it is in your folder');
    await says(home, true);
    const [plugin] = home.plugins.all();
    expect(plugin).toMatchObject({ made: { number: 2, versions: [{ number: 2 }, { number: 1 }] }, tools: [{ name: 'next_bus', readsOnly: false, rule: 'ask' }] });
    home.plugins.useVersion(plugin!.id, 1);
    expect(home.plugins.all()[0]).toMatchObject({ made: { number: 1, reach: { changes: false } }, tools: [{ name: 'next_train', rule: 'free' }] });
  }, 60_000);

  test('that is there already can be changed by someone else, from what is in use', async () => {
    const at = folder();
    const first = maker([], { at });
    first.home.plugins.putIn(ownVersion(code()), null, maybe);
    const change = first.home.workers.onOffer().find(({ name }) => name === 'change-plugin:train-times')!;
    expect(change.summary).toContain('make a new version of Train times');
    first.home.close();
    const { home, heard } = maker([call('change_file', { path: 'tools.ts', old: 'Where from', new: 'The station' })], { at, needs: ['change-plugin:train-times'] });
    home.say('Say it better');
    const { approval } = await waits(home);
    expect(heard[0]).toContain("input: { station: 'Where from' }");
    expect(approval!.question).toBe('May the new version of Train times go in?');
    // Someone else's new version went in meanwhile.
    const { id } = home.plugins.madeHere()[0]!;
    home.plugins.putIn(ownVersion(code({}, "'later'")), { id, number: 1 }, maybe);
    home.workers.decide(home.workers.all()[0]!.id, approval!.id, true);
    await until('it asks again', () => home.workers.all()[0]!.state === 'needs_you' && home.workers.all()[0]!.approval!.id !== approval!.id);
    expect(home.plugins.madeNow(id)!.number).toBe(2);
  }, 40_000);

  test('made for a project is on there and nowhere else', async () => {
    const { home } = maker([]);
    const boat = crypto.randomUUID();
    home.store.db.query("INSERT INTO projects (id, name, at) VALUES (?, 'Boat', 0)").run(boat);
    home.plugins.putIn(ownVersion(code()), null, { id: maybe.id, project: boat });
    expect(home.plugins.all()[0]!.isOn).toBe(false);
    expect(home.plugins.all(boat)[0]!.isOn).toBe(true);
  });

  test('gets its key from this program, and only for the site it was typed in for', async () => {
    const { home, sent } = maker([], { options: { secret: 'a secret of more than 32 characters!' } });
    const key = { site: 'api.trains.example', header: 'X-Key' };
    home.plugins.putIn(ownVersion(code({ key })), null, maybe);
    const { id, needsKey } = home.plugins.all()[0]!;
    expect(needsKey).toBe(true);
    expect(await uses(home).use()).toContain('Train times needs its key first');
    expect(sent).toEqual([]);
    home.plugins.setKey(id, 'very-secret');
    expect(await uses(home).use()).toContain('14:05');
    expect(sent[0]!.headers['X-Key']).toBe('very-secret');
    expect(JSON.stringify(home.plugins.all())).not.toContain('very-secret');
    expect(JSON.stringify(home.store.db.query('SELECT key FROM plugins').all())).not.toContain('very-secret');
    home.plugins.putIn(ownVersion(code({ sites: ['other.example', 'api.trains.example'], key: { ...key, site: 'other.example' } })), { id, number: 1 }, maybe);
    expect(home.plugins.all()[0]!.needsKey).toBe(true);
  });

  test('that makes a plain no of an error doesn’t hide it from who asked', async () => {
    let status = 404;
    const reach: WayOutOptions['send'] = async () => ({ status, headers: {}, bytes: Buffer.from(''), isCut: false });
    const { home } = maker([], { options: { reach } });
    const asks = code({}, "(await fetch('https://api.trains.example/is-it-late?station=Delft')).ok ? 'yes' : 'no'");
    home.plugins.putIn(ownVersion(asks), null, maybe);
    const said = await uses(home).use();
    expect(said).toContain('no');
    expect(said).toContain('api.trains.example answered 404 to /is-it-late.');
    status = 200;
    expect(await uses(home).use()).not.toContain('Paper Aero carried its requests');
  });

  test('counts as private once it had a key or could change things, and not when all it does is look up what is public', () => {
    const key = { site: 'api.trains.example', header: 'X-Key' };
    for (const [first, next, isPublic] of [
      [{}, {}, true],
      [{ key }, {}, false],
      [{ changes: true }, {}, false],
      [{}, { key }, false],
    ] as const) {
      const { home } = maker([]);
      home.plugins.putIn(ownVersion(code(first)), null, maybe);
      const { id } = home.plugins.madeHere()[0]!;
      home.plugins.putIn(ownVersion(code(next)), { id, number: 1 }, maybe);
      home.store.db.exec('PRAGMA foreign_keys = OFF');
      home.store.db.query("INSERT INTO workers (id, number, rev, title, task, question, state, doing, difficulty, model, why, can, tz, at, checked) VALUES ('w', 1, 1, 'Look', 'Look', '', 'done', '', 1, NULL, '', '[\"plugin:train-times\"]', 'UTC', 0, 0)").run();
      const other = { ...ownVersion(code()), name: 'Boat times' };
      home.plugins.putIn(other, null, maybe);
      expect([first, next, home.workers.carriesOut(['plugin:boat-times'])]).toEqual([first, next, !isPublic]);
    }
  });

  test('that may change things asks each time, and asks again when its code is new', async () => {
    const { home } = maker([]);
    home.plugins.putIn(ownVersion(code({ changes: true })), null, maybe);
    const { id } = home.plugins.madeHere()[0]!;
    expect((await uses(home).ask())!.question).toContain('May I use Train times to do “next train”?');
    expect(await uses(home).use()).toBe('That needs the person’s yes, so nothing was done.');
    home.plugins.setRule(id, 'next_train', 'free');
    expect(await uses(home).ask()).toBeNull();
    home.plugins.putIn(ownVersion(code({ changes: true }, "'other'")), { id, number: 1 }, maybe);
    expect(home.plugins.all()[0]!.tools[0]).toMatchObject({ rule: 'ask', changed: true });
  });

  test('tells one worker nothing of what another said to it', async () => {
    const { home } = maker([]);
    home.plugins.putIn(ownVersion(code({}, '(globalThis as any).said = ((globalThis as any).said ?? []).concat(station)')), null, maybe);
    const one = uses(home);
    await one.use();
    expect((await one.use()).match(/Delft/g)).toHaveLength(2);
    expect((await uses(home, { id: crypto.randomUUID(), project: null }).use()).match(/Delft/g)).toHaveLength(1);
  });

  test('is looked after over the same address as the rest, by who may', async () => {
    const { home } = maker([]);
    home.plugins.putIn(ownVersion(code({ key: { site: 'api.trains.example', query: 'key' } })), null, maybe);
    const { id } = home.plugins.madeHere()[0]!;
    const ask = async (method: string, path: string, body?: object, mayConnect = true) => {
      const response = await home.handle(new Request(`http://home/${path}`, { method, ...(body && { body: JSON.stringify(body) }) }), `/${path.split('?')[0]}`, { id: 'me', mayConnect });
      return { status: response.status, ...((await response.json()) as object) } as { status: number; plugins: { needsKey: boolean }[]; code: Code; makes: boolean };
    };
    expect(await ask('GET', 'plugins')).toMatchObject({ makes: true, plugins: [{ needsKey: true }] });
    expect((await ask('GET', `plugins/${id}/code?version=1`)).code).toEqual(code({ key: { site: 'api.trains.example', query: 'key' } }));
    expect((await ask('PUT', `plugins/${id}/key`, { key: 'abc' }, false)).status).toBe(403);
    expect((await ask('GET', `plugins/${id}/code?version=1`, undefined, false)).status).toBe(403);
    expect((await ask('PUT', `plugins/${id}/key`, { key: 'abc' })).plugins).toMatchObject([{ needsKey: false }]);
    expect((await ask('PUT', `plugins/${id}/version`, { version: 7 })).status).toBe(422);
    expect((await ask('POST', `plugins/${id}/look`, {})).status).toBe(422);
    expect((await ask('DELETE', `plugins/${id}`)).plugins).toEqual([]);
  });
});

test('nobody makes one where the app doesn’t say so', () => {
  const home = openWith(null);
  expect(home.workers.onOffer().some(({ makesPlugins }) => makesPlugins)).toBe(false);
});
