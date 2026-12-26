import { constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readlink, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { quietly } from './git.ts';
import { historyOf, PACKAGES, type Project } from './project.ts';

/** Where a copy keeps what Rust and Node need. Nothing in `.tmp` is ever part of a change. */
const TOOLS = '.tmp/tools';
const STAGE = 'bringing';
const DOWNLOADED = 'node_modules';
/** The only folders with a dot that package managers keep packages in. Others there are caches, which can hold anything. */
const PACKAGES_WITH_DOT = new Set(['.bin', '.bun', '.pnpm']);
const MAY_BE_SECRET = /^(\.git|\.npmrc|\.yarnrc(\.yml)?|\.netrc|\.env(\..*)?|\.aws|\.ssh|\.docker|id_(rsa|dsa|ecdsa|ed25519))$/i;
const SECRET_FILE = /^\.?(git-)?credentials(\.(json|toml|ya?ml))?$/i;
const CRATES_IO = /^index\.crates\.io-[0-9a-f]+$/;
const RUST_PROGRAMS = ['rustup', 'cargo', 'rustc', 'rustdoc', 'rustfmt', 'cargo-fmt', 'cargo-clippy', 'clippy-driver'];

/** Compilers in the person's home folder, each file and folder by itself. Commands may read these and never change them. */
export interface Compilers {
  reads: string[];
  names: string[];
}

interface Found extends Compilers {
  rustup: string | null;
  toolchains: string[];
  node: string | null;
}

/** One thing to put in a copy. `to` is where, from the top of the copy. */
interface Item {
  from: string;
  to: string;
  as: 'packages' | 'file' | 'repository';
}

interface Plan {
  items: Item[];
  /** The folders in the copy that are replaced as a whole. */
  folders: string[];
  /** Null where xcrun needs no stand-in. */
  metal: string | null;
  stamp: string;
}

const cargoHome = () => process.env['CARGO_HOME'] || join(homedir(), '.cargo');
const rustupHome = () => process.env['RUSTUP_HOME'] || join(homedir(), '.rustup');

/** `onPath` is where commands look already, so what is there needs nothing. */
export function compilersAtHome(onPath: string[]): Compilers {
  const { reads, names } = findCompilers(onPath);
  return { reads, names };
}

function findCompilers(onPath: string[]): Found {
  const isThere = (name: string) => Bun.which(name, { PATH: onPath.join(':') }) !== null;
  const own = join(cargoHome(), 'bin/rustup');
  const all = join(rustupHome(), 'toolchains');
  // One that is a link to somewhere else, such as a compiler they build themselves, stays closed.
  const toolchains = foldersIn(all).map((name) => join(realpathSync(all), name));
  const rustup = !isThere('cargo') && toolchains.length && isFile(own) ? realpathSync(own) : null;
  const found = isThere('node') ? null : Bun.which('node');
  const node = found && realpathSync(found);
  return {
    rustup,
    toolchains: rustup ? toolchains : [],
    node,
    reads: [...(rustup ? [rustup, ...toolchains] : []), ...(node ? [node] : [])],
    names: [...(node ? ['node'] : []), ...(rustup ? ['cargo'] : [])],
  };
}

/** What commands need to be told to find the packages and compilers. */
export function toolSettings(place: string): Record<string, string> {
  const tools = join(place, TOOLS);
  return { CARGO_HOME: join(tools, 'cargo'), RUSTUP_HOME: join(tools, 'rustup'), CARGO_NET_OFFLINE: 'true' };
}
/** `first` goes before where commands look already, and `last` after it. */
export const toolsPaths = (place: string): { first: string; last: string } => ({ first: join(place, TOOLS, 'first'), last: join(place, TOOLS, 'bin') });

/**
 * Puts the packages a project has installed on this computer in a worker's copy of it. Only those: what is next to a
 * package.json in node_modules, and the crates a Cargo.lock names. Nothing is downloaded, and no package's own script
 * is run. This works outside the walls in a folder that a worker can change, so everything is first put together in
 * `beside`, where no worker comes, and nothing is ever written through a link.
 */
export async function bringPackages(project: Project, place: string, beside: string, onPath: string[]): Promise<void> {
  try {
    await bring(project, place, beside, onPath);
  } finally {
    await rm(join(beside, STAGE), { recursive: true, force: true });
  }
}

/** Why it couldn't be done, without where things are on their computer. */
export function whyNotCopied(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'the disk is full';
  if (code === 'EACCES' || code === 'EPERM') return 'one of their files can’t be read';
  return typeof code === 'string' ? `the computer said ${code}` : 'something unexpected went wrong';
}

async function bring(project: Project, place: string, beside: string, onPath: string[]): Promise<void> {
  const compilers = findCompilers(onPath);
  const plan = await planFor(project, compilers);
  const before = recordIn(beside);
  if (before?.stamp === plan.stamp && before.folders.every((folder) => existsSync(join(place, folder)))) return;
  await takeOut(place, beside, [...plan.folders, ...(before?.folders ?? [])]);
  const stage = join(beside, STAGE);
  await rm(stage, { recursive: true, force: true });
  for (const { from, to, as } of plan.items) {
    const there = join(stage, to);
    await mkdir(dirname(there), { recursive: true, mode: 0o700 });
    if (as === 'file') await copyOne(from, there);
    else await copyFolder(from, there, as === 'packages' ? project.path : from, as);
    if (as === 'repository') writeFileSync(join(there, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = true\n');
  }
  layOutTools(join(stage, TOOLS), compilers);
  if (plan.metal) {
    mkdirSync(join(stage, TOOLS, 'first'), { mode: 0o700 });
    writeFileSync(join(stage, TOOLS, 'first/xcrun'), xcrunWith(plan.metal), { mode: 0o700 });
  }
  // The worker may have taken away the folder it belongs in.
  const placed = plan.folders.filter((folder) => isOwnFolder(place, dirname(folder)));
  placed.forEach((folder) => renameSync(join(stage, folder), join(place, folder)));
  writeFileSync(join(beside, PACKAGES), JSON.stringify({ stamp: plan.stamp, folders: placed }));
}

/** Takes out what was brought, also where the worker changed it. */
export async function takePackages(place: string, beside: string): Promise<void> {
  await takeOut(place, beside, [...(recordIn(beside)?.folders ?? []), TOOLS]);
}

async function takeOut(place: string, beside: string, folders: string[]): Promise<void> {
  const away = join(beside, `${STAGE}-old`);
  await rm(away, { recursive: true, force: true });
  mkdirSync(away, { recursive: true, mode: 0o700 });
  for (const [i, folder] of [...new Set(folders)].entries()) {
    const [at, moved] = [join(place, folder), join(away, String(i))];
    const seen = markOf(at);
    if (!seen || !isOwnFolder(place, dirname(folder))) continue;
    renameSync(at, moved);
    // A program that a command left running could have put a link in the way just now. What isn't the worker's goes back.
    if (markOf(moved) !== seen) renameSync(moved, at);
  }
  await rm(away, { recursive: true, force: true });
  rmSync(join(beside, PACKAGES), { force: true });
}

export const hasPackages = (beside: string): boolean => existsSync(join(beside, PACKAGES));

function recordIn(beside: string): { stamp: string; folders: string[] } | null {
  try {
    return JSON.parse(readFileSync(join(beside, PACKAGES), 'utf8')) as { stamp: string; folders: string[] };
  } catch {
    return null;
  }
}

async function planFor(project: Project, compilers: Found): Promise<Plan> {
  const paths = (await output([...historyOf(project), 'ls-tree', '-r', '-z', '--name-only', 'HEAD'])).split('\0').filter(Boolean);
  const inCommit = (folder: string) => paths.some((path) => path.startsWith(`${folder}/`));
  const folders = paths
    .filter((path) => basename(path) === 'package.json')
    .map((path) => join(dirname(path), DOWNLOADED))
    .filter((folder) => !inCommit(folder) && isOwnFolder(project.path, folder));
  const locks = await Promise.all(paths.filter((path) => basename(path) === 'Cargo.lock').map((path) => output([...historyOf(project), 'show', `HEAD:${path}`])));
  const items: Item[] = [...folders.map((folder): Item => ({ from: join(project.path, folder), to: folder, as: 'packages' })), ...(await cratesIn(locks))];
  const metal = locks.length ? await findMetal() : null;
  const parts = [items.map(({ from }) => from), folders.map((folder) => marksOf(join(project.path, folder))), compilers, metal];
  return { items, folders: [...folders, TOOLS], metal, stamp: new Bun.CryptoHasher('sha256').update(JSON.stringify(parts)).digest('hex') };
}

/** Changes when a package is added, taken away or replaced. */
function marksOf(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter(({ name }) => !name.startsWith('.') || PACKAGES_WITH_DOT.has(name))
    .flatMap(({ name }) => {
      const at = join(folder, name);
      const inside = /^[@.]/.test(name) && lstatSync(at).isDirectory() ? readdirSync(at).map((each) => join(at, each)) : [];
      return [at, ...inside];
    })
    .sort()
    .map((path) => `${path} ${lstatSync(path).ino} ${lstatSync(path).mtimeMs}`);
}

/**
 * The crates that are named in a lock file and those that they can depend on, as far as they are on this computer, as
 * cargo keeps them. A build can ask for more than the lock file names: some look themselves up with cargo while they
 * are built, without it. Cargo's sign-ins and settings stay behind.
 */
async function cratesIn(locks: string[]): Promise<Item[]> {
  const crates = locks.flatMap((lock) =>
    lock.split('[[package]]').slice(1).map((each) => {
      const field = (name: string) => new RegExp(`^${name} = "([^"\\n]*)"$`, 'm').exec(each)?.[1] ?? '';
      return { name: field('name'), version: field('version'), source: field('source') };
    }),
  );
  const home = cargoHome();
  const to = `${TOOLS}/cargo`;
  const isName = (text: string) => /^[\w.+-]+$/.test(text) && !text.startsWith('.');
  const published = crates.filter(({ name, version, source }) => source.startsWith('registry+') && /\/\/(github\.com\/rust-lang|index)[./]crates\.io/.test(source) && isName(name) && isName(version));
  const files = foldersIn(join(home, 'registry/index')).filter((each) => CRATES_IO.test(each)).flatMap((index) => {
    const kept = new Set(filesIn(join(home, 'registry/cache', index)));
    const crateFiles = published.map(({ name, version }) => `${name}-${version}.crate`);
    const entries: string[] = [];
    // A set can grow while it's walked, so this ends when nothing new is named.
    const names = new Set(published.map(({ name }) => name));
    for (const name of names) {
      const entry = `registry/index/${index}/.cache/${inIndex(name.toLowerCase())}`;
      const known = isFile(join(home, entry)) ? versionsIn(readFileSync(join(home, entry), 'utf8')) : null;
      if (!known) continue;
      entries.push(entry);
      crateFiles.push(...known.versions.map((version) => `${name}-${version}.crate`));
      known.needs.filter(isName).forEach((each) => names.add(each));
    }
    return [`registry/index/${index}/config.json`, ...entries, ...[...new Set(crateFiles)].filter((file) => kept.has(file)).map((file) => `registry/cache/${index}/${file}`)];
  }).filter((path) => isFile(join(home, path)));
  const repositories = new Set<string>();
  for (const source of new Set(crates.map(({ source }) => source).filter((source) => source.startsWith('git+')))) {
    const [address, commit = ''] = source.slice(4).split('#');
    const name = basename(address!.split('?')[0]!.replace(/\/+$/, '')).replace(/\.git$/, '');
    if (!/^[0-9a-f]{40}$/.test(commit)) continue;
    const kept = foldersIn(join(home, 'git/db')).filter((each) => each.replace(/-[0-9a-f]+$/, '') === name);
    for (const each of kept) if (await output(['--git-dir', join(home, 'git/db', each), 'cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false)) repositories.add(`git/db/${each}`);
  }
  return [
    ...files.map((path): Item => ({ from: join(home, path), to: `${to}/${path}`, as: 'file' })),
    ...[...repositories].map((path): Item => ({ from: join(home, path), to: `${to}/${path}`, as: 'repository' })),
  ];
}

/** What cargo knows of a crate: each version, and the names of all that any of them can depend on. */
function versionsIn(entry: string): { versions: string[]; needs: string[] } {
  const versions: string[] = [];
  const needs = new Set<string>();
  for (const piece of entry.split('\0')) {
    if (!piece.startsWith('{')) continue;
    try {
      const { vers, deps } = JSON.parse(piece) as { vers: string; deps: { name: string; package?: string | null }[] };
      versions.push(vers);
      deps.forEach(({ name, package: real }) => needs.add(real ?? name));
    } catch {
      // Cargo may keep these in another way one day. What the lock file names still comes along.
    }
  }
  return { versions, needs: [...needs] };
}

/** Where cargo keeps what it knows of a crate. */
function inIndex(name: string): string {
  if (name.length < 3) return `${name.length}/${name}`;
  return name.length === 3 ? `3/${name[0]}/${name}` : `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

/** Rustup and cargo get a home of their own in the copy, with links to the compilers that may be read. */
function layOutTools(tools: string, { rustup, toolchains, node }: Found): void {
  ['bin', 'cargo', 'rustup/toolchains'].forEach((each) => mkdirSync(join(tools, each), { recursive: true, mode: 0o700 }));
  if (node) symlinkSync(node, join(tools, 'bin/node'));
  if (!rustup) return;
  RUST_PROGRAMS.forEach((name) => symlinkSync(rustup, join(tools, 'bin', name)));
  toolchains.forEach((path) => symlinkSync(path, join(tools, 'rustup/toolchains', basename(path))));
  const settings = join(rustupHome(), 'settings.toml');
  const picked = isFile(settings) ? /^default_toolchain = "([\w.-]+)"$/m.exec(readFileSync(settings, 'utf8'))?.[1] : undefined;
  writeFileSync(join(tools, 'rustup/settings.toml'), `version = "12"\n${picked ? `default_toolchain = "${picked}"\n` : ''}`);
}

/** Where the compiler for shaders is on a Mac. It's looked up each time, because the folder's name changes with its version. */
async function findMetal(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  const find = async (...how: string[]) => {
    try {
      const child = Bun.spawn(['/usr/bin/xcrun', ...how, '--sdk', 'macosx', '--find', 'metal'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
      const path = (await new Response(child.stdout).text()).trim();
      return (await child.exited) === 0 && isFile(path) ? path : null;
    } catch {
      return null;
    }
  };
  const path = await find();
  // The one in Xcode itself often only looks for the real one, and xcrun can remember it by mistake.
  return path?.includes('/XcodeDefault.xctoolchain/') ? ((await find('--no-cache')) ?? path) : path;
}

/**
 * Stands in for xcrun, which can't find Metal when it's shut in. Metal also keeps built modules in a folder it shares
 * with everything else on the Mac, which stays shut, so it's told to use one in the copy.
 */
export function xcrunWith(metal: string): string {
  const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh
case "$1 $2" in
  '-sdk macosx' | '--sdk macosx' | '-sdk '*/MacOSX*.sdk | '--sdk '*/MacOSX*.sdk) skip=3 tool=$3 ;;
  *) skip=1 tool=$1 ;;
esac
case "$tool" in
  metal) shift $skip; exec ${quoted(metal)} -fmodules-cache-path="$TMPDIR/modules" "$@" ;;
  metallib) shift $skip; exec ${quoted(join(dirname(metal), 'metallib'))} "$@" ;;
esac
exec /usr/bin/xcrun "$@"
`;
}

/** Links are kept as links and never followed, and one that leads out of `within` stays behind. */
async function copyFolder(from: string, to: string, within: string, as: 'packages' | 'repository'): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o755 });
  const isTop = basename(from) === DOWNLOADED;
  const entries = (await readdir(from, { withFileTypes: true })).filter((entry) =>
    as === 'repository'
      ? !['FETCH_HEAD', 'config', 'hooks', 'logs'].includes(entry.name)
      : !MAY_BE_SECRET.test(entry.name) && !(SECRET_FILE.test(entry.name) && !entry.isDirectory()) && (!isTop || !entry.name.startsWith('.') || PACKAGES_WITH_DOT.has(entry.name)),
  );
  await Promise.all(
    entries.filter((entry) => !entry.isDirectory()).map(async (entry) => {
      const [at, there] = [join(from, entry.name), join(to, entry.name)];
      if (entry.isFile()) return copyOne(at, there);
      if (!entry.isSymbolicLink()) return;
      const target = resolve(from, await readlink(at));
      if (target.startsWith(within + sep)) await symlink(relative(from, target) || '.', there);
    }),
  );
  for (const entry of entries.filter((each) => each.isDirectory())) await copyFolder(join(from, entry.name), join(to, entry.name), within, as);
}

/** Shares the disk space where the disk can. A file that is gone by now was taken away meanwhile. */
async function copyOne(from: string, to: string): Promise<void> {
  await copyFile(from, to, constants.COPYFILE_FICLONE).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/** A folder that is really there, without a link anywhere on the way from `top`. */
function isOwnFolder(top: string, folder: string): boolean {
  const at = join(top, folder);
  return existsSync(at) && statSync(at).isDirectory() && realpathSync(at) === join(realpathSync(top), folder === '.' ? '' : folder);
}

/** Which file or folder this is, whatever it's called. Null when there is none. */
function markOf(path: string): string | null {
  try {
    const { dev, ino } = lstatSync(path);
    return `${dev} ${ino}`;
  } catch {
    return null;
  }
}

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

function foldersIn(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  } catch {
    return [];
  }
}

function filesIn(path: string): string[] {
  return existsSync(path) ? readdirSync(path) : [];
}

async function output(args: string[]): Promise<string> {
  const child = Bun.spawn(['git', ...args], { env: quietly(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, wrong, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(wrong.trim().split('\n')[0] || `git ${args[0]} failed`);
  return out;
}
