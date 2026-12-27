import { expect, test } from 'bun:test';
import { keptModel, keptProgram } from './kept-files';

function setUp({ isFull = false } = {}) {
  const store = new Map<string, Response>();
  const cache = {
    match: async (key: string) => store.get(key)?.clone(),
    put: async (key: string, response: Response) => {
      if (isFull) throw new Error('QuotaExceededError');
      store.set(key, response);
    },
  } as unknown as Cache;
  return async () => cache;
}

const text = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);

test('a model on this device is never asked for again', async () => {
  const open = setUp();
  let asked = 0;
  const ask = async () => (asked++, new Response('ear'));
  expect(text(await keptModel('/ear.onnx', ask, open))).toBe('ear');
  expect(text(await keptModel('/ear.onnx', ask, open))).toBe('ear');
  expect(asked).toBe(1);
});

test('an answer that isn’t the model isn’t kept', async () => {
  const open = setUp();
  await expect(keptModel('/m/ear.onnx', async () => new Response('', { status: 502 }), open)).rejects.toThrow(
    'the server answered 502 for ear.onnx',
  );
  expect(text(await keptModel('/m/ear.onnx', async () => new Response('ear'), open))).toBe('ear');
});

test('a full or missing store only means fetching again', async () => {
  const ask = async () => new Response('ear', { headers: { etag: '"1"' } });
  for (const open of [setUp({ isFull: true }), async () => null]) {
    expect(text(await keptModel('/ear.onnx', ask, open))).toBe('ear');
    expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('ear');
  }
});

test('a program is sent again only when it changed', async () => {
  const open = setUp();
  let version = '1';
  const sent: number[] = [];
  const ask = async (_: string, { headers }: RequestInit) => {
    const isSame = new Headers(headers).get('if-none-match') === `"${version}"`;
    sent.push(isSame ? 304 : 200);
    return isSame
      ? new Response(null, { status: 304 })
      : new Response(`run ${version}`, { headers: { etag: `"${version}"` } });
  };
  expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('run 1');
  expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('run 1');
  version = '2';
  expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('run 2');
  expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('run 2');
  expect(sent).toEqual([200, 304, 200, 304]);
});

test('a program without a version isn’t kept, since a newer one couldn’t be told apart', async () => {
  const open = setUp();
  let asked = 0;
  const ask = async () => new Response(`run ${++asked}`);
  await keptProgram('/run.wasm', undefined, ask, open);
  expect(text(await keptProgram('/run.wasm', undefined, ask, open))).toBe('run 2');
});

test('a program tells how much of it has arrived, and nothing when it’s here already', async () => {
  const open = setUp();
  const parts = ['one', 'three'].map((part) => new TextEncoder().encode(part));
  const ask = async (_: string, { headers }: RequestInit) =>
    new Headers(headers).has('if-none-match')
      ? new Response(null, { status: 304 })
      : new Response(ReadableStream.from(parts) as unknown as ReadableStream, { headers: { etag: '"1"' } });
  const arrived: number[] = [];
  const load = () => keptProgram('/run.wasm', (bytes) => arrived.push(bytes), ask, open);
  expect(text(await load())).toBe('onethree');
  expect(text(await load())).toBe('onethree');
  expect(arrived).toEqual([3, 8]);
});
