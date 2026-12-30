import { afterEach, expect, test } from 'bun:test';
import { PIECE, piecesOf } from '../src/pieces.ts';
import { cleanUp, given, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const chapter = (about: string) => `${Array.from({ length: 60 }, (_, i) => `Line ${i} of the chapter on ${about} says little.`).join(' ')}\n\n`;
const BOOK = `${chapter('roofs')}${chapter('drains')}The boiler valve is a Honeywell V4043, fitted in 2019.\n\n${chapter('fences')}${chapter('paint')}`;
const PLACE = BOOK.indexOf('The boiler');

test('every character is in a piece, no piece is too long, and each starts and ends at a word', () => {
  const pieces = piecesOf(BOOK);
  expect(pieces.length).toBeGreaterThan(5);
  let covered = 0;
  for (const { start, text } of pieces) {
    expect(start).toBeLessThanOrEqual(covered);
    expect(text).toBe(BOOK.slice(start, start + text.length));
    expect(text.length).toBeLessThanOrEqual(PIECE);
    expect(start === 0 || /\s/.test(BOOK[start - 1]!)).toBe(true);
    covered = start + text.length;
  }
  expect(covered).toBe(BOOK.length);
});

test('a text without spaces is cut too, but never through one character', () => {
  const pieces = piecesOf(`a${'😀'.repeat(4_000)}`);
  expect(pieces.length).toBeGreaterThan(4);
  pieces.forEach(({ text }) => expect(text.isWellFormed()).toBe(true));
});

test('a short text is one piece', () => {
  expect(piecesOf('Hello')).toEqual([{ start: 0, text: 'Hello' }]);
  expect(piecesOf('')).toEqual([{ start: 0, text: '' }]);
});

/** A home with this book in it, and what the model was told last. */
async function withBook(question: string, chars = 0, text = BOOK) {
  const turns: string[] = [];
  const home = openWith(
    scripted(async (all, write) => {
      turns.push(`${given(all)}\n${all.map(({ content }) => (typeof content === 'string' ? content : '')).join('\n')}`);
      write('All right.');
    }),
  );
  const id = crypto.randomUUID();
  await home.files.add(home.store, id, 'house.md', 'text/markdown', new TextEncoder().encode('Filler words. '.repeat(chars / 14) + text));
  home.say(question, [id]);
  await home.idle();
  return { ...home, id, told: () => turns.at(-1)! };
}

test('a search says where in a document to read on', async () => {
  const { store } = await withBook('Keep this');
  const [hit] = store.search('honeywell', 5);
  expect(hit!.from).toBeGreaterThan(PLACE - PIECE);
  expect(hit!.from).toBeLessThanOrEqual(PLACE);
  expect(hit!.snippet).toContain('V4043');
  // All of the words are somewhere in it, though never in one piece.
  expect(store.search('roofs paint', 5)).toMatchObject([{ file: 'house.md' }]);
});

test('one document never takes all the places, and none twice', async () => {
  const { store, say, idle } = await withBook('Keep this');
  say('The chapter on fences bores me.');
  await idle();
  const hits = store.related('chapter says little', 1e9, 8);
  expect(hits.filter(({ file }) => file)).toHaveLength(2);
  expect(Math.abs(hits.filter(({ file }) => file).reduce((far, { from }) => from! - far, 0))).toBeGreaterThanOrEqual(PIECE);
  expect(hits.some(({ file }) => !file)).toBe(true);
});

test('a document from a moment ago is looked through before the model starts', async () => {
  const home = await withBook('Keep this');
  home.say('Which boiler valve do I have?');
  await home.idle();
  expect(home.told()).toMatch(new RegExp(`in document "house.md", id ${home.id}, from character \\d+: ".*V4043`));
});

test('what fits the question further on in a long document is pointed out', async () => {
  const home = await withBook('Which boiler valve is this?', 140_000);
  const [, from, snippet] = /What fits their message there:\n- From (\d+): (".*")/.exec(home.told())!;
  expect(Math.abs(Number(from) - (140_000 + PLACE))).toBeLessThan(PIECE);
  expect(snippet).toContain('V4043');
});

test('a sentence right after the cut is pointed out as well', async () => {
  const filler = 'Filler words go here. '.repeat(6_000);
  const cutOf = (told: string) => Number(/It continues\. Use read_document with id [\w-]+, from (\d+)/.exec(told)![1]);
  const cut = cutOf((await withBook('Which boiler valve is this?', 0, filler)).told());
  const text = `${filler.slice(0, cut + 250)}. The boiler valve is a Honeywell V4043. ${filler.slice(cut + 250)}`;
  const told = (await withBook('Which boiler valve is this?', 0, text)).told();
  expect(cutOf(told)).toBe(cut);
  expect(/What fits their message there:\n- From (\d+): (".*")/.exec(told)![2]).toContain('V4043');
});

test('the name of a document finds it, and points to no place in it', async () => {
  const { store } = await withBook('Keep this');
  expect(store.search('house', 5)).toMatchObject([{ file: 'house.md', from: null }]);
  expect(store.related('What does the house file say?', 1e9, 5)).toMatchObject([{ file: 'house.md', from: null }]);
});

test('a photo is still found by its name before the model starts', async () => {
  const { store } = openWith(null);
  store.addFile({ id: 'p', name: 'boiler.jpg', kind: 'photo', mime: 'image/jpeg', bytes: 1, pages: null, text: '' });
  store.say({ id: 'q', text: 'Look', files: ['p'], tz: 'UTC' });
  expect(store.related('the boiler photo', 1e9, 5)).toMatchObject([{ file: 'boiler.jpg', fileId: 'p' }]);
});

test('the start of a word is enough to find the place', async () => {
  const { store } = await withBook('Keep this');
  expect(store.search('honeyw V4', 5)[0]!.snippet).toContain('V4043');
});

test('two documents with one name are told apart', () => {
  const { store } = openWith(null);
  const add = (id: string, text: string) => store.addFile({ id, name: 'notes.md', kind: 'document', mime: 'text/markdown', bytes: 1, pages: null, text });
  add('one', 'Nothing here.');
  add('two', BOOK);
  store.say({ id: 'q', text: 'Both', files: ['one', 'two'], tz: 'UTC' });
  expect(store.search('honeywell', 5)).toMatchObject([{ file: 'notes.md', fileId: 'two' }]);
});

test('documents leave room for what was said', () => {
  const { store } = openWith(null);
  store.say({ id: 'm', text: 'The boiler was serviced by Ann on a cold and rainy Tuesday, when half of the street had no heating.', files: [], tz: 'UTC' });
  for (let i = 0; i < 5; i++) {
    store.addFile({ id: `f${i}`, name: `f${i}.md`, kind: 'document', mime: 'text/markdown', bytes: 1, pages: null, text: 'Boiler boiler boiler. '.repeat(300) });
    store.say({ id: `q${i}`, text: 'Read', files: [`f${i}`], tz: 'UTC' });
  }
  expect(store.related('boiler', 1e9, 8).filter(({ file }) => !file)).toMatchObject([{ message: 'm' }]);
});
