import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as connectPlainly } from 'node:net';
import { connect } from 'node:tls';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { openHome, type Home } from '../../core/src/index.ts';
import { Auth, Refused } from '../src/auth.ts';
import { confirmWith, createServer } from '../src/server.ts';

const folders: string[] = [];
const servers: Bun.Subprocess[] = [];
const homes: Home[] = [];
let port = 18_800;

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.kill('SIGKILL');
    await server.exited;
  }
  homes.splice(0).forEach((home) => home.close());
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function start(more: Record<string, string> = {}, data = mkdtempSync(join(tmpdir(), 'paper-aero-phones-'))) {
  if (!folders.includes(data)) folders.push(data);
  const here = `http://localhost:${port++}`;
  const phones = `https://my-mac.local:${port++}`;
  const server = Bun.spawn(['bun', join(import.meta.dir, '../src/main.ts')], {
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], PORT: new URL(here).port, DATA: data, PHONES_AT: phones, LOOK_UP: 'no', ...more },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  servers.push(server);
  const words = server.stdout.getReader();
  for (let log = ''; !log.includes('Paper Aero is at'); ) {
    const { value, done } = await words.read();
    if (done) throw new Error(`It stopped: ${log}`);
    log += new TextDecoder().decode(value);
  }
  const at = `https://127.0.0.1:${new URL(phones).port}`;
  const asPhone = (path: string, init: { method?: string; body?: object; cookie?: string; origin?: string } = {}) =>
    fetch(`${at}/api${path}`, {
      method: init.method ?? 'GET',
      headers: { origin: init.origin ?? phones, 'user-agent': 'iPhone', ...(init.cookie ? { cookie: init.cookie } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      tls: { rejectUnauthorized: false },
    });
  const asMac = (path: string, method = 'GET') => fetch(`${here}/api${path}`, { method, headers: { origin: here }, ...(method === 'POST' ? { body: '{}' } : {}) });
  const invite = async () => new URL(((await (await asMac('/phones/new', 'POST')).json()) as { link: string }).link).searchParams;
  const letIn = async () => {
    const answer = await asPhone('/pair', { method: 'POST', body: { code: (await invite()).get('code') } });
    expect(answer.status).toBe(200);
    return answer.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { data, phones, asPhone, asMac, invite, letIn, port: Number(new URL(phones).port) };
}

describe('phones, beside a computer without sign-in', () => {
  const open = { WITHOUT_SIGN_IN: 'yes' };

  test('nobody gets anything without being let in', async () => {
    const { asPhone, asMac } = await start(open);
    expect((await asMac('/open')).status).toBe(200);
    for (const path of ['/open', '/devices', '/connections', '/plugins', '/search?q=a']) expect((await asPhone(path)).status).toBe(401);
    expect((await asPhone('/phones/new', { method: 'POST', body: {} })).status).toBe(401);
    expect((await asPhone('/passkey/new', { method: 'POST', body: {} })).status).toBe(401);
    expect(await (await asPhone('/me')).json()).toEqual({ signedIn: false, setUp: true, device: null, passkeys: false });
  });

  test('the computer itself is only reachable from the computer', async () => {
    const address = Object.values(networkInterfaces()).flat().find((each) => each && !each.internal && each.family === 'IPv4')?.address;
    const { port: phonePort } = await start(open);
    if (!address) return;
    expect(await isReachable(address, phonePort - 1)).toBe(false);
    expect(await isReachable('127.0.0.1', phonePort - 1)).toBe(true);
    expect(await isReachable(address, phonePort)).toBe(true);
  });

  test('a code lets one phone in, once, and signing it out works at once', async () => {
    const { asPhone, asMac, invite } = await start(open);
    const code = (await invite()).get('code');
    const answer = await asPhone('/pair', { method: 'POST', body: { code } });
    const cookie = answer.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly; SameSite=Strict; Path=/');
    const phone = cookie.split(';')[0]!;
    expect((await asPhone('/open', { cookie: phone })).status).toBe(200);
    expect((await asPhone('/pair', { method: 'POST', body: { code } })).status).toBe(403);

    const { devices } = (await (await asMac('/devices')).json()) as { devices: { id: string; name: string }[] };
    expect(devices.map(({ name }) => name)).toEqual(['iPhone']);
    await asMac(`/devices/${devices[0]!.id}`, 'DELETE');
    expect((await asPhone('/open', { cookie: phone })).status).toBe(401);
  });

  test('a new code ends the old one, and guessing ends it too', async () => {
    const { asPhone, invite } = await start(open);
    const old = (await invite()).get('code');
    const code = (await invite()).get('code');
    const tryWith = async (code: string | null) => (await asPhone('/pair', { method: 'POST', body: { code } })).status;
    expect(await tryWith(old)).toBe(403);
    for (let i = 0; i < 9; i++) expect(await tryWith(`guess-${i}`)).toBe(403);
    expect(await tryWith(code)).toBe(403);
  });

  test('a phone can’t let others in, or connect models and plug-ins', async () => {
    const { asPhone, letIn } = await start(open);
    const cookie = await letIn();
    expect((await asPhone('/phones/new', { method: 'POST', body: {}, cookie })).status).toBe(404);
    expect(await (await asPhone('/devices', { cookie })).json()).toMatchObject({ phones: false });
    expect(await (await asPhone('/models', { cookie })).json()).toMatchObject({ mayConnect: false });
    expect(await (await asPhone('/plugins', { cookie })).json()).toMatchObject({ mayConnect: false });
  });

  test('another page can’t act for the phone', async () => {
    const { asPhone, letIn } = await start(open);
    const cookie = await letIn();
    expect((await asPhone('/messages', { method: 'POST', body: {}, cookie, origin: 'https://example.com' })).status).toBe(403);
  });

  test('an app without a browser gets a token, and a name of its own', async () => {
    const { asMac, invite, port } = await start(open);
    const code = (await invite()).get('code');
    const call = (path: string, init: RequestInit = {}) => fetch(`https://127.0.0.1:${port}/api${path}`, { ...init, tls: { rejectUnauthorized: false } });
    const answer = await call('/pair', { method: 'POST', body: JSON.stringify({ code, name: 'Paper Aero on Leto', token: true }) });
    expect(answer.headers.get('set-cookie')).toBeNull();
    const { token } = (await answer.json()) as { token: string };
    const headers = { authorization: `Bearer ${token}` };
    expect(await (await call('/me', { headers })).json()).toMatchObject({ signedIn: true });
    expect((await call('/messages', { method: 'POST', body: '{}', headers })).status).toBe(400);
    expect((await call('/messages', { method: 'POST', body: '{}', headers: { ...headers, origin: 'https://example.com' } })).status).toBe(403);
    expect((await call('/messages', { method: 'POST', body: '{}' })).status).toBe(403);
    const updates = await call('/updates?after=0', { headers });
    const { devices } = (await (await asMac('/devices')).json()) as { devices: { id: string; name: string }[] };
    expect(devices.map(({ name }) => name)).toEqual(['Paper Aero on Leto']);
    await asMac(`/devices/${devices[0]!.id}`, 'DELETE');
    await updates.text();
    expect((await call('/open', { headers })).status).toBe(401);
  });

  test('the link names the certificate that’s there, also after a restart', async () => {
    const first = await start(open);
    const { home, print } = Object.fromEntries(await first.invite());
    expect(home).toBe(first.phones);
    expect(print).toBe(await fingerprintAt(first.port));
    const cookie = await first.letIn();
    servers[0]!.kill('SIGKILL');
    await servers[0]!.exited;
    const second = await start(open, first.data);
    expect(await fingerprintAt(second.port)).toBe(print!);
    expect((await second.asPhone('/open', { cookie })).status).toBe(200);
  });
});

test('with passkeys, only a device that is signed in can let a phone in', async () => {
  const { asMac } = await start();
  expect((await asMac('/phones/new', 'POST')).status).toBe(401);
});

test('a code an app asked for only works with that app’s proof', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'paper-aero-phones-'));
  folders.push(folder);
  const auth = new Auth(join(folder, 'sign-in.sqlite'), 'https://aero.example.com', 'CODE');
  const { code } = auth.newPairing(createHash('sha256').update('mine').digest('base64url'));
  expect(() => auth.pair(code, '', 'Mac')).toThrow(Refused);
  expect(() => auth.pair(code, 'yours', 'Mac')).toThrow(Refused);
  expect(auth.pair(code, 'mine', 'Mac')).toBeString();
});

