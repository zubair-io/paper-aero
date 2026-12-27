import { afterEach, describe, expect, test } from 'bun:test';
import { CompatibleModel, Endless, TooLong, Unreadable, untilEndless, withoutCalls, type Tool } from '../src/model.ts';
import { wholePiece } from '../src/workers.ts';
import { call, cleanUp, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const RUN: Tool = { type: 'function', function: { name: 'run', description: '', parameters: {} } };

test('writes no more than it was asked to, and only then is a limit sent', async () => {
  const limits: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      limits.push(((await request.json()) as { max_tokens?: number }).max_tokens);
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'I' }, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const model = new CompatibleModel(`http://localhost:${server.port}/v1`, undefined, 'test');
  for (const most of [1, undefined]) expect((await model.reply([], [RUN], new AbortController().signal, () => {}, 'low', most)).cut).toBe(true);
  expect(limits).toEqual([1, undefined]);
  await server.stop(true);
});

describe('a tool call the model wrote wrongly', () => {
  test('is kept out of the words, however they arrive', () => {
    for (const size of [1, 2, 3, 7, 200]) {
      let said = '';
      const words = withoutCalls(['run'], (text) => (said += text));
      const whole = 'I go to town, to=work, a < b. to=run.run{"command":"ls"}<|eot|>';
      for (let at = 0; at < whole.length; at += size) words.write(whole.slice(at, at + size));
      expect(words.end()).toBe(true);
      expect(said.trimEnd()).toBe('I go to town, to=work, a < b.');
    }
  });

  test('ordinary words lose nothing, not even at the end', () => {
    let said = '';
    const words = withoutCalls(['run'], (text) => (said += text));
    [...'What I want t'].forEach((letter) => words.write(letter));
    expect(words.end()).toBe(false);
    expect(said).toBe('What I want t');
  });

  test('is known by what the provider says about it', async () => {
    const lines = [
      { choices: [{ delta: { content: 'Let me look. to=run.run<|eot|>' } }] },
      { error: { message: 'parse Glimmer call to run.run: missing ATEM function_calls wrapper' } },
    ];
    const server = Bun.serve({ port: 0, fetch: () => new Response(lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join('')) });
    let said = '';
    const model = new CompatibleModel(`http://localhost:${server.port}/v1`, undefined, 'test');
    const asked = model.reply([], [RUN], new AbortController().signal, (text) => (said += text));
    expect(await asked.catch((error: unknown) => error)).toBeInstanceOf(Unreadable);
    expect(said).toBe('Let me look.');
    server.stop(true);
  });

  test('too much to read is known by its message, and the work goes on with less', async () => {
    const said = JSON.stringify({ error: { message: 'the prompt is longer than the context length currently available to the model' } });
    const server = Bun.serve({ port: 0, fetch: () => new Response(said, { status: 400 }) });
    const model = new CompatibleModel(`http://localhost:${server.port}/v1`, undefined, 'test');
    expect(await model.reply([], [RUN], new AbortController().signal, () => {}).catch((error: unknown) => error)).toBeInstanceOf(TooLong);
    await server.stop(true);
    let asks = 0;
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Lenses', task: 'Compare lenses', difficulty: 2 });
        if (has(tools, 'plan')) return call('plan', { parts: ['Lenses'] });
        if (has(tools, 'ask_person') && ++asks < 3) throw new TooLong();
        return write('Take the 35.');
      }),
    );
    home.say('Compare my lenses.');
    await home.idle();
    expect(home.workers.byNumber(1)!.state).toBe('done');
    expect(asks).toBe(3);
  });

  test('is asked for again, and leaves nothing behind in the work', async () => {
    let asks = 0;
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) {
          return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Lenses', task: 'Compare lenses', difficulty: 2 });
        }
        if (has(tools, 'plan')) return call('plan', { parts: ['Lenses'] });
        if (!has(tools, 'ask_person')) return write('Take the 35.');
        if (++asks < 3) {
          write('Half a thought');
          throw new Unreadable();
        }
        expect(JSON.stringify(turns.at(-1))).toContain('could not be read');
        write('The 35 is sharper.');
      }),
    );
    home.say('Compare my lenses.');
    await home.idle();
    expect(home.workers.byNumber(1)!.state).toBe('done');
    expect(wholePiece(home.workers.byNumber(1)!)).toStartWith('# Lenses\n\nThe 35 is sharper.\n\n---');
  });
});

