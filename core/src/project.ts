import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { partsOf, type Part } from './check.ts';
import type { System } from './computers.ts';
import { ask, AS_THEY_ARE, git, ignoredIn, keep, NOBODY, readEntry, run, treeOf, type Entry, type Options } from './git.ts';
import type { FolderRecord } from './record.ts';
import { beginReview, fetchBranch, goOnWith, HUB, propose, type Hub, type Proposal, type Review } from './review.ts';
import type { PastChange } from './step-files.ts';

/** A folder on this computer that workers may change, each in a copy of its own. */
export interface Project {
  name: string;
  path: string;
  /** For a folder that isn't a git repository: the history kept of it, outside it. */
  record?: FolderRecord;
}

/** How to point git at a project's own history. */
export const historyOf = ({ path, record }: Project): string[] => (record ? ['--git-dir', record.history] : ['-C', path]);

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
  /** Pictures, very large files and the like that were there before and that this changes or takes away. The diff can't show what became of them. */
  notText: string[];
}

/** How a copy stands, for the same project on another computer. */
export interface Pack {
  commit: string;
  /** What the other one lacks, in base64. Empty when it has it all. */
  bundle: string;
}

export type Merged = { went: 'in'; commit: string } | { went: 'moved' } | { went: 'blocked' | 'half'; why: string };

const MOST_FILE = 10_000_000;
const MOST_PACKED = 10_000_000;
/** The diff only names files this large, as it does with pictures. Attributes could have them shown whole, so they don't count. */
const SHOWN = ['-c', `core.bigFileThreshold=${MOST_FILE}`, '-c', 'core.attributesFile=/dev/null'];
const MOST_KNOWN = 1_000;
/** How many past changes are looked at. Older ones are about files as they no longer are. */
const MOST_PAST = 5_000;
const PACKED = 'refs/heads/paper-aero-now';
/** Beside the copy: which installed packages were put in it. They go when the folder is filled anew. */
export const PACKAGES = 'packages';
/** Beside the copy: what its folder is being filled with. When it's there and nobody is at it, that was cut off halfway. */
const FILLING = 'filling';
const GENERATED = new Set(['node_modules', '.build', 'dist', 'target']);
const RUNS_BY_ITSELF = /(^|\/)(\.github\/|\.gitlab-ci|\.husky\/|\.vscode\/|\.idea\/|\.envrc$|\.gitattributes$|\.gitmodules$|package\.json$|Makefile$|Dockerfile|build\.rs$|\.npmrc$|bunfig\.toml$|conftest\.py$|setup\.py$|[^/]+\.(xcodeproj|xcscheme)(\/|$))/i;

const IS_TEST = /(^|\/)(tests?|specs?|__tests__|e2e)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)test_[^/]+$|Tests?\.\w+$/;

/**
 * The history of one worker's copy. It's kept beside the worker's folder, never in it: git runs what a repository's own
 * settings tell it to, so git here never trusts anything a worker could have written.
 */
export class Copy {
  private filling: Promise<void> | null = null;

  constructor(
    private readonly project: Project,
    readonly history: string,
    readonly place: string,
    private readonly hub: Hub = HUB,
  ) {}

  /**
   * Makes the copy the first time: from the newest main branch when the work ends in a pull request, or else from the last
   * commit, or from how the folder is now when it isn't a repository. Files that were never committed, such as keys, don't come along.
   */
  async open(): Promise<void> {
    if (existsSync(join(this.history, 'ready'))) return this.mend();
    await startHistory(this.project, this.history);
    const start = await this.startReview();
    await this.startFrom(start ? await this.bring(start) : await this.head(), null);
    writeFileSync(join(this.history, 'ready'), '');
  }

  /** Beside the history, so that it's still known when the copy is cleared away and more is asked of the same work. */
  private get reviewAt(): string {
    return `${this.history}.review`;
  }

