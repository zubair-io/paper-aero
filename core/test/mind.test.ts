import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import type { InMind } from '../src/mind.ts';
import type { Turn } from '../src/model.ts';
import { call, cleanUp, everything, folder, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const system = (turns: Turn[]) => String(turns[0]!.content);
const last = (turns: Turn[]) => String(turns.findLast(({ role }) => role === 'user')!.content);
const device = { id: 'phone', mayConnect: true };
type Opened = ReturnType<typeof openWith>;
const ask = (home: Opened, method: string, path: string, body?: object) =>
  home.handle(new Request(`http://home${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), path.split('?')[0]!, device);

describe('a question that holds work back', () => {
  const seen: Turn[][] = [];
  const model = scripted(async (turns, write, _, tools) => {
    if (has(tools, 'plan')) return call('plan', { parts: ['Look'] });
    if (!has(tools, 'hand_off')) return write('Found it.');
    if (turns.at(-1)!.role === 'tool') return write('On it.');
    seen.push(turns);
    if (last(turns).startsWith('Investigate')) return call('hand_off', { ask_first: 'Is it for the Mac or the iPhone?', title: 'Birch speed', task: 'Why is Birch slow', difficulty: 3 });
    if (last(turns).includes('The Mac')) return call('hand_off', { ask_first: '', title: 'Birch speed', task: 'Why is Birch slow on the Mac', difficulty: 3 });
    write('Make the lemon pasta.');
  });
  const asked = async (at = folder()) => {
    seen.length = 0;
    const home = openWith(model, at);
    home.say('Investigate why Birch is slow');
    await home.idle();
    return home;
  };

  test('is kept while they talk about something else, also after a restart, and Chat still knows', async () => {
    const at = folder();
    const before = await asked(at);
    expect(before.chat.unanswered.all()).toMatchObject([{ title: 'Birch speed', asks: 'Is it for the Mac or the iPhone?' }]);
    before.say('What can I cook in twenty minutes?');
    await before.idle();
    before.close();
    const home = openWith(model, at);
    expect(home.chat.unanswered.all()).toHaveLength(1);
    expect(await (await ask(home, 'GET', '/open')).json()).toMatchObject({ unanswered: [{ title: 'Birch speed' }] });
    home.say('What else goes with it?');
    await home.idle();
    expect(system(seen.at(-1)!)).toContain(`and they haven't answered. Nothing has started on it. If their newest message answers one, hand that work off now:\n- "Birch speed": "Is it for the Mac or the iPhone?"`);
  });

  test('is shown with all of its words, as soon as it shows', async () => {
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (!has(tools, 'hand_off')) return;
        if (turns.at(-1)!.role === 'tool') return write('A worker is on it.');
        return call('hand_off', { ask_first: 'Is it for the Mac or the iPhone?', title: 'Birch speed', task: 'Why is Birch slow', difficulty: 3 });
      }),
    );
    const shown: string[] = [];
    home.listen((update) => update.type === 'unanswered' && shown.push(...update.questions.map(({ asks }) => asks)));
    home.say('Investigate why Birch is slow');
    await home.idle();
    expect(shown).toEqual(['Is it for the Mac or the iPhone?']);
  });

  test('is settled by the answer that comes next', async () => {
    const home = await asked();
    home.say('The Mac');
    await home.idle();
    expect(home.chat.unanswered.all()).toEqual([]);
    expect(home.workers.all()).toMatchObject([{ title: 'Birch speed', state: 'done' }]);
  });

  test('can be answered later, and then the work is about what they first asked', async () => {
    const home = await asked();
    const [question] = home.chat.unanswered.all();
    home.say('What can I cook in twenty minutes?');
    await home.idle();
    const id = crypto.randomUUID();
    const answer = { id, text: 'The Mac', tz: 'UTC', answers: question!.id };
    expect((await ask(home, 'POST', '/messages', answer)).status).toBe(201);
    await home.idle();
    expect(last(seen.at(-1)!)).toBe('[This answers what you asked them earlier: "Is it for the Mac or the iPhone?"]\n\nThe Mac');
    expect(home.chat.unanswered.all()).toEqual([]);
    expect(home.workers.all()[0]!.task).toContain('Investigate why Birch is slow');
    expect(home.workers.all()[0]!.task).not.toContain('cook');
    expect((await ask(home, 'POST', '/messages', answer)).status).toBe(201);
    expect((await ask(home, 'POST', '/messages', { ...answer, id: crypto.randomUUID() })).status).toBe(409);
    expect(home.workers.all()).toHaveLength(1);
  });

  test('can be left, and only one that waits can be answered', async () => {
    const home = await asked();
    const [question] = home.chat.unanswered.all();
    expect((await ask(home, 'POST', '/messages', { id: crypto.randomUUID(), text: 'The Mac', tz: 'UTC', answers: crypto.randomUUID() })).status).toBe(409);
    expect((await ask(home, 'POST', `/unanswered/${question!.id}/drop`)).status).toBe(204);
    expect((await ask(home, 'POST', `/unanswered/${question!.id}/drop`)).status).toBe(409);
    expect(home.chat.unanswered.all()).toEqual([]);
  });

  test('a yes to it never presses a worker’s own yes', async () => {
    const done: unknown[] = [];
    const lamp: Capability = {
      name: 'lamp',
      summary: 'switch the lamp',
      about: 'You can switch the lamp.',
      readsOutside: false,
      tools: [{ type: 'function', function: { name: 'switch_lamp', description: 'Switch it', parameters: { type: 'object', properties: {} } } }],
      doing: () => 'Switching the lamp',
      needsYes: async (_, input) => ({ question: 'Switch the lamp on?', detail: '', mind: [], yes: 'Switch it', no: 'Leave it', input }),
      use: async (_, input) => (done.push(input), 'The lamp is on.'),
    };
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'plan')) return call('plan', { parts: ['Lamp'] });
        if (has(tools, 'switch_lamp')) return turns.at(-1)!.role === 'tool' ? write('It is on.') : call('switch_lamp', {});
        if (!has(tools, 'hand_off') || turns.at(-1)!.role === 'tool' || !last(turns).startsWith('Investigate')) return write('All right.');
        return call('hand_off', { ask_first: 'Is it your own app?', title: 'Birch speed', task: 'Why is Birch slow', difficulty: 3 });
      }),
      undefined,
      { capabilities: [lamp] },
    );
    const question = home.say('Investigate why Birch is slow');
    await home.idle();
    home.workers.start({ title: 'Lamp', task: 'Lamp on', question, difficulty: 1, can: ['lamp'], tz: 'UTC' });
    await until('the lamp asks', () => home.workers.all()[0]!.approval);
    home.chat.say({ id: crypto.randomUUID(), text: 'Yes', files: [], tz: 'UTC', answers: home.chat.unanswered.all()[0]!.id });
    await home.idle();
    expect(done).toEqual([]);
    expect(home.workers.all()[0]!.state).toBe('needs_you');
    expect(home.chat.unanswered.all()).toEqual([]);
  });
});

