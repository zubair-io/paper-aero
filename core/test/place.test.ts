import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Capability } from '../src/capability.ts';
import type { Turn } from '../src/model.ts';
import { call, cleanUp, folder, gate, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

type Home = ReturnType<typeof openWith>;

const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
const toolTurns = (turns: Turn[]) => turns.filter(({ role }) => role === 'tool').map(({ content }) => String(content));

/** What is on the disk at this moment is what a killed process leaves behind. */
function killed(home: Home): string {
  const left = folder();
  home.store.db.query('VACUUM INTO ?').run(join(left, 'paper-aero.sqlite'));
  return left;
}

/** Looks three things up, and hangs the first time it was to go on. */
function shelf(rounds = 3) {
  const looked: string[] = [];
  const heard: Turn[][] = [];
  const capability: Capability = {
    name: 'shelf',
    summary: 'things',
    about: 'Look things up.',
    isPrivate: true,
    readsOutside: false,
    tools: [{ type: 'function', function: { name: 'look', description: '', parameters: {} } }],
    doing: () => 'Looking',
    use: async (_tool, input) => {
      looked.push(String(input['n']));
      return `Found ${input['n']}`;
    },
  };
  let hangs = 1;
  const model = scripted(async (turns, write, signal, tools) => {
    if (has(tools, 'hand_off')) {
      if (turns.at(-1)!.role === 'tool') return write('On it.');
      if (String(turns.findLast(({ role }) => role === 'user')!.content).includes('dinner')) return write('Pasta.');
      return call('hand_off', { title: 'Shelf', task: 'Look at the shelf', difficulty: 3, needs: ['shelf'] });
    }
    if (has(tools, 'plan')) return call('plan', { parts: ['All'] });
    if (has(tools, 'revise')) return call('revise', { rewrite: [1] });
    if (!has(tools, 'look')) return write('Short.');
    heard.push(turns);
    const done = toolTurns(turns).length;
    if (done < rounds) return call('look', { n: done + 1 });
    if (hangs-- > 0) return hang(signal);
    write('All three are there.');
  });
  return { looked, heard, capability, model, hangAgain: () => (hangs = 1) };
}

const lookingAt = async (rounds = 3) => {
  const it = shelf(rounds);
  const home = openWith(it.model, folder(), { slots: 1, capabilities: [it.capability] });
  home.say('Look at my shelf and write me a long overview.');
  await until('it hung', () => it.heard.length === rounds + 1);
  return { ...it, home };
};

describe('a worker’s place inside a part', () => {
  test('stays when a question in the conversation takes the model', async () => {
    const { home, looked } = await lookingAt();
    home.say('What should I make for dinner?');
    await home.idle();
    expect(looked).toEqual(['1', '2', '3']);
    expect(home.workers.all()[0]!.state).toBe('done');
  });

  test('stays when it’s told something, and it hears that once', async () => {
    const { home, looked, heard } = await lookingAt();
    const { id } = home.workers.all()[0]!;
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Also look at blue' }));
    await home.idle();
    expect(looked).toEqual(['1', '2', '3']);
    const last = heard.at(-1)!;
    expect(toolTurns(last)).toEqual(['Found 1', 'Found 2', 'Found 3']);
    expect(String(last.at(-1)!.content)).toContain('Also look at blue');
    expect(last.filter(({ content }) => String(content).includes('They said this while'))).toHaveLength(1);
    expect(home.workers.all()[0]!.state).toBe('done');
  });

  test('is there after a crash in its tenth round', async () => {
    const { home, looked, model, capability } = await lookingAt(10);
    const next = openWith(model, killed(home), { slots: 1, capabilities: [capability] });
    await next.idle();
    expect(looked).toHaveLength(10);
    expect(next.workers.all()[0]!.state).toBe('done');
    expect(next.store.settingsNamed('places ')).toEqual([]);
  });

  test('keeps what came back when a round is cut off half-way, and says what didn’t', async () => {
    const reached = gate();
    const heard: string[][] = [];
    let isFirst = true;
    const it = shelf();
    const capability: Capability = {
      ...it.capability,
      use: async (tool, input, context) => {
        if (input['n'] === 2 && isFirst) {
          isFirst = false;
          reached.open();
          return hang(context.signal);
        }
        return it.capability.use(tool, input, context);
      },
    };
    const model = scripted(async (turns, write, signal, tools) => {
      if (!has(tools, 'look')) return it.model.reply(turns, tools, signal, write);
      const results = toolTurns(turns);
      heard.push(results);
      if (!results.length) return { toolCalls: [1, 2, 3].flatMap((n) => call('look', { n }).toolCalls!) };
      write('Found some.');
    });
    const home = openWith(model, folder(), { capabilities: [capability] });
    home.say('Look at my shelf and write me a long overview.');
    await reached.opened;
    const next = openWith(model, killed(home), { capabilities: [capability] });
    await next.idle();
    expect(heard.at(-1)).toEqual(['Found 1', expect.stringContaining('cut off before it answered'), expect.stringContaining('Not done')]);
  });

  test('is there for one that makes things, which hears that its command was cut off', async () => {
    const it = shelf();
    const reached = gate();
    const ran: string[] = [];
    let heard: string[] = [];
    const capability: Capability = {
      ...it.capability,
      handsOn: true,
      looks: [],
      use: async (_tool, input, { signal }) => {
        ran.push(String(input['n']));
        if (ran.length !== 2) return `Ran ${input['n']}`;
        reached.open();
        return hang(signal);
      },
    };
    const model = scripted(async (turns, write, signal, tools) => {
      if (!has(tools, 'look')) return it.model.reply(turns, tools, signal, write);
      heard = toolTurns(turns);
      return heard.length < 2 ? call('look', { n: heard.length + 1 }) : write('Made it.');
    });
    const home = openWith(model, folder(), { capabilities: [capability] });
    home.say('Make my shelf.');
    await reached.opened;
    const next = openWith(model, killed(home), { capabilities: [capability] });
    await next.idle();
    expect(ran).toEqual(['1', '2']);
    expect(heard).toEqual(['Ran 1', expect.stringContaining('may have happened')]);
    expect(next.workers.all()[0]!.state).toBe('done');
  });

  test('goes along when a part before it is taken out', async () => {
    const it = shelf();
    let isTold = false;
    const heard: Turn[][] = [];
    const model = scripted(async (turns, write, signal, tools) => {
      if (has(tools, 'plan')) return call('plan', { parts: ['Red', 'Blue'] });
      if (has(tools, 'revise')) return (isTold = true), call('revise', { rewrite: [], remove: [1] });
      if (!has(tools, 'look')) return it.model.reply(turns, tools, signal, write);
      if (!turns.some(({ content }) => String(content).includes('Write part 2, "Blue"')) && !isTold) return write('Red is there.');
      heard.push(turns);
      if (!toolTurns(turns).length) return call('look', { n: 1 });
      if (!isTold) return hang(signal);
      write('Blue is there.');
    });
    const home = openWith(model, folder(), { capabilities: [it.capability] });
    home.say('Look at my shelf and write me a long overview.');
    await until('it hung', () => heard.length === 2);
    const { id } = home.workers.all()[0]!;
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Leave red out' }));
    await home.idle();
    expect(it.looked).toEqual(['1']);
    expect(home.workers.all()[0]!.parts.map(({ title }) => title)).toEqual(['Blue']);
  });

  test('is given up after five crashes in a row, but not after being closed five times', async () => {
    const { home, model, capability, hangAgain } = await lookingAt();
    let now = home;
    const again = async (at: string) => {
      hangAgain();
      now = openWith(model, at, { slots: 1, capabilities: [capability] });
      if (now.workers.all()[0]!.state === 'working' || now.workers.all()[0]!.state === 'queued') await until('it works', () => now.workers.all()[0]!.state === 'working');
    };
    for (let i = 0; i < 6; i++) {
      now.close();
      await again(now.at);
    }
    expect(now.workers.all()[0]!.state).toBe('working');
    for (let i = 0; i < 5; i++) await again(killed(now));
    expect(now.workers.all()[0]!.state).toBe('failed');
    expect(now.workers.all()[0]!.error).toContain('6 times in a row');
  });
});

/** A calendar whose first event takes until `go`. */
function calendar() {
  const events: unknown[] = [];
  const [reached, go] = [gate(), gate()];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { id, method, params } = (await request.json()) as { id: number; method: string; params: { arguments: unknown } };
      const answer = (result: object) => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'tools/list') return answer({ tools: [{ name: 'add_event', description: 'Adds.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } }] });
      if (method !== 'tools/call') return answer({});
      events.push(params.arguments);
      if (events.length === 1) {
        reached.open();
        await go.opened;
      }
      return answer({ content: [{ type: 'text', text: 'Added.' }] });
    },
  });
  const heard: string[] = [];
  const model = scripted(async (turns, write, _signal, tools) => {
    if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Tea', task: 'Add tea', difficulty: 1, needs: ['plugin:calendar'] });
    if (has(tools, 'plan')) return call('plan', { parts: ['All'] });
    if (has(tools, 'revise')) return call('revise', { rewrite: [1] });
    if (!has(tools, 'calendar__add_event')) return write('Short.');
    const came = toolTurns(turns);
    heard.push(...came.slice(-1));
    // It doesn't believe it the first time it hears that it may have happened.
    if (came.length > 1 || came.some((each) => each.includes('Added.'))) return write('It’s there.');
    return call('calendar__add_event', { title: 'Tea' });
  });
  const open = async (rule: 'free' | 'ask') => {
    const home = openWith(model);
    await home.plugins.add({ name: 'Calendar', about: 'plans', url: `http://localhost:${server.port}/`, key: null });
    home.store.db.query('UPDATE plugin_tools SET rule = ?').run(rule);
    home.say('Put tea in my calendar');
    if (rule === 'ask') {
      await until('it asks', () => home.workers.all()[0]?.approval);
      const { id, approval } = home.workers.all()[0]!;
      home.workers.decide(id, approval!.id, true);
    }
    await reached.opened;
    return home;
  };
  return { events, heard, model, open, go: go.open, end: () => server.stop(true) };
}

const outcomes = (home: Home) => home.store.db.query('SELECT outcome FROM plugin_calls').values().flat();

describe('something a plug-in does', () => {
  for (const rule of ['free', 'ask'] as const) {
    test(`isn’t done again without a word after a crash in the middle of it (${rule})`, async () => {
      const it = calendar();
      const home = await it.open(rule);
      const next = openWith(it.model, killed(home));
      expect(outcomes(next)).toEqual(['unknown']);
      await next.idle();
      expect(it.heard[0]).toContain('may have happened');
      expect(it.events).toHaveLength(1);
      expect(next.workers.all()[0]!.basis).toContain('may or may not have happened');
      it.go();
      await home.idle();
      it.end();
    });

    test(`comes to its end when the worker is told something meanwhile (${rule})`, async () => {
      const it = calendar();
      const home = await it.open(rule);
      const { id } = home.workers.all()[0]!;
      home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Mention the cake too' }));
      it.go();
      await home.idle();
      expect(it.events).toHaveLength(1);
      expect(outcomes(home)).toEqual(['done']);
      expect(it.heard.at(-1)).toContain('Added.');
      expect(home.workers.all()[0]!).toMatchObject({ state: 'done', approval: null });
      it.end();
    });
  }

  test('ends when the work is stopped, also after it was told something', async () => {
    const it = calendar();
    const home = await it.open('free');
    const { id } = home.workers.all()[0]!;
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Mention the cake too' }));
    home.workers.stop(id);
    await home.idle();
    expect(outcomes(home)).toEqual(['unknown']);
    expect(home.workers.all()[0]!.state).toBe('stopped');
    it.go();
    home.workers.again(id);
    await home.idle();
    expect(it.heard[0]).toContain('may have happened');
    expect(it.events).toHaveLength(1);
    it.end();
  });

  test('that nobody saw the end of is asked about again only with that said', async () => {
    const it = calendar();
    const home = await it.open('ask');
    const left = killed(home);
    let asked = 0;
    const model = scripted(async (turns, write, _signal, tools) => {
      if (!has(tools, 'calendar__add_event')) return write('Short.');
      if (asked++ < 2) return call('calendar__add_event', { title: 'Tea' });
      write('Left it.');
    });
    const next = openWith(model, left);
    await until('it asks', () => next.workers.all()[0]?.approval?.mind.length);
    expect(next.workers.all()[0]!.approval!.mind.join()).toContain('may have happened');
    expect(it.events).toHaveLength(1);
    it.go();
    await home.idle();
    it.end();
  });
});
