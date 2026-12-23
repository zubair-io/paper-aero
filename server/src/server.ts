import { join, normalize } from 'node:path';
import { Refused, type Auth, type Device } from './auth.ts';
import type { Chat, Update } from './chat.ts';
import { safeTimeZone } from './context.ts';
import { MAX_FILE_BYTES, UnreadableFile, type FileStore } from './files.ts';
import { MissingFile, type Store } from './store.ts';

const PAGE = 100;
const MAX_TEXT = 200_000;
const HEARTBEAT_MS = 15_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SAFETY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export interface Parts {
  store: Store;
  chat: Chat;
  files: FileStore;
  /** Null turns sign-in off, which main.ts only allows on this computer. */
  auth: Auth | null;
  origin: string;
  webFolder: string;
}

class Bad extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function createHandler({ store, chat, files, auth, origin, webFolder }: Parts) {
  const streams = new Map<string, Set<() => void>>();

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return page(webFolder, path);
    try {
      if (request.method !== 'GET' && request.headers.get('origin') !== origin) {
        throw new Bad("That request didn't come from Paper Aero.", 403);
      }
      const response = await route(request, url, `${request.method} ${path}`);
      response.headers.set('cache-control', response.headers.get('cache-control') ?? 'no-store');
      response.headers.set('x-content-type-options', 'nosniff');
      return response;
    } catch (error) {
      if (error instanceof Bad) return Response.json({ error: error.message }, { status: error.status });
      if (error instanceof Refused) return Response.json({ error: error.message }, { status: 403 });
      if (error instanceof MissingFile) return Response.json({ error: error.message, file: error.file }, { status: 409 });
      if (error instanceof UnreadableFile) return Response.json({ error: error.message }, { status: 415 });
      console.error(`${request.method} ${path} failed:`, error);
      return Response.json({ error: 'Something went wrong on the server.' }, { status: 500 });
    }
  };

  async function route(request: Request, url: URL, key: string): Promise<Response> {
    const device: Device | null = auth ? auth.device(request) : { id: 'local', name: 'This computer' };
    if (key === 'GET /api/me') {
      return Response.json({ signedIn: device !== null, setUp: auth?.isSetUp ?? true, device: device?.id ?? null });
    }
    if (auth && url.pathname.startsWith('/api/passkey/')) return passkeys(auth, request, key, device !== null);
    if (!device) throw new Bad('Sign in first.', 401);

    if (key === 'GET /api/open') {
      const messages = chat.live(store.latest(PAGE));
      return Response.json({ rev: store.rev, messages, draft: store.draft(), more: messages.length === PAGE });
    }
    if (key === 'GET /api/messages') {
      const before = wholeNumber(url, 'before');
      if (url.searchParams.has('from')) {
        const messages = chat.live(store.between(wholeNumber(url, 'from'), before));
        const earlier = messages[0] ? store.before(messages[0].ord, PAGE) : [];
        return Response.json({ messages: [...chat.live(earlier), ...messages], more: earlier.length === PAGE });
      }
      const messages = chat.live(store.before(before, PAGE));
      return Response.json({ messages, more: messages.length === PAGE });
    }
    if (key === 'GET /api/updates') return updates(request, wholeNumber(url, 'after'), device);
    if (key === 'POST /api/messages') {
      const body = await json(request);
      const id = identifier(body['id']);
      const text = words(body['text']);
      const attached = identifiers(body['files']);
      if (!text.trim() && !attached.length) throw new Bad("There's nothing in that message.");
      return Response.json(chat.say({ id, text, files: attached, tz: safeTimeZone(body['tz']) }), { status: 201 });
    }
    const action = /^POST \/api\/messages\/([^/]+)\/(stop|again)$/.exec(key);
    if (action) {
      const id = identifier(action[1]);
      if (action[2] === 'stop') chat.stop(id);
      else if (!chat.again(id, safeTimeZone((await json(request))['tz']))) throw new Bad("That one can't be tried again.", 409);
      return new Response(null, { status: 204 });
    }
    if (key === 'PUT /api/draft') {
      const body = await json(request);
      const draft = store.saveDraft(words(body['text']), identifiers(body['files']));
      chat.announce({ type: 'draft', draft, device: typeof body['from'] === 'string' ? body['from'] : device.id });
      return Response.json({ rev: draft.rev });
    }
    if (key === 'GET /api/search') return Response.json({ hits: store.search(url.searchParams.get('words') ?? '', 40) });

    const file = /^(GET|PUT) \/api\/files\/([^/]+)(\/text)?$/.exec(key);
    if (file) {
      const id = identifier(file[2]);
      if (file[1] === 'PUT' && !file[3]) return addFile(request, url, id);
      if (file[1] === 'GET') return file[3] ? fileText(id) : photo(id);
    }
    if (auth && key === 'GET /api/devices') return Response.json({ devices: auth.devices(), current: device.id });
    const removal = auth && /^DELETE \/api\/devices\/([^/]+)$/.exec(key);
    if (removal) {
      const id = identifier(removal[1]);
      auth.remove(id);
      streams.get(id)?.forEach((close) => close());
      return new Response(null, { status: 204, headers: id === device.id ? { 'set-cookie': auth.cookie(null) } : {} });
    }
    throw new Bad('There is nothing here.', 404);
  }

  async function addFile(request: Request, url: URL, id: string): Promise<Response> {
    if (Number(request.headers.get('content-length')) > MAX_FILE_BYTES) throw new Bad('That file is over 25 MB.', 413);
    const bytes = await request.bytes();
    if (bytes.length > MAX_FILE_BYTES) throw new Bad('That file is over 25 MB.', 413);
    const name = (url.searchParams.get('name') ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || 'Untitled';
    const mime = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    return Response.json(await files.add(store, id, name, mime, bytes), { status: 201 });
  }

  function fileText(id: string): Response {
    const file = store.file(id);
    if (!file || file.kind !== 'document') throw new Bad('That document is gone.', 404);
    return Response.json({ name: file.name, text: file.text });
  }

  function photo(id: string): Response {
    const file = store.file(id);
    if (!file || file.kind !== 'photo') throw new Bad('That photo is gone.', 404);
    return new Response(files.blob(id), {
      headers: {
        'content-type': file.mime,
        'cache-control': 'private, max-age=31536000, immutable',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  }

  function updates(request: Request, after: number, device: Device): Response {
    const encoder = new TextEncoder();
    let close = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (data: Update | { type: 'now'; rev: number }) =>
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        const stopListening = chat.listen(send);
        const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': still here\n\n')), HEARTBEAT_MS);
        close = () => {
          stopListening();
          clearInterval(heartbeat);
          streams.get(device.id)?.delete(close);
          try {
            controller.close();
          } catch {
            // The browser closed it first.
          }
        };
        streams.set(device.id, (streams.get(device.id) ?? new Set()).add(close));
        request.signal.addEventListener('abort', close);
        const rev = store.rev;
        chat.live(store.changedSince(after)).forEach((message) => send({ type: 'message', message }));
        const draft = store.draft();
        if (draft.rev > after) send({ type: 'draft', draft, device: '' });
        send({ type: 'now', rev });
      },
      cancel: () => close(),
    });
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  }
}

