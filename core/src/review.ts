import { ask, git, run, type Options } from './git.ts';
import { ModelError } from './model.ts';

/** Where a project takes changes as pull requests, and the branch they are for. */
export interface Place {
  kind: 'github' | 'gitlab';
  host: string;
  /** The repository on that host, such as `ada/calculator`. */
  path: string;
  /** The branch that everybody builds on. */
  main: string;
}

/** One worker's work, on its way to be reviewed. */
export interface Review extends Place {
  /** The branch the work is on. Nobody has it yet until `link` is there. */
  branch: string;
  number?: number;
  link?: string;
  /** How many commits the person's folder has that are nowhere but there. The work doesn't have them. */
  unshared: number;
}

export interface Proposal {
  commit: string;
  title: string;
  body: string;
}

/** What GitHub is asked with. Another one is for tests. */
export interface Hub {
  api: string;
  /** The sign-in of the person on this computer, or null when there is none. */
  token(at: string, path: string): Promise<string | null>;
}

/** Something that keeps a pull request from being opened, for the person to read. Trying again can help. */
export class ReviewProblem extends ModelError {
  constructor(why: string) {
    super(why, true);
  }
}

const PATIENCE_MS = 90_000;
const MOST_TITLE = 200;
const MOST_BODY = 20_000;
/** GitLab takes the text in one option of a push, which git limits. */
const MOST_BODY_IN_PUSH = 8_000;
const MOST_WHY = 300;
/** Programs that keep someone's sign-in are often here, where an app that was opened with a click doesn't look. */
const MORE_PATHS = ['/opt/homebrew/bin', '/usr/local/bin'];

const searched = (): string => [...new Set([...(process.env['PATH'] ?? '/usr/bin:/bin').split(':'), ...MORE_PATHS])].join(':');

