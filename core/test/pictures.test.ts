import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import { asksToSee, type Found } from '../src/pictures.ts';
import { call, cleanUp, everything, folder, has, openWith, scripted, type Script } from './help.ts';
import type { Tool, Turn } from '../src/model.ts';

afterEach(cleanUp);

const DEVICE = { id: 'phone', mayConnect: true };
const PIXEL = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const FOUND: Found[] = [
  { id: 'photos:4', taken: '2026-10-08T15:02:31', place: 'San Francisco', width: 640, height: 480, opens: { to: '/view/4', name: 'Photos' } },
  { id: 'photos:41', taken: '2026-10-09' },
  { id: 'photos:7', opens: { to: '//elsewhere.example/7', name: 'Photos' } },
];

const library = (more: Partial<Capability> = {}): Capability => ({
  name: 'library',
  summary: 'look through their photos',
  about: 'You can search their photos.',
  tools: [{ type: 'function', function: { name: 'find_photos', description: '', parameters: {} } }],
  readsOutside: false,
  isPrivate: true,
  doing: () => 'Looking through the photos',
  async use(_, __, { pictured }) {
    pictured?.(FOUND);
    return FOUND.map(({ id, taken }) => `${id} ${taken ?? ''}`).join('\n');
  },
  picture: async (id, size) => ({ mime: 'image/jpeg', body: new Blob([PIXEL, `${id} ${size}`]) }),
  ...more,
});

/** Hands the question to a worker, which searches and then does what `after` says. */
const looksUp = (after: (turns: Turn[], write: (text: string) => void, tools: Tool[]) => object | void) =>
  everything(async (turns, write, _, tools) => {
    if (has(tools, 'keep_notes') || has(tools, 'follow_up') || has(tools, 'before_start')) return {};
    if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Trip photos', task: 'Find the photos of the trip', difficulty: 1, needs: ['library'] });
    if (!has(tools, 'find_photos')) return write('Three photos from the trip.');
    if (!turns.some(({ role }) => role === 'tool')) return call('find_photos', {});
    return after(turns, write, tools) ?? undefined;
  });

const answerOf = (home: ReturnType<typeof openWith>) => home.store.latest(10).findLast(({ worker }) => worker)!;
const get = (home: ReturnType<typeof openWith>, path: string) => home.handle(new Request(`https://home.example${path}`), path.split('?')[0]!, DEVICE);

