import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Chat, type Update } from '../src/chat.ts';
import { openDatabase } from '../src/db.ts';
import { FileStore } from '../src/files.ts';
import { ModelError, type Model, type Reply, type Turn } from '../src/model.ts';
import { Store } from '../src/store.ts';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

type Script = (turns: Turn[], say: (text: string) => void, signal: AbortSignal) => Promise<Partial<Reply> | void>;

function scripted(script: Script): Model {
  return {
    name: 'scripted',
    async reply(turns, _tools, signal, onText) {
      const reply = await script(turns, onText, signal);
      return { toolCalls: [], tokensIn: 1, tokensOut: 1, ...reply };
    },
  };
}

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'paper-aero-'));
  folders.push(path);
  return path;
}

function open(model: Model | null, at = folder()) {
  const store = new Store(openDatabase(join(at, 'test.sqlite')));
  const files = new FileStore(at);
  const chat = new Chat(store, files, model, [1, 1]);
  const seen: Update[] = [];
  chat.listen((update) => seen.push(update));
  const say = (text: string, attached: string[] = []) =>
    chat.say({ id: crypto.randomUUID(), text, files: attached, tz: 'America/New_York' });
  return { at, store, files, chat, seen, say };
}

const lastWords = (turns: Turn[]) => {
  const { content } = turns.findLast(({ role }) => role === 'user')!;
  return typeof content === 'string' ? content : content.map((p) => ('text' in p ? p.text : '')).join('');
};

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe('sending', () => {
  test('a message is answered, with its subject taken off the top', async () => {
    const { chat, store, say } = open(scripted(async (_, write) => ['Sub', 'ject: Din', 'ner\n', '\nPasta', '.'].forEach(write)));
    const question = say('What shall I cook?');
    await chat.idle();
    const [asked, answer] = store.latest(10);
    expect(asked).toMatchObject({ id: question.id, state: 'answered' });
    expect(answer).toMatchObject({ text: 'Pasta.', subject: 'Dinner', replyTo: question.id, state: 'done' });
  });

  test('the same message sent twice is kept and answered once', async () => {
    let calls = 0;
    const { chat, store } = open(scripted(async (_, write) => (calls++, write('Hi'))));
    const message = { id: crypto.randomUUID(), text: 'Hello', files: [], tz: 'UTC' };
    chat.say(message);
    chat.say(message);
    await chat.idle();
    chat.say(message);
    await chat.idle();
    expect(calls).toBe(1);
    expect(store.latest(10)).toHaveLength(2);
  });

  test('three quick messages are answered at the same time, each tied to its question', async () => {
    const gates = { slow: gate(), middle: gate(), quick: gate() };
    const { chat, store, say } = open(
      scripted(async (turns, write) => {
        const words = lastWords(turns) as keyof typeof gates;
        await gates[words].opened;
        write(`About ${words}`);
      }),
    );
    const [slow, middle, quick] = [say('slow'), say('middle'), say('quick')];
    gates.quick.open();
    await Bun.sleep(10);
    gates.slow.open();
    await Bun.sleep(10);
    gates.middle.open();
    await chat.idle();
    const answers = store.latest(10).filter(({ author }) => author === 'chat');
    expect(answers.map(({ replyTo, text }) => [replyTo, text])).toEqual([
      [quick.id, 'About quick'],
      [slow.id, 'About slow'],
      [middle.id, 'About middle'],
    ]);
  });

  test('a new message is told what is still being answered, and a correction takes it over', async () => {
    const { chat, store, say } = open(
      scripted(async (turns, write, signal) => {
        if (lastWords(turns) === 'Book Thursday') {
          write('Subject: Trip\n\nThursday is');
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
        }
        expect(turns[0]!.content).toContain('1. "Book Thursday"');
        write('Subject: Trip\nAlso answers: 1\n\nFriday it is.');
      }),
    );
    const first = say('Book Thursday');
    await Bun.sleep(5);
    say('Sorry, Friday');
    await chat.idle();
    expect(store.message(first.id)!.state).toBe('answered');
    const visible = store.latest(10).filter(({ author, state }) => author === 'chat' && state !== 'replaced');
    expect(visible.map(({ text }) => text)).toEqual(['Friday it is.']);
  });

  test('stopping keeps what was written and frees nothing else', async () => {
    const { chat, store, say } = open(
      scripted(async (_, write, signal) => {
        write('One, two');
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
      }),
    );
    const question = say('Count');
    await Bun.sleep(5);
    chat.stop(question.id);
    await chat.idle();
    expect(store.latest(10).map(({ state, text }) => [state, text])).toEqual([
      ['stopped', 'Count'],
      ['stopped', 'One, two'],
    ]);
  });
});

