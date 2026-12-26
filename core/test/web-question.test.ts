import { afterEach, describe, expect, test } from 'bun:test';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';
import type { Capability, Use } from '../src/capability.ts';

afterEach(cleanUp);

const LINK = 'https://news.example/phones';

/** A web that opens one page with each search. */
function webWith(atOnce: (boolean | undefined)[]): Capability {
  return {
    name: 'web',
    summary: 'search the web',
    about: 'You can search.',
    tools: [{ type: 'function', function: { name: 'web_search', description: '', parameters: {} } }],
    readsOutside: true,
    doing: () => 'Searching the web',
    use: async (_tool: string, _input: Record<string, unknown>, context: Use) => {
      atOnce.push(context.atOnce);
      return (await context.opened?.(LINK, 'The Example 9 costs $799.', async () => '')) ?? '';
    },
  };
}

async function ask(question: string, difficulty: number, forgetsToSearch = false) {
  const asked: string[] = [];
  const atOnce: (boolean | undefined)[] = [];
  const home = openWith(
    scripted(async (turns, write, _, tools) => {
      const last = turns.at(-1)!;
      if (has(tools, 'hand_off')) return last.role === 'tool' ? write('A worker is looking.') : call('hand_off', { title: 'Phones', task: question, difficulty, needs: ['web'] });
      asked.push(['ready', 'plan', 'keep_facts', 'check', 'compare'].find((name) => has(tools, name)) ?? 'writes');
      if (has(tools, 'ready')) return call('ready', { missing: '' });
      if (has(tools, 'plan')) return call('plan', { parts: ['Phones'] });
      if (has(tools, 'keep_facts')) return call('keep_facts', { facts: [] });
      if (last.role === 'tool') return write(`The Example 9, for $799 ([news.example](${LINK})). It beat [another](https://made-up.example/).`);
      if (forgetsToSearch && !String(last.content).includes('You haven’t searched')) return write('The Example 5, I think.');
      return has(tools, 'web_search') ? call('web_search', { words: 'example phones' }) : write('Done.');
    }),
    folder(),
    { capabilities: [webWith(atOnce)] },
  );
  home.say(question);
  await home.idle();
  return { asked, atOnce, worker: home.workers.all()[0]! };
}

describe('one short question for the web', () => {
  test('is searched and answered, without reading up, a plan or a check', async () => {
    const { asked, atOnce, worker } = await ask('What are the latest Example phones and what do they cost?', 3);
    expect(worker.state).toBe('done');
    expect(asked).toEqual(['writes', 'writes']);
    expect(atOnce).toEqual([true]);
    expect(worker.summary).toBe(`The Example 9, for $799 ([news.example](${LINK})). It beat another.`);
    expect(worker.basis).toContain('Backed by [news.example]');
  });

  test('isn’t answered from memory', async () => {
    const { asked, worker } = await ask('What are the latest Example phones?', 2, true);
    expect(asked).toEqual(['writes', 'writes', 'writes']);
    expect(worker.summary).not.toContain('Example 5');
  });

  test('once Chat has said that it’s being looked up, it isn’t asked for more', async () => {
    let rounds = 0;
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) {
          rounds++;
          write('Subject: Phones\n\nA worker is looking that up.');
          return call('hand_off', { title: 'Phones', task: 'Find them', difficulty: 2, needs: ['web'] });
        }
        return turns.at(-1)!.role === 'tool' ? write('The Example 9.') : call('web_search', { words: 'example phones' });
      }),
      folder(),
      { capabilities: [webWith([])] },
    );
    const { id } = home.say('What are the latest Example phones?');
    await home.idle();
    expect(rounds).toBe(1);
    expect(home.store.answerTo(id)!.text).toBe('A worker is looking that up.');
    expect(home.workers.all()).toHaveLength(1);
  });

  test('research still gets all of it', async () => {
    for (const [question, difficulty] of [['Research the latest Example phones', 3], ['What are the latest Example phones?', 4]] as const) {
      const { asked, atOnce } = await ask(question, difficulty);
      expect(asked).toContain('ready');
      expect(atOnce).not.toContain(true);
    }
  });
});
