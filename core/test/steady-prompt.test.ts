import { afterEach, describe, expect, test } from 'bun:test';
import type { Turn } from '../src/model.ts';
import { cleanUp, given, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

/** How many turns are exactly what was sent the time before, counted from the start. */
const same = (before: Turn[], now: Turn[]): number => {
  const differs = now.findIndex((turn, i) => JSON.stringify(turn) !== JSON.stringify(before[i]));
  return differs === -1 ? now.length : differs;
};

const sentFor = (words: (n: number) => string) => {
  const seen: Turn[][] = [];
  const home = openWith(
    scripted(async (turns, write, _, tools) => {
      if (has(tools, 'hand_off')) seen.push(turns.slice());
      write(`Subject: Talk\n\n${words(seen.length)}`);
    }),
  );
  return { home, seen };
};

describe('what is sent for each message', () => {
  test('starts the same as last time, and ends with how things stand now and the newest message', async () => {
    const { home, seen } = sentFor(() => 'Yes.');
    for (const text of ['I like tea', 'And coffee', 'What do I like?']) {
      home.say(text);
      await home.idle();
    }
    const [first, second, third] = seen as [Turn[], Turn[], Turn[]];
    expect(same(first, second)).toBe(1);
    expect(second[1]!.content).toBe('I like tea');
    expect(same(second, third)).toBe(3);
    expect(third.at(-1)!.content).toBe('What do I like?');
    expect(third.at(-2)!.content).toStartWith('[Added by Paper Aero');
    expect(third.at(-2)!.content).toMatch(/It is \w+day/);
    expect(third[0]!.content).not.toMatch(/It is \w+day/);
    expect(given(third)).toContain('Workers: none.');
  });

  test('in a long conversation, its beginning moves now and then, not with every message', async () => {
    const { home, seen } = sentFor((n) => `${n} ${'word '.repeat(160)}`);
    for (let i = 0; i < 90; i++) {
      home.say(`Message ${i} ${'more '.repeat(100)}`);
      await home.chat.idle();
    }
    const full = seen.slice(50);
    const moved = full.slice(1).filter((turns, i) => same(full[i]!, turns) < 2).length;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(full.length / 4);
    const kept = full.map((turns) => turns.slice(1, -2).reduce((sum, { content }) => sum + String(content).length, 0));
    expect(Math.max(...kept)).toBeLessThanOrEqual(32_000);
    expect(Math.min(...kept)).toBeGreaterThan(20_000);
    expect(full.every((turns) => String(turns.at(-3)!.content).includes('word'))).toBe(true);
  });

  test('short messages move in jumps too', async () => {
    const { home, seen } = sentFor(() => 'Ok.');
    for (let i = 0; i < 70; i++) {
      home.say(`Message ${i}`);
      await home.chat.idle();
    }
    const full = seen.slice(42);
    expect(full.slice(1).filter((turns, i) => same(full[i]!, turns) < 2).length).toBeLessThan(5);
    expect(full.every((turns) => turns.length >= 60 && turns.length <= 83)).toBe(true);
  });
});
