import { afterEach, describe, expect, test } from 'bun:test';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tool, Turn } from '../src/model.ts';
import { asksAboutCode } from '../src/workers.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

describe('a question about code', () => {
  test('counts as one when reading the code answers it', () => {
    for (const words of [
      'How does tide-times work out the next high water?',
      'how does tide-times work out the next high water',
      'Hey, where is the version number set in Maple?',
      'What does the update function do?',
      'Which file has the colours of the buttons?',
      'Does the boat use metres or feet?',
      'Is there a test for the tide table?',
      'Why does the hull have two lengths?',
      'How does the boat decide which sails a trip needs?',
      'In my tide-times project, how does it work out the next high water?',
      'In tide-times how is the next high water worked out?',
      'Hey, in the boat’s code: where is the length set?',
      'Where does it check that a yes was typed and not spoken?',
    ])
      expect([words, asksAboutCode(words)]).toEqual([words, true]);
  });

  test('is work like any other when it could be a wish or a fault, or something has to be run', () => {
    for (const words of [
      'Can you make the header blue?',
      'Could the header be blue?',
      'Fix the version number.',
      'Where is the version set, and change it to 2.',
      'Where is the version set? Make it 2.',
      'How about a dark mode?',
      'What if the header was blue?',
      'Is it possible to have a dark mode?',
      'Why is the version wrong?',
      'Why doesn’t the button work?',
      'What I want is a blue header',
      'What should the title be?',
      'How long does the check take?',
      'Does it compile?',
      'Have a worker look at the version.',
      'Do the tests pass?',
      'In my tide-times project, can you make the header blue?',
      'In my tide-times project, fix the version number.',
      'In my tide-times project, why is the version wrong?',
      'In the boat the sail is red, why is that?',
      'In my boat project, how about a dark mode?',
      'Why is the header red and not blue?',
      'Where does it not work?',
      'What is not saved?',
    ])
      expect([words, asksAboutCode(words)]).toEqual([words, false]);
  });
});

