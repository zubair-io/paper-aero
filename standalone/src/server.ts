import { join, normalize } from 'node:path';
import type { Home } from '../../core/src/index.ts';
import { Refused, type Auth } from './auth.ts';

const SAFETY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
const API = '/api/';

export interface Parts {
  home: Home;
  /** Null turns sign-in off, which main.ts only allows on this computer. */
  auth: Auth | null;
  origin: string;
  webFolder: string;
}

/** Paper Aero as an app of its own: one owner, passkeys, and its own pages around the core. */
export function createServer({ home, auth, origin, webFolder }: Parts) {
  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(API)) return page(webFolder, pathname);
    if (request.method !== 'GET' && request.headers.get('origin') !== origin) {
      return refusal("That request didn't come from Paper Aero.", 403);
    }
    const path = pathname.slice(API.length - 1);
    const device = auth ? auth.device(request) : { id: 'local', name: 'This computer' };
    const key = `${request.method} ${path}`;
    if (key === 'GET /me') {
      return Response.json(
        { signedIn: device !== null, setUp: auth?.isSetUp ?? true, device: device?.id ?? null, passkeys: auth !== null },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    if (auth && path.startsWith('/passkey/')) return passkeys(auth, request, key, device !== null);
    if (!device) return refusal('Sign in first.', 401);
    if (auth && key === 'GET /devices') return Response.json({ devices: auth.devices(), current: device.id });
    const removal = auth && /^DELETE \/devices\/([0-9a-f-]{36})$/.exec(key);
    if (removal) {
      const id = removal[1]!;
      auth.remove(id);
      home.disconnect(id);
      return new Response(null, { status: 204, headers: id === device.id ? { 'set-cookie': auth.cookie(null) } : {} });
    }
    return home.handle(request, path, { id: device.id, mayConnect: true });
  };
}

async function passkeys(auth: Auth, request: Request, key: string, signedIn: boolean): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const code = typeof body['code'] === 'string' ? body['code'] : '';
  const deviceName = describeDevice(request.headers.get('user-agent') ?? '');
  const signedInAs = (token: string) => Response.json({ ok: true }, { headers: { 'set-cookie': auth.cookie(token) } });
  try {
    switch (key) {
      case 'POST /passkey/new':
        return Response.json(await auth.registrationOptions(code, signedIn));
      case 'POST /passkey/save':
        return signedInAs(await auth.register(body['response'] as never, code, signedIn, deviceName));
      case 'POST /passkey/ask':
        return Response.json(await auth.signInOptions());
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

async function page(folder: string, path: string): Promise<Response> {
  const wanted = normalize(path).replace(/^(\.\.[/\\])+/, '');
  const asset = Bun.file(join(folder, wanted));
  const isAsset = wanted !== '/' && (await asset.exists());
  const file = isAsset ? asset : Bun.file(join(folder, 'index.html'));
  if (!isAsset && (/\.\w+$/.test(wanted) || !(await file.exists()))) {
    return new Response('Not found', { status: 404, headers: SAFETY_HEADERS });
  }
  const hashed = isAsset && /-[A-Z0-9]{8}\.\w+$/.test(wanted);
  return new Response(file, {
    headers: { ...SAFETY_HEADERS, 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' },
  });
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
