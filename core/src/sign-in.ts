import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { McpError, type Access, type Challenge } from './mcp.ts';
import { cleaned, isPublic } from './web.ts';

const ASK_MS = 15_000;
const MOST_BYTES = 300_000;
const MOST_PENDING = 20;
const PENDING_MS = 15 * 60_000;
/** Renewed this long before it runs out, so it doesn't run out on the way. */
const EARLY_MS = 60_000;
const SIGNED_IN = 'signed-in:1:';
const ENDED = 'Your sign-in there has ended. Sign in again under Plug-ins.';

type Fields = Record<string, unknown>;
type HowToSay = 'none' | 'client_secret_basic' | 'client_secret_post';

/** What this app is to the service that signs people in. */
interface Client {
  id: string;
  secret: string | null;
  says: HowToSay;
}

interface Service {
  issuer: string;
  tokenAt: string;
  resource: string;
  client: Client;
  scope: string | null;
}

interface Saved extends Service {
  access: string;
  refresh: string | null;
  until: number | null;
  ended: boolean;
  /** Set when it said that it needs to be allowed more. */
  needsMore: boolean;
}

/** What the sign-in is for: a plug-in that is there already, or one that comes when it worked. */
export interface For {
  id: string;
  name: string;
  about: string;
  url: string;
}

interface Pending extends Service {
  is: For;
  back: string;
  verifier: string;
  saysIssuer: boolean;
  at: number;
}

export class SignInProblem extends Error {}

/** Signing in to a plug-in with a browser, as MCP describes it: OAuth 2.1 with PKCE, for an app nobody there knows yet. */
export class SignIns {
  /** Only in memory. After a restart, they start again. */
  private readonly pending = new Map<string, Pending>();

  /** The address to send the person to. Null when it doesn't say how to sign in, so a key is the only way. */
  async begin(is: For, challenge: Challenge, back: string, alsoScope: string | null = null): Promise<string | null> {
    const reach = await reachFor(is.url);
    const place = await resourceOf(is.url, challenge, reach);
    const about = await serverAt(place.issuer, reach);
    if (!about) return null;
    const [authorizeAt, tokenAt] = [about['authorization_endpoint'], about['token_endpoint']].map((url) => reach.address(url));
    if (!authorizeAt || !tokenAt) throw new SignInProblem('It says how to sign in, but the addresses it gives can’t be used.');
    if (!listed(about['code_challenge_methods_supported']).includes('S256')) throw new SignInProblem('Its sign-in doesn’t protect the way back to this app, so it isn’t used. If it has keys, use one.');
    const client = await register(about, back, reach);
    const wanted = challenge.scope ?? place.scope;
    const scope = [...new Set([...(wanted?.split(/\s+/) ?? []), ...(alsoScope?.split(/\s+/) ?? []), ...(wanted && listed(about['scopes_supported']).includes('offline_access') ? ['offline_access'] : [])])].filter(Boolean).join(' ') || null;
    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    this.tidy();
    this.pending.set(state, { is, back, verifier, issuer: place.issuer, tokenAt, resource: place.resource, client, scope, saysIssuer: about['authorization_response_iss_parameter_supported'] === true, at: Date.now() });
    const url = new URL(authorizeAt);
    const params = { response_type: 'code', client_id: client.id, redirect_uri: back, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: place.resource, ...(scope ? { scope } : {}) };
    Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, value));
    return url.href;
  }

  /** They came back from signing in. Each way back works once. */
  async finish({ state, code, iss, error, says }: { state: string; code: string | null; iss: string | null; error: string | null; says: string | null }): Promise<{ is: For; stored: string }> {
    this.tidy();
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending) throw new SignInProblem('That sign-in is too old, or was used already. Start it again.');
    // Before anything else in the answer is believed.
    if (iss === null ? pending.saysIssuer : iss !== pending.issuer) throw new SignInProblem('That answer didn’t come from where you signed in, so it wasn’t used.');
    if (error === 'access_denied') throw new SignInProblem('You didn’t allow it, so nothing was connected.');
    if (error || !code) throw new SignInProblem(`Signing in didn’t work.${error ? ` It said: ${cleaned(says || error).slice(0, 200)}` : ''}`);
    const { is, back, verifier, saysIssuer: _saysIssuer, at: _at, ...service } = pending;
    const answer = await askForToken(service, await reachFor(is.url), { grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: verifier });
    if (!answer.token) throw new SignInProblem(`Signing in didn’t work.${answer.says ? ` It said: ${answer.says}` : ''}`);
    return { is, stored: store({ ...service, ...answer.token, scope: answer.token.scope ?? service.scope, ended: false, needsMore: false }) };
  }

  private tidy(): void {
    const old = [...this.pending].filter(([, { at }], i, all) => Date.now() - at > PENDING_MS || i < all.length - MOST_PENDING);
    old.forEach(([state]) => this.pending.delete(state));
  }
}

