import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { Database } from 'bun:sqlite';
import { timingSafeEqual } from 'node:crypto';

const TABLES = `
  CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    at INTEGER NOT NULL,
    seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS paired (device TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS lending (device TEXT PRIMARY KEY, state TEXT NOT NULL);
`;
const CHALLENGE_MS = 5 * 60_000;
const PAIRING_MS = 5 * 60_000;
const PAIRING_TRIES = 10;
const SIGN_IN = 'sign in';
const YEAR_S = 365 * 24 * 3600;
const SETUP_TRIES = 10;

export interface Device {
  id: string;
  name: string;
  /** It came in with a code from another device, not with a passkey. */
  paired: boolean;
  /** Its key only lends a computer. With 'in', the yes to that computer came with it. */
  lends?: Lends;
  /** It's the app on this computer itself, where the person picks folders. */
  picks?: boolean;
}

type Lends = 'asking' | 'in';

export class Refused extends Error {}

const USED_CODE = 'That code was used already or ran out. Get a new one on the computer.';

/**
 * One person, signed in with a passkey. The first passkey needs the setup code the server prints. Kept
 * apart from the conversation, because a passkey belongs to one address and the conversation can move.
 */
export class Auth {
  /** Each is for one thing only, so what was shown to sign in can't be used to say yes. */
  private readonly challenges = new Map<string, { until: number; to: string }>();
  private readonly rpID: string;
  private readonly db: Database;
  private setupTries = 0;
  private pairing: { hash: string; until: number; tries: number; challenge: string | null; lends: boolean } | null = null;

  constructor(
    file: string,
    private readonly origin: string,
    private readonly setupCode: string,
  ) {
    this.rpID = new URL(origin).hostname;
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec(`PRAGMA journal_mode = WAL; ${TABLES}`);
  }

  get isSetUp(): boolean {
    return this.db.query('SELECT 1 FROM passkeys LIMIT 1').get() !== null;
  }

  async registrationOptions(code: string) {
    this.checkMayRegister(code);
    const options = await generateRegistrationOptions({
      rpName: 'Paper Aero',
      rpID: this.rpID,
      userName: 'me',
      userID: new TextEncoder().encode('paper-aero-owner'),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    this.remember(options.challenge, 'register');
    return options;
  }

  async register(response: RegistrationResponseJSON, code: string, deviceName: string): Promise<string> {
    this.checkMayRegister(code);
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response,
      expectedChallenge: (challenge) => this.spend(challenge, 'register'),
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      requireUserVerification: true,
    }).catch(refuse);
    if (!verified) throw new Refused("That passkey didn't check out.");
    this.checkMayRegister(code);
    const { id, publicKey, counter, transports } = registrationInfo.credential;
    this.db
      .query('INSERT INTO passkeys VALUES (?, ?, ?, ?, ?)')
      .run(id, publicKey, counter, JSON.stringify(transports ?? []), Date.now());
    return this.signIn(deviceName);
  }

