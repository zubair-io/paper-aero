import { describe, expect, test } from 'bun:test';
import type { Message, Worker } from '../core/types';
import { outcomeOf, toLines } from './lines';

const NOON = new Date(2026, 5, 1, 12).getTime();
const MINUTE = 60_000;

function talk() {
  const messages: Message[] = [];
  const workers: Worker[] = [];
  const add = (author: Message['author'], id: string, minute: number, more: Partial<Message> = {}) =>
    messages.push({
      id,
      author,
      ord: messages.length + 1,
      rev: 1,
      at: NOON + minute * MINUTE,
      place: 'main',
      text: id,
      state: author === 'me' ? 'answered' : 'done',
      replyTo: null,
      subject: null,
      error: null,
      model: null,
      worker: null,
      answers: null,
      noted: [],
      files: [],
      ...more,
    });
  return {
    me: (id: string, minute: number, more?: Partial<Message>) => add('me', id, minute, more),
    it: (id: string, minute: number, more?: Partial<Message>) => add('chat', id, minute, more),
    worker: (id: string, question: string, state: Worker['state'], more: Partial<Worker> = {}): Worker => {
      const made = { id, question, state, approval: null, review: null, replies: [], ...more } as Worker;
      workers.push(made);
      return made;
    },
    lines: () => toLines(messages, [], workers, new Date(NOON + 600 * MINUTE)),
  };
}

const names = (lines: ReturnType<typeof toLines>) => lines.map(({ rule }) => rule && rule.name);

describe('where something new begins', () => {
  test('is a line with the subject, once for each', () => {
    const { me, it, lines } = talk();
    me('oil?', 0);
    it('5W-30', 1, { replyTo: 'oil?', subject: 'The car' });
    me('and tyres?', 2);
    it('32 psi', 3, { replyTo: 'and tyres?', subject: 'The car' });
    me('dinner?', 4);
    it('pasta', 5, { replyTo: 'dinner?', subject: 'Dinner' });
    expect(names(lines())).toEqual(['The car', null, null, null, 'Dinner', null]);
  });

  test('comes back after two quiet hours, with the time', () => {
    const { me, it, lines } = talk();
    me('oil?', 0);
    it('5W-30', 1, { replyTo: 'oil?', subject: 'The car' });
    me('and tyres?', 130);
    it('32 psi', 131, { replyTo: 'and tyres?', subject: 'The car' });
    expect(names(lines())).toEqual(['The car', null, 'The car', null]);
    expect(lines()[2]!.rule!.time).toMatch(/2:10/);
  });

  test('says Meanwhile over what came by itself, and the subject again when you go on', () => {
    const { me, it, lines } = talk();
    me('dinner?', 0);
    it('pasta', 1, { replyTo: 'dinner?', subject: 'Dinner' });
    it('Ann is late', 10, { because: 'Mail' });
    it('so is Tom', 11, { because: 'Messages' });
    me('and wine?', 12);
    it('white', 13, { replyTo: 'and wine?', subject: 'Dinner' });
    expect(names(lines())).toEqual(['Dinner', null, 'Meanwhile', null, 'Dinner', null]);
  });

  test('is not where the work you asked for last comes back', () => {
    const { me, it, worker, lines } = talk();
    worker('w', 'time it', 'done');
    me('time it', 0);
    it('On it.', 1, { replyTo: 'time it', subject: 'Speed' });
    it('It takes 80 ms.', 5, { worker: 'w', subject: 'Speed test' });
    expect(names(lines())).toEqual(['Speed', null, null]);
  });
});

describe('what a line is', () => {
  test('is something to read, a question, or only information', () => {
    const { it, lines } = talk();
    it('It takes 80 ms.', 0, { worker: 'w' });
    it('Tonight?', 1, { worker: 'w', tells: 'asks' });
    it('Done.', 2, { worker: 'w', tells: 'done' });
    it('I had to stop.', 3, { worker: 'w', tells: 'failed' });
    const chart = { kind: 'chart', id: 'c', title: 'Rain', words: 'Rain by month.' };
    it('I had to stop, but this is there.', 4, { worker: 'w', tells: 'failed', cards: [chart] });
    expect(lines().map(({ kind }) => kind)).toEqual(['says', 'asks', 'informs', 'informs', 'says']);
  });

  test('has Paper Aero’s name once for things said in a row', () => {
    const { me, it, lines } = talk();
    me('a', 0);
    it('b', 1, { replyTo: 'a' });
    it('c', 2, { replyTo: 'a' });
    it('Done.', 3, { replyTo: 'a', worker: 'w', tells: 'done' });
    it('d', 4, { replyTo: 'a' });
    expect(lines().map(({ named }) => named)).toEqual([false, true, false, false, true]);
  });

  test('points at what waits for you only where that work spoke last', () => {
    const { it, worker, lines } = talk();
    worker('q', '', 'needs_you');
    worker('y', '', 'needs_you', { approval: { id: 'a' } as Worker['approval'] });
    worker('r', '', 'done', { review: { name: 'Pull request 1 in x', link: 'https://example.com' } });
    worker('d', '', 'done');
    it('First?', 0, { worker: 'q', tells: 'asks', settled: 'Yes' });
    it('Second?', 1, { worker: 'q', tells: 'asks' });
    it('Save it?', 2, { worker: 'y', tells: 'asks' });
    it('Here it is.', 3, { worker: 'r' });
    it('Done.', 4, { worker: 'd', tells: 'done' });
    expect(lines().map(({ waits }) => waits)).toEqual([null, 'answer', 'yes', 'review', null]);
  });
});

describe('work', () => {
  test('is a door under the answer that started it, until its result is there', () => {
    const { me, it, worker, lines } = talk();
    const timing = worker('w', 'time it', 'needs_you');
    me('time it', 0);
    it('On it.', 1, { replyTo: 'time it' });
    it('Tonight?', 2, { worker: 'w', tells: 'asks' });
    const doors = () => lines().map(({ work }) => work.length);
    // While it waits for you it has a place of its own.
    expect(doors()).toEqual([0, 0, 0]);
    timing.state = 'working';
    expect(doors()).toEqual([0, 1, 0]);
    it('It takes 80 ms.', 3, { worker: 'w' });
    expect(doors()).toEqual([0, 0, 0, 1]);
  });

  test('goes to where you asked how it is going', () => {
    const { me, it, worker, lines } = talk();
    worker('w', 'time it', 'working');
    me('time it', 0);
    it('On it.', 1, { replyTo: 'time it' });
    me('Where are we?', 2);
    it('One thing is going.', 3, { replyTo: 'Where are we?' });
    expect(lines().map(({ work }) => work.length)).toEqual([0, 0, 0, 1]);
  });
});

test('finished work says what came of it when that is short', () => {
  expect(outcomeOf('Saved in `calculator`, on main.')).toBe(': Saved in calculator, on main.');
  expect(outcomeOf('')).toBe(' is finished');
  expect(outcomeOf('Look at [Pull request 1](https://example.com/1)')).toBe(' is finished');
  expect(outcomeOf('It adds now.\n\nAnd more.')).toBe(' is finished');
});