const store = (saved: Saved): string => `${SIGNED_IN}${JSON.stringify(saved)}`;
export const isSignIn = (key: string): boolean => key.startsWith(SIGNED_IN);

/** A sign-in that keeps itself going. `keep` is called with every new version of it, before that is used. */
export class SignedIn implements Access {
  private saved: Saved;
  private renewing: Promise<void> | null = null;

  constructor(
    stored: string,
    private readonly url: string,
    private readonly keep: (stored: string) => void,
  ) {
    this.saved = JSON.parse(stored.slice(SIGNED_IN.length)) as Saved;
  }

  get stored(): string {
    return store(this.saved);
  }

  get scope(): string | null {
    return this.saved.scope;
  }

  get state(): 'in' | 'ended' | 'more' {
    return this.saved.ended ? 'ended' : this.saved.needsMore ? 'more' : 'in';
  }

  get whyNot(): string | null {
    return this.saved.ended ? ENDED : null;
  }

  async token(): Promise<string> {
    if (this.saved.ended) throw new McpError(ENDED);
    if (this.saved.refresh && this.saved.until !== null && this.saved.until - EARLY_MS < Date.now()) await this.renew(this.saved.access);
    return this.saved.access;
  }

  async renew(refused: string): Promise<void> {
    if (this.saved.access !== refused) return;
    // Nobody can call this off: a new sign-in that isn't written down is lost, and the old one is used up.
    await (this.renewing ??= this.again().finally(() => (this.renewing = null)));
  }

  needsMore(scope: string | null): void {
    const all = [...new Set([...(this.saved.scope?.split(/\s+/) ?? []), ...(scope?.split(/\s+/) ?? [])])].filter(Boolean).join(' ');
    this.change({ needsMore: true, scope: all || null });
  }

  private async again(): Promise<void> {
    const { refresh } = this.saved;
    if (!refresh) {
      this.change({ ended: true });
      throw new McpError(ENDED);
    }
    const answer = await reachFor(this.url)
      .then((reach) => askForToken(this.saved, reach, { grant_type: 'refresh_token', refresh_token: refresh }))
      .catch(() => null);
    if (answer?.token) return this.change({ ...answer.token, refresh: answer.token.refresh ?? refresh, scope: answer.token.scope ?? this.saved.scope });
    if (answer?.over) this.change({ ended: true });
    throw new McpError(answer?.over ? ENDED : 'Your sign-in there couldn’t be renewed just now.');
  }

  private change(change: Partial<Saved>): void {
    this.saved = { ...this.saved, ...change };
    this.keep(this.stored);
  }
}

interface Token {
  access: string;
  refresh: string | null;
  until: number | null;
  scope: string | null;
}

