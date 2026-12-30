import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome } from '../../core/src/index.ts';
import { Engine } from '../src/engine.ts';
import { ownConnection, Starter, type StarterOptions } from '../src/starter.ts';

const KEY = 'k'.repeat(43);
const FAKE = join(import.meta.dir, 'fake-engine.ts');
const OFFER = { model: 'small:1b', name: 'Small', bytes: 1_000, memory: { good: 48, least: 32 } };
const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  for (const each of cleanUp.splice(0).reverse()) await each();
});

const newFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), 'paper-aero-inside-'));
  cleanUp.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

/** Starts it the way the app does. */
async function startIn(folder: string, key = KEY) {
  writeFileSync(join(folder, 'index.html'), 'Paper Aero');
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/inside.ts')], {
    env: { PATH: process.env['PATH']!, HOME: folder, DATA: join(folder, 'home'), WEB: folder, ENGINE: FAKE },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  cleanUp.push(() => child.kill('SIGKILL'));
  child.stdin.write(`${key}\n`);
  await child.stdin.flush();
  const { value } = await child.stdout.getReader().read();
  const at = value ? (JSON.parse(new TextDecoder().decode(value)) as { at: string }).at : '';
  return { child, at, call: (path: string, init: RequestInit = {}) => fetch(at + path, { redirect: 'manual', ...init, headers: { authorization: `Bearer ${KEY}`, ...init.headers } }) };
}

async function until<T>(what: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(20)) {
    const got = await what();
    if (got) return got;
  }
  throw new Error('It never came to that.');
}

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('only the app with its key gets in, and a browser it opened', async () => {
  const { at, call } = await startIn(newFolder());
  expect((await call('/api/models')).status).toBe(200);
  expect((await call('/api/models', { headers: { authorization: 'Bearer another' } })).status).toBe(401);
  expect((await fetch(`${at}/api/models`)).status).toBe(401);
  expect((await fetch(`${at}/api/browser`, { method: 'POST', headers: { origin: at } })).status).toBe(401);
  expect((await call('/api/models', { headers: { host: 'example.com' } })).status).toBe(403);

  const { link } = (await (await call('/api/browser', { method: 'POST' })).json()) as { link: string };
  const entered = await fetch(link, { redirect: 'manual' });
  expect([entered.status, entered.headers.get('location')]).toEqual([303, '/']);
  const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
  expect((await fetch(`${at}/api/models`, { headers: { cookie } })).status).toBe(200);
  expect((await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')).toBeNull();
});

test('the app can add a project from any folder, and a browser it opened can’t', async () => {
  const { at, call } = await startIn(newFolder());
  const project = newFolder();
  writeFileSync(join(project, 'notes.txt'), 'Hello');
  const body = JSON.stringify({ folder: project });
  const { link } = (await (await call('/api/browser', { method: 'POST' })).json()) as { link: string };
  const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
  expect((await fetch(`${at}/api/projects`, { method: 'POST', headers: { cookie, origin: at }, body })).status).toBe(422);
  expect((await call('/api/projects/look', { method: 'POST', body })).status).toBe(200);
  const added = await call('/api/projects', { method: 'POST', body });
  expect(added.status).toBe(200);
  expect(((await added.json()) as { projects: unknown[] }).projects).toHaveLength(1);
});

test('it ends with the app, and comes back at the same address', async () => {
  const folder = newFolder();
  const first = await startIn(folder);
  first.child.stdin.end();
  expect(await first.child.exited).toBe(0);
  const second = await startIn(folder);
  expect(second.at).toBe(first.at);
});

test('a second one waits for the first to let go of the data', async () => {
  const folder = newFolder();
  const first = await startIn(folder);
  const second = startIn(folder);
  expect(await Promise.race([second.then(() => 'started'), Bun.sleep(700).then(() => 'waiting')])).toBe('waiting');
  first.child.stdin.end();
  expect((await (await second).call('/api/models')).status).toBe(200);
});

test('without a key it doesn’t start', async () => {
  const { child } = await startIn(newFolder(), 'short');
  expect(await child.exited).toBe(1);
});

function starterIn(folder: string, options: Partial<StarterOptions> = {}) {
  const engine = new Engine({ program: FAKE, folder: join(folder, 'engine'), context: 32_768 });
  const home = openHome({ folder, connections: ownConnection(engine, folder) });
  const starter = new Starter({ home, engine, folder, offer: OFFER, memory: 64, known: [], againMs: 30, ...options });
  const close = async () => (starter.close(), home.close(), await engine.close());
  cleanUp.push(close);
  const call = async (what: string, body?: object) => {
    const response = await starter.handle(new Request('http://127.0.0.1/', what || body ? { method: 'POST', body: JSON.stringify(body ?? {}) } : {}), what);
    return (await response.json()) as { ready: boolean; found: unknown[]; error?: string; offer: { fits: string }; download: { state: string; done: number; why: string | null } };
  };
  const ask = async (text: string) => {
    const { id } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: 'UTC' });
    await home.idle();
    return home.store.answerTo(id)?.text;
  };
  return { home, close, call, ask };
}

