import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, type Home } from '../../core/src/index.ts';
import { createServer } from '../src/server.ts';

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-server-'));
let home: Home;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  writeFileSync(join(folder, 'index.html'), 'Paper Aero');
  home = openHome({ folder });
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: createServer({ home, auth: null, entry: 'anyone', origin: 'http://localhost:8787', phones: null, webFolder: folder }),
  });
});

afterAll(async () => {
  await server.stop(true);
  await home.close();
  rmSync(folder, { recursive: true, force: true });
});

const call = (path: string, host: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { host } });

test('without sign-in it answers at this computer’s own names', async () => {
  for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787', 'localhost']) expect((await call('/api/models', host)).status).toBe(200);
});

test('without sign-in it answers under no other name', async () => {
  for (const host of ['example.com', 'example.com:8787', 'localhost.example.com', '127.0.0.1.example.com'])
    for (const path of ['/api/models', '/api/me', '/.well-known/paper-aero.json', '/']) expect((await call(path, host)).status).toBe(403);
});
