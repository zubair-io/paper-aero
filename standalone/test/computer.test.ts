import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome } from '../../core/src/index.ts';

const undo: (() => unknown)[] = [];
afterEach(async () => {
  for (const each of undo.splice(0).reverse()) await each();
});

function folder(): string {
  const at = realpathSync(mkdtempSync(join(tmpdir(), 'paper-aero-computer-')));
  undo.push(() => rmSync(at, { recursive: true, force: true }));
  return at;
}

const sh = (at: string, ...line: string[]) => {
  const { success, stderr } = Bun.spawnSync(line, { cwd: at });
  if (!success) throw new Error(stderr.toString());
};

function repository(name: string): string {
  const at = join(folder(), name);
  mkdirSync(at);
  writeFileSync(join(at, 'a.txt'), 'hello\n');
  sh(at, 'git', 'init', '-q', '-b', 'main');
  sh(at, 'git', 'add', '-A');
  sh(at, 'git', '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'Start');
  return at;
}

function certificate(): { key: string; cert: string; print: string } {
  const at = folder();
  sh(at, 'openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=Paper Aero', '-addext', 'subjectAltName=DNS:localhost', '-keyout', 'key.pem', '-out', 'cert.pem');
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => readFileSync(join(at, name), 'utf8')) as [string, string];
  const der = Buffer.from(cert.replace(/-----[^-]+-----|\s/g, ''), 'base64');
  return { key, cert, print: new Bun.CryptoHasher('sha256').update(der).digest('hex') };
}

/** A home that lets apps in as CONNECTING.md says, with a certificate of its own and keys that run out when told to. */
function serve() {
  const { key, cert, print } = certificate();
  const home = openHome({ folder: folder(), computer: 'Basement' });
  const keys = { token: 'first', refresh: 'next-1', traded: 0 };
  const server = Bun.serve({
    port: 0,
    tls: { key, cert },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/.well-known/paper-aero.json') return Response.json({ version: 1, page: '/', api: '/inner/api', pair: '/let-in', leave: '/bye' });
      // A home may only read a body that says what it is.
      if (request.body && request.headers.get('content-type') !== 'application/json') return Response.json({ error: 'Say what that is.' }, { status: 415 });
      if (url.pathname === '/let-in') {
        const { code, proof, refresh, for: purpose } = (await request.json()) as { code?: string; proof?: string; refresh?: string; for?: string };
        if (code && purpose !== 'projects') return Response.json({ error: 'That key would open too much.' }, { status: 403 });
        if (code === 'right' || (code === 'bound' && proof === 'mine')) return Response.json({ token: keys.token, refresh: keys.refresh });
        if (!refresh || refresh !== keys.refresh) return Response.json({ error: 'That code was used already.' }, { status: refresh ? 401 : 403 });
        keys.traded++;
        keys.token = `token-${keys.traded}`;
        keys.refresh = `next-${keys.traded + 1}`;
        return Response.json({ token: keys.token, refresh: keys.refresh });
      }
      if (request.headers.get('authorization') !== `Bearer ${keys.token}`) return Response.json({ error: 'Sign in first.' }, { status: 401 });
      if (url.pathname === '/bye') {
        keys.token = 'gone';
        return Response.json({});
      }
      return home.handle(request, url.pathname.slice('/inner/api'.length), { id: 'program', mayConnect: false });
    },
  });
  undo.push(() => (server.stop(true), home.close()));
  const origin = `https://localhost:${server.port}`;
  const link = (more: Record<string, string> = {}) => `paperaero://pair?${new URLSearchParams({ home: origin, code: 'right', print, ...more })}`;
  return { home, keys, link, stop: () => server.stop(true) };
}

