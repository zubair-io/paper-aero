import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';

/** Where a home is and how to get in, from a link that a signed-in device made there. */
export interface HomeKey {
  origin: string;
  api: string;
  pair: string;
  /** Where to say that this computer is done with it. Not every home has one. */
  leave?: string;
  token: string;
  /** Only when the token runs out: trades it for the next one. */
  refresh?: string;
  /** The certificate of a home that signed its own. No other is accepted. */
  certificate?: string;
}

export class LendingProblem extends Error {}

const WAIT_MS = 20_000;
const JSON_BODY = { 'content-type': 'application/json' };

/** What this computer keeps: the way in to one home, and the folders someone picked here. */
export class Lending {
  constructor(readonly folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  get key(): HomeKey | null {
    return this.read<HomeKey>('home.json');
  }

  set key(key: HomeKey) {
    this.write('home.json', key);
  }

  get folders(): string[] {
    return this.read<string[]>('folders.json') ?? [];
  }

  set folders(folders: string[]) {
    this.write('folders.json', [...new Set(folders)]);
  }

  /** Ends it here, but keeps which folders they were, so that connecting to the same home again doesn't lose them. */
  forget(): void {
    const { key, folders } = this;
    if (key) this.write('before.json', { origin: key.origin, folders });
    ['home.json', 'folders.json'].forEach((name) => rmSync(join(this.folder, name), { force: true }));
  }

  /** The folders from the last time, when that was with the home it's connected to now. */
  bringBack(): void {
    const before = this.read<{ origin: string; folders: string[] }>('before.json');
    if (before?.origin === this.key?.origin) this.folders = [...before!.folders, ...this.folders];
    rmSync(join(this.folder, 'before.json'), { force: true });
  }

  private read<T>(name: string): T | null {
    try {
      return JSON.parse(readFileSync(join(this.folder, name), 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** In one step, because the program that is running reads it at any moment. */
  private write(name: string, value: unknown): void {
    const [to, partial] = [join(this.folder, name), join(this.folder, `${name}.${crypto.randomUUID()}.part`)];
    writeFileSync(partial, JSON.stringify(value), { mode: 0o600 });
    chmodSync(partial, 0o600);
    renameSync(partial, to);
  }
}

/** Trades a link for a key, as in CONNECTING.md. */
export async function pairWith(link: string, name: string): Promise<HomeKey> {
  const said = URL.canParse(link.trim()) ? new URL(link.trim()) : null;
  const [address, code, print, proof] = ['home', 'code', 'print', 'proof'].map((each) => said?.searchParams.get(each) ?? '');
  if (said?.protocol !== 'paperaero:' || !address || !URL.canParse(address) || !code) throw new LendingProblem('That isn’t a link from Paper Aero. Make one under Devices, where Paper Aero runs.');
  const { origin, protocol, hostname } = new URL(address);
  if (protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new LendingProblem('That address isn’t https, so a key could be read on its way.');
  const certificate = print ? await certificateAt(origin, print) : undefined;
  const tls = certificate ? { tls: { ca: certificate } } : {};
  const about = (await get(`${origin}/.well-known/paper-aero.json`, tls)) as { version?: unknown; api?: unknown; pair?: unknown; leave?: unknown };
  if (about.version !== 1) throw new LendingProblem('That Paper Aero is newer than this program. Update this one first.');
  const [api, pair] = [pathFrom(about.api), pathFrom(about.pair)];
  const leave = about.leave === undefined ? undefined : pathFrom(about.leave);
  const { token, refresh } = (await get(`${origin}${pair}`, { ...tls, method: 'POST', headers: JSON_BODY, body: JSON.stringify({ code, name, token: true, for: 'projects', ...(proof ? { proof } : {}) }) })) as { token?: unknown; refresh?: unknown };
  if (typeof token !== 'string') throw new LendingProblem('It gave no key.');
  return { origin, api, pair, ...(leave ? { leave } : {}), token, ...(typeof refresh === 'string' ? { refresh } : {}), ...(certificate ? { certificate } : {}) };
}

/** Asks the home with this computer's key, and gets the next key when this one has run out. */
export function callerFor(lending: Lending): (path: string, init?: RequestInit) => Promise<Response> {
  let renewing: Promise<void> | null = null;
  const ask = (path: string, init: RequestInit = {}) => {
    const { origin, api, token, certificate } = keyOf(lending);
    return fetch(`${origin}${api}${path}`, { ...init, redirect: 'error', headers: { authorization: `Bearer ${token}`, ...(init.body ? JSON_BODY : {}) }, ...(certificate ? { tls: { ca: certificate } } : {}) });
  };
  const renew = async () => {
    const { origin, pair, refresh, certificate } = keyOf(lending);
    const response = await fetch(`${origin}${pair}`, { method: 'POST', redirect: 'error', headers: JSON_BODY, body: JSON.stringify({ refresh }), signal: AbortSignal.timeout(WAIT_MS), ...(certificate ? { tls: { ca: certificate } } : {}) });
    if (response.status === 401) return;
    if (!response.ok) throw new Error(`It answered ${response.status}.`);
    const next = (await response.json()) as { token: string; refresh: string };
    lending.key = { ...keyOf(lending), token: next.token, refresh: next.refresh };
  };
  return async (path, init) => {
    const { token, refresh } = keyOf(lending);
    const response = await ask(path, init);
    if (response.status !== 401 || !refresh) return response;
    // A key for the next one works once, so only one of several calls trades it.
    if (keyOf(lending).token === token) await (renewing ??= renew().finally(() => (renewing = null)));
    return keyOf(lending).token === token ? response : ask(path, init);
  };
}

/** Ends this computer's sign-in there. False when the home couldn't be told. */
export async function leave(lending: Lending): Promise<boolean> {
  if (!keyOf(lending).leave) return false;
  try {
    // Gets the next key first, when this one has run out.
    await callerFor(lending)('/open', { signal: AbortSignal.timeout(WAIT_MS) }).then((response) => response.body?.cancel());
    const { origin, leave: path, token, certificate } = keyOf(lending);
    const response = await fetch(`${origin}${path}`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(WAIT_MS), ...(certificate ? { tls: { ca: certificate } } : {}) });
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}

/** A path on the same address, so the key never goes anywhere else. */
function pathFrom(path: unknown): string {
  if (typeof path !== 'string' || !/^\/(?![/\\])/.test(path)) throw new LendingProblem('What answers there doesn’t look like a Paper Aero.');
  return path;
}

function keyOf(lending: Lending): HomeKey {
  const { key } = lending;
  if (!key) throw new LendingProblem('This computer isn’t connected to a Paper Aero yet.');
  return key;
}

async function get(url: string, init: BunFetchRequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(WAIT_MS) }).catch(() => {
    throw new LendingProblem('Nothing answers at that address, or not with the certificate that belongs to it.');
  });
  const said = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok || !said) throw new LendingProblem(typeof said?.error === 'string' ? said.error : 'What answers there doesn’t look like a Paper Aero.');
  return said;
}

/** The certificate itself, once its fingerprint is the one in the link. From then on it's the only one trusted there. */
function certificateAt(origin: string, print: string): Promise<string> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const nothing = () => reject(new LendingProblem('Nothing answers at that address.'));
    // Nothing is sent before the fingerprint is checked, and this connection is only for looking.
    const socket = connect({ host: hostname, port: Number(port || 443), servername: hostname, rejectUnauthorized: false }, () => {
      const { raw } = socket.getPeerCertificate();
      socket.destroy();
      if (!raw || new Bun.CryptoHasher('sha256').update(raw).digest('hex') !== print.toLowerCase()) return reject(new LendingProblem('Something else answers at that address: its certificate isn’t the one in the link.'));
      resolve(`-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`);
    });
    socket.setTimeout(WAIT_MS, () => (socket.destroy(), nothing()));
    socket.once('error', nothing);
  });
}