  /** The pull request this work is for. Null when it goes into the folder instead. */
  get review(): Review | null {
    return this.sending('review') as Review | null;
  }

  /** Why there can't be a pull request, where there would be one otherwise. */
  get noReview(): string | null {
    return this.sending('why') as string | null;
  }

  private sending(what: 'review' | 'why'): unknown {
    if (!existsSync(this.reviewAt)) return null;
    return (JSON.parse(readFileSync(this.reviewAt, 'utf8')) as Record<string, unknown>)[what] ?? null;
  }

  private send(said: { review?: Review; why?: string }): void {
    writeFileSync(this.reviewAt, JSON.stringify(said), { mode: 0o600 });
  }

  /** Decides once how this work ends, and gives the commit to start from. Null when it goes into the folder. */
  private async startReview(): Promise<string | null> {
    if (this.project.record) return null;
    const { path } = this.project;
    const before = this.review;
    const goesOn = before?.link ? await goOnWith(path, before, this.hub) : null;
    if (goesOn) return goesOn;
    const branch = `paper-aero/${basename(this.history).replace(/^\d+-/, '')}-${crypto.randomUUID().slice(0, 6)}`;
    const begun = await beginReview(path, remoteOf(path), branch, this.hub);
    if (begun === null || typeof begun === 'string') {
      this.send(begun ? { why: begun } : {});
      return null;
    }
    this.send({ review: begun.review });
    return begun.start;
  }

  /** Whether what they build on changed in a way that this work can't be merged with. More work on an open pull request starts from what is in it. */
  private async clashes(review: Review, commit: string, base: string): Promise<boolean> {
    const now = await this.head();
    if (now === base || now === commit) return false;
    if (review.link) return true;
    return (await this.mergedWith(now, commit)).clashes.length > 0;
  }

  /** Opens a pull request with exactly the commit that was made for it, or adds it to the one that is open. */
  async propose(proposal: Proposal & Pick<Offer, 'base'>): Promise<{ went: 'moved' } | { went: 'in'; review: Review; isNew: boolean }> {
    const review = this.review!;
    if (await this.clashes(review, proposal.commit, proposal.base)) return { went: 'moved' };
    await this.bringOffer();
    const sent = { ...review, ...(await propose(this.project.path, review, proposal, this.hub)) };
    this.send({ review: sent });
    return { went: 'in', review: sent, isNew: !review.link };
  }