describe('photos under an answer', () => {
  test('the ones a worker names are shown in its order, and come from whoever has them', async () => {
    let said = '';
    const at = folder();
    const home = openWith(
      looksUp((turns, write) => {
        const { content, role } = turns.at(-1)!;
        if (role === 'tool' && String(content).startsWith('photos:4')) return call('show_photos', { ids: ['photos:41', '4', 'photos:99'] });
        said = String(content);
        write('Two photos from the trip.');
      }),
      at,
      { capabilities: [library()] },
    );
    home.say('Show me the photos of the trip');
    await home.idle();
    expect(said).toContain('these 2 photos');
    expect(said).toContain('"photos:99"');
    const { pictures, text, id } = answerOf(home);
    expect(text).toBe('Two photos from the trip.');
    expect(pictures.map(({ taken }) => taken)).toEqual(['2026-10-09', '2026-10-08T15:02']);
    expect(pictures[1]).toMatchObject({ place: 'San Francisco', width: 640, height: 480, opens: { to: '/view/4', name: 'Photos' } });
    expect(JSON.stringify(pictures)).not.toContain('photos:4');

    const photo = await get(home, `/pictures/${pictures[1]!.id}?size=large`);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(await photo.text()).toEndWith('photos:4 large');
    expect(await (await get(home, `/messages/${id}/pictures`)).json()).toEqual({ pictures });

    home.close();
    const later = openWith(null, at, { capabilities: [library()] });
    expect(answerOf(later).pictures).toEqual(pictures);
  });

  test('a photo that was not shown, or that its owner no longer gives, is gone', async () => {
    let isThere = true;
    let mime = 'image/jpeg';
    const home = openWith(
      looksUp((turns, write) => (String(turns.at(-1)!.content).startsWith('photos:4') ? call('show_photos', { ids: ['photos:4'] }) : write('One photo.'))),
      folder(),
      { capabilities: [library({ picture: async () => (isThere ? { mime, body: new Blob([PIXEL]) } : null) })] },
    );
    home.say('Show me the photos of the trip');
    await home.idle();
    const [shown] = answerOf(home).pictures;
    const { id: hidden } = home.store.db.query("SELECT id FROM pictures WHERE ref = 'photos:7'").get() as { id: string };
    expect((await get(home, `/pictures/${hidden}`)).status).toBe(404);
    expect((await get(home, `/pictures/${shown!.id}`)).status).toBe(200);
    mime = 'image/svg+xml';
    expect((await get(home, `/pictures/${shown!.id}`)).status).toBe(415);
    isThere = false;
    expect((await get(home, `/pictures/${shown!.id}`)).status).toBe(404);
  });

  test('a model that only writes the ids down still shows them, and no others', async () => {
    const home = openWith(
      looksUp((_, write) => write('The one from Friday is photos:41.')),
      folder(),
      { capabilities: [library()] },
    );
    home.say('When was the trip?');
    await home.idle();
    expect(answerOf(home).pictures.map(({ taken }) => taken)).toEqual(['2026-10-09']);
  });

  test('one that shows none when they asked to see them is told once', async () => {
    let told = 0;
    const home = openWith(
      looksUp((turns, write) => {
        const { content, role } = turns.at(-1)!;
        if (role === 'user' && String(content).includes('none is shown yet')) {
          told++;
          return call('show_photos', { ids: ['photos:7'] });
        }
        write(told ? 'Here is one.' : 'I found three.');
      }),
      folder(),
      { capabilities: [library()] },
    );
    home.say('Show me the photos of the trip');
    await home.idle();
    const { pictures, text } = answerOf(home);
    expect([told, text]).toEqual([1, 'Here is one.']);
    expect(pictures).toMatchObject([{ opens: null }]);
  });

  test('without anything that has photos, there is no way to show any', async () => {
    let offered = true;
    const { picture: _, ...plain } = library();
    const home = openWith(
      looksUp((_, write, tools) => {
        offered = has(tools, 'show_photos');
        write('Nothing.');
      }),
      folder(),
      { capabilities: [plain] },
    );
    home.say('Show me the photos of the trip');
    await home.idle();
    expect(offered).toBe(false);
    expect(answerOf(home).pictures).toEqual([]);
  });
});

