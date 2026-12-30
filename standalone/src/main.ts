import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { MAX_FILE_BYTES, meaningFrom, openHome, pi, web, workshop } from '../../core/src/index.ts';
import { Auth, newSetupCode } from './auth.ts';
import { certificateFor } from './certificate.ts';
import { programsIn } from './programs.ts';
import { confirmWith, createServer } from './server.ts';

const env = process.env;
const here = import.meta.dir;
const port = Number(env['PORT'] ?? 8787);
const origin = (env['ORIGIN'] ?? `http://localhost:${port}`).replace(/\/$/, '');
const folder = resolve(env['DATA'] ?? join(here, '../../data'));
const withoutSignIn = env['WITHOUT_SIGN_IN'] === 'yes';
const hostname = withoutSignIn ? '127.0.0.1' : (env['HOST'] ?? '127.0.0.1');

if (withoutSignIn && new URL(origin).hostname !== 'localhost') {
  throw new Error('WITHOUT_SIGN_IN only works on this computer, at http://localhost.');
}

const phonesAt = env['PHONES_AT'] ? new URL(env['PHONES_AT']) : null;
if (phonesAt && (phonesAt.protocol !== 'https:' || phonesAt.hostname === 'localhost' || Number(phonesAt.port || 443) === port)) {
  throw new Error(`PHONES_AT is where a phone finds this computer: https://, its name on your network, and a port other than ${port}.`);
}

const searchServer = env['SEARCH_SERVER'] || undefined;
if (searchServer && !/^https?:\/\//.test(searchServer)) throw new Error('SEARCH_SERVER is the address of your SearXNG, such as http://localhost:8888.');

const { MEANING_URL: meaningUrl, MEANING_MODEL: meaningModel, MEANING_KEY: meaningKey } = env;
if (meaningUrl && !/^https?:\/\//.test(meaningUrl)) throw new Error('MEANING_URL is where the model for meaning is, such as http://localhost:11434/v1.');
if (!meaningUrl !== !meaningModel) throw new Error('MEANING_URL and MEANING_MODEL go together.');

const { MODEL_URL: url, MODEL_NAME: model, MODEL_KEY: key } = env;
mkdirSync(folder, { recursive: true, mode: 0o700 });
const build = env['BUILD_FOLDER'] ? workshop({ folder: resolve(env['BUILD_FOLDER']) }) : null;
if (env['BUILD_FOLDER'] && !build) console.log('Workers can’t build here: there is no way to shut their commands in. Linux needs bubblewrap.');
const folders = (names?: string) => (names ?? '').split(delimiter).filter(Boolean).map((path) => resolve(path));
const listed = folders(env['PROJECTS']);
const setupCode = newSetupCode();
const auth = withoutSignIn && !phonesAt ? null : new Auth(join(folder, 'sign-in.sqlite'), origin, setupCode);
const home = openHome({
  folder,
  // Without passkeys there's nothing to confirm with.
  ...(auth && !withoutSignIn ? { confirm: confirmWith(auth) } : {}),
  ...(env['SECRET'] ? { secret: env['SECRET'] } : {}),
  capabilities: [...(env['LOOK_UP'] === 'no' ? [] : [web({ searchServer, searchKey: env['BRAVE_SEARCH_KEY'] })]), ...(build ? [build] : [])],
  ...(meaningUrl && meaningModel ? { meaning: meaningFrom({ url: meaningUrl, model: meaningModel, key: meaningKey }) } : {}),
  projects: { copies: resolve(env['BUILD_FOLDER'] ?? join(folder, 'copies')), listed, within: folders(env['PROJECTS_IN']) },
  harnesses: env['PI'] ? [pi(resolve(env['PI']))] : [],
  ...(env['COMPUTER_NAME'] ? { computer: env['COMPUTER_NAME'] } : {}),
  makesPlugins: env['MAKE_PLUGINS'] !== 'no',
  ...(process.platform === 'darwin' && env['USE_APPS'] !== 'no' ? { control: {} } : {}),
  programs: env['PROGRAMS'] ? programsIn(resolve(env['PROGRAMS'])) : [],
  connections: url && model ? [{ id: 'env', name: env['MODEL_FROM'] ?? providerAt(url), url, key: key || null, slots: Number(env['MODEL_SLOTS']) || undefined, models: [model] }] : [],
});
const certificate = phonesAt && (await certificateFor(phonesAt.hostname, join(folder, 'phones.json')));
const phones = phonesAt && certificate ? { origin: phonesAt.origin, fingerprint: certificate.fingerprint } : origin.startsWith('https:') ? { origin } : null;
const parts = { home, auth, phones, webFolder: resolve(env['WEB'] ?? join(here, '../../web/dist/standalone/browser')) };
const listening = { idleTimeout: 60, maxRequestBodySize: MAX_FILE_BYTES + 1024 };

const server = Bun.serve({ ...listening, port, hostname, fetch: createServer({ ...parts, origin, entry: withoutSignIn ? 'anyone' : 'passkey' }) });
if (phonesAt && certificate) {
  Bun.serve({
    ...listening,
    port: Number(phonesAt.port || 443),
    hostname: '0.0.0.0',
    tls: { key: certificate.key, cert: certificate.cert },
    fetch: createServer({ ...parts, origin: phonesAt.origin, entry: 'paired' }),
  });
  console.log(`Phones come in at ${phonesAt.origin}, once you let them in under Devices.`);
}

console.log(`Paper Aero is at ${origin} (listening on ${server.hostname}:${server.port})`);
const used = new Set(home.projects.all().flatMap(({ places }) => places.map(({ folder }) => folder)));
listed.filter((path) => !existsSync(path) || !used.has(realpathSync(path))).forEach((path) => console.log(`${path} can’t be a project: it isn’t there, it’s a part of a git repository, or it holds a whole home folder.`));
home.projects.all().forEach(({ name, places }) => places.forEach(({ why }) => why && console.log(`${name}: ${why}`)));
if (auth && !withoutSignIn && !auth.isSetUp) console.log(`Setup code: ${setupCode}`);
if (!home.desk.models().some(({ inUse }) => inUse)) console.log('No model is connected yet. Add one under Models.');

function providerAt(url: string): string {
  const { hostname, port } = new URL(url);
  if (port === '11434') return 'Ollama';
  const known = { 'api.openai.com': 'OpenAI', 'api.anthropic.com': 'Anthropic', 'generativelanguage.googleapis.com': 'Google', 'openrouter.ai': 'OpenRouter' };
  return known[hostname as keyof typeof known] ?? hostname;
}
