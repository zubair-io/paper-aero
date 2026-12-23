import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Auth, newSetupCode } from './auth.ts';
import { Chat } from './chat.ts';
import { openDatabase } from './db.ts';
import { FileStore, MAX_FILE_BYTES } from './files.ts';
import { CompatibleModel } from './model.ts';
import { createHandler } from './server.ts';
import { Store } from './store.ts';

const env = process.env;
const port = Number(env['PORT'] ?? 8787);
const origin = (env['ORIGIN'] ?? `http://localhost:${port}`).replace(/\/$/, '');
const dataFolder = resolve(env['DATA'] ?? '../data');
const withoutSignIn = env['WITHOUT_SIGN_IN'] === 'yes';
const hostname = withoutSignIn ? '127.0.0.1' : (env['HOST'] ?? '127.0.0.1');

if (withoutSignIn && new URL(origin).hostname !== 'localhost') {
  throw new Error('WITHOUT_SIGN_IN only works on this computer, at http://localhost.');
}

mkdirSync(dataFolder, { recursive: true, mode: 0o700 });
const db = openDatabase(join(dataFolder, 'paper-aero.sqlite'));
const files = new FileStore(dataFolder);
const store = new Store(db);

const { MODEL_URL: modelUrl, MODEL_NAME: modelName, MODEL_KEY: modelKey } = env;
const model = modelUrl && modelName ? new CompatibleModel(modelUrl, modelKey, modelName) : null;
if (!model) console.warn('No model is connected. Set MODEL_URL and MODEL_NAME, and MODEL_KEY if it needs one.');

const chat = new Chat(store, files, model);
const setupCode = newSetupCode();
const auth = withoutSignIn ? null : new Auth(db, origin, setupCode);

const server = Bun.serve({
  port,
  hostname,
  idleTimeout: 60,
  maxRequestBodySize: MAX_FILE_BYTES + 1024,
  fetch: createHandler({
    store,
    chat,
    files,
    auth,
    origin,
    webFolder: resolve(env['WEB'] ?? '../web/dist/paper-aero/browser'),
  }),
});
chat.resume();

console.log(`Paper Aero is at ${origin} (listening on ${server.hostname}:${server.port})`);
if (auth && !auth.isSetUp) console.log(`Setup code: ${setupCode}`);
