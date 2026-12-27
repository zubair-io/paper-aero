import { afterEach, describe, expect, test } from 'bun:test';
import type { Ask, Capability } from '../src/capability.ts';
import { call, cleanUp, everything, given, has, openWith, scripted, until, type Script } from './help.ts';

afterEach(cleanUp);

/** Switches in a house that isn't there. */
function house(more: Partial<Ask> = {}) {
  const done: Record<string, unknown>[] = [];
  const lights: Capability = {
    name: 'home',
    summary: 'switch the lights at home',
    about: 'You can switch lights.',
    tools: [{ type: 'function', function: { name: 'switch_light', description: 'Switches a light.', parameters: {} } }],
    acts: ['switch_light'],
    isPrivate: true,
    readsOutside: false,
    doing: () => 'Looking at the lights',
    needsYes: async (_tool, input) => ({ question: `Turn on ${input['light']}?`, detail: `light: ${input['light']}`, mind: [], yes: 'Turn it on', no: 'Not now', input, ...more }),
    use: async (_tool, input, { approved }) => (approved ? (done.push(input), `${input['light']} is on now.`) : 'Nothing was done.'),
  };
  return { lights, done };
}

const handsOver: Script = async (turns, say, _signal, tools) => {
  if (has(tools, 'hand_off')) {
    if (turns.at(-1)!.role === 'tool') return say('Subject: Lights\n\nI’m getting that ready.');
    return call('hand_off', { ask_first: '', title: 'Kitchen light', task: 'Turn on the kitchen light', difficulty: 3, needs: ['home'] });
  }
  if (turns.at(-1)!.role === 'tool') return say('The kitchen light is on now.');
  return call('switch_light', { light: 'the kitchen light' });
};

describe('one thing to be done', () => {
  test('is asked with nothing before it, done once after a yes, and reported as it is', async () => {
    const { lights, done } = house();
    const asked: string[][] = [];
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        asked.push(tools.map((tool) => tool.function.name));
        return handsOver(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [lights] },
    );
    home.say('Can you turn on the kitchen light?');
    await until('it asks', () => home.workers.all()[0]?.approval);
    const { id, approval } = home.workers.all()[0]!;
    expect(approval!.question).toBe('Turn on the kitchen light?');
    expect(done).toEqual([]);
    home.workers.decide(id, approval!.id, true);
    await until('it is done', () => home.workers.get(id)?.state === 'done');
    expect(done).toEqual([{ light: 'the kitchen light' }]);
    expect(home.workers.get(id)!.summary).toBe('The kitchen light is on now.');
    expect(asked.flat()).not.toContain('plan');
    expect(asked.flat()).not.toContain('check');
  });

  test('is asked with the button, also when the task says to ask them', async () => {
    const { lights } = house();
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (has(tools, 'hand_off') && turns.at(-1)!.role !== 'tool') return call('hand_off', { ask_first: '', title: 'Kitchen light', task: 'Turn on the kitchen light. Ask the user to confirm.', difficulty: 3, needs: ['home'] });
        if (has(tools, 'ask_first')) return call('ask_first', { question: 'Confirm: turn on the kitchen light?' });
        return handsOver(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [lights] },
    );
    home.say('Turn on the kitchen light');
    await until('it asks', () => home.workers.all()[0]?.state === 'needs_you');
    expect(home.workers.all()[0]!.approval?.question).toBe('Turn on the kitchen light?');
  });

  test('is only a look-up when they only ask about it', () => {
    const { lights } = house();
    const { workers } = openWith(null, undefined, { capabilities: [lights] });
    const isOrder = (words: string, can = ['home']) => workers.isOrder({ can, words });
    expect(isOrder('Turn on the kitchen light')).toBe(true);
    expect(isOrder('Could you dim the lamp to 20%?')).toBe(true);
    expect(isOrder('Draft a reply to Ann saying I turned off the light')).toBe(false);
    expect(isOrder('Which lights did I turn on?')).toBe(false);
    expect(isOrder('Is the door locked?')).toBe(false);
    expect(isOrder('Turn on the kitchen light', [])).toBe(false);
  });

  test('that is sensitive takes more than a written yes', async () => {
    const { lights, done } = house({ sensitive: true });
    const home = openWith(scripted(handsOver), undefined, { capabilities: [lights], options: { confirm: async () => true } });
    home.say('Turn on the kitchen light');
    await until('it asks', () => home.workers.all()[0]?.approval);
    const { id, approval } = home.workers.all()[0]!;
    expect(approval!.confirm).toBe(true);
    expect(home.workers.decide(id, approval!.id, true)).toBe(false);
    home.say('yes', [], id);
    await home.chat.idle();
    expect(done).toEqual([]);
  });

  test('that is sensitive isn’t done where nobody can confirm it', async () => {
    const { lights, done } = house({ sensitive: true });
    const told: string[] = [];
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (!has(tools, 'hand_off')) told.push(String(turns.at(-1)!.content));
        return handsOver(turns, say, signal, tools);
      }),
      undefined,
      { capabilities: [lights] },
    );
    home.say('Turn on the kitchen light');
    await until('it ends', () => home.workers.all()[0]?.state === 'done');
    expect(done).toEqual([]);
    expect(told.at(-1)).toContain('confirmed with a passkey');
  });
});

