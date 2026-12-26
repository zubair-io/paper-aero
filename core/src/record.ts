import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ask, AS_THEY_ARE, git, ignoredIn, keep, NOBODY, readEntry, treeOf, type Entry } from './git.ts';
import type { Merged } from './project.ts';

/** Something in a folder that workers don't get. */
export interface LeftOut {
  /** Where it is in the folder. A folder ends with a slash, and all of it is left out. */
  path: string;
  why: string;
  /** Whether the person may bring it along anyway. */
  may: boolean;
}

export interface Contents {
  files: number;
  bytes: number;
  leftOut: LeftOut[];
}

interface Known {
  sha: string;
  /** Changes with the file. */
  stamp: string;
  /** What in it looks like a key. */
  holds: string | null;
}

interface Found {
  path: string;
  at: string;
  about: Stats;
}

const MOST_FILE = 10_000_000;
export const MOST_FILES = 20_000;
const MOST_BYTES = 1_000_000_000;
const MOST_SEEN = 200_000;
/** A file that changed this shortly ago can change again without its times showing it. */
const SETTLED_MS = 2_000;

const PARTIAL = '.paper-aero-';
const NOT_THEIRS = /^(\.DS_Store|\.Trashes|\.Spotlight-V100|\.fseventsd|Thumbs\.db|desktop\.ini|Icon\r|~\$.*)$/i;
const MADE_AGAIN = new Set(['node_modules', '.build', 'dist', 'target', '.venv', 'venv', '__pycache__', '.terraform', '.next', '.gradle', 'DerivedData']);

const KEY_FOLDER = /^(\.(ssh|gnupg|aws|kube|docker|azure|password-store)|[._]?((.+[._\s-])?(secrets?|credentials?)|passwords?|((private|ssh|api)[._\s-]?)?keys?|vault))$/i;
const KEY_FILE = /^(\.env(\.(?!example$|sample$|template$).+)?|.+\.env|\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|\.vault[-_]?pass.*|id_(rsa|dsa|ecdsa|ed25519)(_sk)?|(.*[._-])?(credentials?|secrets?|passwords?|passwd|shadow|private[_-]?key)(\.(json|ya?ml|toml|ini|txt|md|conf|cfg|env|csv|xml|plist|properties))?|.+\.(pem|key|p12|pfx|p8|jks|keystore|kdbx?|agekey|ovpn|keytab|tfstate|tfvars|gpg|asc|ppk|1pux|mobileprovision))$/i;
const BACKUP_FOLDER = /(^|[._\s-])(backups?|bak|dumps?|snapshots?|restic|borg)([._\s-]|$)/i;
const BACKUP_FILE = /(^|[._\s-])backup([._\s-]|$)|\.(bak([._-].*)?|old|orig|dump|sql|sqlite3?(-wal|-shm)?|db(-wal|-shm)?|mdb|rdb|tar(\..+)?|tgz|tbz2?|txz|zip|7z|rar|gz|bz2|xz|zst|dmg|iso|img|qcow2|vmdk|vhdx?|vma(\..+)?)$/i;

