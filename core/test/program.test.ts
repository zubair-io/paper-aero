import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Mcp } from '../src/mcp.ts';
import { openHome } from '../src/home.ts';
import { Program } from '../src/program.ts';
import { cleanUp, folder } from './help.ts';

const open: Mcp[] = [];
afterEach(() => {
  cleanUp();
  open.splice(0).forEach((each) => each.close());
  delete process.env['OUR_SECRET'];
});
const notes = (speaks: string) => ({ name: 'Notes', about: 'what I wrote down', command: process.execPath, args: [join(import.meta.dir, 'programs.ts'), speaks], env: { NOTES_KEY: 'theirs' } });
const talkTo = (speaks: string) => {
  const mcp = new Mcp(new Program(notes(speaks)), null);
  open.push(mcp);
  return mcp;
};
const isThere = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('a plug-in that runs as a program', () => {
  test('works with today’s protocol and with a greeting first, and is told its own key and none of ours', async () => {
    process.env['OUR_SECRET'] = 'ours';
    for (const [speaks, version, heard] of [['now', '2026-07-28', []], ['before', 'greeted', ['pong']]] as const) {
      const mcp = talkTo(speaks);
      expect((await mcp.tools()).map(({ name, readsOnly }) => [name, readsOnly])).toContainEqual(['read', true]);
      const { said, worked } = await mcp.call('read', {});
      expect([worked, JSON.parse(said)]).toMatchObject([true, { key: 'theirs', ours: null, version, said: heard }]);
    }
  });

  test('starts again after it stopped, and never does the same thing twice by itself', async () => {
    for (const speaks of ['now', 'before']) {
      const mcp = talkTo(speaks);
      const { pid } = JSON.parse((await mcp.call('read', {})).said) as { pid: number };
      expect(await mcp.call('stop', {}).catch((error: unknown) => error)).toMatchObject({ message: 'It stopped before it answered.', mayHaveHappened: true });
      expect((JSON.parse((await mcp.call('read', {})).said) as { pid: number }).pid).not.toBe(pid);
    }
  });

  test('says so when it can’t start, stops at once, or never answers', async () => {
    const missing = new Mcp(new Program({ name: 'Gone', command: '/nowhere/at/all' }), null);
    expect(missing.tools()).rejects.toThrow('It can’t be started');
    expect(talkTo('broken').tools()).rejects.toThrow('It stopped before it answered. The last it printed: NOTES_FOLDER is not set');
    const slow = new Mcp(new Program(notes('now')), null, 200);
    open.push(slow);
    expect(await slow.call('wait', {}).catch((error: unknown) => error)).toMatchObject({ message: 'It took too long to answer.', mayHaveHappened: true });
    expect((await slow.call('read', {})).worked).toBe(true);
  });

  test('is connected from the list and nowhere else, and is gone when the home closes', async () => {
    const at = folder();
    const home = openHome({ folder: at, programs: [notes('now')] });
    const send = async (body: object, mayConnect = true) => {
      const response = await home.handle(new Request('http://localhost/plugins', { method: 'POST', body: JSON.stringify(body) }), '/plugins', { id: 'phone', mayConnect });
      return { status: response.status, ...((await response.json()) as object) };
    };
    expect(await send({ program: 'Notes' }, false)).toMatchObject({ status: 403 });
    expect(await send({ name: 'Mine', url: 'program:Notes' })).toMatchObject({ status: 400 });
    expect(await send({ program: 'Shell' })).toMatchObject({ status: 422 });
    expect(await send({ program: 'Notes' })).toMatchObject({ status: 200, programs: [], plugins: [{ name: 'Notes', about: 'what I wrote down', url: 'A program on the computer Paper Aero runs on' }] });
    const use = async (from: typeof home) => {
      const [library] = from.plugins.capabilities();
      return (await library!.use!(library!.tools[0]!.function.name, {}, { worker: { id: 'w' } as never, signal: new AbortController().signal, approved: false } as never)) as string;
    };
    const pid = Number(/"pid":(\d+)/.exec(await use(home))![1]);
    expect(isThere(pid)).toBe(true);
    home.close();
    for (let i = 0; i < 40 && isThere(pid); i++) await Bun.sleep(100);
    expect(isThere(pid)).toBe(false);

    const without = openHome({ folder: at });
    expect(await use(without)).toContain('isn’t on the list any more');
    without.close();
  });
});
