import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

/** A git repository on this computer that workers may change, each in a copy of its own. */
export interface Project {
  name: string;
  path: string;
}

export interface Offer {
  /** Exactly what would go in. The yes is for this commit and no other. */
  commit: string;
  base: string;
  branch: string;
  files: number;
  diff: string;
  /** Files that run by themselves once they're in, outside the walls the worker had. */
  runs: string[];
  left: string[];
  /** Tests that were there before and that this changes or takes away. */
  tests: string[];
  /** Pictures and the like that were there before and that this changes or takes away. The diff can't show what became of them. */
  notText: string[];
}

/** How a copy stands, for the same project on another computer. */
export interface Pack {
  commit: string;
  /** What the other one lacks, in base64. Empty when it has it all. */
  bundle: string;
}

export type Merged = { went: 'in'; commit: string } | { went: 'moved' } | { went: 'blocked'; why: string };

const MOST_FILE = 10_000_000;
const MOST_PACKED = 10_000_000;
const MOST_KNOWN = 1_000;
const PACKED = 'refs/heads/paper-aero-now';
/** Beside the copy: which installed packages were put in it. They go when the folder is filled anew. */
export const PACKAGES = 'packages';
const GENERATED = new Set(['node_modules', '.build', 'dist', 'target']);
const RUNS_BY_ITSELF = /(^|\/)(\.github\/|\.gitlab-ci|\.husky\/|\.vscode\/|\.idea\/|\.envrc$|\.gitattributes$|\.gitmodules$|package\.json$|Makefile$|Dockerfile|build\.rs$|\.npmrc$|bunfig\.toml$|conftest\.py$|setup\.py$|[^/]+\.(xcodeproj|xcscheme)(\/|$))/i;

const IS_TEST = /(^|\/)(tests?|specs?|__tests__|e2e)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)test_[^/]+$|Tests?\.\w+$/;

interface Entry {
  mode: string;
  sha: string;
  path: string;
}

/**
 * The history of one worker's copy. It's kept beside the worker's folder, never in it: git runs what a repository's own
 * settings tell it to, so git here never trusts anything a worker could have written.
 */
export class Copy {
  constructor(
    private readonly project: Project,
    readonly history: string,
    readonly place: string,
  ) {}

  /** Makes the copy the first time, from the last commit. Files that were never committed, such as keys, don't come along. */
  async open(): Promise<void> {
    if (existsSync(join(this.history, 'ready'))) return;
    await startHistory(this.project, this.history);
    await this.startFrom(await this.head(), null);
    writeFileSync(join(this.history, 'ready'), '');
  }