test('a model is downloaded, goes on after a break, and answers', async () => {
  const folder = newFolder();
  const { home, call, close, ask } = starterIn(folder);
  expect(await call('')).toMatchObject({ ready: false, offer: { fits: 'well' }, download: { state: 'none', done: 0 } });
  await call('/download');
  await until(async () => (await call('')).download.state === 'waiting');
  await until(async () => (await call('')).ready);
  expect((await call('')).download).toMatchObject({ state: 'here', done: 1_000 });
  expect(await ask('Hello?')).toBe('Hello from here.');
  const { chat } = home.desk.defaults();
  await close();

  const again = starterIn(folder);
  expect(again.home.desk.defaults().chat).toBe(chat);
  expect(await again.ask('Still there?')).toBe('Hello from here.');
});

test('a download waits when it’s paused, also after a restart', async () => {
  const folder = newFolder();
  const { call, close } = starterIn(folder);
  await call('/download');
  await until(async () => (await call('')).download.done > 0);
  expect((await call('/pause')).download.state).toBe('paused');
  await close();
  const again = starterIn(folder);
  await Bun.sleep(100);
  expect((await again.call('')).download.state).toBe('paused');
  await again.call('/download');
  await until(async () => (await again.call('')).ready);
});

test('a model that is here already is found and used', async () => {
  const theirs = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ models: [{ name: 'muse:30b' }, { name: 'nomic-embed-text' }, { name: 'big:cloud', remote_host: 'https://ollama.com' }] }) });
  cleanUp.push(() => theirs.stop(true));
  const known = [
    { from: 'ollama', name: 'Ollama', url: `http://127.0.0.1:${theirs.port}`, list: '/api/tags', app: '/nowhere' },
    { from: 'lmstudio', name: 'LM Studio', url: 'http://127.0.0.1:1', list: '/v1/models', app: tmpdir() },
    { from: 'other', name: 'Other', url: 'http://127.0.0.1:1', list: '/v1/models', app: '/nowhere' },
  ];
  const { home, call } = starterIn(newFolder(), { known });
  expect((await call('')).found).toEqual([{ from: 'ollama', name: 'Ollama', models: ['muse:30b'], isOff: false }, { from: 'lmstudio', name: 'LM Studio', models: [], isOff: true }]);
  expect((await call('/use', { from: 'ollama', model: 'big:cloud' })).error).toBe('That model isn’t there any more.');
  expect((await call('/use', { from: 'ollama', model: 'muse:30b' })).ready).toBe(true);
  expect(home.desk.forChat()).toMatchObject({ model: { name: 'muse:30b' }, connection: { name: 'Ollama', slots: 1 } });
});

test('it doesn’t start a download that won’t fit', async () => {
  const { call } = starterIn(newFolder(), { offer: { ...OFFER, bytes: 1e18 }, memory: 16 });
  expect((await call('/download')).download).toMatchObject({ state: 'stopped', why: expect.stringContaining('enough room') });
  expect((await call('')).offer.fits).toBe('no');
});

test('the engine ends when whoever started it is gone', async () => {
  const folder = newFolder();
  const script = `import { Engine } from ${JSON.stringify(join(import.meta.dir, '../src/engine.ts'))};
await new Engine({ program: ${JSON.stringify(FAKE)}, folder: ${JSON.stringify(folder)}, context: 1 }).up(); console.log('up'); setInterval(() => {}, 1e6);`;
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe' });
  await child.stdout.getReader().read();
  const pid = Number(readFileSync(join(folder, 'pid'), 'utf8'));
  expect(isAlive(pid)).toBe(true);
  child.kill('SIGKILL');
  await until(() => !isAlive(pid));
});
