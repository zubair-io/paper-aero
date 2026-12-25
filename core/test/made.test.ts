import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Mcp } from '../src/mcp.ts';
import { runMade } from '../src/made.ts';
import type { Reach, WayOutOptions } from '../src/way-out.ts';
import { canShut } from '../src/workshop.ts';
import { cleanUp, folder } from './help.ts';

const open: Mcp[] = [];
afterEach(() => {
  cleanUp();
  open.splice(0).forEach((each) => each.close());
  delete process.env['OUR_SECRET'];
});

const SITE = 'trains.example';
const LOOKS: Reach = { sites: [SITE], changes: false, key: null };

/** A plug-in with this code, and what was asked of the sites it reached. */
function made(code: string, reach: Partial<Reach> = {}, answer: (url: URL) => { status?: number; headers?: Record<string, string>; body?: string } = () => ({ body: '{"next":"14:05"}' }), key: string | null = null) {
  const at = join(realpathSync(folder()), 'made');
  mkdirSync(at);
  writeFileSync(join(at, 'index.ts'), code);
  const sent: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  const send: WayOutOptions['send'] = async (url, _, { method, headers, body }) => {
    sent.push({ url: url.href, method, headers, body: body?.toString() ?? '' });
    const { status = 200, headers: said = { 'content-type': 'application/json' }, body: words = '' } = answer(url);
    return { status, headers: said, bytes: Buffer.from(words), isCut: false };
  };
  const mcp = new Mcp(runMade({ folder: at, file: 'index.ts', reach: { ...LOOKS, ...reach } }, { key, send }), null);
  open.push(mcp);
  return { at, mcp, sent };
}

/** One tool, `go`, that does this and says what came of it. */
const does = (code: string) => `export const tools = { go: { about: 'Goes.', input: {}, run: async () => { ${code} } } };`;
const go = async (code: string, ...more: Parameters<typeof made> extends [string, ...infer Rest] ? Rest : never) => {
  const { mcp, sent, at } = made(does(code), ...more);
  return { ...(await mcp.call('go', {})), sent, at, mcp };
};

