import { isPublic, Refused, request, type Fetched } from './web.ts';

/** What a plug-in that was made here may reach. The person sees exactly this before they say yes. */
export interface Reach {
  /** The names of the sites, such as `api.example.com`. Nothing below or above them. */
  sites: string[];
  /** Whether it may change things there. Otherwise it can only ask. */
  changes: boolean;
  /** Where its key goes, if it needs one. */
  key: KeyPlace | null;
}

/** The key goes to this one site and nowhere else. */
export type KeyPlace = { site: string } & ({ header: string; before?: string } | { query: string });

export const named = (all: string[]): string => (all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : (all[0] ?? ''));

/** What it can reach, in a sentence. It's what is kept to, whatever its code says. */
export function whereTo({ sites, changes }: Reach): string {
  return sites.length ? `It can reach ${named(sites)}, ${changes ? 'and may change things there' : 'only to look things up'}. Nothing else.` : 'It can’t reach the internet.';
}

export interface WayOut {
  /** The port of this computer it listens on, unless that is a file. */
  port: number | null;
  /** Opens this way out and nothing else. */
  pass: string;
  close(): void;
}

type Send = (url: URL, signal: AbortSignal, how: { method: string; headers: Record<string, string>; body?: Buffer | undefined }) => Promise<Fetched>;

export interface WayOutOptions {
  /** Null when it wasn't given one. */
  key: string | null;
  /** The file to listen on. Without one, it's a port of this computer only. */
  file: string | null;
  /** Told when a site answers that something is wrong. The plug-in may make a plain “no” of that. */
  onError?: (host: string, path: string, status: number) => void;
  /** For tests: how a request goes out once it was allowed. */
  send?: Send;
}

const ASKS = new Set(['GET', 'HEAD']);
const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Who it is, where it goes and how it's sent are decided here. */
const OURS = /^(authorization|proxy-.*|cookie2?|host|connection|keep-alive|content-length|transfer-encoding|te|trailer|upgrade|expect|forwarded|x-forwarded-.*|accept-encoding)$/i;
/** Some servers take a request for another kind when one of these says so, and then asking would change something. */
const OTHER_KIND = /method/i;
const TOLD_BACK = /^(content-type|etag|last-modified|link|retry-after|(x-)?ratelimit-.*)$/i;
const MOST_HOPS = 5;
const MOST_REQUESTS = 200;
const MOST_SENT = 1_000_000;
const TIMEOUT_MS = 20_000;
const HIDDEN = '•••';

