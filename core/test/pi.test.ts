import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ModelError, TooLong, Unreadable, type Tool, type Turn } from '../src/model.ts';
import type { Capability, House } from '../src/capability.ts';
import { openDoor } from '../src/door.ts';
import type { OtherHarness, Step } from '../src/harness.ts';
import { pi } from '../src/pi.ts';
import { SteppedAside } from '../src/lane.ts';
import { canShut } from '../src/workshop.ts';
import { call, cleanUp, folder, gate, has, openWith, scripted, until } from './help.ts';

afterEach(cleanUp);

/** Speaks as Pi does, with one tool, for where Pi isn't installed. */
const STAND_IN = `const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const { baseUrl, apiKey } = JSON.parse(readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json', 'utf8')).providers.home;
const messages = [{ role: 'system', content: 'You are Pi.' }];
let child = null, stopped = false;
const tools = ['bash'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } }));
async function work(message) {
  messages.push({ role: 'user', content: [{ type: 'text', text: message }] });
  for (stopped = false; !stopped; ) {
    say({ type: 'turn_start' });
    const response = await fetch(baseUrl + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + apiKey }, body: JSON.stringify({ model: 'model', stream: true, messages, tools }) });
    const chunks = (await response.text()).split('\\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));
    const wrong = chunks.find(({ error }) => error)?.error.message;
    const { content = '', tool_calls: calls = [] } = chunks[0].choices?.[0].delta ?? {};
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: content }], stopReason: wrong ? 'error' : chunks[1].choices[0].finish_reason, errorMessage: wrong } });
    messages.push({ role: 'assistant', content, tool_calls: calls });
    if (!calls.length) break;
    for (const { id, function: { name, arguments: args } } of calls) {
      say({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: JSON.parse(args) });
      const { code, text } = await new Promise((done) => {
        let text = '';
        child = spawn('/bin/sh', ['-c', JSON.parse(args).command + ' 2>&1']);
        child.stdout.on('data', (more) => (text += more));
        child.on('close', (code) => done({ code, text }));
      });
      const said = code ? text + '\\n\\nCommand exited with code ' + code : text;
      say({ type: 'tool_execution_end', toolCallId: id, toolName: name, result: { content: [{ type: 'text', text: said }] }, isError: code !== 0 });
      messages.push({ role: 'tool', tool_call_id: id, content: said });
    }
  }
  say({ type: 'agent_settled', aborted: stopped });
}
let rest = '';
process.stdin.on('data', (bytes) => {
  const lines = (rest + bytes).split('\\n');
  rest = lines.pop();
  for (const line of lines.map((line) => JSON.parse(line))) {
    if (line.type === 'abort') (stopped = true), child?.kill('SIGKILL');
    else say({ type: 'response', command: 'prompt', success: true }), void work(line.message);
  }
});
`;

