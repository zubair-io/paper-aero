import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ask } from '../src/capability.ts';
import { Control } from '../src/control.ts';
import { openDatabase } from '../src/db.ts';
import type { Device } from '../src/handler.ts';
import { Levels } from '../src/levels.ts';
import { heldTo } from '../src/roles.ts';
import { described, placesIn, screenIn } from '../src/screen.ts';
import type { Worker } from '../src/workers.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';
import type { World } from './pretend-driver.ts';

const open: Control[] = [];
afterEach(() => {
  open.splice(0).forEach((each) => each.close());
  cleanUp();
});

type Log = { serve?: number; limits?: string; mode?: string; quiet?: string; secret?: string | null; call?: string; input?: Record<string, unknown> };
const area = (value: string) => ({ role: 'AXTextArea', value, plain: true });

/** An app on this Mac, and a pretend driver that knows it. */
function desk(world: Partial<World> = {}, name = 'TextEdit', bundle = 'com.apple.TextEdit') {
  const at = folder();
  const file = join(at, 'letter.txt');
  writeFileSync(file, 'Dear Sam,\nThe picnic is on Tuesday.');
  const app = join(at, `${name}.app`);
  mkdirSync(join(app, 'Contents'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), `<plist><dict><key>CFBundleIdentifier</key>\n<string>${bundle}</string></dict></plist>`);
  const set = (next: Partial<World>) => writeFileSync(join(at, 'world.json'), JSON.stringify({ bundle, windows: [], ...next }));
  set({ opens: { window_id: 7, title: 'letter.txt', file, parts: [area(readFileSync(file, 'utf8')), { role: 'AXButton', label: 'Send' }, { role: 'AXButton', label: 'Bold' }, { role: 'AXTextField', subrole: 'AXSecureTextField', label: 'PIN', value: '1234' }, { role: 'AXButton', subrole: 'AXCloseButton' }] }, ...world });
  const log = () => (existsSync(join(at, 'log')) ? readFileSync(join(at, 'log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Log) : []);
  const now = () => JSON.parse(readFileSync(join(at, 'world.json'), 'utf8')) as World;
  const options = { command: [process.execPath, join(import.meta.dir, 'pretend-driver.ts'), at], whyNot: () => null, apps: () => new Map([[name, app]]), waitMs: 300 };
  return { at, file, set, log, now, options, did: () => log().flatMap(({ call }) => (call && !['list_windows', 'get_window_state', 'launch_app'].includes(call) ? [call] : [])) };
}

function working(world?: Partial<World>, ...app: [string, string] | []) {
  const its = desk(world, ...app);
  const control = new Control(new Levels(openDatabase(':memory:')), its.options);
  open.push(control);
  const name = app[0] ?? 'TextEdit';
  const signal = new AbortController().signal;
  const worker = (id = 'one') => ({ id, title: 'The letter' }) as Worker;
  const [capability] = (control.pick(name, true), control.capabilities());
  /** As the program does it: asks where it has to, and does it with exactly what was asked. */
  const use = async (tool: string, input: Record<string, unknown> = {}, { yes = true, id = 'one' } = {}) => {
    const ask = await capability!.needsYes!(tool, input, worker(id));
    if (ask) asked.push(ask);
    if (ask && !yes) return 'no';
    return capability!.use(tool, ask?.input ?? input, { worker: worker(id), signal, approved: ask !== null });
  };
  const asked: Ask[] = [];
  return { ...its, control, capability: capability!, use, asked, worker, signal, opened: () => use('open_window', { app: name, file: its.file }) };
}

const isThere = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('using an app on this Mac', () => {
  test('keeps a list of apps, some can never be used, and without the driver there is nothing', () => {
    const { options } = desk();
    const levels = new Levels(openDatabase(':memory:'));
    const control = new Control(levels, options);
    expect(control.now()).toEqual({ why: null, picked: [], installed: ['TextEdit'] });
    expect(() => control.pick('Mail', true)).toThrow('isn’t on this Mac');
    control.pick('TextEdit', true);
    // Picked for good, until it's taken back.
    expect(new Control(levels, options).now().picked).toEqual(['TextEdit']);
    control.pick('TextEdit', false);
    expect(control.now().picked).toEqual([]);
    for (const bundle of ['com.apple.Terminal', 'com.1password.1password', 'com.apple.systempreferences', 'com.microsoft.VSCode', 'com.trycua.driver']) {
      const no = desk({}, 'Other', bundle);
      expect(() => new Control(levels, no.options).pick('Other', true)).toThrow('can’t be used here');
    }
    expect(new Control(levels, { ...options, whyNot: () => 'It isn’t here.' }).capabilities()).toEqual([]);
  });

  test('an app that wasn’t used before needs nothing but the same yes, which puts it on the list', async () => {
    const { control, capability, worker, signal, use, asked, opened, log, file } = working();
    control.pick('TextEdit', false);
    expect(await use('open_window', { app: 'textedit.app', file }, { yes: false })).toBe('no');
    expect([asked[0]!.question, asked[0]!.adds, asked[0]!.mind[0]]).toEqual(['May I use TextEdit for this job, in “letter.txt”?', true, 'TextEdit isn’t on the list under Plug-ins yet. Your yes puts it there, and I still ask you for each job.']);
    expect([control.now().picked, log()]).toEqual([[], []]);
    expect(await opened()).toContain('The picnic is on Tuesday.');
    expect(control.now().picked).toEqual(['TextEdit']);
    // Asked while it was on the list and taken off since, a yes doesn't put it back.
    const ask = await capability.needsYes!('open_window', { app: 'TextEdit' }, worker('two'));
    expect(ask!.adds).toBeUndefined();
    control.pick('TextEdit', false);
    expect(await capability.use('open_window', ask!.input, { worker: worker('two'), signal, approved: true })).toContain('needs the person’s yes');
    expect(control.now().picked).toEqual([]);
    const locked = working({}, 'Notes', 'com.apple.Notes');
    writeFileSync(join(locked.at, 'Notes.app', 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>com.apple.Terminal</string></dict></plist>');
    locked.control.pick('Notes', false);
    expect(await locked.opened()).toContain('can’t be used here');
    expect(locked.asked).toEqual([]);
  });

  test('asks once, then opens, writes, changes one word and saves without asking again', async () => {
    const { use, asked, opened, file, log, capability, worker } = working();
    expect(await opened()).toContain('The picnic is on Tuesday.');
    expect(asked.map(({ question }) => question)).toEqual(['May I use TextEdit for this job, in “letter.txt”?']);
    expect(asked[0]!.detail).toContain(file);
    expect(await use('replace_text', { find: 'Tuesday', with: 'Friday' })).toContain('Done. Those words are changed now.');
    expect(await use('type_text', { text: 'See you there.', new_line: true })).toContain('Done. The text is at the end now.');
    expect(await use('save')).toContain('Saved.');
    expect(readFileSync(file, 'utf8')).toBe('Dear Sam,\nThe picnic is on Friday.\nSee you there.');
    expect(asked).toHaveLength(1);
    expect(capability.used!(worker())).toBe('open in TextEdit, “letter.txt”; change words in TextEdit, “letter.txt”; write in TextEdit, “letter.txt”; save in TextEdit, “letter.txt”');
    const [{ limits, mode, quiet }] = log() as [Log];
    expect([mode, quiet]).toEqual(['bounded', '1']);
    expect(limits).toContain('bundle_id: com.apple.TextEdit\n');
    expect(log().every(({ input }) => input?.['pid'] === undefined || input['pid'] === 4242)).toBe(true);
  });

  test('without the yes nothing starts, and another file or window needs a yes of its own', async () => {
    const { capability, worker, signal, log, use, asked, opened, at } = working();
    expect(await capability.use('open_window', { app: 'TextEdit' }, { worker: worker(), signal })).toContain('needs the person’s yes');
    expect(await use('read_window')).toContain('Use open_window first');
    expect(log()).toEqual([]);
    await opened();
    await opened();
    expect(asked).toHaveLength(1);
    writeFileSync(join(at, 'other.txt'), 'x');
    expect(await use('open_window', { app: 'TextEdit', file: join(at, 'other.txt') }, { yes: false })).toBe('no');
    expect(await use('open_window', { app: 'TextEdit', window: 'Diary' }, { yes: false })).toBe('no');
    expect(await use('open_window', { app: 'Mail' })).toContain('no app called “Mail” on this Mac');
    expect(await use('open_window', { app: 'TextEdit', file: join(at, 'gone.txt') })).toContain('no such file');
    mkdirSync(join(at, '.ssh'));
    writeFileSync(join(at, '.ssh', 'key'), 'x');
    expect(await use('open_window', { app: 'TextEdit', file: join(at, '.ssh', 'key') })).toContain('no such file');
    expect(asked).toHaveLength(3);
  });

  test('asks again before it sends, and not when the words changed after they were asked', async () => {
    const { use, asked, opened, now, set, did, capability, worker, signal } = working();
    await opened();
    expect(await use('press', { row: 3, name: 'Bold' })).toContain('It was sent, but nothing');
    expect(asked).toHaveLength(1);
    expect(await use('press', { row: 2, name: 'Bold' })).toContain('Number 2 is “Send”');
    expect(await use('press', { row: 2, name: 'Send' }, { yes: false })).toBe('no');
    expect(asked[1]).toMatchObject({ question: 'May I press “Send” in TextEdit?', detail: expect.stringContaining('The picnic is on Tuesday.') });
    // What the page or the model claims makes no difference.
    expect(await capability.use('press', { row: 2, name: 'Send' }, { worker: worker(), signal })).toContain('needs the person’s yes');
    const ask = await capability.needsYes!('press', { row: 2, name: 'Send' }, worker());
    const before = now();
    before.windows[0]!.parts[0]!.value = 'Something else';
    set(before);
    expect(await capability.use('press', ask!.input, { worker: worker(), signal, approved: true })).toContain('changed since they were asked');
    expect(did()).toEqual(['click']);
    expect(await use('press', { row: 2, name: 'Send' })).toContain('It was sent, but nothing');
    await use('press_key', { key: 'return' }, { yes: false });
    await use('use_menu', { path: ['File', 'Move to Trash'] }, { yes: false });
    expect(asked.slice(-2).map(({ question }) => question)).toEqual(['May I press the return key in TextEdit?', 'May I use the menu command “File > Move to Trash” in TextEdit?']);
    expect(await use('use_menu', { path: ['Format', 'Make Rich Text'] })).toContain('nothing in the window looks different');
    expect(await use('use_menu', { path: ['Edit', 'Paste'] })).toContain('reaches past this one window');
  });

  test('never shows or writes a password, and says what it can’t do', async () => {
    const { use, opened, did } = working();
    const seen = await opened();
    expect(seen).toContain('"password" = hidden');
    expect(seen).not.toContain('1234');
    expect(seen).not.toContain('File');
    expect(await use('type_text', { row: 4, text: '9' })).toContain('only the person may write');
    expect(await use('type_text', { row: 2, text: '9' })).toContain('Nothing can be written there');
    expect(await use('replace_text', { find: 'e', with: 'x' })).toContain('Give more of the words');
    expect(await use('replace_text', { find: 'Monday', with: 'x' })).toContain('isn’t written in the window');
    expect(did()).toEqual([]);
  });

  test('doesn’t change words where the look of the text could be lost, and never claims what didn’t happen', async () => {
    const { use, did } = working({ windows: [{ window_id: 3, title: 'Plan.rtf', parts: [area('On Tuesday')] }], opens: undefined, isDeaf: true });
    await use('open_window', { app: 'TextEdit' });
    expect(await use('replace_text', { find: 'Tuesday', with: 'Friday' })).toContain('only works in a plain text file');
    expect(did()).toEqual([]);
    expect(await use('type_text', { text: ' at noon' })).toContain('doesn’t show what it should');
    expect(await use('save')).toContain('couldn’t be seen that it did');
  });

  test('starts a new driver when this one doesn’t know the app it just opened', async () => {
    const { opened, log } = working({ unknown: 2, opens: { window_id: 7, title: 'letter.txt', parts: [area('Hello')] } });
    expect(await opened()).toContain('Hello');
    expect(log().filter(({ serve }) => serve)).toHaveLength(3);
    expect(log().filter(({ call }) => call === 'launch_app')).toHaveLength(1);
    const never = working({ unknown: 99 });
    expect(await never.opened()).toContain('It didn’t work');
  });

  test('keeps the blank space around a text, which the driver leaves out', async () => {
    const { use, file, set, now } = working();
    const start = '\n\n  Tuesday title\r\n\tTab  \nLast\n\n';
    writeFileSync(file, start);
    set({ pending: 2, opens: { window_id: 7, title: 'letter.txt', file, parts: [area(start)] } });
    await use('open_window', { app: 'TextEdit', file });
    expect(await use('replace_text', { find: 'Tuesday', with: 'Friday' })).toContain('Done. Those words');
    // It ends with a line break already, so there is no empty line in between.
    expect(await use('type_text', { text: 'More\n', new_line: true })).toContain('Done. The text is at the end');
    expect(await use('replace_text', { find: 'Last', with: 'Late' })).toContain('Done. Those words');
    expect(await use('save')).toContain('Saved.');
    expect(readFileSync(file, 'utf8')).toBe('\n\n  Friday title\r\n\tTab  \nLate\n\nMore\n');
    // Someone wrote in the window in the meantime. What is around that isn't known.
    const next = now();
    next.windows[0]!.parts[0]!.value = 'Friday and mine\n';
    set(next);
    expect(await use('replace_text', { find: 'Friday', with: 'Monday' })).toContain('Save first');
    await use('save');
    expect(await use('replace_text', { find: 'Friday', with: 'Monday' })).toContain('Done.');
    expect(now().windows[0]!.parts[0]!.value).toBe('Monday and mine\n');
  });

  test('held to looking, it can only open and read', () => {
    const { capability } = working();
    const held = heldTo(capability, 'look', () => 'look')!;
    expect(held.tools.map(({ function: { name } }) => name)).toEqual(['open_window', 'read_window']);
    expect(held.about).toContain('change nothing');
  });

  test('a window that was closed isn’t swapped for another one without a new yes, but the same file is opened again', async () => {
    const other = { window_id: 9, title: 'Diary', parts: [area('Secret')] };
    const { use, set, asked } = working({ windows: [{ window_id: 1, title: 'List', parts: [area('Milk')] }], opens: undefined });
    await use('open_window', { app: 'TextEdit' });
    set({ windows: [other] });
    expect(await use('read_window')).toContain('may have been closed');
    const said = await use('open_window', { app: 'TextEdit' });
    expect([said.includes('was closed'), said.includes('Secret'), asked.length]).toEqual([true, false, 1]);
    await use('open_window', { app: 'TextEdit' }, { yes: false });
    expect(asked).toHaveLength(2);
    const file = working();
    await file.opened();
    file.set({ opens: { window_id: 8, title: 'letter.txt — Edited', parts: [area('Again')] } });
    expect(await file.opened()).toContain('Again');
    expect(file.asked).toHaveLength(1);
  });

  test('asked before each thing, it says which', async () => {
    const { capability, opened, worker, use } = working();
    await opened();
    const held = heldTo(capability, 'ask', () => 'ask')!;
    const asks = async (tool: string, input: object) => (await held.needsYes!(tool, { ...input }, worker()))?.question;
    expect(await asks('use_menu', { path: ['Format', 'Wrap to Page'] })).toBe('May I use the menu command “Format > Wrap to Page” in TextEdit?');
    expect(await asks('replace_text', { find: 'Tuesday', with: 'Friday' })).toBe('May I change “Tuesday” to “Friday” in TextEdit?');
    expect(await asks('press', { row: 3, name: 'Bold' })).toBe('May I press “Bold” in TextEdit?');
    expect(await asks('save', {})).toBe('May I save in TextEdit?');
    expect(await held.use('save', {}, { worker: worker(), signal: new AbortController().signal })).toContain('yes');
    // Stopped in between, the work says that the app may still save what it wrote.
    await use('replace_text', { find: 'Tuesday', with: 'Friday' });
    expect(capability.used!(worker())).toContain('the last change wasn’t saved, but the app may still save it');
    await use('save');
    expect(capability.used!(worker())).not.toContain('wasn’t saved');
  });

  test('a small window without a title isn’t taken for another document', async () => {
    const { use } = working({ windows: [{ window_id: 1, title: '', parts: [] }, { window_id: 2, title: 'Untitled 6', parts: [area('Mine')] }], opens: undefined });
    expect(await use('open_window', { app: 'TextEdit' })).toContain('Mine');
  });

  test('with several windows it doesn’t guess', async () => {
    const windows = [{ window_id: 1, title: 'Diary', parts: [area('Secret')] }, { window_id: 2, title: 'List', parts: [area('Milk')] }];
    const { use } = working({ windows, opens: undefined });
    const said = await use('open_window', { app: 'TextEdit' });
    expect([said.includes('Diary'), said.includes('Secret')]).toEqual([true, false]);
    expect(await use('open_window', { app: 'TextEdit', window: 'list' })).toContain('Milk');
  });

  test('ends at once when the work is stopped, and only one uses an app at a time', async () => {
    const { opened, log, capability, use, control, asked, file } = working();
    await opened();
    const [{ serve }] = log() as [Log];
    expect(isThere(serve!)).toBe(true);
    let isIn = false;
    const second = use('open_window', { app: 'TextEdit', file }, { id: 'two' }).then((said) => ((isIn = true), said));
    await Bun.sleep(400);
    expect(isIn).toBe(false);
    capability.ended!('one');
    await until('it is gone', () => !isThere(serve!));
    expect(await second).toContain('is open');
    expect(await use('type_text', { text: 'more' })).toContain('Use open_window first');
    expect(asked).toHaveLength(2);
    control.pick('TextEdit', false);
    expect(await use('type_text', { text: 'more' }, { id: 'two' })).toContain('Use open_window first');
  });

  test('in a chat a line break asks first, and so does everything on a web page', async () => {
    const chat = [{ window_id: 5, title: 'Ann', parts: [area(''), { role: 'AXButton', label: 'Next', in_web_content: true }] }];
    const { use, asked } = working({ windows: chat, opens: undefined }, 'Messages', 'com.apple.MobileSMS');
    await use('open_window', { app: 'Messages' });
    expect(await use('type_text', { text: 'Hi Ann' })).toContain('Done.');
    expect(asked).toHaveLength(1);
    await use('type_text', { text: 'Hi\nthere' }, { yes: false });
    expect(asked).toHaveLength(2);
    await use('type_text', { text: 'more', new_line: true }, { yes: false });
    asked.pop();
    await use('press', { row: 2, name: 'Next' }, { yes: false });
    expect(asked.slice(1).map(({ question }) => question)).toEqual(['May I write “Hi there”, with line breaks, which can send it, in Messages?', 'May I press “Next” in Messages?']);
  });
});

describe('what a window shows', () => {
  test('is numbered, and long or empty things say so', () => {
    const screen = screenIn({ window_title: 'Notes', elements: [{ element_index: 4, role: 'AXTextArea', value: 'x'.repeat(7_000) }, { element_index: 5, role: 'AXGroup' }, { element_index: 6, role: 'AXCheckBox', label: 'Done\u202e', enabled: false, actions: ['press'] }], truncated: true });
    const text = described(screen);
    expect(text).toContain('there are 7000 characters in all');
    expect(text).toContain('[6] check box "Done" (off');
    expect(text).not.toContain('[5]');
    expect(text).toContain('There is more than this');
    expect(described(screen, 'done')).not.toContain('xxx');
  });

  test('words are found the way they were shown', () => {
    expect(placesIn('a b a', 'a')).toEqual([[0, 1], [4, 5]]);
    expect(placesIn('Meet… at 5\u00a0pm', '... at 5 pm')).toEqual([[4, 13]]);
    expect(placesIn('one', 'two')).toEqual([]);
  });
});

describe('in a home', () => {
  const owner: Device = { id: 'mac', mayConnect: true };
  test('the work waits for one yes, which not every device may give, and stopping it ends the driver', async () => {
    const its = desk();
    const heard: string[] = [];
    const steps = [call('open_window', { app: 'TextEdit', file: its.file }), call('replace_text', { find: 'Tuesday', with: 'Friday' }), call('save', {})];
    const home = openWith(
      scripted(async (turns, write, signal, tools) => {
        const last = turns.at(-1)!;
        if (has(tools, 'hand_off')) return last.role === 'tool' ? write('A worker has it.') : call('hand_off', { ask_first: '', title: 'The letter', task: 'Change Tuesday to Friday in the letter', difficulty: 1, needs: ['apps'] });
        if (has(tools, 'plan')) return call('plan', { parts: ['The letter'] });
        if (!has(tools, 'open_window')) return write('Fine.');
        if (last.role === 'tool') heard.push(String(last.content));
        if (steps.length) return steps.shift()!;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      }),
      undefined,
      { options: { control: its.options } },
    );
    const page = async (method: string, path: string, body?: object, device = owner) => {
      const response = await home.handle(new Request(`http://home${path}`, { method, ...(body && { body: JSON.stringify(body) }) }), path, device);
      return { status: response.status, ...((await response.json()) as { control?: unknown; error?: string }) };
    };
    expect((await page('GET', '/plugins')).control).toEqual({ why: null, picked: [], installed: ['TextEdit'] });
    expect((await page('GET', '/plugins', undefined, { id: 'phone', mayConnect: false })).control).toBeNull();
    expect((await page('PUT', '/plugins/control', { app: 'TextEdit', on: true }, { id: 'phone', mayConnect: false })).status).toBe(403);
    expect(await page('PUT', '/plugins/control', { app: 'Nope', on: true })).toMatchObject({ status: 422, error: 'That app isn’t on this Mac.' });

    home.say('Change Tuesday to Friday in my letter.');
    await home.idle();
    const [worker] = home.workers.all();
    expect(worker).toMatchObject({ state: 'needs_you', asks: 'May I use TextEdit for this job, in “letter.txt”?' });
    expect(its.log()).toEqual([]);
    const press = (device: Device) => home.handle(new Request('http://home/', { method: 'POST', body: JSON.stringify({ yes: true }) }), `/workers/${worker!.id}/approvals/${worker!.approval!.id}`, device);
    expect((await press({ id: 'phone', mayConnect: true, mayPlugIn: false })).status).toBe(403);
    expect((await press(owner)).status).toBe(204);
    await until('it saved', () => heard.length === 3, 10_000);
    expect(readFileSync(its.file, 'utf8')).toContain('Friday');
    expect((await page('GET', '/plugins')).control).toMatchObject({ picked: ['TextEdit'] });
    const { serve } = its.log().findLast(({ serve }) => serve)!;
    expect(isThere(serve!)).toBe(true);
    home.workers.stop(worker!.id);
    await until('the driver is gone', () => !isThere(serve!));
    expect(home.workers.get(worker!.id)).toMatchObject({ state: 'stopped', basis: expect.stringContaining('save in TextEdit') });
  });
});