/** The only way out for a plug-in that is shut in. It says what it wants to ask for, and this asks, if it's allowed. */
export function openWayOut(reach: Reach, { key, file, onError, send = (url, signal, how) => request(url, isPublic, signal, how) }: WayOutOptions): WayOut {
  const pass = crypto.randomUUID();
  const closed = new AbortController();
  const sites = new Set(reach.sites.map((site) => site.toLowerCase()));
  const secrets = key ? [...new Set([key, encodeURIComponent(key), Buffer.from(key).toString('base64')])] : [];
  let asked = 0;

  /** An address it may ask, or the reason it may not. */
  const allowed = (link: unknown): URL => {
    if (typeof link !== 'string' || !URL.canParse(link)) throw new Refused('That isn’t a web address.');
    const url = new URL(link);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Refused('Only plain https addresses can be asked.');
    if (!sites.has(url.host)) throw new Refused(`${url.host} isn’t one of the sites it may reach.`);
    return url;
  };

  const withKey = (url: URL, headers: Record<string, string>): [URL, Record<string, string>] => {
    const place = reach.key;
    if (!place || key === null || url.host !== place.site.toLowerCase()) return [url, headers];
    if ('header' in place) return [url, { ...headers, [place.header]: `${place.before ?? ''}${key}` }];
    const there = new URL(url);
    there.searchParams.set(place.query, key);
    return [there, headers];
  };

  const ask = async ({ url: link, method, headers, body }: Asked, gone: AbortSignal): Promise<object> => {
    let url = allowed(link);
    const kind = String(method).toUpperCase();
    if (!ASKS.has(kind) && !CHANGES.has(kind)) throw new Refused('That kind of request isn’t possible here.');
    if (!ASKS.has(kind) && !reach.changes) throw new Refused('It may only look things up, not change them.');
    if (++asked > MOST_REQUESTS) throw new Refused('It has asked too often for one piece of work.');
    const own = headersOf(headers, reach.key);
    const sent = typeof body === 'string' && !ASKS.has(kind) ? Buffer.from(body, 'base64') : undefined;
    const signal = AbortSignal.any([closed.signal, gone, AbortSignal.timeout(TIMEOUT_MS)]);
    for (let hop = 0; ; hop++) {
      const [there, all] = withKey(url, own);
      const { status, headers: said, bytes, isCut } = await send(there, signal, { method: kind, headers: { 'user-agent': 'Paper Aero', ...all }, body: sent });
      const next = said.location;
      if (status >= 300 && status < 400 && status !== 304 && next && URL.canParse(next, url.href)) {
        if (!ASKS.has(kind)) throw new Refused('It was sent on to another address, and a change isn’t sent twice.');
        if (hop >= MOST_HOPS) throw new Refused('That address goes round in circles.');
        url = allowed(new URL(next, url).href);
        continue;
      }
      if (status >= 400) onError?.(url.host, hide(url.pathname, secrets), status);
      if (isCut) throw new Refused('That is too much to read at once. Ask for less.');
      return {
        status,
        headers: Object.fromEntries(Object.entries(said).flatMap(([name, value]) => (TOLD_BACK.test(name) ? [[name, hide(String(value), secrets)]] : []))),
        body: hideIn(bytes, secrets).toString('base64'),
      };
    }
  };

  const server = Bun.serve({
    ...(file === null ? { hostname: '127.0.0.1', port: 0 } : { unix: file }),
    idleTimeout: 0,
    maxRequestBodySize: MOST_SENT * 2,
    async fetch(asking: Request) {
      if (asking.headers.get('authorization') !== `Bearer ${pass}`) return new Response(null, { status: 401 });
      try {
        const wanted: unknown = await asking.json();
        return Response.json(await ask((wanted ?? {}) as Asked, asking.signal));
      } catch (error) {
        return Response.json({ refused: error instanceof Refused ? error.message : 'That site didn’t answer.' });
      }
    },
  } as Parameters<typeof Bun.serve>[0]);

  return {
    port: server.port ?? null,
    pass,
    close() {
      closed.abort();
      void server.stop(true);
    },
  };
}

interface Asked {
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  body?: unknown;
}

function headersOf(given: unknown, key: KeyPlace | null): Record<string, string> {
  const keyHeader = key && 'header' in key ? key.header.toLowerCase() : null;
  const headers = Object.entries(given && typeof given === 'object' ? given : {});
  for (const [name] of headers) {
    if (/^authorization$/i.test(name) || name.toLowerCase() === keyHeader) throw new Refused('Its key is added for it, so it can’t send one itself.');
    if (OURS.test(name) || OTHER_KIND.test(name)) throw new Refused(`It can’t send the header ${name}.`);
  }
  return Object.fromEntries(headers.map(([name, value]) => [name, String(value)]));
}

/** A site that repeats what it was sent would hand the key to the plug-in. */
const hide = (text: string, secrets: string[]): string => secrets.reduce((left, secret) => left.replaceAll(secret, HIDDEN), text);

function hideIn(bytes: Buffer, secrets: string[]): Buffer {
  if (!secrets.some((secret) => bytes.includes(secret))) return bytes;
  const raw = (text: string) => Buffer.from(text).toString('latin1');
  return Buffer.from(secrets.reduce((left, secret) => left.replaceAll(raw(secret), raw(HIDDEN)), bytes.toString('latin1')), 'latin1');
}
