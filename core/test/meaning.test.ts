import { afterEach, describe, expect, test } from 'bun:test';
import { meaningFrom, type Meaning } from '../src/meaning.ts';
import { call, cleanUp, folder, given, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

/** What each of these words is about. A text means what its words are about, and a little of everything else. */
const ABOUT: [RegExp, number][] = [
  [/boiler|heating|radiator/i, 0],
  [/cat|vet|miso/i, 1],
  [/car|parked|garage/i, 2],
];

function pretend(name = 'pretend') {
  const read: string[] = [];
  const asked: string[] = [];
  const state = { fails: false };
  const meaning: Meaning = {
    name,
    async of(texts, as) {
      if (state.fails) throw new Error('It is off.');
      (as === 'question' ? asked : read).push(...texts);
      return texts.map((text) => {
        const row = Array.from({ length: 40 }, (_, i): number => (as === 'said' && i === 3 + (text.length % 37) ? 1 : 0.01));
        ABOUT.forEach(([words, i]) => words.test(text) && (row[i] = 5));
        return row;
      });
    },
  };
  return { meaning, read, asked, state };
}

const BOILER = 'The boiler man wants 340 euros.';
const QUESTION = 'What does fixing the heating cost?';

async function withTalk(meaning: Meaning, at = folder()) {
  const told: string[] = [];
  const home = openWith(
    scripted(async (turns, write, _, tools) => {
      if (has(tools, 'hand_off')) told.push(given(turns));
      write('All right.');
    }),
    at,
    { options: { meaning } },
  );
  home.say(BOILER);
  await home.idle();
  for (let i = 0; i < 45; i++) home.say(`Nothing to see in line ${'x'.repeat(i)}`);
  await home.idle();
  return { ...home, told };
}

describe('search by meaning', () => {
  test('something said in other words is found before the model starts', async () => {
    const home = await withTalk(pretend().meaning);
    home.say(QUESTION);
    await home.idle();
    expect(home.told.at(-1)).toContain(`They: "${BOILER}"`);
  });

  test('only what stands out counts, and "ok" is not looked up at all', async () => {
    const { meaning, asked } = pretend();
    const { finder, say, idle } = await withTalk(meaning);
    expect(finder.related('Where is my cat?', await finder.understand('Where is my cat?'), 1e9, 8)).toEqual([]);
    const before = asked.length;
    say('ok');
    await idle();
    expect(asked).toHaveLength(before);
  });

  test('the model’s own search and the search page name what is close apart from what has the words', async () => {
    const home = await withTalk(pretend().meaning);
    home.say('The heating is on.');
    await home.idle();
    const response = await home.handle(new Request('http://localhost/search?words=heating'), '/search', { id: 'd', name: 'Mac' } as never);
    const { hits, near } = (await response.json()) as { hits: { snippet: string }[]; near: { snippet: string }[] };
    expect(hits).toHaveLength(1);
    expect(near.map(({ snippet }) => snippet)).toContain(BOILER);
    const { useTool } = await import('../src/context.ts');
    const found = await useTool(home.store, home.finder, call('search_conversation', { words: 'heating' }).toolCalls![0]!, null);
    expect(found).toMatch(/The .*heating.* is on[^]*In other words, but close in meaning:\n.*340 euros/);
  });

  test('a document is read in pieces, and a place in it is found', async () => {
    const { meaning } = pretend();
    const { files, store, say, idle, finder } = await withTalk(meaning);
    const text = `${'Nothing of note happens here. '.repeat(200)}Miso is due in May. ${'And nothing here. '.repeat(200)}`;
    await files.add(store, 'f0000000-0000-4000-8000-000000000000', 'log.md', 'text/markdown', new TextEncoder().encode(text));
    say('Keep this', ['f0000000-0000-4000-8000-000000000000']);
    await idle();
    const [hit] = finder.related('When is the vet?', await finder.understand('When is the vet?'), 1e9, 8);
    expect(hit).toMatchObject({ file: 'log.md' });
    expect(Math.abs(hit!.from! - text.indexOf('Miso'))).toBeLessThan(700);
    expect(hit!.snippet).toContain('Miso is due in May.');
  });

  test('everything is read once, also after a restart, and again by another model', async () => {
    const first = pretend();
    const home = await withTalk(first.meaning);
    const count = first.read.length;
    expect(new Set(first.read).size).toBeGreaterThan(45);
    home.close();
    const same = pretend();
    const second = openWith(null, home.at, { options: { meaning: same.meaning } });
    await second.idle();
    expect(same.read).toEqual([]);
    second.close();
    const other = pretend('another');
    const third = openWith(null, home.at, { options: { meaning: other.meaning } });
    await third.idle();
    expect(other.read).toHaveLength(count);
  });

  test('while the model is off, words still work, and it catches up later', async () => {
    const { meaning, read, state } = pretend();
    state.fails = true;
    const { finder, store } = await withTalk(meaning);
    expect(finder.search('boiler', 5)).toHaveLength(1);
    expect(await finder.understand(QUESTION)).toBeNull();
    expect(read).toEqual([]);
    state.fails = false;
    await until('it has read everything', () => store.db.query('SELECT 1 FROM meanings').all().length > 45);
    expect((await finder.understand(QUESTION)) !== null).toBe(true);
  });

  test('an answer that was started over is not found by what it said before', async () => {
    let calls = 0;
    const home = openWith(scripted(async (_, write, signal) => {
      if (calls++) return write('No idea.');
      write('The boiler is broken.');
      await new Promise((_, stop) => signal.addEventListener('abort', stop));
    }), folder(), { options: { meaning: pretend().meaning } });
    const question = home.say('Why is it cold?');
    await until('it says something', () => home.store.answerTo(question.id));
    home.chat.stop(question.id);
    await home.idle();
    expect(home.store.db.query('SELECT 1 FROM meanings').all()).toHaveLength(2);
    home.chat.again(question.id, 'UTC');
    await home.idle();
    const said = home.finder.related(QUESTION, await home.finder.understand(QUESTION), 1e9, 8).map(({ snippet }) => snippet);
    expect(said).not.toContain('The boiler is broken.');
    expect(home.store.db.query('SELECT 1 FROM meanings WHERE row NOT IN (SELECT rowid FROM found)').all()).toEqual([]);
  });

  test('a text that the model can’t read holds up nothing else', async () => {
    const { meaning } = pretend();
    const picky: Meaning = { ...meaning, of: async (texts, as, signal) => (texts.some((text) => text.includes('😀')) ? Promise.reject(new Error('400')) : meaning.of(texts, as, signal)) };
    const home = await withTalk(picky);
    home.say('😀😀😀');
    home.say('The vet called.');
    await home.idle();
    const rows = home.store.db.query('SELECT text, length(numbers) AS size FROM meanings JOIN found ON found.rowid = row').all() as { text: string; size: number }[];
    expect(rows.filter(({ size }) => !size).map(({ text }) => text)).toEqual(['😀😀😀']);
    expect(rows.find(({ text }) => text === 'The vet called.')!.size).toBe(40);
  });

  test('a document about it leaves room for what was said, and nothing is close in a short talk', async () => {
    const { meaning } = pretend();
    const short = openWith(null, folder(), { options: { meaning } });
    short.say('Buy milk.');
    await short.idle();
    expect(short.finder.near(await short.finder.understand('submarine'), 8, [])).toEqual([]);
    const { files, store, say, idle, finder } = await withTalk(meaning);
    const manual = Array.from({ length: 40 }, (_, i) => `${'Filler goes here. '.repeat(60)}Radiator ${i}. `).join('');
    await files.add(store, 'f0000000-0000-4000-8000-000000000001', 'manual.md', 'text/markdown', new TextEncoder().encode(manual));
    say('Keep this', ['f0000000-0000-4000-8000-000000000001']);
    for (let i = 0; i < 60; i++) say(`More of nothing ${'y'.repeat(i)}`);
    await idle();
    const hits = finder.near(await finder.understand(QUESTION), 8, []);
    expect(hits.filter(({ file }) => file).length).toBeLessThanOrEqual(2);
    expect(hits.map(({ snippet }) => snippet)).toContain(BOILER);
  });

  test('one that hangs is waited for only once, and the answer comes all the same', async () => {
    const { meaning } = pretend();
    const home = await withTalk({ ...meaning, of: (texts, as, signal) => (as === 'question' ? new Promise(() => {}) : meaning.of(texts, as, signal)) });
    const start = Date.now();
    home.say(QUESTION);
    await home.idle();
    expect(home.told.at(-1)).toBeDefined();
    expect(await home.finder.understand(QUESTION)).toBeNull();
    expect(Date.now() - start).toBeLessThan(2_500);
  });

  test('a question goes before reading what came with it', async () => {
    const order: string[] = [];
    const { meaning } = pretend();
    const home = openWith(scripted(async (_, write) => write('Yes.')), folder(), { options: { meaning: { ...meaning, of: (texts, as, signal) => (order.push(as), meaning.of(texts, as, signal)) } } });
    home.say(QUESTION);
    await home.idle();
    expect(order[0]).toBe('question');
  });

  test('without a model nothing changes', async () => {
    const home = openWith(null);
    home.say(BOILER);
    expect(await home.finder.understand(QUESTION)).toBeNull();
    expect(home.finder.near(null, 8, [])).toEqual([]);
    expect(home.finder.related('boiler', null, 1e9, 8)).toHaveLength(1);
  });
});

test('a server gets the texts in the words its model was made for, and the rows come back in order', async () => {
  const got: { body: { model: string; input: string[] }; key: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      got.push({ body: (await request.json()) as never, key: request.headers.get('authorization') });
      return Response.json({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] });
    },
  });
  try {
    const meaning = meaningFrom({ url: `http://localhost:${server.port}/v1/`, model: 'embeddinggemma:300m', key: 'k' });
    expect(await meaning.of(['a', 'b'], 'said', AbortSignal.timeout(1_000))).toEqual([[1], [2]]);
    expect(got[0]).toMatchObject({ body: { model: 'embeddinggemma:300m', input: ['title: none | text: a', 'title: none | text: b'] }, key: 'Bearer k' });
    await meaningFrom({ url: `http://localhost:${server.port}/v1`, model: 'bge-m3' }).of(['a'], 'question', AbortSignal.timeout(1_000));
    expect(got[1]).toMatchObject({ body: { input: ['a'] }, key: null });
  } finally {
    await server.stop(true);
  }
});
