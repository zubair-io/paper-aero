import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import { asCard, asInFront, withCard } from '../src/card.ts';
import { call, cleanUp, everything, folder, given, has, openWith, scripted, until, type Script } from './help.ts';

afterEach(cleanUp);

const drawTool = { type: 'function' as const, function: { name: 'draw_chart', description: 'Draws a chart.', parameters: {} } };

/** Charts the person keeps in their app. */
function charts(more: Partial<Capability> = {}) {
  const drawn: Record<string, unknown>[] = [];
  const capability: Capability = {
    name: 'charts',
    summary: 'draw a chart',
    about: 'You can draw charts.',
    tools: [drawTool],
    acts: ['draw_chart'],
    makesOne: true,
    isPrivate: true,
    readsOutside: false,
    doing: () => 'Drawing',
    use: async (_tool, input, { shows }) => {
      drawn.push(input);
      shows?.({ kind: 'chart', id: 'c1', title: String(input['title']), words: 'Rain by month, twelve bars.' });
      return 'Drawn.';
    },
    ...more,
  };
  return { capability, drawn };
}

const draws: Script = async (turns, say, _signal, tools) => {
  if (has(tools, 'hand_off')) {
    if (turns.at(-1)!.role === 'tool') return say('Subject: Rain\n\nI’m on it.');
    return call('hand_off', { ask_first: '', title: 'Rain chart', task: 'Draw the rain by month', difficulty: 3, needs: ['charts'] });
  }
  if (turns.at(-1)!.role === 'tool') return say('Your rain has a chart now.');
  return call('draw_chart', { title: 'Rain' });
};

const card = { kind: 'chart', id: 'c1', title: 'Rain', words: 'Rain by month, twelve bars.' };

describe('a live card', () => {
  test('goes with the message that brings the result, and is there after a restart', async () => {
    const at = folder();
    const { capability } = charts();
    const home = openWith(scripted(draws), at, { capabilities: [capability] });
    const { id } = home.say('Make me a chart of the rain, with a bar for each month');
    await until('it is done', () => home.workers.all()[0]?.state === 'done');
    await home.chat.idle();
    const result = home.store.latest(10).at(-1)!;
    expect(result.text).toBe('Your rain has a chart now.');
    expect(result.cards).toEqual([card]);
    expect(home.store.message(id)!.cards).toEqual([]);
    expect(home.store.answerTo(id)!.text).toBe('I’m on it.');
    home.close();
    const again = openWith(null, at);
    expect(again.store.latest(10).at(-1)!.cards).toEqual([card]);
    expect(again.store.changedSince(0).find((message) => message.id === result.id)!.cards).toEqual([card]);
  });

  test('is one step of work, however much they wrote, and nobody is asked for a yes', async () => {
    const { capability, drawn } = charts();
    const asked: string[] = [];
    const heard: string[] = [];
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        asked.push(...tools.map((tool) => tool.function.name));
        if (has(tools, 'hand_off') && turns.at(-1)!.role === 'tool') heard.push(String(turns.at(-1)!.content));
        return draws(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [capability] },
    );
    home.say(`Add a chart of the rain. ${'It should have every month and look calm. '.repeat(40)}`);
    await until('it is done', () => home.workers.all()[0]?.state === 'done');
    expect(drawn).toHaveLength(1);
    expect(asked).not.toContain('plan');
    expect(asked).not.toContain('check');
    expect(heard.join()).not.toContain('asked before');
    expect(home.store.latest(10).some(({ text }) => text.includes('before you say yes'))).toBe(false);
  });

  test('is made even when the worker first only says that it will', async () => {
    const { capability, drawn } = charts();
    let talked = false;
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (!has(tools, 'hand_off') && !talked) return (talked = true), say('I will draw a chart for you.');
        return draws(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [capability] },
    );
    home.say('I need a chart of the rain');
    await until('it is done', () => home.workers.all()[0]?.state === 'done');
    expect(drawn).toHaveLength(1);
    expect(home.store.latest(10).at(-1)!.text).toBe('Your rain has a chart now.');
  });

  test('comes again when the same worker is told to change it', async () => {
    const { capability, drawn } = charts();
    const home = openWith(scripted(draws), undefined, { capabilities: [capability] });
    home.say('Make me a chart of the rain');
    await until('it is done', () => home.workers.all()[0]?.state === 'done');
    await home.chat.idle();
    const [worker] = home.workers.all();
    home.workers.tell(worker!.id, home.store.post({ place: worker!.id, author: 'main', text: 'Make it blue' }));
    await until('it is done again', () => drawn.length === 2 && home.workers.get(worker!.id)!.state === 'done');
    expect(home.store.latest(10).filter(({ cards }) => cards.length)).toHaveLength(2);
  });

  test('waits for the words that go with it when the worker first asks something', async () => {
    const { capability } = charts();
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        const all = given(turns);
        if (!has(tools, 'hand_off') && turns.at(-1)!.role === 'tool' && !all.includes('Bars')) return call('ask_person', { question: 'Bars or a line?', replies: ['Bars', 'A line'] });
        return draws(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [capability] },
    );
    home.say('Make me a chart of the rain');
    await until('it asks', () => home.workers.all()[0]?.state === 'needs_you');
    const [worker] = home.workers.all();
    expect(home.store.latest(10).at(-1)).toMatchObject({ tells: 'asks', cards: [] });
    home.workers.tell(worker!.id, home.store.post({ place: worker!.id, author: 'main', text: 'Bars' }));
    await until('it is done', () => home.workers.get(worker!.id)!.state === 'done');
    expect(home.store.latest(10).at(-1)).toMatchObject({ tells: null, cards: [card] });
  });

  test('isn’t made in work that may only look', async () => {
    const { capability, drawn } = charts();
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (has(tools, 'hand_off') && turns.at(-1)!.role !== 'tool') return call('hand_off', { ask_first: '', title: 'Rain', task: 'Rain', difficulty: 2, needs: ['charts'], may: 'only_look' });
        if (!has(tools, 'hand_off') && !has(tools, 'draw_chart')) return say('It wasn’t drawn.');
        return draws(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [capability] },
    );
    home.say('Only look, but make a chart');
    await until('it ends', () => home.workers.all()[0]?.state === 'done');
    expect(drawn).toEqual([]);
    expect(home.store.latest(10).flatMap(({ cards }) => cards)).toEqual([]);
  });
});

