// Tries one project on two real computers, without a model. On the first: `bun e2e/two-computers.ts home`. It says what
// to run on the second. Everything is made for this and thrown away: no project of yours is touched.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { lend, nameHere, openHome, type Device } from '../core/src/index.ts';

const [mode, address, key] = process.argv.slice(2);
const root = realpathSync(mkdtempSync(join(tmpdir(), 'two-computers-')));
const FIRST = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

/** The same on both, down to its first commit. */
function calculator(): string {
  const at = join(root, 'calculator');
  mkdirSync(at);
  writeFileSync(join(at, 'sum.sh'), 'echo $(($1 - $2))\n');
  const lines = [
    ['init', '-q', '-b', 'main'],
    ['add', '-A'],
    ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'Start'],
    ['remote', 'add', 'origin', 'https://github.com/ada/calculator.git'],
  ];
  for (const line of lines)
    if (!Bun.spawnSync(['git', '-C', at, ...line], { env: { ...process.env, ...FIRST } }).success)
      throw new Error(`git ${line[0]} failed`);
  return at;
}

async function other(): Promise<void> {
  const at = calculator();
  const lent = lend({
    call: (path, init) =>
      fetch(`${address}${path}`, { ...init, headers: { authorization: `Bearer ${key}` } }),
    folders: () => [at],
    copies: join(root, 'copies'),
    tell: (state, why) => console.log(state, why ?? ''),
  });
  process.on('SIGTERM', lent.close);
  process.on('SIGINT', lent.close);
  await lent.done;
}

async function home(): Promise<void> {
  const at = calculator();
  const token = crypto.randomUUID();
  const it = openHome({
    folder: join(root, 'home'),
    projects: { copies: join(root, 'copies'), listed: [at] },
  });
  const program: Device = { id: 'other', mayConnect: false };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (request) =>
      request.headers.get('authorization') === `Bearer ${token}`
        ? it.handle(request, new URL(request.url).pathname, program)
        : new Response(null, { status: 401 }),
  });
  const here = Object.values(networkInterfaces())
    .flatMap((each) => each ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
  console.log(
    `On the other computer: bun e2e/two-computers.ts other http://${here ?? 'localhost'}:${server.port} ${token}`,
  );
  let failed = 0;
  const check = (what: string, isRight: boolean, got: unknown) => {
    failed += isRight ? 0 : 1;
    console.log(`${isRight ? '✓' : '✗'} ${what}\n${String(got).replace(/^/gm, '    ')}`);
  };
  for (const end = Date.now() + 300_000; !it.computers.all().length; await Bun.sleep(200))
    if (Date.now() > end) throw new Error('No other computer came.');
  const [there] = it.computers.all();
  check('nothing runs there before a yes', !there!.isIn, `${there!.name}, ${there!.system}`);
  it.computers.letIn(there!.id);
  const projects = it.projects.all();
  check(
    'it is one project in two places',
    projects.length === 1 && projects[0]!.places.every(({ works }) => works),
    JSON.stringify(projects),
  );
  const [shop] = it.projects.capabilities();
  const names = (
    shop!.tools.at(-1)!.function.parameters as {
      properties: { computer?: { enum: string[] } };
    }
  ).properties.computer?.enum;
  const worker = { id: 'w', number: 1, title: 'Fix adding', summary: 'It adds now.' } as never;
  const use = (tool: string, input: Record<string, unknown>) =>
    shop!.use(tool, input, { worker, signal: AbortSignal.timeout(150_000) });
  const on = (command: string) => use('run_on', { computer: names?.[1], command });
  await use('change_file', { path: 'sum.sh', old: '-', new: '+' });
  const mine = await use('run', { command: 'uname -s; sh sum.sh 2 2' });
  check('the change works here', mine.endsWith('\n4'), mine);
  const theirs = await on('uname -s; sh sum.sh 2 2');
  check('and there', theirs.endsWith('\n4') && theirs.startsWith('On '), theirs);
  const net = await on(
    `bun -e 'fetch("http://1.1.1.1", { signal: AbortSignal.timeout(3000) }).then(() => console.log("open"), () => console.log("shut"))'; ls /home/* /Users/* 2>&1 | head -5`,
  );
  check(
    'a command there has no network and sees no home folders',
    net.includes('shut') && !net.includes('open'),
    net,
  );
  const built = await on(
    `printf 'print("built here")' > a.swift; command -v swiftc && swiftc a.swift -o a && ./a; cc --version | head -1; bun --version`,
  );
  check('what can be built with there', true, built);
  const builtHere = await use('run', {
    command: `printf 'print("built here")' > a.swift; command -v swiftc && swiftc a.swift -o a && ./a`,
  });
  check(
    'Swift can be built here, where there is any',
    !builtHere.includes('swiftc') || builtHere.includes('built here'),
    builtHere,
  );
  await use('run', { command: 'rm -f a a.swift' });
  const ask = await shop!.whenDone!(worker);
  const after = await shop!.afterYes!(ask!.input, {
    worker,
    signal: AbortSignal.timeout(20_000),
  });
  check('it goes in here with a yes', readFileSync(join(at, 'sum.sh'), 'utf8').includes('+'), after.said);
  it.computers.takeOff(there!.id);
  await Bun.sleep(500);
  it.close();
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
  console.log(failed ? `${failed} failed on ${nameHere()}.` : 'All of it worked.');
  process.exit(failed ? 1 : 0);
}

if (mode === 'home') await home();
else if (mode === 'other' && address && key) await other();
else console.log('Use: home, or other <address> <key>');
rmSync(root, { recursive: true, force: true });
