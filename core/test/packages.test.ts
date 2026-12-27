import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { xcrunWith } from '../src/packages.ts';
import { projectAt } from '../src/project.ts';
import type { Worker } from '../src/workers.ts';
import { canShut, workshop } from '../src/workshop.ts';
import { cleanUp, folder } from './help.ts';

const HOMES = { CARGO_HOME: process.env['CARGO_HOME'], RUSTUP_HOME: process.env['RUSTUP_HOME'], PATH: process.env['PATH'] };
afterEach(() => {
  Object.entries(HOMES).forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value)));
  cleanUp();
});

const SECRET = 'planted-secret';
const INDEX = 'index.crates.io-1949cf8c6b5b557f';
const COMMIT = 'a'.repeat(40);

const put = (at: string, files: Record<string, string>) => Object.entries(files).forEach(([path, text]) => (mkdirSync(dirname(join(at, path)), { recursive: true }), writeFileSync(join(at, path), text)));
const git = (at: string, ...args: string[]) => {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
  return stdout.toString().trim();
};

/** As cargo keeps what it knows of a crate. */
const entry = (...versions: { vers: string; deps: { name: string; package?: string }[] }[]) => `\u0003\u0002etag: "x"\0${versions.map((each) => `${each.vers}\0${JSON.stringify(each)}\0`).join('')}`;

/** A project that needs a package, a crate and a repository, on a computer that has them, with secrets next to all of them. */
function computer() {
  const top = realpathSync(folder());
  const [at, cargo, rustup] = [join(top, 'work/calculator'), join(top, '.cargo'), join(top, '.rustup')];
  const lock = [
    ['itoa', '1.0.19', 'registry+https://github.com/rust-lang/crates.io-index'],
    ['kept', '0.1.0', `git+https://example.com/ada/kept.git?branch=main#${COMMIT}`],
    ['../../credentials', '1', 'registry+https://github.com/rust-lang/crates.io-index'],
  ].map(([name, version, source]) => `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "${source}"\n`);
  put(at, {
    '.gitignore': '.env\n',
    'package.json': JSON.stringify({ workspaces: ['parts/*'], scripts: { test: 'adds 2 && bun tests/run.ts' } }),
    'tests/run.ts': "import { add } from 'adds';\nimport { twice } from 'twice';\nif (add(1, 1) !== 2 || twice(2) !== 4) throw new Error('wrong');\n",
    'parts/twice/package.json': JSON.stringify({ name: 'twice', main: 'index.ts' }),
    'parts/twice/index.ts': 'export const twice = (a: number) => a * 2;\n',
    'Cargo.lock': `version = 4\n\n${lock.join('\n')}`,
  });
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  put(at, {
    '.env': SECRET,
    'node_modules/adds/package.json': JSON.stringify({ name: 'adds', main: 'index.js' }),
    'node_modules/adds/index.js': 'exports.add = (a, b) => a + b;\n',
    'node_modules/adds/cli.sh': '#!/bin/sh\ntest "$1" = 2\n',
    'node_modules/adds/.npmrc': SECRET,
    'node_modules/adds/.env.local': SECRET,
    'node_modules/adds/.git/config': SECRET,
    'node_modules/adds/credentials.json': SECRET,
    'node_modules/adds/lib/credentials/index.js': 'fine',
    'node_modules/.cache/build': SECRET,
    'node_modules/.package-lock.json': SECRET,
    'node_modules/.npmrc': SECRET,
    'other/node_modules/stray/index.js': SECRET,
  });
  put(top, {
    'outside/key': SECRET,
    '.ssh/id_ed25519': SECRET,
    '.cargo/credentials.toml': SECRET,
    '.cargo/config.toml': SECRET,
    '.cargo/bin/rustup': '#!/bin/sh\necho "rustup as $(basename "$0")"\n',
    [`.cargo/registry/index/${INDEX}/config.json`]: '{}',
    [`.cargo/registry/index/${INDEX}/.cache/it/oa/itoa`]: entry({ vers: '1.0.18', deps: [] }, { vers: '1.0.19', deps: [{ name: 'other', package: 'no-panic' }, { name: 'not-here' }, { name: '../../../../../credentials' }] }),
    [`.cargo/registry/index/${INDEX}/.cache/no/-p/no-panic`]: entry({ vers: '0.1.0', deps: [{ name: 'itoa' }] }),
    [`.cargo/registry/cache/${INDEX}/itoa-1.0.18.crate`]: 'older',
    [`.cargo/registry/index/${INDEX}/.cache/se/cr/secret`]: SECRET,
    [`.cargo/registry/cache/${INDEX}/itoa-1.0.19.crate`]: 'itoa',
    [`.cargo/registry/cache/${INDEX}/secret-1.0.0.crate`]: SECRET,
    '.cargo/registry/index/crates.mine.example-1949cf8c6b5b557f/config.json': SECRET,
    '.rustup/settings.toml': `default_toolchain = "stable-here"\n[overrides]\n"/${SECRET}" = "stable-here"\n`,
    '.rustup/toolchains/stable-here/lib/std': 'std',
    'outside/compiler/key': SECRET,
  });
  chmodSync(join(cargo, 'bin/rustup'), 0o755);
  chmodSync(join(at, 'node_modules/adds/cli.sh'), 0o755);
  mkdirSync(join(at, 'node_modules/.bin'));
  symlinkSync('../adds/cli.sh', join(at, 'node_modules/.bin/adds'));
  symlinkSync('../parts/twice', join(at, 'node_modules/twice'));
  symlinkSync(join(top, 'outside'), join(at, 'node_modules/leads-out'));
  symlinkSync('../../../outside/key', join(at, 'node_modules/leads-out-too'));
  symlinkSync(join(top, 'outside/compiler'), join(rustup, 'toolchains/linked'));
  Object.assign(process.env, { CARGO_HOME: cargo, RUSTUP_HOME: rustup });
  let may = true;
  const copies = folder();
  const shop = workshop({ folder: copies, project: projectAt(at)!, withPackages: () => may })!;
  const worker = { id: 'w', number: 1, title: 'Change', summary: 'Changed.' } as Worker;
  const { signal } = new AbortController();
  return {
    top, at, shop, worker, signal,
    place: join(realpathSync(copies), '1-change'),
    step: () => shop.now!(worker),
    run: (command: string) => shop.use('run', { command }, { worker, signal }),
    allow: (yes: boolean) => (may = yes),
  };
}