/** Git as the person has it set up, with their sign-in, but never asking anybody anything, and running nothing the project brings. */
const settingsFor = ({ env, ...more }: Options = {}): Options => ({
  own: true,
  lastsMs: PATIENCE_MS,
  ...more,
  env: { PATH: searched(), GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never', ...(process.env['SSH_AUTH_SOCK'] && { SSH_AUTH_SOCK: process.env['SSH_AUTH_SOCK'] }), ...env },
});
const there = (at: string, args: string[]): string[] => ['-C', at, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];

export const HUB: Hub = {
  api: 'https://api.github.com',
  async token(at, path) {
    const said = await git(there(at, ['credential', 'fill']), settingsFor({ input: Buffer.from(`protocol=https\nhost=github.com\npath=${path}.git\n\n`) })).catch(() => '');
    const kept = /^password=(.+)$/m.exec(said)?.[1];
    if (kept) return kept;
    const gh = Bun.which('gh', { PATH: searched() });
    if (!gh) return null;
    const { success, stdout } = Bun.spawnSync([gh, 'auth', 'token', '--hostname', 'github.com'], { env: { PATH: searched(), HOME: process.env['HOME'] ?? '/' }, stdin: 'ignore', stderr: 'ignore', timeout: 10_000 });
    return (success && stdout.toString().trim()) || null;
  },
};

/** What a program said went wrong, short enough to show, and without a sign-in that is in an address. */
const whyOf = (error: unknown): string =>
  (error instanceof Error ? error.message : 'unknown reason').replace(/\/\/[^\s/@]*@/g, '//').replace(/\s+/g, ' ').slice(0, MOST_WHY);

const unreachable = (error: unknown): never => {
  throw new ReviewProblem(`The project’s repository couldn’t be reached: ${whyOf(error)}`);
};

/** Goes by the address of `origin`. Null when that isn't a place this knows how to open one in. */
export function hostOf(address: string | null): Pick<Place, 'kind' | 'host' | 'path'> | null {
  const [, host, path] = /^([^/]+)\/([\w.~-]+(?:\/[\w.~-]+)+)$/.exec(address ?? '') ?? [];
  if (!host || !path) return null;
  if (host === 'github.com') return path.split('/').length === 2 ? { kind: 'github', host, path } : null;
  return host.split('.').includes('gitlab') ? { kind: 'gitlab', host, path } : null;
}

/** Work that is pushed somewhere else than it comes from needs more than a branch. */
const pushesElsewhere = (at: string): boolean => ask('-C', at, 'config', '--get', 'remote.origin.pushurl') !== null;

/** The newest commit of a branch, brought to the project's own history. None of the person's files or branches change. */
export async function fetchBranch(at: string, branch: string): Promise<string> {
  await git(there(at, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]), settingsFor()).catch(unreachable);
  return git(['-C', at, 'rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`]);
}

const sentTo = (at: string, branch: string): Promise<string> => git(there(at, ['ls-remote', 'origin', `refs/heads/${branch}`]), settingsFor());

async function push(at: string, commit: string, branch: string, options: string[] = []): Promise<string> {
  try {
    return (await run(there(at, ['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', ...options, 'origin', `${commit}:refs/heads/${branch}`]), settingsFor())).err;
  } catch (error) {
    // A git that was started just before a restart may still be finishing the same thing.
    await Bun.sleep(500);
    if ((await sentTo(at, branch).catch(() => '')).startsWith(commit)) return '';
    throw error;
  }
}

/**
 * Finds out whether a pull request can be opened from here, before any work is done. A sentence says why it can't,
 * and null that this project just isn't in a place that has them.
 */
export async function beginReview(at: string, address: string | null, branch: string, hub: Hub): Promise<{ review: Review; start: string } | string | null> {
  const known = hostOf(address);
  if (!known || pushesElsewhere(at)) return null;
  if (known.kind === 'github' && !(await hub.token(at, known.path))) return 'nobody is signed in to GitHub on this computer. `gh auth login` in a terminal does that';
  try {
    const said = await git(there(at, ['ls-remote', '--symref', 'origin', 'HEAD']), settingsFor());
    const main = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(said)?.[1];
    if (!main) return 'its repository has no main branch yet';
    const start = await fetchBranch(at, main);
    await push(at, start, branch, ['--dry-run', '--quiet']);
    const unshared = Number(await git(['-C', at, 'rev-list', '--count', 'HEAD', '--not', '--remotes=origin']));
    return { review: { ...known, main, branch, unshared }, start };
  } catch (error) {
    return `its repository couldn’t be reached with your sign-in: ${whyOf(error)}`;
  }
}

/** Where to go on with work that was sent before. Null when that was merged or closed, so what comes next needs a new one. */
export async function goOnWith(at: string, review: Review, hub: Hub): Promise<string | null> {
  if (review.kind === 'github') {
    const { state } = (await askHub(at, review, hub, 'GET', `pulls/${review.number}`).catch(unreachable)) as { state?: string };
    if (state !== 'open') return null;
  }
  return (await sentTo(at, review.branch).catch(unreachable)) ? fetchBranch(at, review.branch) : null;
}

/** Sends the work and opens the pull request, or adds to the one that is open. Doing it twice does it once. */
export async function propose(at: string, review: Review, { commit, title, body }: Proposal, hub: Hub): Promise<Pick<Review, 'number' | 'link'>> {
  const [head, text] = [title.replace(/\s+/g, ' ').trim().slice(0, MOST_TITLE), body.slice(0, MOST_BODY)];
  try {
    if (review.link) {
      await push(at, commit, review.branch);
      return review;
    }
    if (review.kind === 'gitlab') {
      const written = text.slice(0, MOST_BODY_IN_PUSH).replaceAll('\0', '').replace(/\r?\n/g, '\\n');
      const options = ['create', `target=${review.main}`, 'remove_source_branch', `title=${head}`, `description=${written}`];
      const said = await push(at, commit, review.branch, options.flatMap((option) => ['-o', `merge_request.${option}`]));
      const [link, number] = /https?:\/\/\S+\/-\/merge_requests\/(\d+)\b/.exec(said) ?? [];
      // Nothing comes back when it was sent already and only the answer got lost.
      return link ? { link, number: Number(number) } : { link: `https://${review.host}/${review.path}/-/merge_requests?state=opened&source_branch=${encodeURIComponent(review.branch)}` };
    }
    await push(at, commit, review.branch);
    const [owner] = review.path.split('/');
    const open = (await askHub(at, review, hub, 'GET', `pulls?state=open&head=${encodeURIComponent(`${owner}:${review.branch}`)}`)) as unknown[];
    const made = (open[0] ?? (await askHub(at, review, hub, 'POST', 'pulls', { title: head, body: text, head: review.branch, base: review.main }))) as { html_url?: unknown; number?: unknown };
    if (typeof made.html_url !== 'string' || !Number.isInteger(made.number)) throw new Error('GitHub gave an answer that makes no sense');
    return { link: made.html_url, number: made.number as number };
  } catch (error) {
    throw new ReviewProblem(whyOf(error));
  }
}

async function askHub(at: string, { path }: Place, { api, token }: Hub, method: string, what: string, body?: object): Promise<unknown> {
  const key = await token(at, path);
  if (!key) throw new Error('nobody is signed in to GitHub on this computer any more');
  const answer = await fetch(`${api}/repos/${path}/${what}`, {
    method,
    headers: { authorization: `Bearer ${key}`, accept: 'application/vnd.github+json', 'user-agent': 'paper-aero', 'x-github-api-version': '2022-11-28' },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(PATIENCE_MS),
  });
  const said = (await answer.json().catch(() => null)) as { message?: string; errors?: { message?: string }[] } | null;
  if (!answer.ok) throw new Error(`GitHub said no: ${[said?.message, ...(said?.errors ?? []).map(({ message }) => message)].filter(Boolean).join('. ') || answer.status}`);
  return said;
}