describe('photos Chat finds itself', () => {
  const find: Tool = { type: 'function', function: { name: 'look_for_photos', description: '', parameters: {} } };
  const quick = library({
    quick: {
      tools: [find],
      async use(_, __, ___, pictured) {
        pictured?.(FOUND);
        return FOUND.map(({ id }) => id).join('\n');
      },
    },
  });
  const ask = async (words: string, script: Script, capability = quick) => {
    let calls = 0;
    const home = openWith(
      scripted((turns, write, signal, tools) => {
        calls++;
        return script(turns, write, signal, tools);
      }),
      folder(),
      { capabilities: [capability] },
    );
    const { id } = home.say(words);
    await home.idle();
    expect(home.workers.all()).toEqual([]);
    return { home, calls, answer: home.store.answerTo(id)! };
  };

  test('are under its answer without a worker, and it is done once it says what they are', async () => {
    const { home, calls, answer } = await ask('Show me the photos of the trip', async (turns, write) => {
      if (turns.at(-1)!.role !== 'tool') return write('Subject: Trip\n\nLet me look.'), call('look_for_photos', {});
      return write('Subject: Trip\n\nTwo photos from the trip.'), call('show_photos', { ids: ['photos:41', 'photos:4'] });
    });
    expect([calls, answer.text, answer.worker]).toEqual([2, 'Two photos from the trip.', null]);
    expect(answer.pictures.map(({ taken }) => taken)).toEqual(['2026-10-09', '2026-10-08T15:02']);
    expect(await (await get(home, `/pictures/${answer.pictures[1]!.id}`)).text()).toEndWith('photos:4 small');
  });

  test('are asked for once when it only wrote about them', async () => {
    let told = 0;
    const { answer } = await ask('Show me the photos of the trip', async (turns, write) => {
      const { role, content } = turns.at(-1)!;
      if (role === 'tool') return write(told ? 'Here is one.' : 'I found three.');
      if (!String(content).includes('none is shown yet')) return call('look_for_photos', {});
      told++;
      return call('show_photos', { ids: ['photos:7'] });
    });
    expect([told, answer.text, answer.pictures.length]).toEqual([1, 'Here is one.', 1]);
  });

  test('are all shown without naming one, or all but a few', async () => {
    for (const [input, refs] of [[{ all: true }, ['photos:4', 'photos:41', 'photos:7']], [{ all: true, ids: ['photos:41'] }, ['photos:4', 'photos:7']]] as const) {
      const { home, answer } = await ask('Show me the photos of the trip', async (turns, write) => {
        if (turns.at(-1)!.role !== 'tool') return call('look_for_photos', {});
        return write('The trip.'), call('show_photos', input);
      });
      const refOf = home.store.db.query('SELECT ref FROM pictures WHERE id = ?');
      expect(answer.pictures.map(({ id }) => (refOf.get(id) as { ref: string }).ref)).toEqual([...refs]);
    }
  });

  test('come with an answer, not with a word about getting them', async () => {
    const { calls, answer } = await ask('Show me the photos of the trip', async (turns, write) => {
      const { role, content } = turns.at(-1)!;
      if (role !== 'tool') return write('Your trip photos, coming up.'), call('look_for_photos', {});
      if (String(content).includes('photos:41')) return write('Pulling your photos…'), call('show_photos', { all: true });
      return write('Three photos from the trip.');
    });
    expect([calls, answer.text]).toEqual([3, 'Three photos from the trip.']);
  });

  test('can’t be ones that didn’t come up', async () => {
    let said = '';
    const { answer } = await ask('When was the trip?', async (turns, write) => {
      const { role, content } = turns.at(-1)!;
      if (role !== 'tool') return call('show_photos', { ids: ['photos:4'] });
      said = String(content);
      write('I don’t have that.');
    });
    expect(said).toContain('No photos have come up');
    expect(answer.pictures).toEqual([]);
  });

  test('are only offered by something that has photos to give', async () => {
    const { picture: _, ...plain } = quick;
    await ask('When was the trip?', async (__, write, ___, tools) => {
      expect([has(tools, 'look_for_photos'), has(tools, 'show_photos')]).toEqual([true, false]);
      write('In October.');
    }, plain);
  });
});

test('asking to see photos', () => {
  expect(['Show me the photos from last Christmas', 'can I see our pictures?', 'Pull up the photo of the boat'].every(asksToSee)).toBe(true);
  expect(['How many photos do I have?', 'I see. What’s the weather?', 'Show me the plan. Photos come later'].some(asksToSee)).toBe(false);
});

test('instant photo answers show only their own results without a worker or model', async () => {
  const home = openWith(scripted(async (_, write) => write('Fallback.')), folder(), {
    capabilities: [library({ quick: {
      tools: [],
      use: async () => '',
      answer: async (words, _, pictured) => {
        pictured?.(FOUND.slice(0, 2));
        return words === 'Recent photos' ? 'Here are two.' : null;
      },
    } })],
  });
  const asked = home.say('Recent photos');
  await home.idle();
  const answer = home.store.answerTo(asked.id)!;
  expect(answer.text).toBe('Here are two.');
  expect(answer.pictures.map(p => p.taken)).toEqual(['2026-10-08T15:02', '2026-10-09']);
  expect(home.workers.all()).toHaveLength(0);
  const next = home.say('Anything else?');
  await home.idle();
  expect(home.store.answerTo(next.id)!.pictures).toHaveLength(0);
});
