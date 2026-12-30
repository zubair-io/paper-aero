import { join, normalize } from 'node:path';
import type { Home } from '../../core/src/index.ts';
import { bearer, Refused, type Auth, type Device } from './auth.ts';
import type { Inside } from './inside.ts';
import type { Starter } from './starter.ts';

const SAFETY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
const API = '/api/';
/** Tells an app where everything is, as in CONNECTING.md. */
const PLACES = { version: 1, page: '/', api: '/api', pair: '/api/pair', leave: '/api/leave' };
const CHALLENGE = /^[\w-]{43}$/;
/** What an app says it's for when it only lends a computer. */
const PROJECTS = 'projects';
/** The id of one approval. */
const APPROVAL = /^[0-9a-f-]{36}$/;

export interface Parts {
  home: Home;
  /** Null when there's nobody to let in: no sign-in, and no phones. */
  auth: Auth | null;
  /**
   * Who may come in here. `anyone` turns sign-in off, which main.ts only allows on this computer.
   * `paired` knows only devices that were let in with a code from a device that was already in. `app` is Paper Aero inside
   * an app on this computer, and lets in that app and the browsers it opened.
   */
  entry: 'passkey' | 'paired' | 'anyone' | 'app';
  /** With `app`: who that lets in. */
  inside?: Inside;
  /** With `app`: gets it a first model. */
  starter?: Starter;
  origin: string;
  /** Where phones come in, and the fingerprint of the certificate there when it's one we made. */
  phones: { origin: string; fingerprint?: string } | null;
  webFolder: string;
}