const KEY_INSIDE = /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----|\bAGE-SECRET-KEY-1[A-Z0-9]{20,}|\b(AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[oprsu]_\w{30,}|\bgithub_pat_\w{30,}|\bglpat-[\w-]{18,}|\bsk-[\w-]{20,}|\bxox[abeoprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\beyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{15,}|:\/\/[^\s/:@]+:[^\s/@$<{*]{6,}@/;
/** A name for a secret with something behind it. Whether that's a secret too is for `isSecret`. */
const NAMED = /(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|encryption[_-]?key|preshared[_-]?key|psk)["'`*]*\s*(?:[:=]|=>|\|)\s*["'`*]*([^\s"'`,;|]{6,})/gi;

/** Not a placeholder, a name of something in code, or a word. */
const isSecret = (value: string): boolean => !/^([$<{(!%*[#]|--|x{4,}|\.{3})/i.test(value) && !/[()<>{}]/.test(value) && !/^https?:/i.test(value) && /\d/.test(value) && /[a-z]/i.test(value) && !/^[a-z_]+(\.[a-z_]\w*)+$/i.test(value);

/** What in a text looks like a key, or null. */
export function keyIn(text: string): string | null {
  if (KEY_INSIDE.test(text)) return 'has what looks like a key in it';
  for (const [, value] of text.matchAll(NAMED)) if (isSecret(value!)) return 'has what looks like a password in it';
  return null;
}

const stampOf = ({ ino, size, mode, mtimeMs, ctimeMs }: Stats): string => [ino, size, mode, mtimeMs, ctimeMs].join(' ');

/** The names that lead to it, longest last: `a/`, `a/b/`, `a/b/c.txt`. */
const upTo = (path: string): string[] => path.split('/').map((_, i, names) => names.slice(0, i + 1).join('/') + (i + 1 < names.length ? '/' : ''));

/**
 * The history of a folder that has none of its own. It's kept outside the folder, and nothing is added to the folder.
 * What looks like a key or a backup isn't in it, unless the person said that it may be.
 */
export class FolderRecord {
  private doing: Promise<unknown> = Promise.resolve();
  private known = new Map<string, Known>();
  /** How each file was when the folder was last looked at. */
  private seen = new Map<string, string>();
  private left: LeftOut[] | null = null;

  constructor(
    readonly folder: string,
    readonly history: string,
  ) {}

  /** Whether someone picked this folder. */
  get isOn(): boolean {
    return existsSync(this.brought);
  }

  /** What the person said workers may have after all. */
  get bring(): string[] {
    return JSON.parse(readFileSync(this.brought, 'utf8')) as string[];
  }

  start(bring: string[]): void {
    this.make();
    const partial = `${this.brought}.part`;
    writeFileSync(partial, JSON.stringify(bring), { mode: 0o600 });
    renameSync(partial, this.brought);
  }

  /** What was kept stays, because copies that workers made are built on it. */
  end(): void {
    rmSync(this.brought, { force: true });
  }

  /** What workers would get, and what they wouldn't. */
  async look(bring: string[]): Promise<Contents> {
    this.make();
    const { files, leftOut } = await this.alone(() => this.contents(new Set(bring)));
    return { files: files.length, bytes: files.reduce((sum, { about }) => sum + about.size, 0), leftOut };
  }

  /** Keeps how the folder is at this moment, and gives the commit that says so. */
  now(): Promise<string> {
    return this.alone(() => this.keepNow());
  }

  /** What wasn't in it the last time it was kept. */
  leftOut(): Promise<LeftOut[]> {
    return this.alone(async () => this.left ?? (await this.contents(new Set(this.bring))).leftOut);
  }

  /**
   * Puts a worker's change into the folder itself. Only the files it changes are touched, and only when each is still
   * as the worker found it. What else changed in the folder meanwhile doesn't matter.
   */
  putIn(from: string, commit: string, base: string): Promise<Merged> {
    return this.alone(async () => {
      if (await this.isKept(commit)) return { went: 'in', commit };
      const head = await this.keepNow();
      await this.git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', from, 'refs/heads/paper-aero-offer');
      const [before, after, now] = await Promise.all([base, commit, head].map((each) => this.entriesOf(each)));
      const same = (a?: Entry, b?: Entry) => a?.sha === b?.sha && a?.mode === b?.mode;
      const changed = [...new Set([...before!.keys(), ...after!.keys()])].filter((path) => !same(before!.get(path), after!.get(path)));
      // One that is already as it should be was put there before something cut this off.
      if (changed.some((path) => !same(now!.get(path), before!.get(path)) && !same(now!.get(path), after!.get(path)))) return { went: 'moved' };
      const todo = changed.filter((path) => !same(now!.get(path), after!.get(path)));
      const gone = todo.filter((path) => !after!.has(path));
      const placed = todo.filter((path) => after!.has(path));
      const inTheWay = this.inTheWay(gone, placed, changed.filter((path) => !now!.has(path)));
      if (inTheWay) return { went: 'blocked', why: `${inTheWay} is there already, and it isn’t something workers are shown.` };
      const stage = join(this.history, `stage-${crypto.randomUUID()}`);
      try {
        await this.layOut(commit, placed, stage);
        if (!this.write(gone, placed, stage)) return { went: 'moved' };
      } catch (error) {
        if (error instanceof HalfDone) {
          const kept = error.kept?.replace(homedir(), '~');
          return { went: 'half', why: `These couldn’t be put back, so look at them before you go on: ${error.paths.join(', ')}.${kept ? ` How they were before is on the computer with that folder, in ${kept}.` : ''}` };
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (!code) throw error;
        return { went: 'blocked', why: code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'a file or folder there may not be changed.' : `the computer said ${code}.` };
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
      const tree = await this.treeNow();
      await this.git('update-ref', 'HEAD', await this.commit(tree, 'A worker’s change', head, commit), head);
      return { went: 'in', commit };
    });
  }

  private get brought(): string {
    return join(this.history, 'brought.json');
  }

  /** One thing at a time, because all of them read the folder and add to the same history. */
  private alone<T>(what: () => Promise<T>): Promise<T> {
    const next = this.doing.then(what);
    this.doing = next.catch(() => {});
    return next;
  }

  private make(): void {
    if (existsSync(join(this.history, 'info/attributes'))) return;
    mkdirSync(this.history, { recursive: true, mode: 0o700 });
    if (ask('init', '--quiet', '--bare', '--initial-branch=main', this.history) === null) throw new Error('Git couldn’t start a history for that folder.');
    // Copies are built on what is in here, so nothing is ever tidied away.
    ask('--git-dir', this.history, 'config', 'gc.auto', '0');
    ask('--git-dir', this.history, 'config', 'maintenance.auto', 'false');
    mkdirSync(join(this.history, 'info'), { recursive: true });
    writeFileSync(join(this.history, 'info/attributes'), AS_THEY_ARE);
  }

  private async keepNow(): Promise<string> {
    const head = await this.git('rev-parse', '--verify', '--quiet', 'HEAD').catch(() => '');
    const tree = await this.treeNow();
    if (head && tree === (await this.git('rev-parse', `${head}^{tree}`))) return head;
    const next = await this.commit(tree, 'As it was', ...(head ? [head] : []));
    await this.git('update-ref', 'HEAD', next, head);
    return next;
  }

  private commit(tree: string, title: string, ...parents: string[]): Promise<string> {
    return git(['--git-dir', this.history, 'commit-tree', tree, ...parents.flatMap((each) => ['-p', each]), '-m', title], { env: NOBODY });
  }

  private async treeNow(): Promise<string> {
    const { files } = await this.contents(new Set(this.bring));
    const links = await Promise.all(
      files.filter(({ about }) => about.isSymbolicLink()).map(async ({ path, at }) => ({ mode: '120000', sha: await git(['--git-dir', this.history, 'hash-object', '-w', '--stdin'], { input: Buffer.from(readlinkSync(at)) }), path })),
    );
    const plain = files.filter(({ about }) => about.isFile());
    const fresh = plain.filter(({ path }) => !this.known.get(path)?.sha);
    const shas = await keep(this.history, fresh.map(({ at }) => at));
    fresh.forEach(({ path, about }, i) => this.known.set(path, { holds: null, stamp: stampOf(about), sha: shas[i]! }));
    const entries = plain.map(({ path, about }): Entry => ({ mode: about.mode & 0o111 ? '100755' : '100644', sha: this.known.get(path)!.sha, path }));
    // What may have changed since it was looked at is read again next time.
    fresh.filter(({ at, path, about }) => Date.now() - Math.max(about.mtimeMs, about.ctimeMs) < SETTLED_MS || stampAt(at) !== stampOf(about)).forEach(({ path }) => this.known.delete(path));
    return treeOf(this.history, [...links, ...entries]);
  }

  private async contents(bring: Set<string>): Promise<{ files: Found[]; leftOut: LeftOut[] }> {
    const { files, leftOut } = await walk(this.folder, bring);
    const ignored = await ignoredIn(this.history, this.folder, [...files.map(({ path }) => path), ...leftOut.map(({ path }) => path)]);
    const there = files.filter(({ path }) => !ignored.has(path));
    const known = new Map<string, Known>();
    const kept: Found[] = [];
    for (const [i, file] of there.entries()) {
      // Reading them all takes a while, and other work goes on meanwhile.
      if (i % 200 === 199) await Bun.sleep(0);
      const { path, at, about } = file;
      if (about.isSymbolicLink()) kept.push(file);
      else {
        const stamp = stampOf(about);
        const before = this.known.get(path);
        const now = before?.stamp === stamp ? before : { stamp, sha: '', holds: keyIn(textOf(at)) };
        known.set(path, now);
        if (now.holds && !bring.has(path)) leftOut.push({ path, why: now.holds, may: true });
        else kept.push(file);
      }
    }
    this.known = known;
    this.seen = new Map(kept.map(({ path, about }) => [path, stampOf(about)]));
    if (kept.length > MOST_FILES) throw new Error(`That folder has more than ${MOST_FILES.toLocaleString('en')} files, too many for this. Pick a folder inside it.`);
    if (kept.reduce((sum, { about }) => sum + about.size, 0) > MOST_BYTES) throw new Error('That folder has more than 1 GB in it, too much for this. Pick a folder inside it.');
    const left = leftOut.filter(({ path }) => !ignored.has(path)).sort((a, b) => a.path.localeCompare(b.path));
    this.left = left;
    return { files: kept, leftOut: left };
  }

  private async entriesOf(commit: string): Promise<Map<string, Entry>> {
    const lines = (await this.git('ls-tree', '-r', '-z', commit)).split('\0').filter(Boolean);
    return new Map(lines.map(readEntry).map((entry) => [entry.path, entry]));
  }

  private isKept(commit: string): Promise<boolean> {
    return this.git('merge-base', '--is-ancestor', commit, 'HEAD').then(() => true, () => false);
  }

  /** Something in the folder that a change would write over, though no worker ever saw it. */
  private inTheWay(gone: string[], placed: string[], unseen: string[]): string | null {
    // On many computers a new name can be the old file: Readme.md is README.md there.
    const leaving = new Set(gone.map((path) => aboutAt(join(this.folder, path))?.ino));
    const isLeaving = (path: string) => gone.includes(path) || leaving.has(aboutAt(join(this.folder, path))?.ino);
    /** A folder makes room for a file when all that is in it leaves. */
    const empties = (path: string) => aboutAt(join(this.folder, path))!.isDirectory() && filesIn(join(this.folder, path)).every((each) => gone.includes(`${path}/${each}`));
    const there = unseen.find((path) => aboutAt(join(this.folder, path)) && !isLeaving(path) && !empties(path));
    if (there) return there;
    const parents = [...new Set(placed.flatMap((path) => upTo(path).slice(0, -1)))].map((path) => path.slice(0, -1));
    return parents.find((path) => aboutAt(join(this.folder, path))?.isDirectory() === false && !isLeaving(path)) ?? null;
  }

  /** The files of a commit, beside the folder. */
  private async layOut(commit: string, paths: string[], stage: string): Promise<void> {
    if (!paths.length) return;
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    const env = { GIT_INDEX_FILE: `${stage}-index` };
    try {
      await git(['--git-dir', this.history, 'read-tree', commit], { env });
      await git(['--git-dir', this.history, '--work-tree', stage, 'checkout-index', '--force', '--quiet', '-z', '--stdin'], { env, cwd: stage, input: Buffer.from(paths.map((path) => `${path}\0`).join('')) });
    } finally {
      rmSync(`${stage}-index`, { force: true });
    }
  }

  /**
   * Puts all of it in, or nothing. False when the person changed one of the files just now: what was written by then is
   * put back, except where they went on from it.
   */
  private write(gone: string[], placed: string[], stage: string): boolean {
    const undo: { path: string; kept?: string; back: () => void }[] = [];
    const old = `${stage}-old`;
    const at = (path: string) => join(this.folder, path);
    /** Keeps how it was, and remembers how to get back there. */
    const change = (path: string, act: () => void) => {
      const before = aboutAt(at(path));
      const kept = join(old, String(undo.length));
      const parents = upTo(path).slice(0, -1).map((each) => ({ folder: at(each), mode: aboutAt(at(each))?.mode }));
      if (before?.isSymbolicLink()) symlinkSync(readlinkSync(at(path)), kept);
      else if (before) copyFileSync(at(path), kept);
      act();
      const after = stampAt(at(path));
      const back = () => {
        if (stampAt(at(path)) !== after || !this.isReached(path)) throw new Error('It was changed since.');
        if (!before) return rmSync(at(path), { force: true });
        for (const { folder, mode } of parents.filter(({ folder }) => !aboutAt(folder))) mkdirSync(folder, { mode: mode! & 0o777 });
        inOneStep(at(path), (partial) => {
          if (before.isSymbolicLink()) return symlinkSync(readlinkSync(kept), partial);
          copyFileSync(kept, partial);
          chmodSync(partial, before.mode & 0o777);
        });
      };
      undo.push({ path, ...(before && { kept }), back });
    };
    const makeRoom = (path: string) => {
      const made = upTo(path).slice(0, -1).filter((each) => !aboutAt(at(each)));
      mkdirSync(dirname(at(path)), { recursive: true });
      undo.push(...made.map((each) => ({ path: each, back: () => void (aboutAt(at(each)) && rmdirSync(at(each))) })));
    };
    const isAsKept = (path: string) => {
      if (!this.isReached(path)) return false;
      const about = aboutAt(at(path));
      const before = this.seen.get(path);
      return before === undefined ? about === null : about !== null && stampOf(about) === before;
    };
    const putAll = () => {
      for (const path of gone) {
        if (!isAsKept(path)) return false;
        change(path, () => rmSync(at(path)));
        this.sweep(dirname(path));
      }
      for (const path of placed) {
        if (!isAsKept(path)) return false;
        makeRoom(path);
        change(path, () => place(join(stage, path), at(path)));
      }
      return true;
    };
    const putBack = () => {
      const stuck = undo.splice(0).reverse().filter(({ back }) => {
        try {
          back();
          return false;
        } catch {
          return true;
        }
      });
      if (!stuck.length) return;
      const place = join(this.history, `kept-${crypto.randomUUID()}`);
      const had = stuck.filter(({ kept }) => kept);
      for (const { path, kept } of had) {
        mkdirSync(dirname(join(place, path)), { recursive: true, mode: 0o700 });
        renameSync(kept!, join(place, path));
      }
      throw new HalfDone(stuck.map(({ path }) => path), had.length ? place : null);
    };
    mkdirSync(old, { recursive: true, mode: 0o700 });
    try {
      const went = putAll();
      if (!went) putBack();
      return went;
    } catch (error) {
      putBack();
      throw error;
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  }

  /** Whether the way to it is made of folders only. A link in it could lead anywhere, also one that was put there just now. */
  private isReached(path: string): boolean {
    return ['', ...upTo(path).slice(0, -1)].every((each) => aboutAt(join(this.folder, each).replace(/\/$/, ''))?.isDirectory() !== false);
  }

  /** Folders that are empty now go too. */
  private sweep(folder: string): void {
    if (folder === '.') return;
    try {
      rmdirSync(join(this.folder, folder));
    } catch {
      return;
    }
    this.sweep(dirname(folder));
  }

  private git(...args: string[]): Promise<string> {
    return git(['--git-dir', this.history, ...args]);
  }
}

const aboutAt = (at: string): Stats | null => {
  try {
    return lstatSync(at);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
};

const stampAt = (at: string): string | null => {
  const about = aboutAt(at);
  return about && stampOf(about);
};

/** Empty for one that isn't text. */
function textOf(at: string): string {
  const bytes = readFileSync(at);
  const start = bytes.subarray(0, 8_000);
  if (!start.includes(0)) return bytes.toString('utf8');
  // Notes from Windows can have two bytes for each letter.
  const isAt = (first: number) => start.length > 3 && start[first] === 0 && start[first + 2] === 0;
  if ((start[0] === 0xff && start[1] === 0xfe) || isAt(1)) return new TextDecoder('utf-16le').decode(bytes);
  if ((start[0] === 0xfe && start[1] === 0xff) || isAt(0)) return new TextDecoder('utf-16be').decode(bytes);
  return '';
}

/** All that is in a folder, by name. An empty folder counts as itself. */
function filesIn(at: string): string[] {
  const entries = readdirSync(at, { withFileTypes: true });
  return entries.length ? entries.flatMap((entry) => (entry.isDirectory() ? filesIn(join(at, entry.name)).map((inside) => `${entry.name}/${inside}`) : [entry.name])) : [''];
}

/** What couldn't be put back after something went wrong. */
class HalfDone extends Error {
  constructor(
    readonly paths: string[],
    /** Where the copies of how they were are. */
    readonly kept: string | null,
  ) {
    super('It stopped halfway.');
  }
}

/** So nobody ever reads half of it. */
function inOneStep(to: string, make: (partial: string) => void): void {
  const partial = join(dirname(to), `${PARTIAL}${crypto.randomUUID()}`);
  try {
    make(partial);
    renameSync(partial, to);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** A file that was there keeps who may read it, and its labels. */
function place(from: string, to: string): void {
  const before = aboutAt(to);
  const about = lstatSync(from);
  inOneStep(to, (partial) => {
    if (about.isSymbolicLink()) return symlinkSync(readlinkSync(from), partial);
    if (before?.isFile()) copyFileSync(to, partial);
    writeFileSync(partial, readFileSync(from));
    const mode = before?.isFile() ? before.mode & 0o777 : 0o666 & ~process.umask();
    chmodSync(partial, about.mode & 0o111 ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
  });
}

/** Every file in the folder, and what workers don't get, going by names and sizes alone. */
async function walk(top: string, bring: Set<string>): Promise<{ files: Found[]; leftOut: LeftOut[] }> {
  const files: Found[] = [];
  const leftOut: LeftOut[] = [];
  let seen = 0;
  const look = async (folder: string, isBackup: boolean): Promise<void> => {
    const under = relative(top, folder).split(sep).join('/');
    const leave = (path: string, why: string, may = false) => void leftOut.push({ path, why, may });
    const inside = readable(folder);
    if (!inside) return leave(`${under}/`, 'can’t be read');
    seen += inside.length;
    if (seen > MOST_SEEN) throw new Error(`That folder has more than ${MOST_SEEN.toLocaleString('en')} things in it, too many for this. Pick a folder inside it.`);
    await Bun.sleep(0);
    for (const entry of inside) {
      const { name } = entry;
      const [path, at] = [under ? `${under}/${name}` : name, join(folder, name)];
      if (NOT_THEIRS.test(name) || name.startsWith(PARTIAL)) continue;
      if (/^\.git$/i.test(name)) continue;
      if (/[\n\r\\]/.test(name)) leave(JSON.stringify(path).slice(1, -1), 'has a name that can’t be used');
      else if (path === '.tmp') leave('.tmp/', 'is a name workers use themselves');
      else if (entry.isDirectory()) {
        const own = `${path}/`;
        if (existsSync(join(at, '.git'))) leave(own, 'is a project of its own');
        else if (MADE_AGAIN.has(name) && !bring.has(own)) leave(own, 'is usually made by a build', true);
        else if (KEY_FOLDER.test(name) && !bring.has(own)) leave(own, 'usually holds keys', true);
        else if (BACKUP_FOLDER.test(name) && !isBackup && !bring.has(own)) leave(own, 'looks like a backup', true);
        else await look(at, isBackup || BACKUP_FOLDER.test(name));
      } else if (entry.isSymbolicLink()) {
        const to = resolve(folder, readlinkSync(at));
        if (to === top || to.startsWith(top + sep)) files.push({ path, at, about: lstatSync(at) });
        else leave(path, 'leads out of the folder');
      } else if (entry.isFile()) {
        const about = aboutAt(at);
        if (!about?.isFile()) continue;
        if (about.size > MOST_FILE) leave(path, 'is over 10 MB');
        else if (!mayRead(at)) leave(path, 'can’t be read');
        else if (KEY_FILE.test(name) && !bring.has(path)) leave(path, 'looks like a key', true);
        else if (BACKUP_FILE.test(name) && !isBackup && !bring.has(path)) leave(path, 'looks like a backup', true);
        else files.push({ path, at, about });
      }
    }
  };
  await look(top, false);
  return { files, leftOut };
}

function readable(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return null;
  }
}

function mayRead(at: string): boolean {
  try {
    accessSync(at, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
