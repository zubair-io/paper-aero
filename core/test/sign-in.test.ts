import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from '../src/plugins.ts';
import { openHome } from '../src/home.ts';
import { reachFor } from '../src/sign-in.ts';
import { cleanUp, folder, openWith } from './help.ts';

const servers: { stop: (now?: boolean) => unknown }[] = [];
afterEach(() => {
  cleanUp();
  servers.splice(0).forEach((server) => server.stop(true));
});

const APP = 'http://localhost:8787';
const phone = { id: 'phone', mayConnect: true };

/** A plug-in that signs people in, with the service for that at the same address. */
function tasks(change: { server?: object; resource?: object; header?: string | null; registers?: (body: Record<string, unknown>) => object; lasts?: number } = {}) {
  const state = {
    good: 'none yet',
    renewals: 0,
    refresh: '',
    refuses: '' as string,
    needs: '',
    registered: {} as Record<string, unknown>,
    tokens: [] as Record<string, string>[],
    basic: [] as (string | null)[],
    challenge: '',
    asked: [] as string[],
  };
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request): Promise<Response> {
      const { pathname } = new URL(request.url);
      const at = `http://127.0.0.1:${server.port}`;
      state.asked.push(pathname);
      if (pathname === '/.well-known/oauth-protected-resource/mcp') return Response.json({ resource: `${at}/mcp`, authorization_servers: [`${at}/auth`], scopes_supported: ['read'], ...change.resource });
      if (pathname === '/.well-known/oauth-authorization-server/auth') {
        return Response.json({ issuer: `${at}/auth`, authorization_endpoint: `${at}/auth/ask?from=app`, token_endpoint: `${at}/auth/token`, registration_endpoint: `${at}/auth/new`, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true, scopes_supported: ['read', 'write', 'offline_access'], ...change.server });
      }
      if (pathname === '/auth/new') {
        state.registered = (await request.json()) as Record<string, unknown>;
        return Response.json(change.registers?.(state.registered) ?? { client_id: 'app-1' }, { status: 201 });
      }
      if (pathname === '/auth/token') {
        const form = Object.fromEntries(new URLSearchParams(await request.text()));
        state.tokens.push(form);
        state.basic.push(request.headers.get('authorization'));
        const isGood = form['grant_type'] === 'refresh_token' ? form['refresh_token'] === state.refresh : createHash('sha256').update(form['code_verifier'] ?? '').digest('base64url') === state.challenge && form['code'] === 'the-code';
        if (state.refuses) return Response.json({ error: state.refuses }, { status: state.refuses === 'invalid_grant' ? 400 : 503 });
        if (!isGood) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        state.renewals++;
        state.good = `access-${state.renewals}`;
        state.refresh = `refresh-${state.renewals}`;
        return Response.json({ access_token: state.good, token_type: 'Bearer', expires_in: change.lasts ?? 3600, refresh_token: state.refresh });
      }
      if (pathname !== '/mcp') return new Response(null, { status: 404 });
      if (request.headers.get('authorization') !== `Bearer ${state.good}`) return new Response(null, { status: 401, headers: change.header === null ? {} : { 'www-authenticate': change.header ?? 'Bearer realm="tasks, mine", scope="read write"' } });
      const { id, method } = (await request.json()) as { id: number; method: string };
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'list_tasks', description: 'What is to do.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } });
      if (state.needs) return new Response(null, { status: 403, headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${state.needs}"` } });
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Water the plants.' }] } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/mcp`, issuer: `http://127.0.0.1:${server.port}/auth`, state };
}

type Home = Pick<ReturnType<typeof openWith>, 'handle' | 'plugins'>;
interface Answer {
  signIn: string | null;
  plugins: Plugin[];
  error?: string;
}

async function send(home: Home, path: string, body: object, origin = APP): Promise<{ status: number } & Answer> {
  const response = await home.handle(new Request(`${APP}${path}`, { method: 'POST', headers: { origin }, body: JSON.stringify(body) }), path, phone);
  return { status: response.status, ...((await response.json()) as Answer) };
}
const add = (home: Home, url: string, back = `${APP}/plugins`) => send(home, '/plugins', { name: 'Tasks', about: 'what I have to do', url, back });

/** Says yes at the service, as a person would. */
function allow({ state }: ReturnType<typeof tasks>, signIn: string) {
  const asked = Object.fromEntries(new URL(signIn).searchParams);
  state.challenge = asked['code_challenge']!;
  return asked;
}
async function signIn(home: Home, server: ReturnType<typeof tasks>) {
  const asked = allow(server, (await add(home, server.url)).signIn!);
  return send(home, '/plugins/signed-in', { state: asked['state'], code: 'the-code', iss: server.issuer });
}
const use = (home: Home) => {
  const [tool] = home.plugins.capabilities()[0]!.tools;
  return home.plugins.capabilities()[0]!.use!(tool!.function.name, {}, { worker: { id: 'w' } as never, signal: new AbortController().signal, approved: false } as never) as Promise<string>;
};

describe('signing in to a plug-in', () => {
  test('sends them there, takes the way back once, and connects it', async () => {
    const server = tasks();
    const at = folder();
    const home = openWith(null, at);
    const begun = await add(home, server.url);
    expect(begun).toMatchObject({ status: 200, plugins: [] });
    const asked = allow(server, begun.signIn!);
    expect(begun.signIn).toStartWith(`${server.issuer}/ask?from=app&`);
    expect(asked).toMatchObject({ response_type: 'code', client_id: 'app-1', redirect_uri: `${APP}/plugins`, code_challenge_method: 'S256', resource: server.url, scope: 'read write offline_access' });
    expect(server.state.registered).toMatchObject({ redirect_uris: [`${APP}/plugins`], application_type: 'native', token_endpoint_auth_method: 'none' });

    const back = { state: asked['state'], code: 'the-code', iss: server.issuer };
    const done = await send(home, '/plugins/signed-in', back);
    expect(done.plugins).toMatchObject([{ name: 'Tasks', hasKey: false, signIn: 'in', tools: [{ name: 'list_tasks' }] }]);
    expect(JSON.stringify(done)).not.toContain('access-1');
    expect(server.state.tokens[0]).toMatchObject({ grant_type: 'authorization_code', redirect_uri: `${APP}/plugins`, client_id: 'app-1', resource: server.url });
    expect(await use(home)).toContain('Water the plants.');
    expect((await send(home, '/plugins/signed-in', back)).error).toContain('too old, or was used already');
  });

  test('an answer from somewhere else is not used, and what it says is not shown', async () => {
    for (const iss of ['https://evil.example', undefined]) {
      const server = tasks();
      const home = openWith(null);
      const asked = allow(server, (await add(home, server.url)).signIn!);
      const answer = await send(home, '/plugins/signed-in', { state: asked['state'], error: 'server_error', says: 'Call this number', iss });
      expect(answer).toMatchObject({ status: 422, error: 'That answer didn’t come from where you signed in, so it wasn’t used.' });
      expect(server.state.tokens).toEqual([]);
    }
  });

  test('saying no connects nothing', async () => {
    const server = tasks();
    const home = openWith(null);
    const asked = allow(server, (await add(home, server.url)).signIn!);
    expect((await send(home, '/plugins/signed-in', { state: asked['state'], error: 'access_denied', iss: server.issuer })).error).toContain('You didn’t allow it');
    expect(home.plugins.all()).toEqual([]);
  });

  test('it can only come back to the page that asked, over a private line', async () => {
    const server = tasks();
    const home = openWith(null);
    expect((await add(home, server.url, 'https://evil.example/plugins')).status).toBe(400);
    const far = await send(home, '/plugins', { name: 'Tasks', url: server.url, back: 'http://192.168.1.5:8787/plugins' }, 'http://192.168.1.5:8787');
    expect(far.error).toContain('starts with https://');
  });

  test('renews itself before it runs out, keeps the new one, and uses it after a restart', async () => {
    const server = tasks({ lasts: 30 });
    const at = folder();
    const home = openWith(null, at);
    await signIn(home, server);
    const before = server.state.renewals;
    expect(await use(home)).toContain('Water the plants.');
    expect(server.state.renewals).toBeGreaterThan(before);
    home.close();
    const after = openWith(null, at);
    expect(await use(after)).toContain('Water the plants.');
    expect(after.plugins.all()[0]!.signIn).toBe('in');
  });

  test('one that is refused early is renewed once for everyone who waits', async () => {
    const server = tasks();
    const home = openWith(null);
    await signIn(home, server);
    server.state.good = 'taken back';
    expect((await Promise.all([use(home), use(home), use(home)])).every((said) => said.includes('Water the plants.'))).toBe(true);
    expect(server.state.renewals).toBe(2);
  });

  test('one that has ended says so, and signing in again keeps the plug-in and its rules', async () => {
    const server = tasks();
    const home = openWith(null);
    const { plugins } = await signIn(home, server);
    const id = plugins[0]!.id;
    home.plugins.setRule(id, 'list_tasks', 'ask');
    home.plugins.setRule(id, 'list_tasks', 'free');
    server.state.good = 'taken back';
    server.state.refuses = 'temporarily_unavailable';
    expect(await use(home)).toContain('couldn’t be renewed just now');
    expect(home.plugins.all()[0]!.signIn).toBe('in');
    server.state.refuses = 'invalid_grant';
    expect(await use(home)).toContain('Sign in again under Plug-ins');
    expect(home.plugins.all()[0]!.signIn).toBe('ended');
    server.state.refuses = '';
    const again = await send(home, `/plugins/${id}/sign-in`, { back: `${APP}/plugins` });
    const asked = allow(server, again.signIn!);
    const done = await send(home, '/plugins/signed-in', { state: asked['state'], code: 'the-code', iss: server.issuer });
    expect(done.plugins).toMatchObject([{ id, signIn: 'in', tools: [{ rule: 'free', changed: false }] }]);
    expect(await use(home)).toContain('Water the plants.');
  });

  test('nobody is asked to allow something that can’t be done without signing in again', async () => {
    const server = tasks({ lasts: 1 });
    const home = openWith(null);
    const { plugins } = await signIn(home, server);
    home.plugins.setRule(plugins[0]!.id, 'list_tasks', 'ask');
    const [library] = home.plugins.capabilities();
    const tool = library!.tools[0]!.function.name;
    const worker = { id: 'w' } as never;
    expect((await library!.needsYes!(tool, {}, worker))?.question).toContain('May I use Tasks');
    server.state.refuses = 'invalid_grant';
    expect(await library!.needsYes!(tool, {}, worker)).toBeNull();
    expect(await use(home)).toBe('Nothing was done. Your sign-in there has ended. Sign in again under Plug-ins.');
    expect(home.plugins.all()[0]!.signIn).toBe('ended');
  });

  test('when it needs to be allowed more, signing in again asks for all of it', async () => {
    const server = tasks();
    const home = openWith(null);
    const { plugins } = await signIn(home, server);
    server.state.needs = 'share';
    expect(await use(home)).toContain('allow more');
    expect(home.plugins.all()[0]!.signIn).toBe('more');
    server.state.good = 'taken back';
    const again = await send(home, `/plugins/${plugins[0]!.id}/sign-in`, { back: `${APP}/plugins` });
    expect(new URL(again.signIn!).searchParams.get('scope')!.split(' ').toSorted()).toEqual(['offline_access', 'read', 'share', 'write']);
  });

  test('a service that hands out a secret gets it back the way it asked', async () => {
    const server = tasks({ registers: () => ({ client_id: 'app:1', client_secret: 's e', token_endpoint_auth_method: 'client_secret_basic' }) });
    const home = openWith(null);
    await signIn(home, server);
    expect(server.state.basic[0]).toBe(`Basic ${Buffer.from('app%3A1:s+e').toString('base64')}`);
    expect(server.state.tokens[0]).not.toHaveProperty('client_secret');
  });

  test('says plainly when signing in isn’t possible', async () => {
    const cases: [Parameters<typeof tasks>[0], string][] = [
      [{ server: { registration_endpoint: undefined } }, 'doesn’t let an app it doesn’t know'],
      [{ server: { code_challenge_methods_supported: undefined } }, 'doesn’t protect the way back'],
      [{ server: { authorization_endpoint: 'javascript:alert(1)' } }, 'can’t be used'],
      [{ server: { issuer: 'https://honest.example' } }, 'It needs a key.'],
      [{ resource: { resource: 'https://other.example/mcp' } }, 'meant for another address'],
      [{ registers: () => ({ error: 'invalid_redirect_uri' }) }, 'It said: invalid_redirect_uri'],
    ];
    for (const [change, says] of cases) {
      const home = openWith(null);
      const answer = await add(home, tasks(change).url);
      expect(answer.status).toBe(422);
      expect(answer.error).toContain(says);
      expect(home.plugins.all()).toEqual([]);
    }
  });

  test('a plug-in on the internet can’t send a sign-in into the network at home', async () => {
    const reach = await reachFor('https://8.8.8.8/mcp');
    for (const inside of ['https://192.168.0.1/token', 'https://127.0.0.1/token', 'https://[::1]/token', 'https://169.254.169.254/latest']) {
      expect(reach.ask(inside)).rejects.toThrow('into your own network');
    }
    expect(['http://8.8.4.4/token', 'file:///etc/passwd', 'https://me:word@8.8.4.4/'].map((url) => reach.address(url))).toEqual([null, null, null]);
    const home = await reachFor('http://192.168.0.1/mcp');
    expect(home.ask('http://8.8.4.4/token')).rejects.toThrow('wouldn’t be private');
  });

  test('a sign-in is locked in the database like a key', async () => {
    const server = tasks();
    const at = folder();
    const home = openHome({ folder: at, secret: 'x'.repeat(40) });
    await signIn(home, server);
    home.close();
    const file = readFileSync(join(at, 'paper-aero.sqlite'), 'latin1');
    expect(file).not.toContain('access-1');
    expect(file).not.toContain('refresh-1');
    expect(file).toContain('locked:1:');
  });
});