describe('a key that only lends a computer', () => {
  const challenge = createHash('sha256').update('mine').digest('base64url');
  const site = () => {
    const folder = mkdtempSync(join(tmpdir(), 'paper-aero-phones-'));
    folders.push(folder);
    const origin = 'https://aero.example.com';
    const auth = new Auth(join(folder, 'sign-in.sqlite'), origin, 'CODE');
    const home = openHome({ folder: join(folder, 'home') });
    homes.push(home);
    const serve = createServer({ home, auth, entry: 'passkey', origin, phones: null, webFolder: folder });
    const ask = (path: string, { body, token, cookie }: { body?: object; token?: string; cookie?: string } = {}, method = body ? 'POST' : 'GET') =>
      serve(new Request(`${origin}/api${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { origin, cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const pair = async (body: object) => ((await (await ask('/pair', { body: { proof: 'mine', name: 'Study', token: true, ...body } })).json()) as { token: string }).token;
    const setUp = () => {
      const db = new Database(join(folder, 'sign-in.sqlite'));
      db.run("INSERT INTO passkeys VALUES ('owner', x'00', 0, '[]', 0)");
      db.close();
    };
    return { auth, ask, pair, setUp };
  };

  test('can offer folders and leave, whoever asks for it with whatever code', async () => {
    const { auth, ask, pair } = site();
    const asked = await pair({ code: auth.newPairing(challenge, true).code });
    const linked = await pair({ code: auth.newPairing().code, for: 'projects' });
    for (const [token, isIn] of [[asked, true], [linked, false]] as const) {
      expect(await (await ask('/computers/me', { token, body: { name: 'Study', system: 'linux', works: true, tools: [], projects: [] } }, 'PUT')).json()).toMatchObject({ isIn });
      for (const path of ['/open', '/devices', '/connected', '/models']) expect((await ask(path, { token })).status).toBe(403);
      expect((await ask(`/devices/${auth.devices()[0]!.id}`, { token }, 'DELETE')).status).toBe(403);
      expect((await ask('/connect', { token, body: { challenge } })).status).toBe(403);
    }
    expect(auth.devices()).toHaveLength(2);
    expect((await ask('/leave', { token: asked, body: {} })).status).toBe(204);
    expect((await ask('/computers/me', { token: asked, body: { projects: [] } }, 'PUT')).status).toBe(401);
    const app = await pair({ code: auth.newPairing(challenge).code });
    expect((await ask('/open', { token: app })).status).toBe(200);
  });

  test('doesn’t lead to a passkey, and neither does any other sign-in', async () => {
    const { auth, ask, pair, setUp } = site();
    expect((await ask('/passkey/new', { body: { code: 'CODE' } })).status).toBe(403);
    expect((await ask('/passkey/new', { cookie: 'x=y', body: { code: 'CODE' } })).status).toBe(200);
    setUp();
    const lender = await pair({ code: auth.newPairing(challenge, true).code });
    const app = await pair({ code: auth.newPairing(challenge).code });
    const cookie = auth.cookie((auth as unknown as { signIn: (name: string) => string }).signIn('Mac')).split(';')[0]!;
    for (const who of [{ token: lender }, { token: app }, { cookie }])
      for (const path of ['/passkey/new', '/passkey/save']) expect((await ask(path, { ...who, body: { code: 'CODE', response: { id: 'made up' } } })).status).toBe(403);
  });

  test('a passkey is only asked for what there can be', async () => {
    const { ask, setUp } = site();
    setUp();
    for (const to of [undefined, 'projects', crypto.randomUUID()]) expect((await ask('/passkey/ask', { cookie: 'x=y', body: { for: to } })).status).toBe(200);
    for (const to of ['', 'sign in', 7, 'x'.repeat(1_000_000), `${crypto.randomUUID()}\n`]) expect((await ask('/passkey/ask', { cookie: 'x=y', body: { for: to } })).status).toBe(400);
  });

  test('isn’t given to someone who is only signed in', async () => {
    const { auth, ask } = site();
    // What a browser gets after a passkey, without going through one here.
    const cookie = auth.cookie((auth as unknown as { signIn: (name: string) => string }).signIn('Mac')).split(';')[0]!;
    expect((await ask('/connect', { cookie, body: { challenge } })).status).toBe(200);
    expect((await ask('/connect', { cookie, body: { challenge, for: 'projects' } })).status).toBe(403);
    expect((await ask('/connect', { cookie, body: { challenge, for: 'projects', response: { id: 'made up' } } })).status).toBe(403);
    expect((await ask('/connect', { cookie, body: { challenge, for: 'everything' } })).status).toBe(400);
  });
});

/** A passkey kept in memory. */
function passkeyIn(folder: string, rpID: string, origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x!, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y!, 'base64url')]);
  const db = new Database(join(folder, 'sign-in.sqlite'));
  db.query("INSERT INTO passkeys VALUES ('b3duZXI', ?, 0, '[]', 0)").run(cose);
  db.close();
  return ({ challenge }: { challenge: string }) => {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
    const authenticatorData = Buffer.concat([createHash('sha256').update(rpID).digest(), Buffer.from('0500000000', 'hex')]);
    const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]), privateKey);
    const response = { clientDataJSON: clientData.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'), signature: signature.toString('base64url') };
    return { id: 'b3duZXI', rawId: 'b3duZXI', type: 'public-key' as const, clientExtensionResults: {}, response };
  };
}

test('a passkey shown for one thing says yes to nothing else, and only once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'paper-aero-phones-'));
  folders.push(folder);
  const auth = new Auth(join(folder, 'sign-in.sqlite'), 'https://aero.example.com', 'CODE');
  const show = passkeyIn(folder, 'aero.example.com', 'https://aero.example.com');
  const confirm = confirmWith(auth);
  expect(await confirm(show(await auth.askFor()), 'this change')).toBe(false);
  expect(await confirm(show(await auth.askFor('that change')), 'this change')).toBe(false);
  await expect(auth.signInWith(show(await auth.askFor('this change')), 'Mac')).rejects.toThrow(Refused);
  expect(await confirm('me', 'this change')).toBe(false);
  const shown = show(await auth.askFor('this change'));
  expect(await confirm(shown, 'this change')).toBe(true);
  expect(await confirm(shown, 'this change')).toBe(false);
  expect(await auth.signInWith(show(await auth.askFor()), 'Mac')).toBeString();
});

test('it says where everything is, and leaving ends the sign-in', async () => {
  const { asPhone, letIn, port } = await start({ WITHOUT_SIGN_IN: 'yes' });
  const places = await fetch(`https://127.0.0.1:${port}/.well-known/paper-aero.json`, { tls: { rejectUnauthorized: false } });
  expect(await places.json()).toEqual({ version: 1, page: '/', api: '/api', pair: '/api/pair', leave: '/api/leave' });
  const cookie = await letIn();
  expect((await asPhone('/leave', { method: 'POST', cookie })).status).toBe(204);
  expect((await asPhone('/open', { cookie })).status).toBe(401);
});

function isReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connectPlainly({ host, port }, () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
  });
}

function fingerprintAt(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
      resolve(socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase());
      socket.destroy();
    });
    socket.on('error', reject);
  });
}
