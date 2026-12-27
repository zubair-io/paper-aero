import { describe, expect, test } from 'bun:test';
import type { Message, Worker } from '../core/types';
import { WorkAloud } from './work-aloud';

function setUp() {
  const home = {
    connected: true,
    workers: [] as Worker[],
    messages: [] as Message[],
    spoken: [] as string[],
  };
  const lines: Parameters<ConstructorParameters<typeof WorkAloud>[1]>[0][] = [];
  const aloud = new WorkAloud(
    {
      connected: () => home.connected,
      workers: () => home.workers,
      worker: (id) => home.workers.find((worker) => worker.id === id),
      messages: () => home.messages,
      wasSpoken: (question) => home.spoken.includes(question),
    },
    (line) => lines.push(line),
  );
  const now = (state: Worker['state'], rev = 1) => {
    const ended = state === 'done' ? Date.now() : null;
    const logo = {
      id: 'logo',
      title: 'Logo',
      question: 'asked',
      state,
      rev,
      ended,
      at: Date.now(),
      parts: [],
      doing: '',
      asks: 'Use the red one?',
    };
    home.workers = [logo as unknown as Worker];
  };
  return { home, lines, aloud, now };
}

test('says nothing about work while the connection is gone', () => {
  const { home, aloud, now } = setUp();
  now('working');
  expect(aloud.status('How is it going?')).toStartWith('Logo has been going');
  home.connected = false;
  expect(aloud.status('How is it going?')).toBeNull();
});

test('tells what ended just before the connection went, once it is back', () => {
  const { home, lines, aloud, now } = setUp();
  now('working');
  aloud.notice(true);
  now('done');
  aloud.notice(true);
  home.connected = false;
  expect(lines.pop()!()).toBeNull();
  aloud.notice(true);
  expect(lines).toHaveLength(0);
  home.connected = true;
  aloud.notice(true);
  expect(lines.pop()!()).toStartWith('Logo is finished');
});

test('tells only what changed while talking, and what waits for an answer', () => {
  const { lines, aloud, now } = setUp();
  now('done');
  aloud.notice(true);
  expect(lines).toHaveLength(0);
  now('needs_you', 2);
  aloud.notice(false);
  expect(lines).toHaveLength(0);
  aloud.notice(true);
  aloud.notice(true);
  expect(lines).toHaveLength(1);
  now('working', 3);
  expect(lines[0]!()).toBeNull();
});

describe('the answer to something asked out loud', () => {
  function finished(text: string, spoken: string[], at = Date.now() + 1) {
    const { home, lines, aloud, now } = setUp();
    const post = (id: string, words: string, when: number) =>
      ({ id, worker: 'logo', text: words, at: when }) as unknown as Message;
    home.spoken = spoken;
    now('working');
    aloud.notice(true);
    home.messages = [post('before', 'Which one?', 1), post('result', text, at)];
    now('done');
    aloud.notice(true);
    return lines.pop()!();
  }

  test('is read out from its message', () => {
    expect(finished('The **kitchen** light is on.', ['asked'])).toEqual({
      message: 'result',
      text: 'The **kitchen** light is on.',
    });
  });

  test('is only announced when it was typed, is long, or isn’t there', () => {
    expect(finished('It is on.', ['another'])).toStartWith('Logo is finished');
    expect(finished('It is on. '.repeat(100), ['asked'])).toStartWith('Logo is finished');
    expect(finished('It is on.', ['asked'], 2)).toStartWith('Logo is finished');
  });
});
