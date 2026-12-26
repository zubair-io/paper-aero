import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { FromEve, ToEve } from './eve-messages';
import { EveSpeaker, type Unsaid } from './eve-speaker';

class FakeWorker {
  static last: FakeWorker;
  onmessage!: (event: { data: FromEve }) => void;
  onerror!: (event: { message: string }) => void;
  told: ToEve[] = [];
  isOver = false;
  constructor() {
    FakeWorker.last = this;
  }
  postMessage(message: ToEve): void {
    this.told.push(message);
    if (message.type === 'load') queueMicrotask(() => this.send({ type: 'ready' }));
  }
  send(data: FromEve): void {
    this.onmessage({ data });
  }
  terminate(): void {
    this.isOver = true;
  }
}

class FakePiece {
  buffer!: { duration: number };
  startsAt = 0;
  isStopped = false;
  onended!: () => void;
  connect(): void {}
  disconnect(): void {}
  start(at: number): void {
    this.startsAt = at;
  }
  stop(): void {
    this.isStopped = true;
    this.onended();
  }
}

const real = { Worker: globalThis.Worker, window: globalThis.window };
beforeEach(() => Object.assign(globalThis, { Worker: FakeWorker, window: {} }));
afterEach(() => Object.assign(globalThis, real));

async function setUp() {
  const pieces: FakePiece[] = [];
  const audio = {
    currentTime: 10,
    createBuffer: (_: number, length: number, rate: number) => ({
      duration: length / rate,
      copyToChannel() {},
    }),
    createBufferSource: () => {
      const piece = new FakePiece();
      pieces.push(piece);
      return piece;
    },
    suspend: async () => {},
    resume: async () => {},
  };
  const lost: Unsaid[] = [];
  const eve = await EveSpeaker.load(
    audio as unknown as AudioContext,
    '/voice/',
    { model: new ArrayBuffer(0), tokenizer: new ArrayBuffer(0), voice: new ArrayBuffer(0) },
    (unsaid) => lost.push(unsaid),
  );
  const worker = FakeWorker.last;
  const said: string[] = [];
  const say = (sentence: string) => eve.say(sentence, () => said.push(sentence));
  /** Half a second of sound. */
  const sound = (id: number) => worker.send({ type: 'sound', id, samples: new Float32Array(12_000) });
  return { eve, worker, pieces, lost, said, say, sound };
}

test('lines up its sound without gaps, and has said a sentence once all of it was heard', async () => {
  const { worker, pieces, said, say, sound } = await setUp();
  say('One.');
  sound(1);
  sound(1);
  expect(pieces[1]!.startsAt).toBeCloseTo(pieces[0]!.startsAt + 0.5, 6);
  pieces[0]!.onended();
  worker.send({ type: 'said', id: 1, ms: 300 });
  expect(said).toEqual([]);
  pieces[1]!.onended();
  expect(said).toEqual(['One.']);
});

test('is quiet at once when hushed, also about sound that comes in late', async () => {
  const { eve, worker, pieces, said, say, sound } = await setUp();
  say('One.');
  sound(1);
  eve.hush();
  expect(pieces[0]!.isStopped).toBe(true);
  expect(worker.told.at(-1)).toEqual({ type: 'hush' });
  sound(1);
  worker.send({ type: 'said', id: 1, ms: 300 });
  expect(pieces).toHaveLength(1);
  expect(said).toEqual([]);
});

test('knows it is too slow after two sentences in a row that took longer to make than to say', async () => {
  const { eve, worker, say, sound } = await setUp();
  const saying = (id: number, ms: number) => {
    say('One.');
    sound(id);
    worker.send({ type: 'said', id, ms });
  };
  saying(1, 700);
  saying(2, 300);
  saying(3, 700);
  expect(eve.isTooSlow).toBe(false);
  saying(4, 700);
  expect(eve.isTooSlow).toBe(true);
});

test('hands back what it did not say when it breaks', async () => {
  const { worker, lost, said, say } = await setUp();
  say('One.');
  say('Two.');
  worker.send({ type: 'problem', text: 'out of memory' });
  expect(worker.isOver).toBe(true);
  expect(lost[0]!.map(({ text }) => text)).toEqual(['One.', 'Two.']);
  expect(said).toEqual([]);
});