describe('an answer that ran out of room', () => {
  test('is known, and half a tool call in it is dropped', async () => {
    const lines = [
      { choices: [{ delta: { content: 'Now the file.', tool_calls: [{ index: 0, id: '1', function: { name: 'run', arguments: '{"command": "ec' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ];
    const server = Bun.serve({ port: 0, fetch: () => new Response(lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join('')) });
    const model = new CompatibleModel(`http://localhost:${server.port}/v1`, undefined, 'test');
    expect(await model.reply([], [RUN], new AbortController().signal, () => {})).toEqual({ toolCalls: [], tokensIn: 0, tokensOut: 0, cut: true });
    await server.stop(true);
  });

  test('is gone on with in a worker’s part, and said in Chat', async () => {
    const parts = ['The 35 is sharp', 'er at the edges.'];
    let heard = '';
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) {
          if (String(turns.at(-1)!.content).startsWith('Tell')) return (write('Once upon a'), { cut: true });
          return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Lenses', task: 'Compare lenses', difficulty: 2 });
        }
        if (has(tools, 'plan')) return call('plan', { parts: ['Lenses'] });
        if (!has(tools, 'ask_person') || !parts.length) return write('Take the 35.');
        if (parts.length === 1) heard = String(turns.at(-1)!.content);
        write(parts.shift()!);
        return parts.length ? { cut: true } : {};
      }),
    );
    home.say('Compare my lenses.');
    await home.idle();
    expect(wholePiece(home.workers.all()[0]!)).toContain('The 35 is sharper at the edges.');
    expect(heard).toContain('exactly where you stopped');
    const { id } = home.say('Tell me a story.');
    await home.idle();
    expect(home.store.answerTo(id)!.text).toContain('Once upon a…\n\n(The model ran out of room');
  });
});

describe('an answer without an end', () => {
  const stopsAt = (next: (at: number) => string, most = 200_000): number | null => {
    const listen = untilEndless();
    for (let at = 0; at < most; ) {
      const text = next(at);
      at += text.length;
      try {
        listen(text);
      } catch (error) {
        expect(error).toBeInstanceOf(Endless);
        return at;
      }
    }
    return null;
  };

  test('is stopped soon when it says the same over and over', () => {
    const lap = 'Wait, let me think about the budget once more. The train is 80 and the hotel is 210, so ';
    let at = 0;
    expect(stopsAt(() => lap[at++ % lap.length]!)).toBeLessThan(8_000);
  });

  test('is stopped at some length even when it never repeats itself', () => {
    expect(stopsAt((at) => `${at} is a number. `)).toBeGreaterThan(90_000);
  });

  test('is not what a long file with much the same lines is', () => {
    expect(stopsAt((at) => `  { id: ${at}, name: 'Lens', price: 0 },\n`, 60_000)).toBeNull();
    expect(stopsAt(() => '-', 5_000)).toBeNull();
  });

  test('ends the request, also while the model only thinks', async () => {
    let gone = false;
    const thought = `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'Hmm, once more. '.repeat(20) } }] })}\n\n`;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async pull(stream) {
              await Bun.sleep(1);
              stream.enqueue(thought);
            },
            cancel: () => void (gone = true),
          }),
        ),
    });
    const model = new CompatibleModel(`http://localhost:${server.port}/v1`, undefined, 'test');
    expect(await model.reply([], [RUN], new AbortController().signal, () => {}).catch((error: unknown) => error)).toBeInstanceOf(Endless);
    await Bun.sleep(50);
    expect(gone).toBe(true);
    await server.stop(true);
  });

  test('is asked for again in a worker’s part, and leaves nothing of itself', async () => {
    let asks = 0;
    let heard = '';
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Lenses', task: 'Compare lenses', difficulty: 2 });
        if (has(tools, 'plan')) return call('plan', { parts: ['Lenses'] });
        if (has(tools, 'ask_person') && ++asks === 1) {
          write('Sharp, sharp, sharp');
          throw new Endless();
        }
        if (asks === 2 && !heard) heard = String(turns.at(-1)!.content);
        return write('Take the 35.');
      }),
    );
    home.say('Compare my lenses.');
    await home.idle();
    expect(wholePiece(home.workers.all()[0]!)).toContain('Take the 35.');
    expect(wholePiece(home.workers.all()[0]!)).not.toContain('Sharp, sharp');
    expect(heard).toContain('without coming to an end');
  });
});
