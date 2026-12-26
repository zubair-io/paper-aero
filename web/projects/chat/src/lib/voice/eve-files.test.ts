import { expect, test } from 'bun:test';
import { EveFiles, type AskForPiece } from './eve-files';

const PIECE = 4 * 1024 * 1024;
const MODEL = new Uint8Array(2 * PIECE + 10).map((_, i) => i % 251);
const SMALL = new Uint8Array([1, 2, 3]);

function setUp({ inPieces = true } = {}) {
  const store = new Map<string, Response>();
  const cache = {
    match: async (key: string) => store.get(key)?.clone(),
    delete: async (key: string) => store.delete(key),
    put: async (key: string, response: Response) => void store.set(key, response),
  } as unknown as Cache;
  const asked: string[] = [];
  let breaksAt = -1;
  let version = 'a';
  let cutShort = false;
  const ask: AskForPiece = async (url, from, to) => {
    const file = url.endsWith('model.gguf') ? MODEL : SMALL;
    if (file === MODEL) asked.push(`${from}`);
    if (from === breaksAt) throw Object.assign(new Error('gone'), { status: 404 });
    const bytes = inPieces ? file.slice(from, cutShort ? to - 1 : to) : file.slice();
    return { bytes: bytes.buffer, total: file.length, version };
  };
  const open = () => new EveFiles('/models/', ask, async () => cache);
  return {
    asked,
    open,
    breakAt: (from: number) => (breaksAt = from),
    change: () => (version = 'b'),
    noMorePieces: () => (inPieces = false),
    cut: (isCut: boolean) => (cutShort = isCut),
  };
}

test('a download that was cut off goes on where it was', async () => {
  const { asked, open, breakAt } = setUp();
  breakAt(2 * PIECE);
  const first = open();
  await expect(first.load()).rejects.toThrow('gone');
  expect(await first.areHere()).toBe(false);
  breakAt(-1);
  const { model, tokenizer } = await open().load();
  expect(Buffer.from(model).equals(Buffer.from(MODEL))).toBe(true);
  expect([...new Uint8Array(tokenizer)]).toEqual([...SMALL]);
  expect(asked).toEqual(['0', `${PIECE}`, `${2 * PIECE}`, `${2 * PIECE}`]);
  expect(await open().areHere()).toBe(true);
});

test('once here, nothing is fetched again', async () => {
  const { asked, open } = setUp();
  await open().load();
  const before = asked.length;
  const { model } = await open().load();
  expect(model.byteLength).toBe(MODEL.length);
  expect(asked).toHaveLength(before);
});

test('two who want her share one download', async () => {
  const { asked, open } = setUp();
  const files = open();
  await Promise.all([files.load(), files.load()]);
  expect(asked).toHaveLength(3);
  expect(files.share).toBe(1);
});

test('takes the whole file from a server that doesn’t hand out pieces', async () => {
  const { asked, open } = setUp({ inPieces: false });
  const { model } = await open().load();
  expect(model.byteLength).toBe(MODEL.length);
  expect(asked).toEqual(['0']);
  expect(await open().areHere()).toBe(true);
});

test('takes the whole file when a server stops handing out pieces halfway', async () => {
  const { asked, open, breakAt, noMorePieces } = setUp();
  breakAt(PIECE);
  await expect(open().load()).rejects.toThrow('gone');
  breakAt(-1);
  noMorePieces();
  const { model } = await open().load();
  expect(Buffer.from(model).equals(Buffer.from(MODEL))).toBe(true);
  await open().load();
  expect(asked).toEqual(['0', `${PIECE}`, `${PIECE}`]);
});

test('starts over rather than mix two versions of her', async () => {
  const { asked, open, breakAt, change } = setUp();
  breakAt(PIECE);
  await expect(open().load()).rejects.toThrow('gone');
  breakAt(-1);
  change();
  await open().load();
  expect(asked.slice(2)).toEqual([`${PIECE}`, '0', `${PIECE}`, `${2 * PIECE}`]);
  await open().load();
  expect(asked).toHaveLength(6);
});

test('keeps nothing of an answer that is too short', async () => {
  const { open, cut } = setUp();
  cut(true);
  await expect(open().load()).rejects.toThrow('wrong part');
  cut(false);
  expect(await open().areHere()).toBe(false);
  expect((await open().load()).model.byteLength).toBe(MODEL.length);
});
