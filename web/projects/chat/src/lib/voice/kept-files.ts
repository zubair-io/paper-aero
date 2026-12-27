const MODELS = 'paper-aero-listening';
const PROGRAMS = 'paper-aero-speech-programs';

type OpenCache = (name: string) => Promise<Cache | null>;

/** Null where a browser has no such place, such as in a private window. */
export function keptIn(name: string): Promise<Cache | null> {
  return 'caches' in globalThis ? caches.open(name).catch(() => null) : Promise.resolve(null);
}

/** A model, which never changes at its address, so once it's on this device nobody is asked for it again. */
export async function keptModel(
  url: string,
  ask: (url: string) => Promise<Response>,
  open: OpenCache = keptIn,
): Promise<ArrayBuffer> {
  const cache = await open(MODELS);
  const kept = await cache?.match(url);
  if (kept) return kept.arrayBuffer();
  const response = await ask(url);
  if (!response.ok) throw new Error(`the server answered ${response.status} for ${url.split('/').pop()}`);
  const bytes = await response.arrayBuffer();
  await keep(cache, url, new Response(bytes));
  return bytes;
}

/**
 * A speech runtime. It has to fit the page's own code and its address stays the same in the next version,
 * so the server is asked each time whether it changed, and sends it only then.
 */
export async function keptProgram(
  url: string,
  arrived: (bytes: number) => void = () => undefined,
  ask: (url: string, init: RequestInit) => Promise<Response> = (at, init) => fetch(at, init),
  open: OpenCache = keptIn,
): Promise<ArrayBuffer> {
  const cache = await open(PROGRAMS);
  const kept = await cache?.match(url);
  const etag = kept?.headers.get('etag');
  const response = await ask(url, etag ? { headers: { 'if-none-match': etag } } : {});
  if (kept && response.status === 304) return kept.arrayBuffer();
  if (!response.ok) throw new Error(`the server answered ${response.status} for ${url.split('/').pop()}`);
  const bytes = await counted(response, arrived).arrayBuffer();
  const newer = response.headers.get('etag');
  if (newer) await keep(cache, url, new Response(bytes, { headers: { etag: newer } }));
  return bytes;
}

/** The same answer, which tells how many bytes have arrived while it's read. */
function counted(response: Response, arrived: (bytes: number) => void): Response {
  let bytes = 0;
  const counter = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(part, out) {
      arrived((bytes += part.byteLength));
      out.enqueue(part);
    },
  });
  return new Response(response.body?.pipeThrough(counter));
}

/** Without room for it, it's fetched again next time. */
async function keep(cache: Cache | null, url: string, response: Response): Promise<void> {
  await cache?.put(url, response).catch(() => undefined);
}
