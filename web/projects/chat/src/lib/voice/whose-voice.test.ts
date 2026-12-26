import { expect, test } from 'bun:test';
import type { Speaker } from './speaker';
import { WhoseVoice, type Eve } from './whose-voice';

const silent: Speaker = { say() {}, hush() {}, pause() {}, resume() {} };

function setUp() {
  const lines: string[] = [];
  const device = { ...silent };
  const eve = { ...silent, isTooSlow: false } satisfies Eve;
  const whose = new WhoseVoice(device, (line) => lines.push(line));
  whose.withoutEve('Eve is on the way.');
  return { device, eve, whose, line: () => lines.at(-1), lines };
}

test('Eve speaks at once when nothing is being said', () => {
  const { eve, whose, line } = setUp();
  whose.eveIsHere(eve, false);
  expect(whose.speaker).toBe(eve);
  expect(line()).toBe('Speaking as Eve');
});

test('Eve waits for the end of an answer, and the line says so', () => {
  const { device, eve, whose, line } = setUp();
  whose.eveIsHere(eve, true);
  expect(whose.speaker).toBe(device);
  expect(line()).toBe('Speaking with this device’s own voice. Eve speaks from the next answer.');
  expect(whose.choose()).toBe(eve);
  expect(line()).toBe('Speaking as Eve');
});

test('names the voice that is heard while Eve turns too slow and recovers', () => {
  const { device, eve, whose, line } = setUp();
  whose.eveIsHere(eve, false);
  eve.isTooSlow = true;
  expect(line()).toBe('Speaking as Eve');
  expect(whose.choose()).toBe(device);
  expect(line()).toBe('Speaking with this device’s own voice. Eve is too slow here.');
  eve.isTooSlow = false;
  expect(whose.choose()).toBe(eve);
  expect(line()).toBe('Speaking as Eve');
});

test('goes back to the device’s voice when Eve breaks, and says a thing only once', () => {
  const { device, eve, whose, lines } = setUp();
  whose.eveIsHere(eve, false);
  whose.withoutEve('Eve stopped working here.');
  whose.withoutEve('Eve stopped working here.');
  expect(whose.speaker).toBe(device);
  expect(lines.slice(-2)).toEqual([
    'Speaking as Eve',
    'Speaking with this device’s own voice. Eve stopped working here.',
  ]);
});