async function askForToken({ tokenAt, client, resource }: Service, reach: Reach, grant: Record<string, string>): Promise<{ token: Token | null; over: boolean; says: string }> {
  const secret = client.secret ?? '';
  const form = new URLSearchParams({ ...grant, resource, ...(client.says === 'client_secret_basic' ? {} : { client_id: client.id }), ...(client.says === 'client_secret_post' ? { client_secret: secret } : {}) });
  const encoded = (value: string) => new URLSearchParams({ value }).toString().slice('value='.length);
  const { status, body } = await reach.ask(tokenAt, {
    sends: form.toString(),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(client.says === 'client_secret_basic' ? { authorization: `Basic ${Buffer.from(`${encoded(client.id)}:${encoded(secret)}`).toString('base64')}` } : {}),
    },
  });
  const { access_token: access, refresh_token: refresh, expires_in: lasts, token_type: type, scope } = body;
  if (status < 200 || status >= 300 || typeof access !== 'string' || !/^[\x21-\x7e]+$/.test(access) || String(type).toLowerCase() !== 'bearer') {
    const says = cleaned(String(body['error_description'] ?? body['error'] ?? '')).slice(0, 200);
    return { token: null, over: ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(String(body['error'])), says };
  }
  const seconds = Number(lasts);
  return {
    token: { access, refresh: typeof refresh === 'string' && refresh ? refresh : null, until: seconds > 0 ? Date.now() + seconds * 1000 : null, scope: typeof scope === 'string' && scope ? scope : null },
    over: false,
    says: '',
  };
}

/** Which service signs people in for this plug-in, and what the plug-in is called there. */
async function resourceOf(url: string, { metadata }: Challenge, reach: Reach): Promise<{ issuer: string; resource: string; scope: string | null }> {
  const { origin, pathname } = new URL(url);
  const known = `${origin}/.well-known/oauth-protected-resource`;
  const places = metadata ? [metadata] : [...(pathname === '/' ? [] : [`${known}${pathname}`]), known];
  const about = await reach.first(places, (body) => typeof listed(body['authorization_servers'])[0] === 'string');
  // Before there was a way to say it, a plug-in signed people in itself.
  if (!about) return { issuer: origin, resource: `${origin}${pathname === '/' ? '' : pathname}`, scope: null };
  const resource = typeof about['resource'] === 'string' ? about['resource'] : url;
  if (!covers(resource, url)) throw new SignInProblem('What it says about signing in is meant for another address, so it isn’t used.');
  return { issuer: listed(about['authorization_servers'])[0]!, resource, scope: listed(about['scopes_supported']).join(' ') || null };
}

function covers(resource: string, url: string): boolean {
  if (!URL.canParse(resource)) return false;
  const [wide, narrow] = [new URL(resource), new URL(url)];
  const folder = (path: string) => (path.endsWith('/') ? path : `${path}/`);
  return wide.origin === narrow.origin && !wide.hash && folder(narrow.pathname).startsWith(folder(wide.pathname));
}

async function serverAt(issuer: string, reach: Reach): Promise<Fields | null> {
  if (!URL.canParse(issuer)) return null;
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, '');
  const places = [`${origin}/.well-known/oauth-authorization-server${path}`, `${origin}/.well-known/openid-configuration${path}`, ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : [])];
  // Whoever answers has to say the same name, or it speaks for someone else.
  return reach.first(places, (body) => body['issuer'] === issuer);
}

async function register(about: Fields, back: string, reach: Reach): Promise<Client> {
  const at = reach.address(about['registration_endpoint']);
  if (!at) throw new SignInProblem('It wants you to sign in, but doesn’t let an app it doesn’t know ask for that. If it has keys, use one.');
  const ways = listed(about['token_endpoint_auth_methods_supported']);
  const says = (['none', 'client_secret_basic', 'client_secret_post'] as const).find((way) => !ways.length || ways.includes(way)) ?? 'none';
  const { status, body } = await reach.ask(at, {
    sends: JSON.stringify({
      client_name: 'Paper Aero',
      redirect_uris: [back],
      application_type: isThisComputer(new URL(back).hostname) ? 'native' : 'web',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: says,
    }),
    headers: { 'content-type': 'application/json' },
  });
  const { client_id: id, client_secret: secret, token_endpoint_auth_method: chosen } = body;
  if (status < 200 || status >= 300 || typeof id !== 'string' || !id) {
    const said = cleaned(String(body['error_description'] ?? body['error'] ?? '')).slice(0, 200);
    throw new SignInProblem(`It didn’t let this app ask you to sign in.${said ? ` It said: ${said}` : ''} If it has keys, use one.`);
  }
  if (typeof secret !== 'string' || !secret || chosen === 'none') return { id, secret: null, says: 'none' };
  return { id, secret, says: chosen === 'client_secret_post' ? 'client_secret_post' : 'client_secret_basic' };
}

