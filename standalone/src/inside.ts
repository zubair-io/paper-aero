import { Database } from 'bun:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MAX_FILE_BYTES, openHome, web } from '../../core/src/index.ts';
import { bearer, secret, type Device } from './auth.ts';
import { contextFor, memoryHere, ownConnection, Starter } from './starter.ts';
import { Engine, linesOf } from './engine.ts';
import { createServer } from './server.ts';

const CODE_MS = 60_000;
const COOKIE = 'paper_aero_app';
const END_MS = 8_000;
const LOCK_MS = 15_000;

/** Who comes in when Paper Aero is inside an app on this computer: that app with its key, and a browser it opened. */
export class Inside {
  private readonly browsers = new Set<string>();
  private readonly codes = new Map<string, number>();

  constructor(private readonly key: string) {}

  device(request: Request): Device | null {
    const shown = bearer(request);
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.get('cookie') ?? '')?.[1];
    const isApp = shown !== null && isSame(shown, this.key);
    const isIn = shown !== null ? isApp : cookie !== undefined && this.browsers.has(hash(cookie));
    return isIn ? { id: 'local', name: 'This computer', paired: false, picks: isApp } : null;
  }

  /** Works once, and soon, because an address is kept in a browser's history. */
  newCode(): string {
    const code = secret();
    this.codes.set(hash(code), Date.now() + CODE_MS);
    return code;
  }

  /** What a browser with this code is let in with, or null. */
  enter(code: string): string | null {
    const until = this.codes.get(hash(code));
    this.codes.delete(hash(code));
    if (!until || until < Date.now()) return null;
    const token = secret();
    this.browsers.add(hash(token));
    return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
  }
}

const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');
const isSame = (one: string, other: string) => timingSafeEqual(Buffer.from(hash(one)), Buffer.from(hash(other)));

/**
 * Runs Paper Aero for the app that started this. The app writes its key as the first line, says nothing more, and holds the
 * line open for as long as it wants this to go on. It hears where Paper Aero is, as a line of JSON.
 */
async function main(): Promise<void> {
  const env = process.env;
  const folder = resolve(env['DATA']!);
  const told = linesOf(Bun.stdin.stream());
  const { value: key } = await told.next();
  if (!key || !/^[\w-]{43,}$/.test(key)) throw new Error('This is started by the Paper Aero app.');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = holdAlone(join(folder, 'open.sqlite'));
  const memory = memoryHere();
  const engine = env['ENGINE'] ? new Engine({ program: resolve(env['ENGINE']), folder: join(folder, 'engine'), context: contextFor(memory) }) : null;
  const home = openHome({
    folder,
    connections: ownConnection(engine, folder),
    capabilities: [web({})],
    projects: { copies: join(folder, 'copies'), anywhere: true },
    makesPlugins: true,
    ...(process.platform === 'darwin' ? { control: {} } : {}),
  });
  const starter = new Starter({ home, engine, folder });
  const inside = new Inside(key);
  const listen = (port: number) => {
    const server = Bun.serve({ port, hostname: '127.0.0.1', idleTimeout: 60, maxRequestBodySize: MAX_FILE_BYTES + 1024, fetch: () => new Response(null, { status: 503 }) });
    const origin = `http://127.0.0.1:${server.port}`;
    server.reload({ fetch: createServer({ home, auth: null, inside, starter, entry: 'app', origin, phones: null, webFolder: resolve(env['WEB']!) }) });
    return { server, origin };
  };
  const { server, origin } = listenAsBefore(join(folder, 'port'), listen);
  console.log(JSON.stringify({ at: origin }));

  let isEnding = false;
  const end = async () => {
    if (isEnding) return;
    isEnding = true;
    setTimeout(() => process.exit(1), END_MS);
    starter.close();
    await server.stop(true);
    home.close();
    await engine?.close();
    lock.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void end());
  await told.next();
  await end();
}

/** At the port it had, so a page that is open in a browser finds it again. */
function listenAsBefore<T extends { server: { port?: number } }>(file: string, listen: (port: number) => T): T {
  const before = (() => {
    try {
      return Number(readFileSync(file, 'utf8')) || 0;
    } catch {
      return 0;
    }
  })();
  const listening = (() => {
    try {
      return listen(before);
    } catch (error) {
      if (!before) throw error;
      return listen(0);
    }
  })();
  writeFileSync(file, String(listening.server.port));
  return listening;
}

/** Waits for one that is still closing. The system lets go of it however that one ends. */
function holdAlone(file: string): Database {
  const lock = new Database(file, { create: true });
  lock.exec(`PRAGMA busy_timeout = ${LOCK_MS}; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS held (by TEXT); COMMIT;`);
  return lock;
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