describe('what an answer was built from', () => {
  const systems: string[] = [];
  const open = async () => {
    const home = openWith(
      everything(async (turns, write, _, tools) => {
        if (has(tools, 'keep_notes')) {
          const quote = ['I like green tea', 'The kitchen gets white tiles'].find((words) => last(turns).split('newest message')[1]?.includes(words));
          return call('keep_notes', { notes: quote ? [{ do: 'add', about: quote.includes('tea') ? 'Tea' : 'Kitchen', says: `${quote}.`, quote }] : [] });
        }
        if (has(tools, 'follow_up')) return;
        systems.push(system(turns));
        write('Subject: Home\n\nGood to know.');
      }),
    );
    for (const words of ['I like green tea.', 'The kitchen gets white tiles.', 'And what else?']) {
      home.say(words);
      await home.idle();
    }
    return home;
  };
  const mind = async (home: Opened): Promise<InMind> => (await ask(home, 'GET', '/mind')).json() as Promise<InMind>;

  test('nothing yet is nothing', async () => {
    expect(await mind(openWith(null))).toMatchObject({ about: null, notes: [], files: [], messages: null, aside: [] });
  });

  test('is what the program put before the model, and how much of the room that took', async () => {
    const home = await open();
    const now = await mind(home);
    expect(now).toMatchObject({ about: 'Home', files: [], messages: { count: 4 }, aside: [] });
    expect(now.notes.map(({ about }) => about)).toEqual(['Kitchen', 'Tea']);
    expect(now.used).toBeGreaterThan(systems.at(-1)!.length);
    expect(now.used).toBeLessThan(now.room);
  });

  test('a note they let go stays out until they mention it or bring it back', async () => {
    const home = await open();
    const { id } = (await mind(home)).notes[1]!;
    expect((await ask(home, 'PUT', `/notes/${id}/aside`, { aside: true })).status).toBe(200);
    expect((await mind(home)).aside).toMatchObject([{ about: 'Tea', aside: true }]);
    home.say('And what else?');
    await home.idle();
    expect(systems.at(-1)).not.toContain('- Tea: I like');
    expect(systems.at(-1)).toContain('- Kitchen: The');
    home.say('Which tea goes with cake?');
    await home.idle();
    expect(systems.at(-1)).toContain('- Tea: I like');
    expect((await mind(home)).aside).toEqual([]);
    await ask(home, 'PUT', `/notes/${id}/aside`, { aside: true });
    expect(home.notes.current().find((note) => note.id === id)!.aside).toBe(true);
    await ask(home, 'PUT', `/notes/${id}/aside`, { aside: false });
    expect(home.notes.current().find((note) => note.id === id)!.aside).toBe(false);
  });

  for (const [kind, isPrivate] of [['an ordinary worker', false], ['a worker that only gets their own words', true]] as const) {
    test(`a note they let go doesn't reach ${kind} either`, async () => {
      const prompts: string[] = [];
      const capability = (name: string, readsOutside: boolean, isPrivate: boolean): Capability => ({
        name, summary: name, about: `You can use ${name}.`, readsOutside, isPrivate, doing: () => '', use: async () => '',
        tools: [{ type: 'function', function: { name: `use_${name}`, description: '', parameters: { type: 'object', properties: {} } } }],
      });
      const home = openWith(
        everything(async (turns, write, _, tools) => {
          if (has(tools, 'keep_notes')) {
            const quote = ['I like green tea', 'The kitchen gets white tiles'].find((words) => last(turns).split('newest message')[1]?.includes(words));
            return call('keep_notes', { notes: quote ? [{ do: 'add', about: quote.includes('tea') ? 'Tea' : 'Kitchen', says: `${quote}.`, quote }] : [] });
          }
          if (/^The task, "Shelves"/m.test(system(turns))) prompts.push(system(turns));
          if (has(tools, 'plan')) return call('plan', { parts: ['Look'] });
          write('All right.');
        }),
        undefined,
        { capabilities: [capability('web', true, false), capability('mail', false, true)] },
      );
      home.say('I like green tea.');
      await home.idle();
      const question = home.say('The kitchen gets white tiles.');
      await home.idle();
      if (isPrivate) home.workers.start({ title: 'Letters', task: 'Read my mail', question, difficulty: 1, can: ['mail'], tz: 'UTC' });
      await home.idle();
      await ask(home, 'PUT', `/notes/${home.notes.current().find(({ about }) => about === 'Tea')!.id}/aside`, { aside: true });
      home.workers.start({ title: 'Shelves', task: 'Find shelves', question, difficulty: 1, can: ['web'], tz: 'UTC' });
      await home.idle();
      expect(prompts.length).toBeGreaterThan(0);
      expect(prompts.every((prompt) => prompt.includes('white tiles') && !prompt.includes('green tea'))).toBe(true);
      expect(home.workers.carriesOut(['web'])).toBe(isPrivate);
    });
  }

  test('a note they forget is gone from it', async () => {
    const home = await open();
    const { id } = (await mind(home)).notes[0]!;
    await ask(home, 'DELETE', `/notes/${id}`);
    expect(JSON.stringify(await mind(home))).not.toContain('white tiles');
  });
});