describe.skipIf(!canShut())('a question about a project', () => {
  type Works = (turns: Turn[], tools: Tool[], write: (text: string) => void) => ReturnType<typeof call> | void;

  /** A boat with a worker for it. `asked` is what each request to the model was for. */
  const boat = (handOff: object, works: Works, forms: string[] = []) => {
    const within = realpathSync(folder());
    const at = join(within, 'boat');
    const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-C', at, ...args]);
    Bun.spawnSync(['git', 'init', '-q', '-b', 'main', at]);
    writeFileSync(join(at, 'hull.ts'), 'export const length = 12;\n');
    writeFileSync(join(at, 'sail.ts'), 'export const area = 30;\n');
    git('add', '-A');
    git('commit', '-qm', 'Start');
    const data = folder();
    const asked: string[] = [];
    const home = openWith(
      scripted(async (turns, write, _, tools) => {
        if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('A worker has it.') : call('hand_off', { ask_first: '', title: 'The hull', difficulty: 3, needs: ['project:boat'], ...handOff });
        const form = ['plan', 'choose_files', 'revise', 'check', 'ask_first'].find((name) => has(tools, name));
        if (form) return asked.push(form), call(form, { parts: ['One', 'Two', 'Three', 'Four'], change: ['hull.ts'], make: [], read: [], rewrite: [], problems: [], confirmed: [], question: '' });
        const shorter = JSON.stringify(turns.at(-1)).includes('The work is finished');
        asked.push(shorter ? 'shorten' : has(tools, 'write_file') ? 'work' : 'look');
        if (shorter) forms.push(String(turns.at(-1)!.content));
        return shorter ? write('The hull is 14 long now.') : works(turns, tools, write);
      }),
      data,
      { options: { projects: { copies: join(data, 'copies'), within: [within] } } },
    );
    const add = () => home.handle(new Request('http://home/projects', { method: 'POST', body: JSON.stringify({ folder: at }) }), '/projects', { id: 'mac', mayConnect: true });
    return { home, asked, add };
  };
  const answer = 'The length is set in hull.ts, and it is 12.';

  test('is answered in one go, with the likeliest files in view and nothing to change them with', async () => {
    const seen: string[] = [];
    const { home, asked, add } = boat({ task: 'Find out where the length of the hull is set' }, (turns, _, write) => (seen.push(String(turns.at(-1)!.content)), write(answer)));
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    expect(asked).toEqual(['look']);
    expect(seen[0]).toContain('FILE: hull.ts\nexport const length = 12;');
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', role: 'set', summary: answer, approval: null, basis: 'Answered from a copy of the project’s code. Nothing was run to test it.' });
    expect(home.workers.all()[0]!.parts).toHaveLength(1);
  });

  test('with a long answer gets a short one without advice', async () => {
    const forms: string[] = [];
    const { home, asked, add } = boat({ task: 'Find out where the length of the hull is set' }, (_, __, write) => write(`${answer} `.repeat(40)), forms);
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    expect(asked).toEqual(['look', 'shorten']);
    expect(forms[0]).toContain('Don’t advise anything');
  });

  test('that takes long is answered from what was found, and a call written as words is never the answer', async () => {
    const [last, given]: [string[], number[]] = [[], []];
    const { home, asked, add } = boat({ task: 'Find out where the length of the hull is set' }, (turns, tools, write) => {
      given.push(tools.length);
      if (tools.length) return call('search_files', { words: `length ${given.length}` });
      last.push(String(turns.at(-1)!.content));
      return write(last.length === 1 ? '<tool_call>{"name": "read_file", "arguments": {"path": "hull.ts"}}</tool_call>' : answer);
    });
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    expect(last).toHaveLength(2);
    expect(last[0]).toContain('your tools are put away');
    expect(asked.filter((what) => what !== 'look')).toEqual([]);
    expect(home.workers.all()[0]).toMatchObject({ state: 'done', summary: answer });
  });

  test('that never gets an answer says so', async () => {
    const { home, add } = boat({ task: 'Find out where the length of the hull is set' }, (_, __, write) => write('{"name": "read_file", "arguments": {"path": "hull.ts"}}'));
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    expect(home.workers.all()[0]!.summary).toStartWith('I read through the code for this and didn’t get to a clear answer.');
  });

  test('that turns into a change gets a step of its own, with everything a change has', async () => {
    const { home, asked, add } = boat({ task: 'Find out where the length of the hull is set' }, (turns, tools, write) => {
      const done = turns.some(({ role }) => role === 'tool');
      if (!done && !has(tools, 'write_file')) return write(answer);
      return done ? write('The hull is 14 long now.') : call('write_file', { path: 'hull.ts', text: 'export const length = 14;\n' });
    });
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    const { id } = home.workers.all()[0]!;
    asked.length = 0;
    home.workers.tell(id, home.store.post({ place: id, author: 'main', text: 'Make it 14.' }));
    await home.idle();
    const worker = home.workers.get(id)!;
    expect(asked).toContain('work');
    expect(worker.parts.map(({ text }) => text)).toEqual([answer, expect.stringContaining('14')]);
    expect(worker).toMatchObject({ state: 'needs_you', asks: 'Save this change to 1 file in boat?' });
    expect(home.workers.detailOf(id, worker.approval!.id)).toContain('+export const length = 14;');
  });

  test('that says where to look first is answered in one go too', async () => {
    const { home, asked, add } = boat({ task: 'Find out where the length of the hull is set' }, (_, __, write) => write(answer));
    await add();
    home.say('In my boat project, where is the length of the hull set?');
    await home.idle();
    expect(asked).toEqual(['look']);
  });

  test('that takes more than one look still rests on the code, when a worker may only look', async () => {
    const { home, asked, add } = boat({ task: 'Find out why the hull is the wrong length' }, (_, __, write) => write(answer));
    await add();
    await home.handle(new Request('http://home/everywhere/role', { method: 'PUT', body: JSON.stringify({ role: 'look' }) }), '/everywhere/role', { id: 'mac', mayConnect: true });
    home.say('Why is the hull the wrong length in the boat?');
    await home.idle();
    expect(asked[0]).toBe('plan');
    expect(home.workers.all()[0]!.basis).toStartWith('Answered from a copy of the project’s code.');
  });

  test('is work like any other when Chat hands over a change', async () => {
    const { home, asked, add } = boat({ task: 'Fix the length of the hull' }, (_, __, write) => write('Nothing to do.'));
    await add();
    home.say('Where is the length of the hull set in the boat?');
    await home.idle();
    expect(asked[0]).toBe('plan');
  });
});
