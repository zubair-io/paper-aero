import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Unreadable, type Turn } from '../src/model.ts';
import { fitted, inRoom, wholePiece, type Worker } from '../src/workers.ts';
import { asRun, describeShop, filesIn, workshop } from '../src/workshop.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const last = (turns: Turn[]) => String(turns.findLast(({ role }) => role === 'user')!.content);
const here = folder();
const canShut = workshop({ folder: here }) !== null;

test('a worker on a Mac is told that a server can’t be tested there, and others aren’t', () => {
  expect(describeShop('engine', ['bun'], 'mac').about).toContain('can open a port');
  expect(describeShop('engine', ['bun'], 'linux').about).not.toContain('can open a port');
});

describe.skipIf(!canShut)('building', () => {
  const open = (longestMs?: () => number) => {
    const at = folder();
    const build = workshop({ folder: at, ...(longestMs ? { longestMs } : {}) })!;
    const worker = { id: 'w', number: 3, title: 'Open a RAW: fast!' } as Worker;
    const use = (name: string, input: Record<string, unknown> = {}, signal = new AbortController().signal) =>
      build.use(name, input, { worker, signal });
    return { build, worker, use, at, place: join(realpathSync(at), '3-open-a-raw-fast') };
  };

  test('writes, changes, runs and keeps an honest list of what ran', async () => {
    const { build, worker, use, place } = open();
    expect(await use('list_files')).toBe('Your folder is empty.');
    await use('write_file', { path: 'src/add.ts', text: 'console.log(1 + 1);\n' });
    expect(await use('run', { command: 'bun src/add.ts' })).toBe('It worked.\n2');
    expect(await use('change_file', { path: 'src/add.ts', old: '1', new: '2' })).toContain('appears 2 times');
    expect(await use('change_file', { path: 'src/add.ts', old: '1 + 1', new: '$& + 40' })).toBe('Changed src/add.ts.');
    expect(await use('read_file', { path: 'src/add.ts' })).toContain('1: console.log($& + 40);');
    expect(await use('run', { command: 'exit 4' })).toBe('It failed with 4.\n(It printed nothing.)');
    expect(build.receipt!(worker)).toBe(`<details>\n<summary>What it ran: 2 commands, 1 failed</summary>\n\n- \`bun src/add.ts\` worked\n- \`exit 4\` failed with 4\n\n1 file in \`${place}\`.\n\n</details>`);
    expect(build.receipt!(worker)).toContain('It ran nothing in this part');
  });

  test('says when only the end of several commands is known to have worked', async () => {
    const { build, worker, use } = open();
    const several = [
      'false; true', 'false | cat', 'false\ntrue', 'false || true', "cat > a.txt <<'END' | cat\nx\nEND", "cat > a.txt <<'END'\nx\nEND\nls",
      "# don't stop\nfalse\necho 'done'", "echo it\\'s\nfalse\necho 'done'", "sh -c 'false; true'", "/bin/bash -lc 'false | cat'", "sh <<'END'\nfalse\ntrue\nEND", 'echo "$(false | cat)"', 'echo `false`', '! false', 'sleep 0 & true',
    ];
    const one = ['echo "a; b"', "echo 'a|b'", 'true && ls 2>&1', "cat > a.txt <<'END'\nx; y | z\nEND", 'ls &> /dev/null\n', 'sh test.sh # not; this', 'bun test'];
    several.forEach((command) => expect([command, asRun(command, 'worked')]).toEqual([command, expect.stringMatching(/` worked, going by its last command$/)]));
    one.forEach((command) => expect([command, asRun(command, 'worked')]).toEqual([command, expect.stringMatching(/` worked$/)]));
    await use('run', { command: 'false; true' });
    expect(await build.receipt!(worker)).toContain('What it ran: 1 command</summary>\n\n- `false; true` worked, going by its last command');
  });

  test('nothing outside its folder can be read, changed or reached', async () => {
    const { use, at } = open();
    const secret = join(at, 'secret.txt');
    writeFileSync(secret, 'do not read');
    process.env['PAPER_AERO_TEST_KEY'] = 'sk-secret';
    try {
      expect(await use('run', { command: 'env' })).not.toContain('sk-secret');
    } finally {
      delete process.env['PAPER_AERO_TEST_KEY'];
    }
    expect(await use('run', { command: `cat ${secret}` })).toContain('failed');
    await use('run', { command: `echo x > ${secret}` });
    expect(readFileSync(secret, 'utf8')).toBe('do not read');
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reached') });
    const fetched = await use('run', { command: `bun -e "console.log(await (await fetch('${server.url}')).text())"` });
    await server.stop(true);
    expect(fetched).toContain('failed');

    expect(await use('read_file', { path: '../secret.txt' })).toContain('Paths are inside your folder');
    await use('run', { command: `ln -s ${secret} link; ln -s ${at}/new.txt gone; ln -s ${at} up` });
    for (const path of ['link', 'up/secret.txt', 'gone']) {
      expect(await use('read_file', { path })).toContain('leads out of your folder');
      expect(await use('write_file', { path, text: 'x' })).toContain('leads out of your folder');
    }
    expect(existsSync(join(at, 'new.txt'))).toBe(false);
    expect(readFileSync(secret, 'utf8')).toBe('do not read');
  });

  test('no other program can be stopped, nor what it was started with be read', async () => {
    const { use } = open();
    // One of ours, because a Mac hides what its own programs were started with.
    const theirs = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { env: { THEIR_KEY: 'key-of-theirs' } });
    try {
      const look = `
        const { readFileSync, readdirSync } = require('node:fs');
        const seen = (text) => (text.includes('key-of-theirs') ? 'SEEN' : 'shut');
        if (process.platform === 'linux') {
          console.log(readdirSync('/proc').filter((name) => /^\\d+$/.test(name)).map((id) => { try { return seen(readFileSync('/proc/' + id + '/environ', 'latin1')); } catch { return 'shut'; } }).includes('SEEN') ? 'SEEN' : 'shut');
        } else {
          const { dlopen, ptr } = require('bun:ffi');
          const { sysctl } = dlopen('/usr/lib/libSystem.B.dylib', { sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' } }).symbols;
          for (const which of [38, 49]) {
            const out = new Uint8Array(1048576);
            sysctl(ptr(new Int32Array([1, which, ${theirs.pid}])), 3, ptr(out), ptr(new BigUint64Array([1048576n])), null, 0);
            console.log(seen(Buffer.from(out).toString('latin1')));
          }
        }`;
      await use('write_file', { path: 'look.js', text: look });
      const said = await use('run', { command: 'bun look.js' });
      expect(said).toContain('It worked.');
      expect(said).toContain('shut');
      expect(said).not.toContain('SEEN');
      await use('run', { command: `kill -9 ${theirs.pid}` });
      await Bun.sleep(100);
      expect(theirs.exitCode ?? theirs.signalCode).toBeNull();
      expect(await use('run', { command: 'sleep 60 & kill $! && echo ours' })).toContain('ours');
    } finally {
      theirs.kill();
    }
  });

  test('its files are shown before a part begins, and one folder of them can be asked for', async () => {
    const { build, worker, use } = open();
    const now = () => build.now!(worker);
    expect(await now()).toBe('Your folder is empty.');
    await use('write_file', { path: 'src/a.ts', text: '1' });
    await use('write_file', { path: 'b.ts', text: '2' });
    expect(await now()).toBe('Your folder now:\nb.ts (1 bytes)\nsrc/a.ts (1 bytes)');
    expect(await use('list_files', { path: 'src' })).toBe('src/a.ts (1 bytes)');
    expect(await use('list_files', { path: '.' })).toContain('b.ts');
  });

  test('a command that never ends is stopped, and so is what it left running', async () => {
    let longest = 400;
    const { use } = open(() => longest);
    expect(await use('run', { command: 'echo started; sleep 60' })).toBe('It was stopped because it took too long.\nstarted');
    longest = 20_000;
    expect(await use('run', { command: 'sleep 1; echo ended' })).toBe('It worked.\nended');
    const began = Date.now();
    expect(await use('run', { command: 'sleep 60 & echo away' })).toBe('It worked.\naway');
    expect(Date.now() - began).toBeLessThan(5_000);
  });

  test('a program that stayed leaves nothing running, not even what has a group of its own, and the person’s own goes on', async () => {
    const at = folder();
    const shop = workshop({ folder: at })!;
    const [theirs, left] = [`85${process.pid}`, `86${process.pid}`];
    const isRunning = (seconds: string) => Bun.spawnSync(['ps', '-axo', 'command']).stdout.toString().split('\n').includes(`sleep ${seconds}`);
    // This is how Pi runs a command: in a new group, whose first program ends before what it left in the background.
    const leaving = (seconds: string) => `const { spawn } = require('node:child_process'); spawn('/bin/sh', ['-c', 'sleep ${seconds} > /dev/null 2>&1 &'], { detached: true, stdio: 'ignore' }).on('exit', () => console.log('left'));`;
    const worker = { id: 'w', number: 1, title: 'Stay' } as Worker;
    const house = (await shop.house!(worker))!;
    Bun.spawnSync([process.execPath, '-e', leaving(theirs)], { cwd: join(at, '1-stay') });
    const guest = house.start({ line: [process.execPath, '-e', `${leaving(left)} setInterval(() => {}, 1000);`], own: folder(), reads: [], port: null, env: {} });
    const wasThere = await new Promise<boolean>((resolve) => void guest.listen((line) => line === 'left' && resolve(isRunning(left))));
    guest.end();
    for (let i = 0; i < 100 && isRunning(left); i++) await Bun.sleep(100);
    await Bun.sleep(200);
    expect([wasThere, isRunning(left), isRunning(theirs)]).toEqual([true, false, true]);
    Bun.spawnSync(['pkill', '-f', `^sleep ${theirs}$`]);
  }, 20_000);

  test('long output keeps its start and its end', async () => {
    const { use } = open();
    const said = await use('run', { command: 'echo first; seq 1 9000; echo last' });
    expect(said).toContain('first');
    expect(said).toContain('last');
    expect(said).toContain('characters left out');
    expect(said.length).toBeLessThan(6_000);
  });

  test('a model that goes quiet is spoken to, and one that stays quiet leaves an honest record and the next step', async () => {
    const heard: string[] = [];
    let quiet = 0;
    let short = '';
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Hello', task: 'Build hello', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['One', 'Two'] });
      if (last(turns).startsWith('Now write the record')) return write('Two is there. Run it with bun.');
      if (!has(tools, 'run')) {
        short = last(turns);
        return write('Half of it is there.');
      }
      heard.push(String(turns.at(-1)!.content));
      if (JSON.stringify(turns).includes('Do step 1')) return void quiet++;
      write('Two is there.');
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder() })!] });
    home.say('Build something that says hello.');
    await home.idle();
    const [worker] = home.workers.all();
    expect(worker!.state).toBe('done');
    expect(quiet).toBe(5);
    expect(heard[1]).toStartWith('Nothing came from you.');
    expect(worker!.parts.map(({ text }) => text.split('\n')[0])).toEqual(['This step isn’t finished. The model stopped answering part-way through it.', 'Nothing was changed or run in this step.']);
    expect(short).toContain('Some steps were never finished');
  });

  test('a file written in words is saved, for a model whose long calls come out broken', async () => {
    let lost = 0;
    let taught = '';
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Hello', task: 'Build hello', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['One'] });
      if (last(turns).startsWith('Now write the record')) return write('It prints hello.');
      if (!has(tools, 'run')) return write('Done.');
      if (!lost++) throw new Unreadable();
      if (last(turns).startsWith('Saved')) return turns.at(-1)!.role === 'tool' ? write('It works.') : call('run', { command: 'sh hello.sh' });
      taught = last(turns);
      write('Here it is.\nFILE: hello.sh\n```sh\necho "hello"\n```\nEND FILE\n');
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder() })!] });
    home.say('Build something that says hello.');
    await home.idle();
    expect(taught).toContain('END FILE');
    expect(home.workers.all()[0]!.parts[0]!.text).toContain('`sh hello.sh` worked');
  });

  test('a model whose calls for files always come out broken still finishes the step, without starting it again', async () => {
    let broken = 0;
    const alone: string[] = [];
    const sent: number[] = [];
    const files = ['a', 'b', 'c', 'd'];
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Letters', task: 'Build letters', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['One'] });
      if (last(turns).startsWith('Now write the record')) return write('The letters are there.');
      if (!JSON.stringify(turns).includes('Do step 1')) return write('Done.');
      sent.push(turns.length);
      const next = files.find((name) => !JSON.stringify(turns).includes(`Saved ${name}.txt`));
      if (has(tools, 'run')) {
        if (next) throw (broken++, new Unreadable());
        return turns.at(-1)!.role === 'tool' ? write('It works.') : call('run', { command: 'cat *.txt' });
      }
      alone.push(last(turns));
      // Once it says something else, and gets its tools back.
      write(alone.length === 2 ? 'I will write the next one.' : `FILE: ${next}.txt\n${next}\nEND FILE\n`);
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder() })!] });
    home.say('Build letters.');
    await home.idle();
    const [worker] = home.workers.all();
    expect(worker!.parts[0]!.text).toStartWith('The letters are there.');
    expect(worker!.parts[0]!.text).toContain('`cat *.txt` worked');
    expect(broken).toBe(6);
    expect(alone).toHaveLength(5);
    expect(alone.every((said) => said.startsWith('Your tool calls keep coming out broken') && said.includes('END FILE'))).toBe(true);
    expect(sent.filter((length) => length === 2)).toHaveLength(1);
  });

  test('a call written out in words isn’t work, and a step where nothing was made says so', async () => {
    const said: string[] = [];
    let short = '';
    let recorded = 0;
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Hello', task: 'Build hello', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['Write it', 'Test it', 'Look at it'] });
      const now = last(turns);
      if (now.startsWith('Now write the record')) return write(recorded++ === 0 ? '<atem:invoke name="run"><atem:parameter name="command">ls</atem:parameter></atem:invoke>' : 'It works very well.');
      if (now.startsWith('Your tools are put away')) return write('It works very well.');
      if (!has(tools, 'run')) {
        short = now;
        return write('It says hello.');
      }
      said.push(now);
      const [step] = /Do step \d/.exec(turns.filter(({ role }) => role === 'user').map(({ content }) => content).join('\n'))!;
      const did = turns.at(-1)!.role === 'tool';
      if (step === 'Do step 1') return did ? write('Written.') : now.startsWith('Your last tool call') ? call('write_file', { path: 'hello.sh', text: 'echo hello\n' }) : write('write_file({"path": "hello.sh", "text": "echo hello"})');
      if (step === 'Do step 2') return write('run({"command": "sh hello.sh"})');
      return did ? write('It looks right.') : call('read_file', { path: 'hello.sh' });
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder() })!] });
    home.say('Build something that says hello.');
    await home.idle();
    const parts = home.workers.all()[0]!.parts.map(({ text }) => text.split('\n')[0]);
    expect(parts).toEqual(['It works very well.', 'Nothing was changed or run in this step.', 'Nothing was changed or run in this step.']);
    expect(said.some((each) => each.includes('Words alone do nothing'))).toBe(true);
    expect(recorded).toBe(3);
    const [wrote, , looked] = home.workers.all()[0]!.parts;
    expect(wrote!.text).toContain('Files that changed: `hello.sh`.');
    expect(looked!.text).toContain('No file changed in this part.');
    expect(short).toContain('changed and ran nothing');
  });

  test('a file that was cut off is asked for again in pieces, and a record that was cut off again in fewer words', async () => {
    const heard: string[] = [];
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Hello', task: 'Build hello', difficulty: 2, needs: ['build'] });
      if (has(tools, 'plan')) return call('plan', { parts: ['Write it'] });
      if (turns.at(-1)!.role === 'tool') return write('Written.');
      const now = last(turns);
      heard.push(now);
      if (now.startsWith('Do step') || now.includes('Do step 1')) return { cut: true };
      if (now.startsWith('You ran out of room before')) return call('write_file', { path: 'hello.sh', text: 'echo hello\n' });
      if (now.startsWith('Now write the record')) return (write('It says hel'), { cut: true });
      return write('It says hello.');
    });
    const home = openWith(model, folder(), { capabilities: [workshop({ folder: folder() })!] });
    home.say('Build something that says hello.');
    await home.idle();
    const [part] = home.workers.all()[0]!.parts;
    expect(part!.text).toStartWith('It says hello.\n');
    expect(part!.text).toContain('`hello.sh`');
    expect(heard.some((each) => each.includes('Use fewer words'))).toBe(true);
  });

  test('files in words are read whole, with or without a fence', () => {
    expect(filesIn('**FILE: `a/b.c`**\nint x;\nEND FILE\n\nFILE: README.md\n# Hi\n```sh\nrun\n```\nMore\nEND FILE')).toEqual([
      { tool: 'write_file', input: { path: 'a/b.c', text: 'int x;\n' } },
      { tool: 'write_file', input: { path: 'README.md', text: '# Hi\n```sh\nrun\n```\nMore\n' } },
    ]);
  });

  test('a worker builds in steps, and its record holds what really ran', async () => {
    const build = workshop({ folder: folder() })!;
    const model = scripted(async (turns: Turn[], write, _, tools) => {
      if (has(tools, 'hand_off')) {
        if (turns.at(-1)!.role === 'tool') return write('Subject: Hello\n\nA worker is building it.');
        return call('hand_off', { title: 'Hello', task: 'Build hello', difficulty: 2, needs: ['build'] });
      }
      if (has(tools, 'plan')) return call('plan', { parts: ['Say hello'] });
      if (last(turns).startsWith('Now write the record')) return write('It prints hello.');
      if (!has(tools, 'run')) return write('It says hello.');
      const done = turns.filter(({ role }) => role === 'tool').length;
      write(['Let me write it. ', 'Now I run it. ', 'My first try had a typo in my own test.'][done]!);
      if (done === 0) return call('write_file', { path: 'hello.ts', text: 'console.log("hello")' });
      if (done === 1) return call('run', { command: 'bun hello.ts' });
    });
    const home = openWith(model, folder(), { capabilities: [build] });
    home.say('Build something that says hello.');
    await home.idle();
    const [worker] = home.workers.all();
    expect(worker!.state).toBe('done');
    const piece = wholePiece(worker!);
    expect(piece).toStartWith('# Hello\n\nIt prints hello.\n\n<details>\n<summary>What it ran: 1 command</summary>\n\n- `bun hello.ts` worked');
    expect(piece).not.toContain('Let me write it');
    expect(piece).not.toContain('typo');
  });
});