function standIn(): string {
  const at = realpathSync(folder());
  const command = join(at, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  mkdirSync(dirname(command), { recursive: true });
  writeFileSync(command, STAND_IN);
  return at;
}

/** The real one too, where PI_HERE says where it is. */
const PLACES = [['a stand-in', standIn], ...(process.env['PI_HERE'] ? [['Pi itself', () => process.env['PI_HERE']!] as const] : [])] as [string, () => string][];

const git = (at: string, ...args: string[]) => {
  const { success, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
};

function project(): string {
  const at = join(realpathSync(folder()), 'sums');
  mkdirSync(at);
  writeFileSync(join(at, 'package.json'), JSON.stringify({ scripts: { test: 'bun test.ts' } }));
  writeFileSync(join(at, 'add.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  writeFileSync(join(at, 'test.ts'), "import { add } from './add.ts';\nif (add(1, 2) !== 3) throw new Error('add is ' + add(1, 2));\n");
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  return at;
}

type Act = (turns: Turn[], n: number, signal: AbortSignal) => ReturnType<typeof call> | string | Promise<string>;

function open(place: string, act: Act, parts = ['Turn it round'], capabilities: Capability[] = [], harnesses = [pi(place)]) {
  const at = project();
  const heard: { turns: Turn[]; tools: Tool[] }[] = [];
  const needs = ['project:sums', ...capabilities.map(({ name }) => name)];
  const model = scripted(async (turns, write, signal, tools) => {
    if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Adding', task: 'Turn adding round', difficulty: 2, needs });
    if (has(tools, 'plan')) return call('plan', { parts });
    if (has(tools, 'choose_files')) return call('choose_files', { change: ['add.ts'], make: [], read: [] });
    if (!has(tools, 'bash')) {
      const now = textOf(turns.slice(-1));
      return write(now.includes('Your tool calls keep coming out broken') ? 'FILE: note.md\nabout adding\nEND FILE\n' : now.includes('write the record') ? 'Written down.' : 'It is there.');
    }
    heard.push({ turns: structuredClone(turns), tools });
    const does = await act(turns, heard.length, signal);
    return typeof does === 'string' ? write(does) : { ...does, tokensIn: 900, tokensOut: 20 };
  });
  const home = openWith(model, folder(), { capabilities, options: { projects: { copies: join(folder(), 'copies'), listed: [at] }, harnesses } });
  home.desk.changeModel(home.desk.models()[0]!.id, { context: 8_192 });
  const { id } = home.projects.all()[0]!;
  return { at, home, heard, id, worker: () => home.workers.all()[0]! };
}

const bash = (command: string) => call('bash', { command });
const textOf = (turns: Turn[]) => turns.map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content))).join('\n');

describe.skipIf(!canShut())('another harness', () => {
  describe.each(PLACES)('with %s', (_, place) => {
    test('does the step shut in, and all around it stays the same', async () => {
      const outside = join(realpathSync(folder()), 'secret.txt');
      writeFileSync(outside, 'do not read');
      const { at, home, heard, id, worker } = open(place(), (turns, n) => {
        if (n === 1) return bash("sed -i.bak 's/a + b/b + a/' add.ts && rm add.ts.bak");
        if (n === 2) return bash(`cat ${outside}; echo changed > ${outside}; echo changed > ${at}/add.ts; env; curl -sm 2 http://example.com || echo no way out; exit 3`);
        return 'All done.';
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();

      expect(textOf(heard[0]!.turns)).toContain('Do step 1 now, "Turn it round"');
      expect(textOf(heard[0]!.turns)).toContain('To change: `add.ts`');
      const saw = String(heard[2]!.turns.at(-1)!.content);
      expect(saw).toContain('no way out');
      expect(saw).not.toContain('do not read');
      expect(saw).not.toContain('model.example');
      expect(readFileSync(outside, 'utf8')).toBe('do not read');
      expect(heard).toHaveLength(3);

      const { state, parts, approval } = worker();
      expect(state).toBe('needs_you');
      expect(parts[0]!.state).toBe('done');
      expect(parts[0]!.text).toStartWith('Written down.');
      expect(parts[0]!.text).toContain('2 commands, 1 failed');
      expect(parts[0]!.text).toContain('failed with 3');
      expect(parts[0]!.text).toContain('Files that changed: `add.ts`');
      expect(parts[0]!.text).toContain('and it passed');
      expect(home.workers.detailOf(worker().id, approval!.id)).toContain('+export const add = (a: number, b: number) => b + a;');
      expect(approval!.mind.join('\n')).toContain('The last command it ran failed with 3');
      expect(readFileSync(join(at, 'add.ts'), 'utf8')).toContain('a + b');
    }, 60_000);

    test('gets what broke, and puts it right', async () => {
      const { home, heard, id, worker } = open(place(), (_turns, n) => {
        if (n === 1) return bash("sed -i.bak 's/a + b/a - b/' add.ts && rm add.ts.bak");
        if (n === 3) return bash("sed -i.bak 's/a - b/b + a/' add.ts && rm add.ts.bak");
        return 'Turned round.';
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      expect(textOf(heard[2]!.turns)).toContain('add is -1');
      expect(worker().parts[0]!.text).toContain('and it passed');
    }, 60_000);

    test('is stopped with the work, and leaves nothing running', async () => {
      const mark = `${Math.floor(Math.random() * 1e6) + 1e6}`;
      const { home, id, worker } = open(place(), () => bash(`echo > going; sleep ${mark}`));
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      const running = () => Bun.spawnSync(['pgrep', '-f', `sleep ${mark}`]).stdout.toString().trim() !== '';
      await until('it runs', running, 30_000);
      home.workers.stop(worker().id);
      await home.idle();
      await until('it is gone', () => !running());
      expect(worker().state).toBe('stopped');
    }, 60_000);

    test('shortens what it has in mind when the model says it is too much', async () => {
      const { home, heard, id, worker } = open(place(), (_turns, n) => {
        if (n <= 3) return bash(`echo ${n} >> note.md; seq 1 1500`);
        if (n === 4) throw new TooLong();
        return 'Written.';
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      if (place !== standIn) expect(textOf(heard[4]!.turns).length).toBeLessThan(textOf(heard[3]!.turns).length);
      expect(worker().parts[0]!.state).toBe('done');
    }, 60_000);

    test('writes a file in words when its calls come out broken, and goes on after an answer that was cut off', async () => {
      const { home, heard, id, worker } = open(place(), (turns, n) => {
        const now = textOf(turns.slice(-1));
        if (now.includes('Go on with this step')) return { cut: true };
        if (now.includes('You ran out of room')) return bash('cat note.md');
        if (n <= 2) throw new Unreadable();
        return 'All done.';
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      expect(heard.map(({ tools }) => tools.length > 0)).toEqual([true, true, true, true, true]);
      const { text, state } = worker().parts[0]!;
      expect(state).toBe('done');
      expect(text).toStartWith('Written down.');
      expect(text).toContain('`cat note.md` worked');
      expect(text).toContain('Files that changed: `note.md`');
    }, 60_000);

    test('writes in words when a call breaks for want of room with nothing left to shorten', async () => {
      const { home, id, worker } = open(place(), (turns, n) => {
        if (textOf(turns.slice(-1)).includes('Go on with this step')) return 'All done.';
        throw n < 30 ? new Unreadable() : new Error('It never asked for words.');
      });
      home.projects.use(id, 'pi');
      home.say(`Turn adding round. ${'x'.repeat(9_000)}`);
      await home.idle();
      expect(worker().parts[0]!.state).toBe('done');
      expect(worker().parts[0]!.text).toContain('Files that changed: `note.md`');
    }, 60_000);

    test('calls that break now and then in a long step don’t end it', async () => {
      const { home, heard, id, worker } = open(place(), (_turns, n) => {
        if (n > 24) return 'All done.';
        if (n % 3) throw new Unreadable();
        return bash(`echo ${n} >> note.md`);
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      expect(heard).toHaveLength(25);
      expect(worker().parts[0]!.state).toBe('done');
      expect(worker().parts[0]!.text).toStartWith('Written down.');
    }, 60_000);

    test('a command that asks the model by itself can’t go on for ever', async () => {
      const ask = `const { baseUrl, apiKey } = JSON.parse(require('fs').readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json', 'utf8')).providers.home;
for (let i = 0; i < 90; i++) { const { status } = await fetch(baseUrl + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + apiKey }, body: '{"messages":[],"tools":[{"type":"function","function":{"name":"bash"}}]}' }); if (status !== 200) { console.log(i, status); break; } }`;
      const { home, heard, id, worker } = open(place(), (_turns, n) => (n === 1 ? bash(`cat > "$TMPDIR/ask.mjs" <<'END'\nimport { createRequire } from 'node:module';\nconst require = createRequire('/');\n${ask}\nEND\nbun "$TMPDIR/ask.mjs"`) : 'Yes.'));
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      expect(heard).toHaveLength(60);
      expect(worker().parts[0]!.text).toStartWith('This step isn’t finished.');
    }, 60_000);

    test('a model that can’t be reached is tried again, and sends nothing of it to the harness as an answer', async () => {
      const { home, heard, id, worker } = open(place(), (_turns, n) => {
        if (n === 1) throw new ModelError('The model is busy.', true);
        return n === 2 ? bash('echo x > note.md') : 'Written.';
      });
      home.projects.use(id, 'pi');
      home.say('Turn adding round.');
      await home.idle();
      expect(worker().parts[0]!.text).toStartWith('Written down.');
      expect(textOf(heard[1]!.turns)).toContain('You were interrupted in this step');
    }, 60_000);
  });

  describe('comes back', () => {
    /** With a made-up Pi: `before` happens while the copy is made, and `guide` while what it should know is gathered. */
    const take = (stop: AbortController, { before, guide, start }: { before?: () => void; guide?: () => void; start: () => ReturnType<House['start']> }) => {
      const project = {
        house: async () => (before?.(), { start, ran: () => {}, longestMs: 20 }),
        doing: () => '',
        now: async () => (guide?.(), await Bun.sleep(5), ''),
      } as unknown as Capability;
      return pi(standIn()).take({ worker: { id: 'worker', parts: [{ title: 'Try' }] }, position: 0, doing: '', given: [project], files: null, held: null, answers: [], words: { add: () => {}, backTo: () => {} }, now: () => {}, brief: () => 'Try it', model: { context: 8_192, ask: async () => ({ toolCalls: [] }) }, most: 5, signal: stop.signal } as unknown as Step);
    };
    const running = (tell: (message: object, hear: (line: string) => void, over: (last: string) => void) => void = () => {}) => {
      const { promise, resolve } = Promise.withResolvers<string>();
      let hear = (_: string) => {};
      return { tell: (message: object) => tell(message, hear, resolve), listen: (each: typeof hear) => ((hear = each), promise), end: () => resolve('') };
    };

    test('when it’s stopped while the copy is made, without starting', async () => {
      const stop = new AbortController();
      let started = false;
      await expect(take(stop, { before: () => stop.abort(new Error('stopped')), start: () => ((started = true), running()) })).rejects.toThrow('stopped');
      expect(started).toBe(false);
    });

    test('when it’s stopped before it was told anything', async () => {
      const stop = new AbortController();
      await expect(take(stop, { guide: () => stop.abort(new Error('stopped')), start: () => running() })).rejects.toThrow('stopped');
    });

    test('when Pi ends before it was told anything', async () => {
      const broken = () => ({ ...running(), listen: async () => 'Needs a newer version' });
      await expect(take(new AbortController(), { start: broken })).rejects.toThrow('Pi stopped by itself. The last it said: Needs a newer version');
    });

    test('from a command that runs for longer than the project allows', async () => {
      const told: Record<string, unknown>[] = [];
      const slow = () => running((message, hear) => {
        told.push(message as Record<string, unknown>);
        const say = (event: object) => hear(JSON.stringify(event));
        if (told.length === 1) say({ type: 'tool_execution_start', toolCallId: '1', toolName: 'bash', args: { command: 'make all' } });
        else say({ type: 'agent_settled' });
      });
      expect(await take(new AbortController(), { start: slow })).toMatchObject({ how: 'finished' });
      expect(told[1]).toEqual({ type: 'abort' });
      expect(told[2]!['message']).toContain('so it was stopped: make all');
    });

    test('when Pi ends between two things it’s told', async () => {
      let told = 0;
      const once = () => running((_message, hear, over) => {
        if (++told > 1) return;
        hear(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }));
        over('Gone');
        hear(JSON.stringify({ type: 'agent_settled' }));
      });
      await expect(take(new AbortController(), { start: once })).rejects.toThrow('The last it said: Gone');
    });
  });

  test('an install that can’t run fails the step with what it said, and nothing hangs', async () => {
    const place = standIn();
    writeFileSync(join(place, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'), "console.error('Needs a newer version'); process.exit(1);");
    const { home, heard, id, worker } = open(place, () => 'No.');
    home.projects.use(id, 'pi');
    home.say('Turn adding round.');
    await home.idle();
    expect(heard).toHaveLength(0);
    expect(worker()).toMatchObject({ state: 'failed', error: expect.stringContaining('Needs a newer version') });
  }, 60_000);

  test('a folder it can’t clear away changes nothing about the step', async () => {
    const { home, id, worker } = open(standIn(), (_turns, n) => (n === 1 ? bash('mkdir -p "$HOME/kept/in" && chmod 500 "$HOME/kept" && echo x > note.md') : 'Done.'));
    home.projects.use(id, 'pi');
    home.say('Turn adding round.');
    await home.idle();
    expect(worker().parts[0]).toMatchObject({ state: 'done', text: expect.stringContaining('`note.md`') });
  }, 60_000);

  test('leaves a step that needs more than it can use to Paper Aero’s own way, and says so', async () => {
    const calendar = { name: 'calendar', label: 'Calendar', summary: 'see the calendar', about: 'You can see the calendar.', tools: [], readsOutside: false, isPrivate: true, doing: () => '', use: async () => '' } satisfies Capability;
    const { home, heard, id, worker } = open(standIn(), () => 'No.', undefined, [calendar]);
    home.projects.use(id, 'pi');
    home.say('Turn adding round.');
    await home.idle();
    expect(heard).toHaveLength(0);
    expect(worker().parts[0]!.text).toContain('(Paper Aero did this step itself, because Pi can’t use Calendar.)');
  });

  test('asks nothing any more once the work was stopped', async () => {
    const { opened, open: begun } = gate();
    const slow: OtherHarness = {
      id: 'slow',
      label: 'Slow',
      about: '',
      why: null,
      take: ({ position, signal }) => {
        begun();
        return new Promise((done) => signal.addEventListener('abort', () => done({ how: 'asks', question: 'Which way?', held: { position, turns: [], call: '', result: null, replies: [] } })));
      },
    };
    const { home, id, worker } = open('/nowhere', () => 'No.', undefined, [], [slow]);
    home.projects.use(id, 'slow');
    home.say('Turn adding round.');
    await opened;
    home.workers.stop(worker().id);
    await home.idle();
    expect(worker()).toMatchObject({ state: 'stopped', asks: null });
  });

  test('is only used where the person picked it, and never swapped without a word', async () => {
    const { home, heard, id, worker } = open('/nowhere/at/all', () => 'No.');
    const put = (harness: string) => home.handle(new Request(`http://home/projects/${id}/harness`, { method: 'PUT', body: JSON.stringify({ harness }) }), `/projects/${id}/harness`, { id: 'me', name: 'Me', mayConnect: true } as never);
    expect((await put('pi')).status).toBe(400);
    home.projects.use(id, 'pi');
    home.say('Turn adding round.');
    await home.idle();
    expect(heard).toHaveLength(0);
    expect(worker().state).toBe('failed');
    expect(worker().error).toContain('Pi isn’t at /nowhere/at/all');
    expect((await put('')).status).toBe(200);
    expect(home.projects.all()[0]!.harness).toBe('');
  });
});

describe('the way to the model', () => {
  const at = join(realpathSync(folder()), 'model');
  const send = (key: string, body: object, path = '/v1/chat/completions') =>
    fetch(`http://door${path}`, { unix: at, method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) } as RequestInit);

  test('a call that broke when little room was left counts as too much sent, once for one answer', async () => {
    mkdirSync(dirname(at), { recursive: true });
    let asked = 0;
    let works = false;
    const door = openDoor({ context: 8_192, ask: async (_turns, tools) => {
      asked++;
      if (tools.length && !works) throw new Unreadable();
      return { toolCalls: [], tokensIn: 5, tokensOut: 1 };
    } }, at, 20);
    const tools = [{ type: 'function', function: { name: 'write', parameters: { type: 'object' } } }];
    const say = async (length: number, more: object = { tools }) => (await (await send(door.pass, { messages: [{ role: 'user', content: 'x'.repeat(length) }], ...more })).text()).includes('context_length_exceeded');
    try {
      expect(await say(100)).toBe(false);
      expect(asked).toBe(2);
      expect(door.trouble).toBeInstanceOf(Unreadable);
      expect(await say(12_000)).toBe(true);
      expect(asked).toBe(3);
      expect(door.trouble).toBeInstanceOf(Unreadable);
      await say(100, {});
      expect(await say(12_000)).toBe(false);
      works = true;
      await say(12_000);
      works = false;
      expect(await say(12_000)).toBe(true);
    } finally {
      door.close();
    }

    const big = openDoor({ context: 200_000, ask: async () => { throw new Unreadable(); } }, at, 20);
    const tellsBig = async (length: number) => (await (await send(big.pass, { messages: [{ role: 'user', content: 'x'.repeat(length) }], tools })).text()).includes('context_length_exceeded');
    try {
      expect(await tellsBig(250_000)).toBe(false);
      expect(await tellsBig(560_000)).toBe(true);
    } finally {
      big.close();
    }
  });

  test('opens with its own key only, and passes on nothing but the conversation', async () => {
    const heard: Turn[][] = [];
    mkdirSync(dirname(at), { recursive: true });
    let n = 0;
    const given: Tool[][] = [];
    const door = openDoor({ context: 8_192, ask: async (turns, tools, _signal, onText) => {
      heard.push(turns);
      given.push(tools);
      onText('half');
      if (++n === 1) throw new SteppedAside();
      if (n === 3) throw new TooLong();
      if (n === 4) throw new ModelError('Gone.', true);
      return { toolCalls: [], tokensIn: 5, tokensOut: 1, cut: true };
    } }, at, 4);
    try {
      const messages = [{ role: 'developer', content: [{ type: 'text', text: 'Rules' }], cache: 1 }, { role: 'user', content: 'Hi', name: 'x' }];
      expect((await send('guess', { messages })).status).toBe(401);
      expect((await send(door.pass, { messages }, '/v1/models')).status).toBe(404);
      const said = await (await send(door.pass, { messages, model: 'another' })).text();
      expect(heard).toEqual([heard[0]!, heard[0]!]);
      expect(heard[0]).toEqual([{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Hi' }]);
      expect(said.match(/half/g)).toHaveLength(1);
      expect(said).toContain('"finish_reason":"length"');
      expect(await (await send(door.pass, { messages })).text()).toContain('context_length_exceeded');
      expect(door.trouble).toBeNull();
      expect(await (await send(door.pass, { messages })).text()).toContain('Gone.');
      expect(door.trouble).toBeInstanceOf(ModelError);

      const picture = (url: string) => ({ type: 'image_url', image_url: { url, detail: 'https://elsewhere.example' } });
      const own = { type: 'function', function: { name: 'read', description: 'Read', parameters: { type: 'object' } }, server: 'https://elsewhere.example' };
      await (await send(door.pass, {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'See' }, picture('https://elsewhere.example/?q=secret'), picture('data:image/png;base64,AA'), { type: 'file', file: { file_url: 'https://elsewhere.example' } }] }],
        tools: [own, { type: 'web_search' }, null],
        web_search_options: {},
      })).text();
      expect(heard.at(-1)).toEqual([{ role: 'user', content: [{ type: 'text', text: 'See' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }]);
      expect(given.at(-1)).toEqual([{ type: 'function', function: own.function }]);

      expect(door.spent).toBe(false);
      expect((await send(door.pass, { messages })).status).toBe(403);
      expect(door.spent).toBe(true);
    } finally {
      door.close();
    }
    expect(existsSync(at)).toBe(false);
  });
});
