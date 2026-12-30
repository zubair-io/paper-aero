import { afterEach, describe, expect, test } from 'bun:test';
import type { Turn } from '../src/model.ts';
import type { Notes } from '../src/notes.ts';
import type { Hit } from '../src/store.ts';
import { call, cleanUp, everything, given, has, openWith } from './help.ts';

afterEach(cleanUp);

const last = (turns: Turn[]) => String(turns.at(-1)!.content);

const RENAMES: Record<string, object> = {
  'Herbarium gets a new name': { do: 'add', about: 'Petal', other_names: ['Herbarium'], says: 'Herbarium is now called Petal.', quote: 'From now on it is called Petal' },
  'Call me Robin': { do: 'add', about: 'You', other_names: ['Robin'], says: 'You go by Robin.', quote: 'Call me Robin' },
  'The garden is now': { do: 'add', about: 'Petal garden', other_names: ['garden'], says: 'The garden is now Petal garden.', quote: 'The garden is now Petal garden' },
  'Robin likes tea': { do: 'add', about: 'Robin', says: 'You like tea.', quote: 'Robin likes tea' },
  'The mower': { do: 'add', about: 'Rex', other_names: ['mower', 'it'], says: 'The mower is called Rex.', quote: 'it is called Rex' },
};

/** A conversation in which these things were renamed, and what the model was told each time. */
async function renamed(...said: string[]) {
  const told: string[] = [];
  const home = openWith(
    everything(async (turns, write, _, tools) => {
      if (has(tools, 'keep_notes')) {
        const newest = last(turns).split('Their newest message:')[1]!;
        const note = Object.entries(RENAMES).find(([words]) => newest.includes(words))?.[1];
        return call('keep_notes', { notes: note ? [note] : [] });
      }
      if (has(tools, 'follow_up')) return;
      told.push(given(turns));
      write('All right.');
    }),
  );
  for (const words of said) {
    home.say(words);
    await home.idle();
  }
  return { ...home, told };
}

const said = (hits: Hit[]) => hits.map(({ snippet }) => snippet.replace(/[\u0002\u0003]/g, ''));
const others = (notes: Notes, text: string) => notes.naming(text).flatMap(({ others }) => others);

const RENAME = 'Herbarium gets a new name. From now on it is called Petal.';
const SPEED = 'Herbarium has to open in under 400 ms on my old phone.';

describe('looking under every name a thing has had', () => {
  test('what was said under the old name is found before the model starts', async () => {
    const home = await renamed(SPEED, RENAME);
    for (let i = 0; i < 45; i++) home.say(`Unrelated line ${i}`);
    await home.idle();
    home.say('What speed did I want for Petal?');
    await home.idle();
    expect(home.told.at(-1)).toContain(`They: "${SPEED}"`);
  });

  test('a search for the new name with other words finds the old one, and the other way round', async () => {
    const { finder, store } = await renamed(SPEED, RENAME, 'Petal gets a green icon.');
    expect(store.search('petal phone', 5)).toEqual([]);
    expect(finder.search('Petal pho', 5).map(({ message }) => store.message(message)!.text)).toEqual([SPEED]);
    expect(finder.search('herbarium icon', 5)[0]!.snippet).toContain('green');
  });

  test('both names in one search still means both', async () => {
    const { finder } = await renamed(SPEED, RENAME);
    expect(finder.search('Petal Herbarium', 5)).toHaveLength(1);
  });

  test('the longest name counts, and a shorter one inside it is no other thing', async () => {
    const { finder, notes } = await renamed(SPEED, RENAME, 'The garden needs a bench.', 'The garden is now Petal garden.');
    expect(notes.naming('Bench in Petal garden?')).toEqual([{ words: ['Bench', 'in'], others: [] }, { words: ['Petal', 'garden'], others: ['garden'] }]);
    expect(said(finder.search('petal garden bench', 5))).toEqual(['The garden needs a bench.']);
    expect(said(finder.related('Petal garden', null, 1e9, 5))).not.toContain(SPEED);
  });

  test('“you” is the assistant, not the person’s own name, also once their notes go by that name', async () => {
    const { notes } = await renamed('Call me Robin.', 'Robin likes tea.');
    expect(notes.current().map(({ about }) => about)).toEqual(['Robin', 'Robin']);
    expect(others(notes, 'Can you find it?')).toEqual([]);
  });

  test('a name that says nothing by itself is not used', async () => {
    const { notes, finder } = await renamed('The mower, it is called Rex.', 'My phone broke, can it be repaired?');
    expect(others(notes, 'Is it raining?')).toEqual([]);
    expect(finder.search('Rex phone', 5)).toEqual([]);
  });

  test('names of something they had forgotten are not used', async () => {
    const { notes } = await renamed(SPEED, RENAME);
    expect(others(notes, 'How is Petal?')).toEqual(['herbarium']);
    notes.forget(notes.current()[0]!.id);
    expect(others(notes, 'How is Petal?')).toEqual([]);
  });

  test('a capital that has no single small letter still finds its word', async () => {
    const { finder } = await renamed('We fly to İstanbul in May.');
    expect(finder.search('İstanbul', 5)).toHaveLength(1);
  });

  test('odd search words are harmless', async () => {
    const { finder } = await renamed(RENAME);
    for (const words of ['"', 'petal "', 'petal OR (', 'Petal*', "petal'; DROP TABLE messages"]) expect(() => finder.search(words, 5)).not.toThrow();
  });
});