function program(data = folder()) {
  const start = (...line: string[]) => Bun.spawn(['bun', join(import.meta.dir, '../src/computer.ts'), ...line], { env: { PATH: process.env['PATH'], HOME: folder(), DATA: data, COMPUTER_NAME: 'Study' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const type = async (typed: string, ...line: string[]) => {
    const child = start(...line);
    if (typed) child.stdin.write(typed);
    child.stdin.end();
    const [out, wrong, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { said: out + wrong, code };
  };
  return { data, start, type, run: (...line: string[]) => type('', ...line) };
}

async function until(what: string, check: () => unknown): Promise<void> {
  for (const end = Date.now() + 8_000; !check(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`Never happened: ${what}`);
}

describe('the program on another computer', () => {
  test('connects with a link, lends the folders picked there, and stays with it when its key runs out', async () => {
    const { home, keys, link } = serve();
    const { data, run, start } = program();
    const [garden, later] = [repository('garden'), repository('later')];
    expect(await run('connect', link())).toMatchObject({ code: 0 });
    expect(statSync(join(data, 'home.json')).mode & 0o777).toBe(0o600);
    expect((await run('add', garden)).said).toContain('garden can be worked on');
    expect((await run('list')).said.trim()).toBe(garden);

    const child = start('start', '--json');
    undo.push(() => child.kill('SIGKILL'));
    let said = '';
    void (async () => {
      for await (const bytes of child.stdout) said += new TextDecoder().decode(bytes);
    })();
    await until('it asks', () => said.includes('"asking"'));
    const [computer] = home.computers.all();
    expect(computer).toMatchObject({ name: 'Study', isIn: false, projects: [{ name: 'garden', folder: garden }] });
    home.computers.letIn(computer!.id);
    await until('it is in', () => said.includes('"in"'));
    expect(home.projects.all().map(({ name }) => name)).toEqual(['garden']);

    keys.token = 'something else';
    await run('add', later);
    await until('the new folder is there', () => home.projects.all().length === 2);
    expect(keys.traded).toBe(1);

    home.computers.takeOff(computer!.id);
    expect(await child.exited).toBe(1);
    expect(said.trim().split('\n').at(-1)).toContain('"ended"');
  }, 20_000);

  test('can be run by an app: a link that isn’t in its arguments, answers as JSON, and an end when the app goes', async () => {
    const { home, keys, link } = serve();
    const { data, run, type, start } = program();
    const garden = repository('garden');
    expect(JSON.parse((await run('list', '--json')).said)).toEqual({ home: null, folders: [] });
    expect((await type(link({ code: 'bound' }), 'connect', '-')).code).toBe(1);
    expect((await type(`${link({ code: 'bound', proof: 'mine' })}\n`, 'connect', '-')).code).toBe(0);
    await run('add', garden);
    const { home: at, folders } = JSON.parse((await run('list', '--json')).said);
    expect(at).toStartWith('https://localhost:');
    expect(folders).toEqual([{ folder: garden, name: 'garden', why: null }]);

    const child = start('start', '--json');
    undo.push(() => child.kill('SIGKILL'));
    await until('it asks', () => home.computers.all()[0]?.on);
    child.stdin.end();
    expect(await child.exited).toBe(0);

    keys.token = 'something else';
    const { said, code } = await run('disconnect');
    expect({ code, said, key: keys.token }).toEqual({ code: 0, said: 'This computer is disconnected.\n', key: 'gone' });
    expect(JSON.parse((await run('list', '--json')).said)).toEqual({ home: null, folders: [] });
    expect(statSync(data).isDirectory()).toBe(true);
  }, 20_000);

  test('can be disconnected when the home isn’t there', async () => {
    const { link, stop } = serve();
    const { run } = program();
    await run('connect', link());
    stop();
    expect(await run('disconnect')).toMatchObject({ code: 0, said: expect.stringContaining('couldn’t be told') });
    expect((await run('start')).said).toContain('isn’t connected');
  }, 20_000);

  test('has its folders back when it connects to the same home again, and only there', async () => {
    const { home, link, keys } = serve();
    const { run, start } = program();
    const papers = folder();
    writeFileSync(join(papers, 'plan.md'), 'Grow things.\n');
    const garden = repository('garden');
    const folders = async () => (JSON.parse((await run('list', '--json')).said) as { folders: { folder: string; why: string | null }[] }).folders;
    await run('connect', link());
    await run('add', garden);
    await run('add', papers);
    await run('disconnect');
    expect(await folders()).toEqual([]);

    keys.token = 'second';
    expect(await run('connect', link())).toMatchObject({ code: 0 });
    // What was left out of a folder without git isn't known any more, so none of it is lent before someone looked again.
    expect(await folders()).toMatchObject([{ folder: garden, why: null }, { folder: papers, why: expect.stringContaining('picked again') }]);
    const child = start('start', '--json');
    undo.push(() => child.kill('SIGKILL'));
    let said = '';
    void (async () => {
      for await (const bytes of child.stdout) said += new TextDecoder().decode(bytes);
    })();
    await until('the home knows what is there', () => home.computers.all().some(({ projects }) => projects.length === 2));
    const { id } = home.computers.all().find(({ projects }) => projects.length === 2)!;
    await until('it says who it is there', () => said.includes(`"computer":"${id}"`));
    child.stdin.end();
    await child.exited;

    await run('disconnect');
    const other = serve();
    await run('connect', other.link());
    expect(await folders()).toEqual([]);
  }, 20_000);

  test('gives its code only to the home in the link', async () => {
    const { link, keys } = serve();
    const { run } = program();
    expect((await run('connect', link({ print: '0'.repeat(64) }))).said).toContain('its certificate isn’t the one in the link');
    expect((await run('connect', link({ code: 'wrong' }))).said).toContain('That code was used already.');
    expect((await run('connect', link({ home: 'http://192.0.2.1:9' }))).said).toContain('isn’t https');
    expect((await run('connect', 'https://example.com/?home=a&code=b')).said).toContain('isn’t a link from Paper Aero');
    expect((await run('start')).said).toContain('isn’t connected');
    expect(keys.traded).toBe(0);
  }, 20_000);

  test('says what workers would get of a folder, and takes a repository or any other one', async () => {
    const at = repository('garden');
    mkdirSync(join(at, 'src'));
    const papers = folder();
    writeFileSync(join(papers, 'plan.md'), 'Grow things.\n');
    writeFileSync(join(papers, '.env'), 'KEY=fake-secret-1234\n');
    const { data, run, type } = program();
    expect((await run('look', papers)).said).toMatch(/Workers get 1 file .*\nLeft out:\n {2}\.env {2}looks like a key\n$/);
    expect(JSON.parse((await type('.env\n', 'look', '--json', '--bring', papers)).said)).toMatchObject({ folder: papers, repository: null, files: 2, leftOut: [] });
    expect((await run('list')).said.trim()).toBe('None yet.');
    for (const each of [data, '/nowhere', '/']) expect(await run('add', each)).toMatchObject({ code: 1 });
    expect((await run('add', join(at, 'src'))).said).toContain('garden can be worked on');
    expect(await type('.env\n', 'add', '--bring', papers)).toMatchObject({ code: 0, said: expect.stringContaining('isn’t in git') });
    expect(JSON.parse((await run('list', '--json')).said).folders.map(({ folder, why }: { folder: string; why: string | null }) => [folder, why])).toEqual([[at, null], [papers, null]]);
    for (const each of [at, papers]) expect((await run('remove', each)).said).toContain('taken away');
    expect((await run('list')).said.trim()).toBe('None yet.');
    expect((await run('look', papers)).said).toContain('.env');
  }, 20_000);
});