export const isThisComputer = (host: string): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(host);

interface Reach {
  /** The address, when it may be used. */
  address: (url: unknown) => string | null;
  ask: (url: string, sends?: { sends: string; headers: Record<string, string> }) => Promise<{ status: number; body: Fields }>;
  first: (urls: string[], isRight: (body: Fields) => boolean) => Promise<Fields | null>;
}

/** A plug-in on the internet picks these addresses, so it mustn't be able to point into the network at home. */
export async function reachFor(url: string): Promise<Reach> {
  const isAtHome = !(await addressesOf(new URL(url).hostname)).every(({ address }) => isPublic(address));
  const address = (value: unknown): string | null => {
    if (typeof value !== 'string' || !URL.canParse(value)) return null;
    const { protocol, username, password, hash, href } = new URL(value);
    return (protocol === 'https:' || (protocol === 'http:' && isAtHome)) && !username && !password && !hash ? href : null;
  };
  const ask: Reach['ask'] = async (to, sending) => {
    const where = address(to);
    if (!where) throw new SignInProblem('Signing in there would go to an address that can’t be used.');
    const target = new URL(where);
    const found = await addressesOf(target.hostname);
    const isInside = !found.every(({ address: each }) => isPublic(each));
    if (isInside && !isAtHome) throw new SignInProblem('Signing in there would lead into your own network, so it was stopped.');
    if (!isInside && target.protocol !== 'https:') throw new SignInProblem('Signing in there wouldn’t be private, so it was stopped.');
    return request(target, found, sending);
  };
  return {
    address,
    ask,
    async first(urls, isRight) {
      for (const each of urls) {
        const answer = await ask(each).catch((error: unknown) => {
          if (error instanceof SignInProblem) throw error;
          return null;
        });
        if (answer?.status === 200 && isRight(answer.body)) return answer.body;
      }
      return null;
    },
  };
}

async function addressesOf(host: string): Promise<{ address: string; family: number }[]> {
  const name = host.replace(/^\[|\]$/g, '');
  const found = isIP(name) ? [{ address: name, family: isIP(name) }] : await lookup(name, { all: true }).catch(() => []);
  if (!found.length) throw new SignInProblem(`Nothing answers at ${name}.`);
  return found;
}

/** Connects to the very address that was checked, and never follows on to another. */
function request(url: URL, found: { address: string; family: number }[], sending?: { sends: string; headers: Record<string, string> }): Promise<{ status: number; body: Fields }> {
  return new Promise((resolve, reject) => {
    const asking = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: sending ? 'POST' : 'GET',
        agent: false,
        signal: AbortSignal.timeout(ASK_MS),
        headers: { accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'Paper Aero', ...(sending ? { ...sending.headers, 'content-length': String(Buffer.byteLength(sending.sends)) } : {}) },
        lookup: (_name, options, done) => (options.all ? done(null, found) : done(null, found[0]!.address, found[0]!.family)),
      },
      (response) => {
        const pieces: Buffer[] = [];
        let size = 0;
        response.on('data', (piece: Buffer) => {
          pieces.push(piece);
          size += piece.length;
          if (size > MOST_BYTES) asking.destroy(new Error('It sent back far too much.'));
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: fieldsIn(Buffer.concat(pieces).toString('utf8')) }));
        response.on('error', reject);
      },
    );
    asking.on('error', reject);
    asking.end(sending?.sends);
  });
}

function fieldsIn(text: string): Fields {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
  } catch {
    return {};
  }
}

const listed = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each) => typeof each === 'string') : []);