describe('what they have open', () => {
  test('is known to the conversation and to the worker', async () => {
    const { capability } = charts();
    const told: string[] = [];
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (turns.at(-1)!.role !== 'tool') told.push(given(turns));
        return draws(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [capability] },
    );
    const { id } = home.chat.say({ id: crypto.randomUUID(), text: 'Make it blue', files: [], tz: 'UTC', inFront: { kind: 'chart', id: 'c1', title: 'Rain' } });
    await until('it is done', () => home.workers.all()[0]?.state === 'done');
    expect(told[0]).toContain('They have the chart "Rain", id c1, open in front of them.');
    expect(told.at(-1)).toContain('What they had open when they said this: the chart "Rain", id c1.');
    expect(home.store.message(id)!.inFront).toEqual({ kind: 'chart', id: 'c1', title: 'Rain' });
  });

  test('stays out of work that goes outside', async () => {
    const { capability } = charts();
    const search = { type: 'function' as const, function: { name: 'web_search', description: 'Searches.', parameters: {} } };
    const web: Capability = { name: 'web', summary: 'search the web', about: 'You can search.', tools: [search], readsOutside: true, doing: () => 'Searching', use: async () => 'Nothing.' };
    const taskFor = async (needs: string) => {
      const home = openWith(
        everything(async (_turns, say, _signal, tools) => {
          if (has(tools, 'keep_notes') || has(tools, 'before_start')) return;
          if (has(tools, 'plan')) return call('plan', { parts: ['All of it'] });
          if (has(tools, 'follow_up')) return call('follow_up', { does: 'work', title: 'Compare rain', difficulty: 1, needs: [needs] });
          return say('I will look into it.');
        }),
        undefined,
        { capabilities: [capability, web] },
      );
      home.chat.say({ id: crypto.randomUUID(), text: 'Compare it with a normal year', files: [], tz: 'UTC', inFront: { kind: 'chart', id: 'c1', title: 'Knee pain' } });
      await until('work starts', () => home.workers.all().length > 0);
      return home.workers.all()[0]!.task;
    };
    expect(await taskFor('charts')).toContain('Knee pain');
    expect(await taskFor('web')).not.toContain('Knee pain');
  });

  test('comes in with a message, and nonsense is left out', async () => {
    const home = openWith(scripted(async (_turns, say) => say('Subject: Hi\n\nHello.')));
    const send = async (inFront: unknown) => {
      const request = new Request('http://x/messages', { method: 'POST', body: JSON.stringify({ id: crypto.randomUUID(), text: 'Hi', files: [], tz: 'UTC', inFront }) });
      return (await (await home.handle(request, '/messages', { id: 'd', mayConnect: true })).json()) as { inFront: unknown };
    };
    expect((await send({ kind: 'chart', id: 'c1', title: ' Rain\nfall ' })).inFront).toEqual({ kind: 'chart', id: 'c1', title: 'Rain fall' });
    expect((await send({ kind: 'chart', id: '../x' })).inFront).toBeNull();
    expect((await send('chart')).inFront).toBeNull();
  });
});

test('a card says which thing it is, and the last one of the same thing counts', () => {
  expect(asCard(card)).toEqual(card);
  expect(asCard({ kind: 'chart', id: '', title: 'x', words: 'y' })).toBeNull();
  expect(asInFront(null)).toBeNull();
  const newer = { ...card, words: 'New.' };
  expect(withCard([card, { ...card, id: 'c2' }], newer)).toEqual([{ ...card, id: 'c2' }, newer]);
});