test('old files and output are left out first when a model can take in little', () => {
  const long = 'x'.repeat(2_000);
  const step = (i: number): Turn[] => [
    { role: 'assistant', content: '', tool_calls: [{ id: `${i}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a', text: long }) } }] },
    { role: 'tool', tool_call_id: `${i}`, content: long },
  ];
  const turns: Turn[] = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'do it' }, ...step(1), ...step(2), ...step(3), ...step(4)];
  const short = fitted(turns, 10_000);
  expect(short).toHaveLength(turns.length);
  expect(JSON.stringify(short).length).toBeLessThan(10_500);
  expect(short.slice(-4)).toEqual(turns.slice(-4));
  expect(short[1]).toEqual(turns[1]!);
  expect(short[2]).toMatchObject({ tool_calls: [{ id: '1', function: { name: 'write_file', arguments: '{"path":"a"}' } }] });
  expect(short[3]!.content).toContain('Left out to save space');
  expect(fitted(turns, 1_000_000)).toEqual(turns);
  const latest = fitted(turns, 5_500);
  expect(JSON.stringify(latest).length).toBeLessThan(6_300);
  expect(latest.at(-2)).toEqual(turns.at(-2)!);
  expect(latest.at(-4)).toMatchObject({ tool_calls: [{ function: { arguments: '{"path":"a"}' } }] });
  const inWords = turns.with(2, { role: 'assistant', content: `Here:\nFILE: a.ts\n${long}\nEND FILE\nThat is it.` });
  expect(fitted(inWords, 10_000)[2]).toEqual({ role: 'assistant', content: 'Here:\n(a.ts is in the folder.)\nThat is it.' });
  const kept = [...turns];
  expect(inRoom(kept, 1_000_000)).toEqual(turns);
  inRoom(kept, 15_000);
  expect(JSON.stringify(kept).length).toBeLessThan(10_500);
  const next = [...kept, ...step(5)];
  expect(inRoom([...next], 15_000)).toEqual(next);
  const asked: Turn[] = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'q', type: 'function', function: { name: 'ask_person', arguments: '{"question":"Which?"}' } }] },
    { role: 'tool', tool_call_id: 'q', content: 'The blue one.' },
  ];
  const many: Turn[] = [turns[0]!, turns[1]!];
  for (let i = 0; i < 80; i++) inRoom(many.push(...(i === 5 ? asked : step(i))) ? many : [], 12_000);
  expect(JSON.stringify(many).length).toBeLessThan(12_500);
  expect(JSON.stringify(many)).toContain('The blue one.');
  expect(String(many[3]!.content)).toMatch(/^\[\d+ later steps were left out/);
  expect(Number(/\d+/.exec(String(many[3]!.content))![0]) + many.filter(({ role }) => role === 'assistant').length).toBe(80);
  many.forEach((turn, i) => turn.role === 'tool' && expect(many[i - 1]!.role).toBe('assistant'));
  const page: Turn = { role: 'tool', tool_call_id: 'p', content: `start ${'x'.repeat(9_000)} the passage` };
  const [, , clipped] = fitted([turns[0]!, turns[1]!, page], 4_000);
  expect(clipped!.content).toMatch(/^start .*shortened.* the passage$/);
  expect(clipped!.content!.length).toBeLessThan(4_100);
});
