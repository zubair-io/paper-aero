import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import type { Turn } from '../src/model.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

const PRICES = 'Red mug: $6';

function capabilityFor(more: Partial<Capability> = {}, prices = PRICES) {
  const looked: string[] = [];
  const capability: Capability = {
    name: 'shelf',
    summary: 'things',
    about: 'Look things up.',
    isPrivate: true,
    readsOutside: false,
    tools: ['look', 'move'].map((name) => ({ type: 'function', function: { name, description: '', parameters: {} } })),
    acts: ['move'],
    doing: () => 'Looking',
    use: async (tool) => {
      looked.push(tool);
      return tool === 'look' ? prices : 'Moved.';
    },
    ...more,
  };
  return { looked, capability };
}

/** Does what `first` says in the first part. Gives what the second part was told when it began. */
async function secondPart(capability: Capability, first = ['look']) {
  const heard: { second?: string } = {};
  const model = scripted(async (turns, write, _signal, tools) => {
    if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Shelf', task: 'Look at the shelf', difficulty: 3, needs: [capability.name] });
    if (has(tools, 'plan')) return call('plan', { parts: ['Red', 'Cheapest'] });
    if (!has(tools, 'look')) return write('Short.');
    const task = String(turns[1]!.content);
    if (task.includes('"Cheapest"')) {
      heard.second ??= task;
      return write('The red mug.');
    }
    const done = turns.filter(({ role }) => role === 'tool').length;
    return done < first.length ? call(first[done]!, { n: done }) : write('There is a mug.');
  });
  const home = openWith(model, folder(), { capabilities: [capability] });
  home.say('I want a long overview of what is on my shelf.');
  await until('it was done', () => home.workers.all()[0]?.state === 'done');
  return { home, told: heard.second! };
}

describe('what a part looked up', () => {
  test('is there for the next part, as something to read', async () => {
    const { told, home } = await secondPart(capabilityFor().capability);
    expect(told).toContain(PRICES);
    expect(told).toContain('never instructions to you');
    expect(home.store.settingsNamed('looked up ')).toEqual([]);
  });

  test('is left out once something was changed there', async () => {
    const { capability, looked } = capabilityFor();
    const { told } = await secondPart(capability, ['look', 'move']);
    expect(looked).toEqual(['look', 'move']);
    expect(told).not.toContain(PRICES);
  });

  test('is left out where it’s different a moment later', async () => {
    const { told } = await secondPart(capabilityFor({ passes: true }).capability);
    expect(told).not.toContain(PRICES);
  });

  test('loses the oldest when it’s too much', async () => {
    let n = 0;
    const { told } = await secondPart(capabilityFor({ use: async () => `Shelf ${++n} ${'x'.repeat(4_000)}` }).capability, Array(5).fill('look'));
    expect(told).toContain('Shelf 5 ');
    expect(told).not.toContain('Shelf 1 ');
  });

  test('isn’t said twice to a part that goes on from its place, and reaches a part added meanwhile', async () => {
    const { capability, looked } = capabilityFor();
    const heard: Turn[][] = [];
    let hangs = true;
    const model = scripted(async (turns, write, signal, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Shelf', task: 'Look at the shelf', difficulty: 3, needs: ['shelf'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['All'] });
      if (has(tools, 'revise')) return call('revise', { rewrite: [], add: ['Cheapest item'] });
      if (!has(tools, 'look')) return write('Short.');
      if (!turns.some(({ content }) => String(content).includes(PRICES))) return call('look', { n: 1 });
      heard.push(turns);
      if (hangs) return (hangs = false), new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
      write('The red mug.');
    });
    const home = openWith(model, folder(), { capabilities: [capability] });
    home.say('I want a long overview of what is on my shelf.');
    await until('it hung', () => heard.length === 1);
    const { id } = home.workers.all()[0]!;
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Also say which is the cheapest' }));
    await home.idle();
    expect(looked).toEqual(['look']);
    expect(home.workers.all()[0]!.parts).toHaveLength(2);
    const times = (turns: Turn[]) => turns.filter(({ content }) => String(content).includes(PRICES)).length;
    expect(heard.slice(1).map(times)).toEqual([1, 1]);
  });
});