  /** What the worker changed, as one commit, or null when it changed nothing. */
  async offer(title: string, message: string): Promise<Offer | null> {
    const base = await this.base();
    const { tree, left } = await this.tree(base);
    if (tree === (await this.git(['rev-parse', `${base}^{tree}`]))) return null;
    const who = await this.who();
    const commit = await this.git(['commit-tree', tree, '-p', base, '-m', title, '-m', message], { env: who });
    await this.git(['update-ref', 'refs/heads/paper-aero-offer', commit]);
    const changed = (await this.git(['diff', '--name-only', '--no-renames', '-z', base, commit])).split('\0').filter(Boolean);
    return {
      commit,
      base,
      branch: await this.branch(),
      files: changed.length,
      diff: await this.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '--patch', base, commit]),
      runs: changed.filter((path) => RUNS_BY_ITSELF.test(path)),
      left,
      tests: (await this.git(['diff', '--name-only', '--no-renames', '--diff-filter=MD', '-z', base, commit])).split('\0').filter((path) => IS_TEST.test(path)),
      notText: (await this.git(['diff', '--numstat', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=MD', '-z', base, commit])).split('\0').filter((line) => line.startsWith('-\t-\t')).map((line) => line.slice(4)),
    };
  }

  /** A file as it was before the worker began, or as it is in `commit`. Null when it isn't there. */
  async fileIn(path: string, commit?: string): Promise<string | null> {
    return this.git(['show', `${commit ?? (await this.base())}:${path}`]).catch(() => null);
  }

  /**
   * Clears the copy away when it holds nothing beyond `commit`, or beyond what it was made from. Whatever else is in
   * there keeps it, except what git ignores and what a build makes. The next `open` makes a new one.
   */
  async clear(commit?: string): Promise<boolean> {
    const base = await this.base();
    const { tree, left } = await this.tree(base);
    if (left.length || tree !== (await this.git(['rev-parse', `${commit ?? base}^{tree}`]))) return false;
    // The history goes first, so that a copy cut off halfway is made again and never taken for changes.
    rmSync(this.history, { recursive: true, force: true });
    rmSync(this.place, { recursive: true, force: true });
    return true;
  }

  /** Puts in exactly the commit that was shown, only on top of what it was made from. */
  async merge({ commit, base, branch }: Pick<Offer, 'commit' | 'base' | 'branch'>): Promise<Merged> {
    const theirs = (args: string[]) => git(['-C', this.project.path, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { own: true });
    const now = await this.head();
    const isIn = () => theirs(['merge-base', '--is-ancestor', commit, 'HEAD']).then(() => true, () => false);
    if (await isIn()) return { went: 'in', commit };
    if (now !== base || (await this.branch()) !== branch) return { went: 'moved' };
    await theirs(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', this.history, 'refs/heads/paper-aero-offer']);
    try {
      await theirs(['merge', '--quiet', '--ff-only', '--no-edit', commit]);
    } catch (error) {
      // A git that was started just before a restart may still be finishing the same thing.
      await Bun.sleep(500);
      if (await isIn()) return { went: 'in', commit };
      return { went: 'blocked', why: error instanceof Error ? error.message : 'Git refused.' };
    }
    return { went: 'in', commit };
  }

  /** All of it as it is now, for a computer that has the commits in `known`. Null when it has none that this project has. */
  async pack(known: string[]): Promise<Pack | null> {
    const base = await this.base();
    const { tree } = await this.tree(base);
    // The same files make the same commit, so nothing is sent twice.
    const commit = await this.git(['commit-tree', tree, '-p', base, '-m', 'As it is now'], { env: { ...NOBODY, GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000' } });
    if (known.includes(commit)) return { commit, bundle: '' };
    const shas = known.filter((each) => SHA.test(each)).slice(0, MOST_KNOWN + 1);
    const shared = shas.length ? (await this.git(['rev-list', '--ignore-missing', '--no-walk', ...shas])).split('\n').filter(Boolean) : [];
    if (!shared.length) return null;
    await this.git(['update-ref', PACKED, commit]);
    const file = join(this.history, 'pack');
    await this.git(['bundle', 'create', '--quiet', file, PACKED, ...shared.map((each) => `^${each}`)]);
    const bytes = readFileSync(file);
    rmSync(file, { force: true });
    if (bytes.length > MOST_PACKED) throw new Error('What changed is over 10 MB, too much to send to another computer.');
    return { commit, bundle: bytes.toString('base64') };
  }

  /** Brings the copy up to date with the project. The files that both changed differently hold both versions. */
  async catchUp(): Promise<string[]> {
    const base = await this.base();
    const { tree } = await this.tree(base);
    const mine = await this.git(['commit-tree', tree, '-p', base, '-m', 'As it was'], { env: NOBODY });
    const next = await this.head();
    const { out } = await run(['--git-dir', this.history, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', next, mine], { okay: [0, 1] });
    const [merged, ...clashes] = out.split('\0').filter(Boolean);
    await this.startFrom(next, merged!);
    return [...new Set(clashes)];
  }

  /** Fills the folder from a commit, or from a tree that is on its way to one. */
  private async startFrom(base: string, tree: string | null): Promise<void> {
    for (const name of readdirSync(this.place)) if (name !== '.tmp') rmSync(join(this.place, name), { recursive: true, force: true });
    rmSync(join(this.history, PACKAGES), { force: true });
    const index = join(this.history, 'fill');
    const env = { GIT_INDEX_FILE: index };
    await this.git(['read-tree', tree ?? base], { env });
    await this.git(['--work-tree', this.place, 'checkout-index', '--all', '--force', '--quiet'], { env });
    rmSync(index, { force: true });
    await this.git(['update-ref', 'refs/paper-aero/base', base]);
  }

  private async tree(base: string): Promise<{ tree: string; left: string[] }> {
    const before = (await this.git(['ls-tree', '-r', '-z', base])).split('\0').filter(Boolean).map(readEntry);
    const known = new Set(before.map(({ path }) => path));
    const { files, left } = walk(this.place, known);
    const ignored = await this.ignored(files.filter((path) => !known.has(path)));
    const index = join(this.history, 'snapshot');
    const env = { GIT_INDEX_FILE: index };
    rmSync(index, { force: true });
    const entries = before.filter(({ mode }) => mode === '160000').map(({ mode, sha, path }) => `${mode} ${sha}\t${path}`);
    const kept = files.filter((path) => !ignored.has(path)).map((path) => ({ path, at: join(this.place, path), about: lstatSync(join(this.place, path)) }));
    for (const { path, at } of kept.filter(({ about }) => about.isSymbolicLink())) {
      entries.push(`120000 ${await this.git(['hash-object', '-w', '--stdin'], { input: Buffer.from(readlinkSync(at)) })}\t${path}`);
    }
    const plain = kept.filter(({ about }) => about.isFile());
    if (plain.length) {
      const shas = (await this.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: Buffer.from(plain.map(({ at }) => `${at}\n`).join('')) })).split('\n');
      plain.forEach(({ path, about }, i) => entries.push(`${about.mode & 0o111 ? '100755' : '100644'} ${shas[i]}\t${path}`));
    }
    await this.git(['update-index', '-z', '--add', '--index-info'], { env, input: Buffer.from(entries.map((entry) => `${entry}\0`).join('')) });
    const tree = await this.git(['write-tree'], { env });
    rmSync(index, { force: true });
    return { tree, left };
  }

  private async ignored(paths: string[]): Promise<Set<string>> {
    if (!paths.length) return new Set();
    const input = Buffer.from(paths.map((path) => `${path}\0`).join(''));
    const { out } = await run(['--git-dir', this.history, '--work-tree', this.place, 'check-ignore', '--no-index', '-z', '--stdin'], { input, okay: [0, 1], cwd: this.place });
    return new Set(out.split('\0').filter(Boolean));
  }

  /** The commit the copy was made from. */
  base(): Promise<string> {
    return this.git(['rev-parse', 'refs/paper-aero/base']);
  }

  private head(): Promise<string> {
    return git(['-C', this.project.path, 'rev-parse', '--verify', 'HEAD^{commit}']);
  }

  private branch(): Promise<string> {
    return git(['-C', this.project.path, 'symbolic-ref', '--short', 'HEAD']).catch(() => '');
  }

  /** The person says yes to it, so it carries the name their own commits do. */
  private async who(): Promise<Record<string, string>> {
    const theirs = (what: string, otherwise: string) => run(['-C', this.project.path, 'config', what], { okay: [0, 1], own: true }).then(({ out }) => out.trim() || otherwise);
    const [name, email] = [await theirs('user.name', NOBODY.GIT_AUTHOR_NAME), await theirs('user.email', NOBODY.GIT_AUTHOR_EMAIL)];
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  }

  private git(args: string[], options: Options = {}): Promise<string> {
    return git(['--git-dir', this.history, ...args], options);
  }
}

/** A folder that is made the same as a worker's copy on another computer, to run things in. Nothing ever goes from here into the project. */
export class Mirror {
  constructor(
    private readonly project: Project,
    readonly history: string,
    readonly place: string,
  ) {}

  /** The commits there are here, so only the rest has to be sent. */
  async known(): Promise<string[]> {
    if (!existsSync(join(this.history, 'ready'))) {
      await startHistory(this.project, this.history);
      writeFileSync(join(this.history, 'ready'), '');
    }
    await this.git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', this.project.path, '+HEAD:refs/heads/theirs']);
    const last = await this.git(['rev-parse', '--verify', '--quiet', PACKED]).catch(() => '');
    const theirs = await this.git(['rev-list', `--max-count=${MOST_KNOWN}`, 'refs/heads/theirs']);
    return [last, ...theirs.split('\n')].filter(Boolean);
  }

  /** Changes only the files that differ, and leaves what a build made, so the next build is a short one. */
  async become({ commit, bundle }: Pack): Promise<void> {
    if (bundle) {
      const file = join(this.history, 'pack');
      writeFileSync(file, Buffer.from(bundle, 'base64'));
      await this.git(['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', file, `+${PACKED}:${PACKED}`]);
      rmSync(file, { force: true });
    }
    if ((await this.git(['rev-parse', '--verify', PACKED])) !== commit) throw new Error('What came isn’t what was sent.');
    await this.show(commit);
  }

  /** Makes the folder the same as a commit there is here. */
  async show(commit: string): Promise<void> {
    await this.git(['--work-tree', this.place, 'read-tree', '--reset', '-u', commit], { env: { GIT_INDEX_FILE: join(this.history, 'mirrored') } });
  }

  private git(args: string[], options: Options = {}): Promise<string> {
    return git(['--git-dir', this.history, ...args], options);
  }
}

/** A history beside the project's own, that reads the project's objects and never writes there. */
async function startHistory(project: Project, history: string): Promise<void> {
  rmSync(history, { recursive: true, force: true });
  mkdirSync(dirname(history), { recursive: true, mode: 0o700 });
  await git(['clone', '--quiet', '--bare', '--shared', '--no-tags', project.path, history]);
  // Files are kept byte for byte, whatever the project says about line endings and filters.
  mkdirSync(join(history, 'info'), { recursive: true });
  writeFileSync(join(history, 'info/attributes'), '* -text -eol -ident -filter -working-tree-encoding\n');
}

/** Null when the folder isn't the top of a git repository with something in it. */
export function projectAt(folder: string): Project | null {
  if (!existsSync(folder)) return null;
  const path = realpathSync(folder);
  const top = Bun.spawnSync(['git', '-C', path, 'rev-parse', '--show-toplevel'], { env: quietly(), stderr: 'ignore' });
  const head = Bun.spawnSync(['git', '-C', path, 'rev-parse', '--verify', 'HEAD'], { env: quietly(), stdout: 'ignore', stderr: 'ignore' });
  return top.success && head.success && realpathSync(top.stdout.toString().trim()) === path ? { name: basename(path), path } : null;
}

/** Where a project is shared, without a sign-in someone may have put in the address. Null when it's nowhere, or only on this computer. */
export function remoteOf(path: string): string | null {
  const { stdout } = Bun.spawnSync(['git', '-C', path, 'config', '--get', 'remote.origin.url'], { env: quietly(), stderr: 'ignore' });
  const address = stdout.toString().trim();
  const [, host, rest] = /^(?:\w+:\/\/(?:[^@/]*@)?|[^@/:]+@)([^/:]+)(?::\d+(?=\/))?[/:](.+)$/.exec(address) ?? [];
  return host && rest ? `${host.toLowerCase()}/${rest.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')}` : null;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NOBODY = { GIT_AUTHOR_NAME: 'Paper Aero', GIT_AUTHOR_EMAIL: 'paper-aero@localhost', GIT_COMMITTER_NAME: 'Paper Aero', GIT_COMMITTER_EMAIL: 'paper-aero@localhost' };

function readEntry(line: string): Entry {
  const [about, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
  const [mode, , sha] = about.split(' ');
  return { mode: mode!, sha: sha!, path };
}

/** Everything in the folder that could go in, and what never may, with why it stays behind. */
function walk(place: string, known: Set<string>): { files: string[]; left: string[] } {
  const files: string[] = [];
  const left: string[] = [];
  const hasKnown = (folder: string) => [...known].some((path) => path.startsWith(`${folder}/`));
  const look = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const at = join(folder, entry.name);
      const path = relative(place, at).split(sep).join('/');
      if (path === '.tmp') continue;
      if (/[\n\r]/.test(entry.name)) left.push(`${JSON.stringify(path)}: a line break in its name`);
      else if (/^\.git$/i.test(entry.name)) left.push(`${path}: a repository's own settings can run commands`);
      else if (entry.isDirectory()) {
        if (!GENERATED.has(entry.name) || hasKnown(path)) look(at);
      } else if (entry.isSymbolicLink()) {
        const to = resolve(dirname(at), readlinkSync(at));
        if (to === place || to.startsWith(place + sep)) files.push(path);
        else if (known.has(path)) files.push(path);
        else left.push(`${path}: a link that leads out of the project`);
      } else if (!entry.isFile()) left.push(`${path}: not a file`);
      else if (lstatSync(at).size > MOST_FILE) left.push(`${path}: over 10 MB`);
      else files.push(path);
    }
  };
  look(place);
  return { files, left };
}

interface Options {
  env?: Record<string, string>;
  input?: Uint8Array;
  cwd?: string;
  /** Exit codes that aren't failures. */
  okay?: number[];
  /** With the person's own settings: for their name, and for changing their own files the way they set git up to. */
  own?: boolean;
}

export function quietly(): Record<string, string> {
  return { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
}

async function git(args: string[], options: Options = {}): Promise<string> {
  const { out } = await run(args, options);
  return out.replace(/\n$/, '');
}

async function run(args: string[], { env = {}, input, cwd, okay = [0], own }: Options = {}): Promise<{ out: string }> {
  const { GIT_CONFIG_GLOBAL: _, GIT_CONFIG_NOSYSTEM: __, ...theirs } = quietly();
  const child = Bun.spawn(['git', '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true', ...args], { env: { ...(own ? theirs : quietly()), ...env }, ...(cwd ? { cwd } : {}), stdin: input ?? 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, wrong, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (!okay.includes(code)) throw new Error(wrong.trim().split('\n').slice(0, 6).join(' ') || `git ${args[0]} failed`);
  return { out };
}