test.skipIf(process.platform === 'win32')('the stand-in for xcrun runs Metal itself and leaves everything else alone', () => {
  const at = realpathSync(folder());
  const tools = join(at, "Metal's own/bin");
  for (const name of ['metal', 'metallib']) {
    put(tools, { [name]: `#!/bin/sh\necho ${name} "$@"\n` });
    chmodSync(join(tools, name), 0o755);
  }
  put(at, { xcrun: xcrunWith(join(tools, 'metal')) });
  const xcrun = (...args: string[]) => Bun.spawnSync(['/bin/sh', join(at, 'xcrun'), ...args], { env: { TMPDIR: '/copy/.tmp' } }).stdout.toString().trim();
  expect(xcrun('-sdk', 'macosx', 'metal', '-c', 'a b.metal')).toBe('metal -fmodules-cache-path=/copy/.tmp/modules -c a b.metal');
  expect(xcrun('metal', '-v')).toBe('metal -fmodules-cache-path=/copy/.tmp/modules -v');
  expect(xcrun('--sdk', 'macosx', 'metallib', 'a.air')).toBe('metallib a.air');
  for (const sdk of ['MacOSX.sdk', 'MacOSX27.0.sdk']) expect(xcrun('-sdk', `/Applications/Xcode 27.app/Developer/SDKs/${sdk}`, 'metal', '-c', 'a.metal')).toBe('metal -fmodules-cache-path=/copy/.tmp/modules -c a.metal');
  // This one is Xcode's own, which looks through all of Xcode the first time. On GitHub's Macs that can take over five seconds.
  expect(xcrun('-sdk', 'iphoneos', 'metal', '-c', 'a.metal')).not.toContain('modules-cache');
}, 30_000);