describe('what the main conversation says of it', () => {
  test('an answer that says it does something without a worker is put right first', async () => {
    const { lights } = house();
    let corrected = '';
    const home = openWith(
      scripted(async (turns, say, _signal, tools) => {
        if (!has(tools, 'hand_off')) return;
        const last = String(turns.at(-1)!.content);
        if (!last.startsWith('(Not from them')) return say('Subject: Pizza\n\nOrdering is easy. I’m sending the order now.');
        corrected = last;
        return say('Subject: Pizza\n\nI can’t send orders from here.');
      }),
      undefined,
      { capabilities: [lights] },
    );
    const { id } = home.say('Send my usual order to the pizza place');
    await home.chat.idle();
    expect(corrected).toContain('nothing outside this conversation was done');
    expect(home.store.answerTo(id)!.text).toBe('I can’t send orders from here.');
  });

  test('nobody reads that it is being done while it waits for a yes', async () => {
    const { lights } = house();
    const home = openWith(
      scripted(async (turns, say, signal, tools) => {
        if (!has(tools, 'hand_off')) return handsOver(turns, say, signal, tools);
        if (turns.at(-1)!.role !== 'tool') say('Subject: Lights\n\nTurning on the kitchen light — handing that to a worker.');
        return turns.at(-1)!.role === 'tool' ? say('Subject: Lights\n\nTwo answers:\n\n- 7 times 8 is 56.\n- 8 times 7 is too.\n\nYou’ll see exactly what would be switched, and nothing happens before you say yes.') : handsOver(turns, () => {}, signal, tools);
      }),
      undefined,
      { capabilities: [lights] },
    );
    const answerTo = async (text: string) => {
      const { id } = home.say(text);
      await home.chat.idle();
      return home.store.answerTo(id)!.text;
    };
    expect(await answerTo('Turn on the kitchen light')).toMatch(/^I’m getting that ready\./);
    expect(await answerTo('Turn on the kitchen light. What is 7 times 8?')).toMatch(/^Two answers:\n\n- 7 times 8 is 56\.\n- 8 times 7 is too\.\n\nI’m getting that ready\.[^\n]*$/);
  });

  test('a request to save a note isn’t waved off', async () => {
    const { lights } = house();
    let corrected = false;
    const home = openWith(
      scripted(async (turns, say, _signal, tools) => {
        if (!has(tools, 'hand_off')) return;
        corrected ||= String(turns.at(-1)!.content).startsWith('(Not from them');
        return say(`Subject: Roofer\n\n${corrected ? 'Which notebook should it go in?' : 'Got it.'}`);
      }),
      undefined,
      { capabilities: [lights] },
    );
    const { id } = home.say('Save as a note: call the roofer in March');
    await home.chat.idle();
    expect(home.store.answerTo(id)!.text).toBe('Which notebook should it go in?');
  });

  test('a written yes is answered at once, and before what came of it', async () => {
    const { lights, done } = house();
    const home = openWith(scripted(handsOver), undefined, { capabilities: [lights] });
    home.say('Turn on the kitchen light');
    await until('it asks', () => home.workers.all()[0]?.approval);
    await home.chat.idle();
    const { id } = home.say('yes');
    expect(home.store.answerTo(id)!.text).toBe('Doing that now.');
    await until('it is done', () => home.workers.all()[0]!.state === 'done');
    expect(done).toHaveLength(1);
  });

  test('it hears whether the worker can change anything', async () => {
    const { lights } = house();
    const { acts: _, ...looks } = lights;
    const heard = async (capability: Capability) => {
      let result = '';
      const home = openWith(
        everything(async (turns, say, signal, tools) => {
          if (has(tools, 'hand_off') && turns.at(-1)!.role === 'tool') result = String(turns.at(-1)!.content);
          return handsOver(turns, say, signal, tools);
        }),
        undefined,
        { capabilities: [capability] },
      );
      home.say('Turn on the kitchen light. What is 7 times 8?');
      await until('it started', () => result);
      return result;
    };
    expect(await heard(lights)).toContain('getting it ready');
    expect(await heard(looks)).toContain('changes nothing');
  });

  test('its rules say that only what is listed can be done', async () => {
    let rules = '';
    const home = openWith(scripted(async (turns, say, _signal, tools) => (has(tools, 'hand_off') && (rules = given(turns)), say('Subject: Hi\n\nHello.'))), undefined, { capabilities: [house().lights] });
    home.say('Hello');
    await home.chat.idle();
    expect(rules).toContain('Only what the workers can do');
    expect(rules).toContain('switch the lights at home');
  });
});