async function passkeys(auth: Auth, request: Request, key: string, signedIn: boolean): Promise<Response> {
  const body = await json(request);
  const code = typeof body['code'] === 'string' ? body['code'] : '';
  const deviceName = describeDevice(request.headers.get('user-agent') ?? '');
  const signedInAs = (token: string) => Response.json({ ok: true }, { headers: { 'set-cookie': auth.cookie(token) } });
  switch (key) {
    case 'POST /api/passkey/new':
      return Response.json(await auth.registrationOptions(code, signedIn));
    case 'POST /api/passkey/save':
      return signedInAs(await auth.register(body['response'] as never, code, signedIn, deviceName));
    case 'POST /api/passkey/ask':
      return Response.json(await auth.signInOptions());
    case 'POST /api/passkey/check': {
      const response = body['response'];
      if (!response || typeof response !== 'object' || !('id' in response)) throw new Bad('No passkey was sent.');
      return signedInAs(await auth.signInWith(response as never, deviceName));
    }
    default:
      throw new Bad('There is nothing here.', 404);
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

async function json(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_TEXT * 2) throw new Bad('That is too long to send as a message.', 413);
  try {
    const value: unknown = JSON.parse(text || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the same answer as any other malformed body.
  }
  throw new Bad("That request didn't make sense.");
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Bad("That request didn't make sense.");
  return value;
}

function identifiers(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) throw new Bad('That is too many files for one message.');
  return value.map(identifier);
}

function words(value: unknown): string {
  if (typeof value !== 'string') throw new Bad("That request didn't make sense.");
  if (value.length > MAX_TEXT) throw new Bad('That is too long to send as a message.', 413);
  return value;
}

function wholeNumber(url: URL, name: string): number {
  const value = Number(url.searchParams.get(name));
  if (!Number.isSafeInteger(value) || value < 0) throw new Bad("That request didn't make sense.");
  return value;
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