  /** `to` is what the passkey is shown for: to sign in, or what is being said yes to. */
  async askFor(to: string = SIGN_IN) {
    const options = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: 'required' });
    this.remember(options.challenge, to);
    return options;
  }

  async signInWith(response: AuthenticationResponseJSON, deviceName: string): Promise<string> {
    await this.check(response, SIGN_IN);
    return this.signIn(deviceName);
  }

  /** That the owner is here right now, whoever is signed in. */
  async check(response: AuthenticationResponseJSON, to: string): Promise<void> {
    const passkey = this.db.query('SELECT * FROM passkeys WHERE id = ?').get(response.id) as {
      id: string;
      public_key: Uint8Array<ArrayBuffer>;
      counter: number;
      transports: string;
    } | null;
    if (!passkey) throw new Refused("This server doesn't know that passkey.");
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (challenge) => this.spend(challenge, to),
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(passkey.public_key),
        counter: passkey.counter,
        transports: JSON.parse(passkey.transports) as AuthenticatorTransport[],
      },
    }).catch(refuse);
    if (!verified) throw new Refused("That passkey didn't check out.");
    this.db.query('UPDATE passkeys SET counter = ? WHERE id = ?').run(authenticationInfo.newCounter, passkey.id);
  }

  /**
   * Lets one device in, once. A new code replaces the one before it. With a challenge, only the app that
   * asked can use the code: it has the words the challenge is the SHA-256 of. A code that `lends` makes a key that can only lend a
   * computer, and is the yes to it.
   */
  newPairing(challenge: string | null = null, lends = false): { code: string; until: number } {
    const code = secret();
    const until = Date.now() + PAIRING_MS;
    this.pairing = { hash: hash(code), until, tries: 0, challenge, lends };
    return { code, until };
  }

  /** An app that only wants to lend a computer says so, and gets a key for nothing else with any code. */
  pair(code: string, proof: string, deviceName: string, onlyLends = false): string {
    const { pairing } = this;
    if (!pairing || pairing.until < Date.now() || pairing.tries >= PAIRING_TRIES) throw new Refused(USED_CODE);
    const isProven = !pairing.challenge || pairing.challenge === new Bun.CryptoHasher('sha256').update(proof).digest('base64url');
    if (!isProven || !timingSafeEqual(Buffer.from(hash(code)), Buffer.from(pairing.hash))) {
      pairing.tries++;
      throw new Refused(USED_CODE);
    }
    this.pairing = null;
    return this.signIn(deviceName, true, pairing.lends ? 'in' : onlyLends ? 'asking' : undefined);
  }

  device(request: Request): Device | null {
    const token = bearer(request) ?? /(?:^|;\s*)paper_aero=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
    if (!token) return null;
    const device = this.db
      .query('UPDATE devices SET seen = ? WHERE token_hash = ? AND at > ? RETURNING id, name')
      .get(Date.now(), hash(token), Date.now() - YEAR_S * 1000) as Pick<Device, 'id' | 'name'> | null;
    if (!device) return null;
    const lending = this.db.query('SELECT state FROM lending WHERE device = ?').get(device.id) as { state: Lends } | null;
    return { ...device, paired: this.db.query('SELECT 1 FROM paired WHERE device = ?').get(device.id) !== null, ...(lending ? { lends: lending.state } : {}) };
  }

  devices(): { id: string; name: string; at: number; seen: number }[] {
    return this.db.query('SELECT id, name, at, seen FROM devices ORDER BY seen DESC').all() as {
      id: string;
      name: string;
      at: number;
      seen: number;
    }[];
  }

  remove(device: string): void {
    this.db.query('DELETE FROM devices WHERE id = ?').run(device);
    this.db.query('DELETE FROM paired WHERE device = ?').run(device);
    this.db.query('DELETE FROM lending WHERE device = ?').run(device);
  }

  cookie(token: string | null): string {
    const secure = this.origin.startsWith('https:') ? '; Secure' : '';
    return `paper_aero=${token ?? ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? YEAR_S : 0}${secure}`;
  }

  private signIn(name: string, paired = false, lends?: Lends): string {
    const token = secret();
    const id = crypto.randomUUID();
    if (paired) this.db.query('INSERT INTO paired VALUES (?)').run(id);
    if (lends) this.db.query('INSERT INTO lending VALUES (?, ?)').run(id, lends);
    this.db
      .query('INSERT INTO devices VALUES (?, ?, ?, ?, ?)')
      .run(id, hash(token), name.slice(0, 80) || 'A browser', Date.now(), Date.now());
    return token;
  }

  /** Being signed in doesn't count, because a passkey is what proves the owner is there. */
  private checkMayRegister(code: string): void {
    if (this.isSetUp) throw new Refused('This Paper Aero already has an owner. Sign in instead.');
    if (this.setupTries >= SETUP_TRIES) throw new Refused('Too many wrong codes. Restart the server to get a new one.');
    const given = Buffer.from(hash(code.trim().toUpperCase()));
    if (!timingSafeEqual(given, Buffer.from(hash(this.setupCode)))) {
      this.setupTries++;
      throw new Refused("That isn't the setup code. It's in the server's log.");
    }
  }

  private remember(challenge: string, to: string): void {
    const now = Date.now();
    for (const [old, { until }] of this.challenges) if (until < now) this.challenges.delete(old);
    if (this.challenges.size >= 1_000) this.challenges.delete(this.challenges.keys().next().value!);
    this.challenges.set(challenge, { until: now + CHALLENGE_MS, to });
  }

  private spend(challenge: string, to: string): boolean {
    const asked = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    return asked !== undefined && asked.to === to && asked.until >= Date.now();
  }
}

/** How an app without a browser in it signs its requests. A page elsewhere can't make a browser send this. */
export function bearer(request: Request): string | null {
  return /^Bearer ([\w-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
}

export function newSetupCode(): string {
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((byte, i) => (i && i % 4 === 0 ? '-' : '') + letters[byte % letters.length]).join('');
}

export function secret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

function hash(value: string): string {
  return new Bun.CryptoHasher('sha256').update(value).digest('hex');
}

function refuse(error: unknown): never {
  console.error('Passkey refused:', error);
  throw new Refused("That passkey didn't check out.");
}
