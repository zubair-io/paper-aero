import { describe, expect, test } from 'bun:test';
import { soundsLike } from './echo';

const SPOKEN = 'so far two lights the kitchen light is on so is the hall';
const isEcho = (heard: string) => soundsLike(heard.split(' '), SPOKEN.split(' '));

describe('soundsLike', () => {
  test.each([
    'the kitchen light is on so is the hall',
    'light is on so is',
    'the hall',
    'the kitchen lights is on',
    'the kitchen light is on so in the hall',
  ])('knows its own words: %s', (heard) => {
    expect(isEcho(heard)).toBe(true);
  });

  test.each([
    'turn off the hall light',
    'turn off the light in the hall',
    'turn the kitchen light off',
    'turn on the kitchen light',
    'is the hall light on',
    'what about the hall',
  ])('lets a request about them through: %s', (heard) => {
    expect(isEcho(heard)).toBe(false);
  });

  test('is never an echo when nothing was spoken', () => {
    expect(soundsLike(['hello'], [])).toBe(false);
  });
});
