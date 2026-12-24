import { expect, test } from 'bun:test';
import { askPatiently } from './ask-patiently';

/** Fails with each of `statuses` in turn, then answers. Waiting only moves the clock. */
function home(statuses: number[]) {
  let clock = 0;
  let asked = 0;
  const ask = async () => {
    const status = statuses[asked++];
    if (status !== undefined) throw { status };
    return 'eve';
  };
  const wait = async (ms: number) => void (clock += ms);
  return {
    asked: () => asked,
    clock: () => clock,
    get: (isWanted = () => true) => askPatiently(ask, isWanted, wait, () => clock),
  };
}

test('asks again when the connection was lost or something in between gave up', async () => {
  const slow = home([0, 524]);
  expect(await slow.get()).toBe('eve');
  expect(slow.asked()).toBe(3);
});

test('takes a real no for an answer', async () => {
  const closed = home([404]);
  await expect(closed.get()).rejects.toEqual({ status: 404 });
  expect(closed.asked()).toBe(1);
});

test('stops asking once the talk is over', async () => {
  const slow = home([0, 0, 0]);
  await expect(slow.get(() => slow.clock() === 0)).rejects.toEqual({ status: 0 });
  expect(slow.asked()).toBe(1);
});

test('gives up after ten minutes', async () => {
  const gone = home(Array(1000).fill(502));
  await expect(gone.get()).rejects.toEqual({ status: 502 });
  expect(gone.clock()).toBeGreaterThan(9 * 60_000);
  expect(gone.clock()).toBeLessThanOrEqual(10 * 60_000);
});