  private bringOffer(): Promise<string> {
    return this.theirs(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', this.history, 'refs/heads/paper-aero-offer']);
  }

  /** In the project itself, without anything that is set to run by itself. */
  private theirs(args: string[]): Promise<string> {
    return git(['-C', this.project.path, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { own: true });
  }

  /** What the worker changed, as one commit, or null when it changed nothing. */
  async offer(title: string, message: string): Promise<Offer | null> {
    const base = await this.base();
    const { tree, left } = await this.tree(base);
    if (tree === (await this.git(['rev-parse', `${base}^{tree}`]))) return null;
    const who = await this.who();
    const commit = await this.git(['commit-tree', tree, '-p', base, '-m', title, '-m', message], { env: who });
    await this.git(['update-ref', 'refs/heads/paper-aero-offer', commit]);
    const changed = await this.changedIn(commit);
    const env = { GIT_ATTR_SOURCE: await this.git(['hash-object', '-t', 'tree', '--stdin'], { input: new Uint8Array() }) };
    return {
      commit,
      base,
      branch: await this.branch(),
      files: changed.length,
      diff: await this.git([...SHOWN, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '--patch', base, commit], { env }),
      runs: changed.filter((path) => RUNS_BY_ITSELF.test(path)),
      left,
      tests: (await this.git(['diff', '--name-only', '--no-renames', '--diff-filter=MD', '-z', base, commit])).split('\0').filter((path) => IS_TEST.test(path)),
      notText: (await this.git([...SHOWN, 'diff', '--numstat', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=MD', '-z', base, commit], { env })).split('\0').filter((line) => line.startsWith('-\t-\t')).map((line) => line.slice(4)),
    };
  }

  /** A file as it was before the worker began, or as it is in `commit`. Null when it isn't there. */
  async fileIn(path: string, commit?: string): Promise<string | null> {
    return this.git(['show', `${commit ?? (await this.base())}:${path}`]).catch(() => null);
  }

  /** All its files, as they were before the worker began, or as they are in `commit`. */
  async paths(commit?: string): Promise<string[]> {
    return pathsAt(['--git-dir', this.history], commit ?? (await this.base()));
  }

  /** The files that `commit` has differently. */
  async changedIn(commit: string): Promise<string[]> {
    return (await this.git(['diff', '--name-only', '--no-renames', '-z', await this.base(), commit])).split('\0').filter(Boolean);
  }

  /** The changes that led to where the worker began, the newest first. A folder that isn't in git has none that say something. */
  async past(): Promise<PastChange[]> {
    if (this.project.record) return [];
    const said = await this.git(['-c', 'core.quotePath=false', 'log', '--no-merges', '--no-renames', '--name-only', `--max-count=${MOST_PAST}`, '--format=%x02%s', await this.base()]);
    return said.split('\u0002').slice(1).map((each) => {
      const [title, ...paths] = each.split('\n');
      return { title: title!, paths: paths.filter(Boolean) };
    });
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
    if (this.project.record) return this.project.record.putIn(this.history, commit, base);
    const now = await this.head();
    const isIn = () => this.theirs(['merge-base', '--is-ancestor', commit, 'HEAD']).then(() => true, () => false);
    if (await isIn()) return { went: 'in', commit };
    if (now !== base || (await this.branch()) !== branch) return { went: 'moved' };
    await this.bringOffer();
    try {
      await this.theirs(['merge', '--quiet', '--ff-only', '--no-edit', commit]);
    } catch (error) {
      // A git that was started just before a restart may still be finishing the same thing.
      await Bun.sleep(500);
      if (await isIn()) return { went: 'in', commit };
      return { went: 'blocked', why: error instanceof Error ? error.message : 'Git refused.' };
    }
    return { went: 'in', commit };
  }

  /** All of it as it is now, for a computer that has the commits in `known`. Null when it has none that this project has. */
  async pack(known: string[], most = MOST_PACKED): Promise<Pack | null> {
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
    if (bytes.length > most) throw new Error('What changed is over 10 MB, too much to send to another computer.');
    return { commit, bundle: bytes.toString('base64') };
  }

  /** Brings the copy up to date with the project. The files that both changed differently hold both versions. */
  async catchUp(): Promise<string[]> {
    const base = await this.base();
    const { tree } = await this.tree(base);
    const mine = await this.git(['commit-tree', tree, '-p', base, '-m', 'As it was'], { env: NOBODY });
    const next = await this.head();
    const { tree: merged, clashes } = await this.mergedWith(next, mine);
    await this.startFrom(next, merged);
    return clashes;
  }

  /** Both together, and the files that they changed differently. */
  private async mergedWith(theirs: string, mine: string): Promise<{ tree: string; clashes: string[] }> {
    const { out, err } = await run(['--git-dir', this.history, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', theirs, mine], { okay: [0, 1] });
    const [tree, ...clashes] = out.split('\0').filter(Boolean);
    // Git says 1 for a clash, and also for a commit it hasn't got.
    if (!tree) throw new Error(err.trim() || 'Git couldn’t put the two together.');
    return { tree, clashes: [...new Set(clashes)] };
  }

  /** Fills the folder from a commit, or from a tree that is on its way to one. Nothing goes before it's sure that what comes is there. */
  private async startFrom(base: string, tree: string | null): Promise<void> {
    const env = { GIT_INDEX_FILE: join(this.history, 'fill') };
    await this.git(['read-tree', tree ?? base], { env });
    writeFileSync(join(this.history, FILLING), JSON.stringify({ base, tree }));
    this.filling = this.fill(base, env).finally(() => (this.filling = null));
    await this.filling;
  }

  private async fill(base: string, env: { GIT_INDEX_FILE: string }): Promise<void> {
    for (const name of readdirSync(this.place)) if (name !== '.tmp') rmSync(join(this.place, name), { recursive: true, force: true });
    rmSync(join(this.history, PACKAGES), { force: true });
    await this.git(['--work-tree', this.place, 'checkout-index', '--all', '--force', '--quiet'], { env });
    await this.git(['update-ref', 'refs/paper-aero/base', base]);
    rmSync(env.GIT_INDEX_FILE, { force: true });
    rmSync(join(this.history, FILLING), { force: true });
  }

  /** Finishes filling the folder when that was cut off, so that files which aren't back yet are never taken for deleted ones. */
  private async mend(): Promise<void> {
    if (this.filling) return this.filling;
    const at = join(this.history, FILLING);
    if (!existsSync(at)) return;
    const { base, tree } = JSON.parse(readFileSync(at, 'utf8')) as { base: string; tree: string | null };
    await this.startFrom(base, tree);
  }

  private async tree(base: string): Promise<{ tree: string; left: string[] }> {
    const before = (await this.git(['ls-tree', '-r', '-z', base])).split('\0').filter(Boolean).map(readEntry);
    const known = new Set(before.map(({ path }) => path));
    const { files, left, unread } = walk(this.place, known);
    const ignored = await ignoredIn(this.history, this.place, files.filter((path) => !known.has(path)));
    const kept = files.filter((path) => !ignored.has(path)).map((path) => ({ path, at: join(this.place, path), about: lstatSync(join(this.place, path)) }));
    const links = await Promise.all(
      kept.filter(({ about }) => about.isSymbolicLink()).map(async ({ path, at }) => ({ mode: '120000', sha: await this.git(['hash-object', '-w', '--stdin'], { input: Buffer.from(readlinkSync(at)) }), path })),
    );
    const plain = kept.filter(({ about }) => about.isFile());
    const shas = await keep(this.history, plain.map(({ at }) => at));
    const entries = [
      // What the walk didn't read isn't gone: it stays as it was.
      ...before.filter(({ mode, path }) => mode === '160000' || unread.some((each) => path === each || path.startsWith(`${each}/`))),
      ...links,
      ...plain.map(({ path, about }, i): Entry => ({ mode: about.mode & 0o111 ? '100755' : '100644', sha: shas[i]!, path })),
    ];
    return { tree: await treeOf(this.history, entries), left };
  }

  /** The commit the copy was made from. */
  async base(): Promise<string> {
    await this.mend();
    return this.git(['rev-parse', 'refs/paper-aero/base']);
  }

  /** The newest of what this work builds on. */
  private async head(): Promise<string> {
    return this.bring(await this.newest());
  }

  /** Makes sure a commit of the project is in the history too. A project without all of its own history shares nothing by itself. */
  private async bring(commit: string): Promise<string> {
    const isHere = await this.git(['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false);
    if (!isHere) await this.git(['-c', 'protocol.version=2', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--update-shallow', this.project.record?.history ?? this.project.path, commit]);
    return commit;
  }

  private async newest(): Promise<string> {
    const { review } = this;
    if (review) return fetchBranch(this.project.path, review.link ? review.branch : review.main);
    if (this.project.record) return this.project.record.now();
    return git(['-C', this.project.path, 'rev-parse', '--verify', 'HEAD^{commit}']);
  }

  /** Empty where there is none to speak of. */
  private async branch(): Promise<string> {
    if (this.review) return this.review.branch;
    if (this.project.record) return '';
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
    await this.git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--update-shallow', this.project.record?.history ?? this.project.path, '+HEAD:refs/heads/theirs']);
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

const pathsAt = async (history: string[], commit: string): Promise<string[]> => (await git([...history, 'ls-tree', '--full-tree', '-r', '-z', '--name-only', commit])).split('\0').filter(Boolean);

/** How a project checks itself, as a worker that starts now would find it. */
export async function partsNow(project: Project, system: System): Promise<Part[]> {
  const history = historyOf(project);
  const commit = await (project.record?.now() ?? git([...history, 'rev-parse', '--verify', 'HEAD^{commit}']));
  return partsOf((file) => git([...history, 'show', `${commit}:${file}`]).catch(() => null), await pathsAt(history, commit), system);
}

/** A history beside the project's own, that reads the project's objects and never writes there. */
async function startHistory(project: Project, history: string): Promise<void> {
  rmSync(history, { recursive: true, force: true });
  mkdirSync(dirname(history), { recursive: true, mode: 0o700 });
  await git(['clone', '--quiet', '--bare', '--shared', '--no-tags', project.record?.history ?? project.path, history]);
  mkdirSync(join(history, 'info'), { recursive: true });
  writeFileSync(join(history, 'info/attributes'), AS_THEY_ARE);
}

/** Null when the folder isn't the top of a git repository with something in it. */
export function projectAt(folder: string): Project | null {
  if (!existsSync(folder)) return null;
  const path = realpathSync(folder);
  return topOf(path) === path ? { name: basename(path), path } : null;
}

/** The top of the git repository that a folder is in, when something was ever committed to it. */
export function topOf(folder: string): string | null {
  const top = ask('-C', folder, 'rev-parse', '--show-toplevel');
  return top && ask('-C', folder, 'rev-parse', '--verify', 'HEAD') ? realpathSync(top) : null;
}

/** Where a project is shared, without a sign-in someone may have put in the address. Null when it's nowhere, or only on this computer. */
export function remoteOf(path: string): string | null {
  const address = ask('-C', path, 'config', '--get', 'remote.origin.url') ?? '';
  const [, host, rest] = /^(?:\w+:\/\/(?:[^@/]*@)?|[^@/:]+@)([^/:]+)(?::\d+(?=\/))?[/:](.+)$/.exec(address) ?? [];
  return host && rest ? `${host.toLowerCase()}/${rest.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')}` : null;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Everything in the folder that could go in, and what never may, with why it stays behind. `unread` is where it didn't look. */
function walk(place: string, known: Set<string>): { files: string[]; left: string[]; unread: string[] } {
  const files: string[] = [];
  const left: string[] = [];
  const unread = ['.tmp'];
  const leave = (path: string, why: string, shown = path) => {
    left.push(`${shown}: ${why}`);
    unread.push(path);
  };
  const hasKnown = (folder: string) => [...known].some((path) => path.startsWith(`${folder}/`));
  const look = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const at = join(folder, entry.name);
      const path = relative(place, at).split(sep).join('/');
      if (path === '.tmp') continue;
      if (/[\n\r]/.test(entry.name)) leave(path, 'a line break in its name', JSON.stringify(path));
      else if (/^\.git$/i.test(entry.name)) leave(path, "a repository's own settings can run commands");
      else if (entry.isDirectory()) {
        if (!GENERATED.has(entry.name) || hasKnown(path)) look(at);
      } else if (entry.isSymbolicLink()) {
        const to = resolve(dirname(at), readlinkSync(at));
        if (to === place || to.startsWith(place + sep)) files.push(path);
        else if (known.has(path)) files.push(path);
        else leave(path, 'a link that leads out of the project');
      } else if (!entry.isFile()) leave(path, 'not a file');
      else if (lstatSync(at).size > MOST_FILE && !known.has(path)) leave(path, 'over 10 MB');
      else files.push(path);
    }
  };
  look(place);
  return { files, left, unread };
}
