import { afterEach, describe, expect, test } from 'bun:test';
import type { Turn } from '../src/model.ts';
import { cleanUp, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const text = ({ content }: Turn) =>
  typeof content === 'string' ? content : content.map((p) => ('text' in p ? p.text : '')).join('');

describe('talking out loud', () => {
  test('a spoken message is kept as spoken, and the model is told it may be misheard and is read out', async () => {
    const seen: Turn[][] = [];
    const { chat, store } = openWith(
      scripted(async (turns, write) => {
        seen.push(turns);
        write('Subject: Weather\n\nDry all day.');
      }),
    );
    const asked = chat.say({
      id: crypto.randomUUID(),
      text: 'Will it rain?',
      files: [],
      tz: 'UTC',
      spoken: true,
    });
    await chat.idle();
    expect(store.message(asked.id)!.spoken).toBe(true);
    expect(text(seen[0]!.at(-1)!)).toContain('may be misheard');
    expect(text(seen[0]!.at(-1)!)).toContain('read out loud');
    chat.say({ id: crypto.randomUUID(), text: 'And tomorrow?', files: [], tz: 'UTC' });
    await chat.idle();
    const [earlier, , typed] = seen[1]!.slice(1);
    expect(text(earlier!)).toContain('may be misheard');
    expect(text(typed!)).not.toContain('misheard');
  });

  test('an answer spoken over is shown to the model only as far as it was heard, then and later', async () => {
    const heardPart = 'Thursday works. ';
    const seen: Turn[][] = [];
    const { chat, store } = openWith(
      scripted(async (turns, write, signal) => {
        seen.push(turns);
        if (text(turns.at(-1)!).endsWith('Book Thursday')) {
          write(`Subject: Trip\n\n${heardPart}Shall I take the seven o'clock table by the window?`);
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('stopped'))),
          );
        }
        write('Subject: Trip\nAlso answers: 1\n\nFriday it is.');
      }),
    );
    const first = chat.say({
      id: crypto.randomUUID(),
      text: 'Book Thursday',
      files: [],
      tz: 'UTC',
      spoken: true,
    });
    await Bun.sleep(20);
    const answer = store.answerTo(first.id)!;
    chat.say({
      id: crypto.randomUUID(),
      text: 'No, Friday',
      files: [],
      tz: 'UTC',
      spoken: true,
      heard: { message: answer.id, upTo: heardPart.length },
    });
    await chat.idle();
    expect(store.message(answer.id)).toMatchObject({ state: 'replaced', heard: heardPart.length });
    const cutShort = (turns: Turn[]) =>
      turns.find((turn) => turn.role === 'assistant' && text(turn).includes('Thursday'));
    expect(text(cutShort(seen[1]!)!)).toBe(
      `${heardPart}\n[This was being read out loud. They heard it up to here, then spoke over it.]`,
    );
    chat.say({ id: crypto.randomUUID(), text: 'Thanks', files: [], tz: 'UTC' });
    await chat.idle();
    expect(text(cutShort(seen[2]!)!)).not.toContain('window');
  });

  test('heard only marks an answer in the same place', async () => {
    const { chat, store } = openWith(scripted(async (_, write) => write('Subject: A\n\nHello there.')));
    const asked = chat.say({ id: crypto.randomUUID(), text: 'Hi', files: [], tz: 'UTC' });
    await chat.idle();
    const answer = store.answerTo(asked.id)!;
    chat.say({
      id: crypto.randomUUID(),
      place: crypto.randomUUID(),
      text: 'x',
      files: [],
      tz: 'UTC',
      heard: { message: answer.id, upTo: 2 },
    });
    chat.say({
      id: crypto.randomUUID(),
      text: 'y',
      files: [],
      tz: 'UTC',
      heard: { message: asked.id, upTo: 2 },
    });
    await chat.idle();
    expect(store.message(answer.id)!.heard).toBeNull();
    expect(store.message(asked.id)!.heard).toBeNull();
  });

  test('a heard that makes no sense is refused', async () => {
    const home = openWith(null);
    const post = (heard: unknown) =>
      home.handle(
        new Request('http://home/messages', {
          method: 'POST',
          body: JSON.stringify({ id: crypto.randomUUID(), text: 'Hi', files: [], tz: 'UTC', heard }),
        }),
        '/messages',
        { id: 'phone', mayConnect: false },
      );
    for (const heard of [
      { message: 'x', upTo: 1 },
      { message: crypto.randomUUID(), upTo: -1 },
      { message: crypto.randomUUID(), upTo: 1.5 },
      'all',
    ]) {
      expect((await post(heard)).status).toBe(400);
    }
    expect((await post({ message: crypto.randomUUID(), upTo: 3 })).status).toBe(201);
  });
});