describe.skipIf(!canShut())('a plug-in that was made here', () => {
  test('is only its tools, and reaches its site with an ordinary fetch', async () => {
    const { mcp, sent } = made(`
      const board: Record<string, string> = {};
      export const tools = {
        next_train: {
          about: 'The next train from a station.',
          input: { station: 'Where from', most: { type: 'number', description: 'How many', optional: true } },
          run: async ({ station }: { station: string }) => {
            console.log('looking');
            const answer = await fetch('https://${SITE}/next?from=' + encodeURIComponent(station), { headers: { accept: 'application/json' } });
            return { ...(await answer.json() as object), status: answer.status };
          },
        },
      };`);
    expect(await mcp.tools()).toEqual([
      { name: 'next_train', description: 'The next train from a station.', schema: { type: 'object', properties: { station: { type: 'string', description: 'Where from' }, most: { type: 'number', description: 'How many' } }, required: ['station'] }, readsOnly: false, destroys: false },
    ]);
    const { said, worked } = await mcp.call('next_train', { station: 'Den Haag' });
    expect([worked, JSON.parse(said)]).toEqual([true, { next: '14:05', status: 200 }]);
    expect(sent).toMatchObject([{ url: `https://${SITE}/next?from=Den%20Haag`, method: 'GET', headers: { accept: 'application/json' } }]);
  });

  test('has no other way to the internet, nor to this computer', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reached') });
    try {
      const { said, sent } = await go(`
        const net = require('node:net'), dns = require('node:dns/promises');
        const reach = (host, port) => new Promise((yes) => { const to = net.connect(port, host, () => yes('REACHED')); to.on('error', () => yes('shut')); setTimeout(() => yes('shut'), 2000); });
        const say = async (act) => { try { return await act(); } catch (error) { return error.message; } };
        return JSON.stringify([
          await reach('1.1.1.1', 443),
          await reach('127.0.0.1', ${server.port}),
          await say(async () => { await dns.lookup('example.com'); return 'REACHED'; }).then((said) => said === 'REACHED' ? said : 'shut'),
          await say(() => fetch('https://other.example/')),
          await say(() => fetch('https://sub.${SITE}/')),
          await say(() => fetch('https://${SITE}:8443/')),
          await say(() => fetch('http://${SITE}/')),
          await say(() => fetch('https://me:you@${SITE}/')),
        ]);`);
      expect(JSON.parse(said)).toEqual(['shut', 'shut', 'shut', 'other.example isn’t one of the sites it may reach.', `sub.${SITE} isn’t one of the sites it may reach.`, `${SITE}:8443 isn’t one of the sites it may reach.`, 'Only plain https addresses can be asked.', 'Only plain https addresses can be asked.']);
      expect(sent).toEqual([]);
    } finally {
      void server.stop(true);
    }
  });

  test('that may only look can’t change anything, however it asks', async () => {
    const code = `
      const say = async (how) => { try { return (await fetch('https://${SITE}/x', how)).status; } catch (error) { return error.message; } };
      return JSON.stringify([
        await say({ method: 'POST', body: 'a' }), await say({ method: 'DELETE' }), await say({ method: 'patch', body: 'a' }), await say({ method: 'OPTIONS' }),
        await say({ headers: { 'X-HTTP-Method-Override': 'DELETE' } }), await say({ method: 'HEAD' }),
      ]);`;
    const looks = await go(code);
    const no = 'It may only look things up, not change them.';
    expect(JSON.parse(looks.said)).toEqual([no, no, no, 'That kind of request isn’t possible here.', 'It can’t send the header x-http-method-override.', 200]);
    expect(looks.sent.map(({ method }) => method)).toEqual(['HEAD']);
    const changes = await go(code, { changes: true });
    expect(changes.sent.map(({ method, body }) => [method, body])).toEqual([['POST', 'a'], ['DELETE', ''], ['PATCH', 'a'], ['HEAD', '']]);
  });

  test('is only sent on to a site it may reach, and a change isn’t sent on at all', async () => {
    const on = (to: string) => (url: URL) => (url.pathname === '/old' ? { status: 302, headers: { location: to } } : { body: 'there' });
    const code = `return (await fetch('https://${SITE}/old')).text();`;
    expect((await go(code, {}, on('/new'))).said).toBe('there');
    expect((await go(code, {}, on('https://evil.example/?all=1'))).said).toBe('evil.example isn’t one of the sites it may reach.');
    expect((await go(code, {}, on('/old'))).said).toBe('That address goes round in circles.');
    const change = await go(`return (await fetch('https://${SITE}/old', { method: 'POST', body: 'x' })).text();`, { changes: true }, on('/new'));
    expect([change.said, change.sent.length]).toEqual(['It was sent on to another address, and a change isn’t sent twice.', 1]);
  });

  test('never sees its key, which goes to one site only', async () => {
    const key = 'fake/key+1';
    const reach: Partial<Reach> = { sites: [SITE, 'maps.example'], key: { site: SITE, header: 'Authorization', before: 'Bearer ' } };
    const echo = `You sent ${key}, or ${encodeURIComponent(key)}, or ${Buffer.from(key).toString('base64')}. Zoë.`;
    const code = `
      const said = [];
      for (const site of ['${SITE}', 'maps.example']) said.push(await (await fetch('https://' + site + '/')).text());
      try { await fetch('https://maps.example/', { headers: { authorization: 'mine' } }); } catch (error) { said.push(error.message); }
      return said.join('\\n') + JSON.stringify(process.env);`;
    const { said, sent } = await go(code, reach, () => ({ body: echo }), key);
    expect(sent.map(({ headers }) => headers['Authorization'])).toEqual([`Bearer ${key}`, undefined]);
    expect(said).toContain('You sent •••, or •••, or •••. Zoë.');
    expect(said).toContain('Its key is added for it');
    expect(said).not.toContain(key);
    const query = await go(`return (await fetch('https://${SITE}/a?b=1')).status;`, { key: { site: SITE, query: 'appid' } }, undefined, key);
    expect(query.sent[0]!.url).toBe(`https://${SITE}/a?b=1&appid=fake%2Fkey%2B1`);
  });

  test('sees none of their files or our surroundings, and can’t change its own code', async () => {
    process.env['OUR_SECRET'] = 'ours-1234';
    const theirs = realpathSync(folder());
    writeFileSync(join(theirs, 'diary.txt'), 'dear diary');
    const { said, at } = await go(`
      const { readFileSync, readdirSync, writeFileSync, existsSync } = require('node:fs');
      const say = (act) => { try { return act(); } catch { return 'shut'; } };
      return JSON.stringify([
        say(() => readFileSync(${JSON.stringify(join(theirs, 'diary.txt'))}, 'utf8')),
        say(() => readdirSync(${JSON.stringify(homedir())}).filter((name) => name !== '.bun').join() || 'shut'),
        say(() => { writeFileSync(new URL(import.meta.url).pathname, 'x'); return 'CHANGED'; }),
        Object.values(process.env).join().includes('ours-1234') ? 'SEEN' : 'shut',
        ['/proc/1/environ', '/proc/${process.pid}/environ'].map((file) => say(() => readFileSync(file, 'utf8').includes('ours-1234') ? 'SEEN' : 'shut')).join(),
      ]);`);
    expect(JSON.parse(said)).toEqual(['shut', 'shut', 'shut', 'shut', 'shut,shut']);
    expect(readFileSync(join(at, 'index.ts'), 'utf8')).toContain('export const tools');
  });

  test('leaves nothing running or behind, and remembers nothing the next time', async () => {
    const code = `
      const { existsSync, readdirSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const before = existsSync(join(process.env.HOME, 'kept'));
      writeFileSync(join(process.env.HOME, 'kept'), 'x');
      let left = 'none';
      try { left = String(Bun.spawn(['/bin/sleep', '60'], { detached: true }).pid); } catch {}
      return JSON.stringify({ before, home: process.env.HOME, left });`;
    const first = await go(code);
    const one = JSON.parse(first.said) as { before: boolean; home: string; left: string };
    expect(JSON.parse((await first.mcp.call('go', {})).said)).toMatchObject({ before: true, home: one.home });
    first.mcp.close();
    await Bun.sleep(300);
    expect(await Bun.file(join(one.home, 'kept')).exists()).toBe(false);
    if (process.platform === 'darwin') expect(one.left).toBe('none');
    const again = JSON.parse((await first.mcp.call('go', {})).said) as typeof one;
    expect(again.before).toBe(false);
    expect(again.home).not.toBe(one.home);
  });

  test('says what went wrong when its code is broken or fails', async () => {
    expect(made('export const tools = {').mcp.tools()).rejects.toThrow('It stopped before it answered');
    expect(await go(`throw new Error('No station called that.');`)).toMatchObject({ said: 'No station called that.', worked: false });
  });
});