describe('when things go wrong', () => {
  test('a restart picks the answer up again, in the same place', async () => {
    const before = open(
      scripted(async (_, write) => {
        write('Half an ans');
        await new Promise(() => {});
      }),
    );
    const question = before.say('Tell me');
    await Bun.sleep(5);
    before.store.db.close();

    const after = open(scripted(async (_, write) => write('A whole answer')), before.at);
    after.chat.resume();
    await after.chat.idle();
    expect(after.store.latest(10).map(({ id, text, state }) => ({ id, text, state }))).toEqual([
      { id: question.id, text: 'Tell me', state: 'answered' },
      { id: expect.any(String), text: 'A whole answer', state: 'done' },
    ]);
  });

  test('a busy model is tried again, quietly', async () => {
    let calls = 0;
    const { chat, store, say } = open(
      scripted(async (_, write) => {
        if (++calls < 3) throw new ModelError('Busy.', true);
        write('Here');
      }),
    );
    say('Hello');
    await chat.idle();
    expect(store.latest(1)[0]!.text).toBe('Here');
  });

  test('an answer cut off halfway is not started over behind your back', async () => {
    let calls = 0;
    const { chat, store, say } = open(
      scripted(async (_, write) => {
        calls++;
        write('Half');
        throw new ModelError('The answer was cut off.', true);
      }),
    );
    say('Hello');
    await chat.idle();
    expect(calls).toBe(1);
    expect(store.latest(1)[0]).toMatchObject({ text: 'Half', state: 'failed', error: 'The answer was cut off.' });
  });

  test('without a model it says so, and Try again works once there is one', async () => {
    const first = open(null);
    const question = first.say('Hello');
    await first.chat.idle();
    expect(first.store.message(question.id)).toMatchObject({ state: 'failed', error: 'No model is connected yet.' });
    const second = open(scripted(async (_, write) => write('Hello to you')), first.at);
    expect(second.chat.again(question.id, 'UTC')).toBe(true);
    await second.chat.idle();
    expect(second.store.latest(5).map(({ text }) => text)).toEqual(['Hello', 'Hello to you']);
  });

  test('a device that was away gets exactly what it missed', async () => {
    const { chat, store, say } = open(scripted(async (_, write) => write('Yes')));
    say('One');
    await chat.idle();
    const { rev } = store;
    say('Two');
    await chat.idle();
    expect(store.changedSince(rev).map(({ text }) => text).sort()).toEqual(['Two', 'Yes']);
  });
});

describe('finding older things', () => {
  test('the model can search and read a long document', async () => {
    const long = `# Lease\n${'filler '.repeat(30_000)}\nThe deposit is 900 dollars.`;
    const { chat, store, files, say } = open(
      scripted(async (turns, write) => {
        const last = turns.at(-1)!;
        const calls = turns.filter(({ role }) => role === 'tool').length;
        if (calls === 0) {
          expect(lastWords(turns)).toContain('It continues');
          return { toolCalls: [{ id: 'a', type: 'function', function: { name: 'search_conversation', arguments: '{"words":"deposit"}' } }] };
        }
        if (calls === 1) {
          const id = /id ([0-9a-f-]{36})/.exec(lastWords(turns))![1];
          return { toolCalls: [{ id: 'b', type: 'function', function: { name: 'read_document', arguments: `{"id":"${id}","from":${long.length - 100}}` } }] };
        }
        expect(last.content).toContain('900 dollars');
        write('900 dollars');
      }),
    );
    const id = crypto.randomUUID();
    await files.add(store, id, 'lease.md', 'text/markdown', new TextEncoder().encode(long));
    say('How much is the deposit?', [id]);
    await chat.idle();
    expect(store.latest(1)[0]).toMatchObject({ text: '900 dollars', state: 'done' });
    expect(store.search('deposit doll', 5).some(({ file }) => file === 'lease.md')).toBe(true);
  });

  test('something said long ago is found before the model starts', async () => {
    let system = '';
    const { chat, say } = open(
      scripted(async (turns, write) => {
        system = String(turns[0]!.content);
        write('Noted.');
      }),
    );
    say('Rename the Airport design system to Transit');
    await chat.idle();
    for (let i = 0; i < 90; i++) say(`Unrelated line ${i}`);
    await chat.idle();
    say('Why did we drop the Airport name?');
    await chat.idle();
    expect(system).toContain('They: Rename the Airport design system to Transit');
  });

  test('odd search words are harmless', () => {
    const { store } = open(null);
    for (const words of ['"', 'a OR (', '*', 'NEAR/3', "'; DROP TABLE messages"]) expect(store.search(words, 5)).toEqual([]);
  });
});
