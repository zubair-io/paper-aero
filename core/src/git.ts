export interface Options {
  env?: Record<string, string>;
  input?: Uint8Array;
  cwd?: string;
  /** Exit codes that aren't failures. */
  okay?: number[];
  /** With the person's own settings: for their name, and for changing their own files the way they set git up to. */
  own?: boolean;
  /** For what goes over a network: it's stopped after this long. */
  lastsMs?: number;
}

export const NOBODY = { GIT_AUTHOR_NAME: 'Paper Aero', GIT_AUTHOR_EMAIL: 'paper-aero@localhost', GIT_COMMITTER_NAME: 'Paper Aero', GIT_COMMITTER_EMAIL: 'paper-aero@localhost' };

export function quietly(): Record<string, string> {
  return { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
}

export async function git(args: string[], options: Options = {}): Promise<string> {
  const { out } = await run(args, options);
  return out.replace(/\n$/, '');
}

export async function run(args: string[], { env = {}, input, cwd, okay = [0], own, lastsMs }: Options = {}): Promise<{ out: string; err: string }> {
  const { GIT_CONFIG_GLOBAL: _, GIT_CONFIG_NOSYSTEM: __, ...theirs } = quietly();
  const child = Bun.spawn(['git', '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true', ...args], { env: { ...(own ? theirs : quietly()), ...env }, ...(cwd ? { cwd } : {}), ...(lastsMs && { timeout: lastsMs }), stdin: input ?? 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, wrong, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (lastsMs && child.signalCode) throw new Error('it took too long to answer');
  if (!okay.includes(code)) throw new Error(wrong.trim().split('\n').slice(0, 6).join(' ') || `git ${args[0]} failed`);
  return { out, err: wrong };
}

/** What git says of a repository, or null when it says no. */
export function ask(...args: string[]): string | null {
  const { success, stdout } = Bun.spawnSync(['git', ...args], { env: quietly(), stderr: 'ignore' });
  return success ? stdout.toString().trim() : null;
}

/** Files are kept byte for byte, whatever a project says about line endings and filters. */
export const AS_THEY_ARE = '* -text -eol -ident -filter -working-tree-encoding\n';

export interface Entry {
  mode: string;
  sha: string;
  path: string;
}

export function readEntry(line: string): Entry {
  const [about, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
  const [mode, , sha] = about.split(' ');
  return { mode: mode!, sha: sha!, path };
}

/** The files that git is told to leave out, by the .gitignore files in the folder. */
export async function ignoredIn(history: string, place: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  // Without the start, git would read a name like ":!x" as a pattern.
  const input = Buffer.from(paths.map((path) => `./${path}\0`).join(''));
  const { out } = await run(['--git-dir', history, '--work-tree', place, 'check-ignore', '--no-index', '-z', '--stdin'], { input, okay: [0, 1], cwd: place });
  return new Set(out.split('\0').filter(Boolean).map((path) => path.slice(2)));
}

/** Writes files into the history as they are, and gives the id of each, in the same order. */
export async function keep(history: string, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  return (await git(['--git-dir', history, 'hash-object', '-w', '--no-filters', '--stdin-paths'], { input: Buffer.from(files.map((at) => `${at}\n`).join('')) })).split('\n');
}

/** A tree of exactly these files. */
export async function treeOf(history: string, entries: Entry[]): Promise<string> {
  const index = `${history}/tree-${crypto.randomUUID()}`;
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(['--git-dir', history, 'update-index', '-z', '--add', '--index-info'], { env, input: Buffer.from(entries.map(({ mode, sha, path }) => `${mode} ${sha}\t${path}\0`).join('')) });
    return await git(['--git-dir', history, 'write-tree'], { env });
  } finally {
    await Bun.file(index).delete().catch(() => {});
  }
}