const THIS_COMPUTER: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Paper Aero as an app of its own: one owner, passkeys, and its own pages around the core. */
export function createServer({ home, auth, entry, inside, starter, origin, phones, webFolder }: Parts) {
  const remove = (id: string, current: string): Response => {
    auth!.remove(id);
    home.disconnect(id);
    return new Response(null, { status: 204, headers: id === current ? { 'set-cookie': auth!.cookie(null) } : {} });
  };
  return async (request: Request): Promise<Response> => {
    const { pathname, hostname } = new URL(request.url);
    // Any website can point a name of its own at this computer. Without sign-in, the name is all that tells it apart.
    if ((entry === 'anyone' || entry === 'app') && !THIS_COMPUTER.has(hostname)) return refusal('Paper Aero only answers at localhost here.', 403);
    if (pathname === '/.well-known/paper-aero.json') return Response.json(entry === 'passkey' ? { ...PLACES, connect: '/connect' } : PLACES);
    if (inside && pathname === '/enter') return enter(inside, new URL(request.url).searchParams.get('code') ?? '');
    if (!pathname.startsWith(API)) return page(webFolder, pathname, request.headers.get('if-none-match'));
    if (request.method !== 'GET' && request.headers.get('origin') !== origin && !isFromAnApp(request)) {
      return refusal("That request didn't come from Paper Aero.", 403);
    }
    const path = pathname.slice(API.length - 1);
    const device: Device | null = entry === 'anyone' ? { id: 'local', name: 'This computer', paired: false } : ((inside ?? auth)?.device(request) ?? null);
    const key = `${request.method} ${path}`;
    if (key === 'GET /me') {
      return Response.json(
        { signedIn: device !== null, setUp: entry !== 'passkey' || auth?.isSetUp === true, device: device?.id ?? null, passkeys: entry === 'passkey', ...(inside ? { inApp: true } : {}) },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    if (auth && entry === 'passkey' && path.startsWith('/passkey/')) return passkeys(auth, request, key);
    if (auth && key === 'POST /pair') return pair(auth, request);
    if (!device) return refusal('Sign in first.', 401);
    if (inside && key === 'POST /browser') return Response.json({ link: `${origin}/enter?code=${inside.newCode()}` }, { headers: { 'cache-control': 'no-store' } });
    if (starter && /^\/starter(?=\/|$)/.test(path)) return starter.handle(request, path.slice('/starter'.length));
    if (auth && key === 'POST /leave') return remove(device.id, device.id);
    if (device.lends) return home.handle(request, path, { id: device.id, mayConnect: false, lends: device.lends });
    if (auth && key === 'GET /devices') return Response.json({ devices: auth.devices(), current: device.id, phones: phones !== null && !device.paired });
    if (auth && phones && !device.paired && key === 'POST /phones/new') {
      const { code, until } = auth.newPairing();
      return Response.json({ link: pairingLink(phones, code), until }, { headers: { 'cache-control': 'no-store' } });
    }
    if (auth && entry === 'passkey' && !device.paired && key === 'POST /connect') {
      return letAppIn(auth, request);
    }
    const removal = auth && /^DELETE \/devices\/([0-9a-f-]{36})$/.exec(key);
    if (removal) return remove(removal[1]!, device.id);
    return home.handle(request, path, { id: device.id, mayConnect: !device.paired, mayPick: device.picks === true });
  };
}

/** Lets in a browser that the app opened. */
function enter(inside: Inside, code: string): Response {
  const cookie = inside.enter(code);
  return new Response(null, { status: 303, headers: { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...(cookie ? { 'set-cookie': cookie } : {}) } });
}

/** For the core: whether the owner showed a passkey for this approval. */
export function confirmWith(auth: Auth): (proof: unknown, approval: string) => Promise<boolean> {
  return async (proof, approval) => {
    if (!proof || typeof proof !== 'object' || !('id' in proof)) return false;
    try {
      await auth.check(proof as never, approval);
      return true;
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  };
}

/** What the phone's camera reads. The app opens the address, and only if the certificate there is the one in here. */
function pairingLink({ origin, fingerprint }: NonNullable<Parts['phones']>, code: string): string {
  return `paperaero://pair?${new URLSearchParams({ home: origin, code, ...(fingerprint ? { print: fingerprint } : {}) })}`;
}

/** A page always says where it's from, so a request that doesn't, and signs itself, wasn't sent by one. */
function isFromAnApp(request: Request): boolean {
  if (request.headers.has('origin') || request.headers.has('cookie')) return false;
  return bearer(request) !== null || new URL(request.url).pathname === `${API}pair`;
}

/** Lending a computer lets workers run commands on it, so being signed in isn't enough: the owner shows a passkey for each one. */
async function letAppIn(auth: Auth, request: Request): Promise<Response> {
  const { challenge, for: purpose, response } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof challenge !== 'string' || !CHALLENGE.test(challenge) || (purpose !== undefined && purpose !== PROJECTS)) return refusal('That app didn’t ask in a way I know.', 400);
  if (purpose === PROJECTS) {
    if (!response || typeof response !== 'object' || !('id' in response)) return refusal('Confirm with your passkey to use a computer.', 403);
    try {
      await auth.check(response as never, PROJECTS);
    } catch (error) {
      if (error instanceof Refused) return refusal(error.message, 403);
      throw error;
    }
  }
  return Response.json(auth.newPairing(challenge, purpose === PROJECTS), { headers: { 'cache-control': 'no-store' } });
}

async function pair(auth: Auth, request: Request): Promise<Response> {
  const { code, proof, name, token: asToken, for: purpose } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const deviceName = typeof name === 'string' && name.trim() ? name.trim() : describeDevice(request.headers.get('user-agent') ?? '');
  try {
    const token = auth.pair(typeof code === 'string' ? code : '', typeof proof === 'string' ? proof : '', deviceName, purpose === PROJECTS);
    const headers = { 'cache-control': 'no-store' };
    return asToken === true ? Response.json({ token }, { headers }) : Response.json({ ok: true }, { headers: { ...headers, 'set-cookie': auth.cookie(token) } });
  } catch (error) {
    if (error instanceof Refused) return refusal(error.message, 403);
    throw error;
  }
}

async function passkeys(auth: Auth, request: Request, key: string): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const code = typeof body['code'] === 'string' ? body['code'] : '';
  const deviceName = describeDevice(request.headers.get('user-agent') ?? '');
  const signedInAs = (token: string) => Response.json({ ok: true }, { headers: { 'set-cookie': auth.cookie(token) } });
  try {
    switch (key) {
      case 'POST /passkey/new':
        return Response.json(await auth.registrationOptions(code));
      case 'POST /passkey/save':
        return signedInAs(await auth.register(body['response'] as never, code, deviceName));
      case 'POST /passkey/ask':
        // Anyone can ask, and what it's for is remembered, so only what there can be is taken.
        const to = body['for'];
        if (to !== undefined && to !== PROJECTS && !(typeof to === 'string' && APPROVAL.test(to))) return refusal('A passkey isn’t asked for that.', 400);
        return Response.json(await auth.askFor(to));
      case 'POST /passkey/check': {
        const response = body['response'];
        if (!response || typeof response !== 'object' || !('id' in response)) return refusal('No passkey was sent.', 400);
        return signedInAs(await auth.signInWith(response as never, deviceName));
      }
      default:
        return refusal('There is nothing here.', 404);
    }
  } catch (error) {
    if (error instanceof Refused) return refusal(error.message, 403);
    console.error(`${key} failed:`, error);
    return refusal('Something went wrong on the server.', 500);
  }
}

/** `known` is the version the browser has, by the ETag it was sent with. */
async function page(folder: string, path: string, known: string | null): Promise<Response> {
  const wanted = normalize(path).replace(/^(\.\.[/\\])+/, '');
  const asset = Bun.file(join(folder, wanted));
  const isAsset = wanted !== '/' && (await asset.exists());
  const file = isAsset ? asset : Bun.file(join(folder, 'index.html'));
  if (!isAsset && (/\.\w+$/.test(wanted) || !(await file.exists()))) {
    return new Response('Not found', { status: 404, headers: SAFETY_HEADERS });
  }
  const hashed = isAsset && /-[A-Z0-9]{8}\.\w+$/.test(wanted);
  const etag = `"${file.size.toString(36)}-${file.lastModified.toString(36)}"`;
  const headers = { ...SAFETY_HEADERS, etag, 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' };
  // A proxy that compresses the file marks its version as weak.
  return known?.replace(/^W\//, '') === etag ? new Response(null, { status: 304, headers }) : new Response(file, { headers });
}

function refusal(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
}

function describeDevice(agent: string): string {
  const device = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android phone'],
    [/Macintosh/, 'Mac'],
    [/Windows/, 'Windows PC'],
    [/Linux/, 'Linux computer'],
  ].find(([pattern]) => (pattern as RegExp).test(agent))?.[1] as string | undefined;
  return device ?? 'A browser';
}