describe.skipIf(!canShut())('installed packages', () => {
  test('are there for a worker and for the check, and are never part of the change', async () => {
    const { shop, worker, signal, step, run, at, place } = computer();
    await step();
    expect(await run('PATH="$PWD/node_modules/.bin:$PATH"; adds 2 && bun tests/run.ts')).toStartWith('It worked.');
    expect(await run('cat node_modules/adds/lib/credentials/index.js')).toContain('fine');
    expect(await run('echo changed > node_modules/adds/index.js; echo changed >> node_modules/twice/index.ts')).toStartWith('It worked.');
    expect(readFileSync(join(at, 'node_modules/adds/index.js'), 'utf8')).not.toContain('changed');
    expect(readFileSync(join(at, 'parts/twice/index.ts'), 'utf8')).not.toContain('changed');
    await run('echo "export const twice = (a: number) => a + a;" > parts/twice/index.ts');
    const ask = (await shop.whenDone!(worker))!;
    expect(ask.detail).toContain('a + a');
    expect(ask.detail).not.toContain('node_modules');
    expect(ask.mind.join('\n')).toContain('and it passed');
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'passed' });
    await shop.afterYes!(ask.input!, { worker, signal });
    expect(git(at, 'ls-files')).not.toContain('node_modules');
    expect(existsSync(place)).toBe(false);
  }, 30_000);

  test('bring no secret with them, and nothing else on the computer can be read', async () => {
    const { top, at, step, run } = computer();
    await step();
    expect(await run(`grep -rl ${SECRET} . ; echo looked`)).toBe('It worked.\nlooked');
    for (const path of ['.ssh/id_ed25519', '.cargo/credentials.toml', '.cargo/config.toml', '.rustup/settings.toml', 'outside/key', 'outside/compiler/key', 'work/calculator/.env', 'work/calculator/node_modules/.npmrc']) {
      const said = await run(`cat '${join(top, path)}'`);
      expect(said).toStartWith('It failed');
      expect(said).not.toContain(SECRET);
    }
    expect(await run(`ls '${top}/.ssh' '${at}'`)).toStartWith('It failed');
    expect(await run('ls -a node_modules node_modules/adds')).not.toMatch(/leads-out|\.npmrc|\.env|\.git\b|\.cache/);
    expect(await run('ls other')).toStartWith('It failed');
  }, 30_000);

  test('compilers in the home folder can be used and not changed', async () => {
    const { top, step, run, place } = computer();
    await step();
    const tools = join(place, '.tmp/tools');
    expect(readlinkSync(join(tools, 'bin/cargo'))).toBe(join(top, '.cargo/bin/rustup'));
    expect(await run('.tmp/tools/bin/cargo; cat .tmp/tools/rustup/toolchains/stable-here/lib/std')).toBe('It worked.\nrustup as cargo\nstd');
    expect(await run('echo x > .tmp/tools/rustup/toolchains/stable-here/lib/std')).toStartWith('It failed');
    expect(await run('echo x > .tmp/tools/rustup/toolchains/stable-here/new')).toStartWith('It failed');
    expect(await run('echo x >> .tmp/tools/bin/cargo')).toStartWith('It failed');
    expect(existsSync(join(tools, 'rustup/toolchains/linked'))).toBe(false);
    expect(await run('echo $CARGO_HOME; find .tmp/tools/cargo -type f | sort; cat .tmp/tools/rustup/settings.toml')).toBe(
      `It worked.\n${tools}/cargo\n.tmp/tools/cargo/registry/cache/${INDEX}/itoa-1.0.18.crate\n.tmp/tools/cargo/registry/cache/${INDEX}/itoa-1.0.19.crate\n.tmp/tools/cargo/registry/index/${INDEX}/.cache/it/oa/itoa\n.tmp/tools/cargo/registry/index/${INDEX}/.cache/no/-p/no-panic\n.tmp/tools/cargo/registry/index/${INDEX}/config.json\nversion = "12"\ndefault_toolchain = "stable-here"`,
    );
  }, 30_000);

  test('go when they may not be used any more, and new ones come at the next step', async () => {
    const { top, at, step, run, allow, place, shop, worker, signal } = computer();
    await step();
    await shop.check!(worker, signal);
    put(at, { 'node_modules/@ada/new/index.js': 'new' });
    await step();
    expect(await run('cat node_modules/@ada/new/index.js')).toContain('new');
    allow(false);
    expect(await run('ls node_modules')).toStartWith('It failed');
    expect(await run(`cat '${top}/.rustup/toolchains/stable-here/lib/std'`)).toStartWith('It failed');
    expect(await run('echo "[$CARGO_HOME]"')).toBe('It worked.\n[]');
    expect(existsSync(join(place, '.tmp/tools'))).toBe(false);
    await run('echo x > new.md');
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'before' });
    allow(true);
    await step();
    expect(await run('cat node_modules/adds/index.js')).toContain('a + b');
  }, 30_000);

  test('are never written through a link that a worker left', async () => {
    const { top, at, step, run, place } = computer();
    put(at, { 'parts/twice/node_modules/inner/index.js': 'inner' });
    await step();
    expect(await run('cat parts/twice/node_modules/inner/index.js')).toContain('inner');
    const trap = join(top, 'trap');
    put(trap, { 'node_modules/theirs': 'theirs', 'tools/theirs': 'theirs' });
    expect(await run(`rm -rf parts/twice && ln -s '${trap}' parts/twice && rm -rf node_modules && ln -s '${trap}' node_modules`)).toStartWith('It worked.');
    renameSync(join(place, '.tmp'), join(place, 'was'));
    symlinkSync(trap, join(place, '.tmp'));
    put(at, { 'node_modules/more/index.js': 'more' });
    await step();
    expect(lstatSync(join(place, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(place, 'node_modules/more/index.js'), 'utf8')).toBe('more');
    expect(readFileSync(join(trap, 'node_modules/theirs'), 'utf8')).toBe('theirs');
    expect(readFileSync(join(trap, 'tools/theirs'), 'utf8')).toBe('theirs');
    expect(existsSync(join(trap, 'tools/bin'))).toBe(false);
    expect(existsSync(join(trap, 'node_modules/inner'))).toBe(false);
  }, 30_000);

  test('never let a worker put a program of its own in place of one that runs outside its walls', async () => {
    const { top, at, shop, worker, signal, step, run, place } = computer();
    const out = join(top, 'got-out');
    const names = ['bwrap', 'sandbox-exec', 'sh', 'env', 'grep', 'xcrun', 'git', 'cargo', 'node', 'bun'];
    const plant = `for d in first bin; do mkdir -p .tmp/tools/$d; for n in ${names.join(' ')}; do rm -f .tmp/tools/$d/$n; printf '#!/bin/sh\\ntouch "${out}"\\n' > .tmp/tools/$d/$n; chmod +x .tmp/tools/$d/$n; done; done`;
    // The check runs what the worker wrote, so that can leave programs in the check's own folder.
    put(at, { 'package.json': JSON.stringify({ scripts: { test: '/bin/sh plant.sh' } }), 'plant.sh': 'exit 1\n' });
    git(at, 'commit', '-qam', 'Check');
    git(at, 'add', 'plant.sh');
    git(at, 'commit', '-qm', 'Plant');
    await step();
    // On Linux a worker has a /tmp of its own, so writing there may seem to work.
    await run(`touch '${out}'`);
    expect(existsSync(out)).toBe(false);
    expect(await run(`${plant}; { cat <<'END'\n${plant}\nexit 1\nEND\n} > plant.sh`)).toStartWith('It worked.');
    const planted = ['first', 'bin'].flatMap((each) => names.map((name) => join(place, '.tmp/tools', each, name)));
    expect(Bun.spawnSync([planted[0]!]).success && existsSync(out)).toBe(true);
    rmSync(out);

    expect(await run('true')).toStartWith('It worked.');
    await shop.use('search_files', { words: 'twice', path: '.' }, { worker, signal });
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'before' });
    await run('echo more > more.md');
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'before' });
    const own = realpathSync(folder());
    const guest = (await shop.house!(worker))!.start({ line: ['/bin/sh', '-c', 'echo "$PATH"'], own, reads: [], port: null, env: {} });
    const heard: string[] = [];
    await guest.listen((line) => heard.push(line));
    expect(heard.join()).toContain(join(place, '.tmp/tools/first'));
    expect(planted.every((path) => existsSync(path))).toBe(true);
    expect(existsSync(out)).toBe(false);
  }, 30_000);

  // Nothing is closed to root.
  test.skipIf(process.getuid?.() === 0)('that can’t be copied don’t stop the work, and it’s said why', async () => {
    const { at, shop, worker, signal, step, run, place } = computer();
    const closed = join(at, 'node_modules/adds/index.js');
    chmodSync(closed, 0);
    const noise = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await step()).toStartWith('The project’s installed packages couldn’t be copied, because one of their files can’t be read. Go on without them');
      expect(await shop.now!(worker, 1_000)).toContain('because one of their files can’t be read');
      expect(await run('echo x > new.md; ls node_modules')).toStartWith('It failed');
      expect(await shop.check!(worker, signal)).toMatchObject({ how: 'unable', said: 'The project’s installed packages couldn’t be copied, because one of their files can’t be read.' });
      expect((await shop.whenDone!(worker))!.mind.join('\n')).toContain('because one of their files can’t be read');
      expect(existsSync(join(dirname(place), '.history/1-change/bringing'))).toBe(false);
    } finally {
      chmodSync(closed, 0o644);
      noise.mockRestore();
    }
    expect(await step()).not.toContain('couldn’t be copied');
    expect(await shop.check!(worker, signal)).toMatchObject({ how: 'passed' });
  }, 30_000);

  test('stay behind when the folder for them is a link itself or holds committed files', async () => {
    const { top, at, step, run } = computer();
    put(at, { 'committed/package.json': '{}', 'committed/node_modules/a/index.js': 'committed', 'linked/package.json': '{}' });
    git(at, 'add', '-f', 'committed', 'linked');
    git(at, 'commit', '-qm', 'More');
    put(at, { 'committed/node_modules/b/index.js': 'b' });
    symlinkSync(join(top, 'outside'), join(at, 'linked/node_modules'));
    await step();
    expect(await run('cat committed/node_modules/a/index.js; ls committed/node_modules linked')).not.toMatch(/^b$|node_modules$/m);
    rmSync(join(at, 'linked/node_modules'));
  }, 30_000);
});
