import { describe, expect, test } from 'bun:test';
import { acknowledge, asksHowItGoes, howItGoes, newsOf } from './ready-lines';

const NOW = 100 * 60_000;
type Work = Parameters<typeof newsOf>[0];
const work = (title: string, change: Partial<Work> = {}): Work => ({
  id: title,
  title,
  state: 'working',
  doing: 'Running the tests',
  asks: null,
  parts: [],
  at: NOW - 12 * 60_000,
  ended: null,
  ...change,
});
const part = (state: 'done' | 'waiting') => ({ title: 'x', text: '', state });

const viewer = work('Maple Preview viewer', { parts: [part('done'), part('done'), part('waiting')] });
const hotels = work('Paris hotels', { state: 'done', ended: NOW - 4 * 60_000, doing: '' });
const photos = work('Clean up photos', { state: 'needs_you', asks: 'Delete the 12 doubles?' });

describe('acknowledge', () => {
  test('fits what was said, and never says the same twice in a row', () => {
    const first = acknowledge('When is my dentist appointment?', null, () => 0)!;
    expect(first).toBe('Let me look.');
    expect(acknowledge('And where is it?', first, () => 0)).not.toBe(first);
    expect(acknowledge('Move my dentist appointment to Thursday.', null, () => 0)).toBe('Give me a moment.');
  });

  test('says nothing to a few words that ask for nothing', () => {
    expect(acknowledge('Good, thanks.', null)).toBeNull();
  });
});

describe('howItGoes', () => {
  test('tells what is going on now', () => {
    expect(howItGoes('How’s it going?', [viewer, hotels], NOW)).toBe(
      'Maple Preview viewer has been going for 12 minutes. 2 of 3 parts are done. Right now: Running the tests.',
    );
    expect(howItGoes("So, what's the status right now?", [photos], NOW)).toBe(
      'Clean up photos is waiting for you: Delete the 12 doubles? Answer it on the screen.',
    );
  });

  test('tells about the one that was asked for', () => {
    expect(howItGoes('Is the hotels one done yet?', [viewer, hotels], NOW)).toBe(
      'Paris hotels finished 4 minutes ago.',
    );
    expect(howItGoes('How is the Maple Preview thing going?', [viewer, hotels], NOW)).toStartWith(
      'Maple Preview viewer',
    );
  });

  test('tells about the last one when all of it is over', () => {
    expect(howItGoes('Is it done?', [hotels], NOW)).toBe('Paris hotels finished 4 minutes ago.');
  });

  test('names three and counts the rest', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((title) => work(title, { state: 'queued' }));
    expect(howItGoes('Any progress?', many, NOW)).toEndWith('And 2 more, on the screen.');
  });

  test('leaves everything else to the chat', () => {
    const all = [viewer, hotels, photos];
    for (const text of [
      'How are you doing?',
      'Are you ready?',
      'How is mom doing?',
      'What came of the Paris hotels?',
      'How is it going with the new school, did they call?',
      'Is dinner ready?',
      'Is the work on the roof done?',
      'Where are we going tomorrow?',
      'How do I get to Paris?',
    ]) {
      expect(howItGoes(text, all, NOW)).toBeNull();
    }
    expect(howItGoes('How is Paris going?', [hotels, work('Paris trains')], NOW)).toBeNull();
    expect(howItGoes('How is it going?', [], NOW)).toBeNull();
  });

  test('old work is not news', () => {
    expect(howItGoes('Is it done?', [{ ...hotels, ended: NOW - 90 * 60_000 }], NOW)).toBeNull();
  });
});

test('asksHowItGoes takes only the plain question', () => {
  expect(asksHowItGoes('How is it going?')).toBe(true);
  expect(asksHowItGoes('What are you working on?')).toBe(true);
  expect(asksHowItGoes('Are you done yet?')).toBe(true);
  expect(asksHowItGoes('How is the soup going?')).toBe(false);
});

test('newsOf says what ended or waits, and never that something is done while it waits for a yes', () => {
  expect(newsOf(hotels)).toStartWith('Paris hotels is finished.');
  expect(newsOf(photos)).not.toContain('finished');
  expect(newsOf({ ...hotels, state: 'failed' })).toBe('Paris hotels didn’t work out. The chat says why.');
  expect(newsOf(viewer)).toBeNull();
});
