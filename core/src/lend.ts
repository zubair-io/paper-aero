import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Capability } from './capability.ts';
import type { Answers, Job, Lent, LentProject, Order, System } from './computers.ts';
import { projectAt, remoteOf } from './project.ts';
import { NO_WALLS } from './projects.ts';
import type { Worker } from './workers.ts';
import { canShut, toolsHere, workshop } from './workshop.ts';

export interface LendOptions {
  /** Asks the home. `path` is what comes after the address of its API. */
  call: (path: string, init?: RequestInit) => Promise<Response>;
  /** The folders someone picked on this computer. Looked at anew each time, and nothing else is ever used. */
  folders: () => string[];
  /** Where workers' copies are kept. */
  copies: string;
  name?: string;
  /** Told how things stand: `asking` until the person said yes to this computer at home. */
  tell?: (state: 'asking' | 'in' | 'away' | 'ended', why?: string) => void;
  retryMs?: number;
}

const SYSTEMS: Partial<Record<NodeJS.Platform, System>> = { darwin: 'mac', linux: 'linux', win32: 'windows' };
export const systemHere = (): System => SYSTEMS[process.platform] ?? 'other';
export const nameHere = (): string => hostname().replace(/\.(local|lan|home)$/i, '');

/** What a home is told of these folders, with what is wrong with one in `why`. */
export const offeredFrom = (folders: string[]): LentProject[] =>
  folders.map((folder) => {
    const project = projectAt(folder);
    const why = !existsSync(folder) ? 'Its folder isn’t there now.' : project ? null : 'Its folder isn’t the top of a git repository with a commit in it.';
    return { folder, name: project?.name ?? folder.split(/[/\\]/).at(-1)!, remote: project && remoteOf(project.path), works: canShut() && why === null, why: why ?? (canShut() ? null : NO_WALLS) };
  });

const RETRY_MS = 3_000;
const LOOK_MS = 5_000;
const QUIET_MS = 45_000;

class Ended extends Error {}

/** Lets a home on another computer have work done in folders here. It's this side that connects, and this side that shuts commands in. */
export function lend({ call, folders, copies, name = nameHere(), tell = () => {}, retryMs = RETRY_MS }: LendOptions): { close: () => void; done: Promise<void> } {
  const closing = new AbortController();
  const shops = new Map<string, Capability>();
  const doing = new Map<string, AbortController>();
  /** Finished, and not handed over yet. */
  const answers = new Map<string, string>();

  const offer = (): Lent => ({
    name,
    system: systemHere(),
    works: canShut(),
    why: canShut() ? null : NO_WALLS,
    tools: toolsHere(),
    projects: offeredFrom(folders()),
  });

  const shopAt = (folder: string): Capability => {
    const project = folders().includes(folder) ? projectAt(folder) : null;
    if (!project) throw new Error('That folder isn’t one that was picked on this computer.');
    const known = shops.get(folder) ?? workshop({ folder: join(copies, new Bun.CryptoHasher('sha256').update(folder).digest('hex').slice(0, 16)), project });
    if (!known) throw new Error(NO_WALLS);
    shops.set(folder, known);
    return known;
  };

  const carryOut = async (job: Job, signal: AbortSignal): Promise<Answers[Job['do']]> => {
    const shop = shopAt(job.folder);
    const worker = job.worker as Worker;
    switch (job.do) {
      case 'use':
        return shop.use(job.tool, job.input, { worker, signal });
      case 'now':
        return shop.now!(worker);
      case 'receipt':
        return shop.receipt!(worker);
      case 'whenDone':
        return shop.whenDone!(worker);
      case 'afterYes':
        return shop.afterYes!(job.input, { worker, signal });
      default:
        throw new Error('This computer’s Paper Aero is too old for that.');
    }
  };

  const handOver = async (id: string) => {
    while (answers.has(id) && !closing.signal.aborted) {
      const status = await call(`/computers/me/work/${id}`, { method: 'PUT', body: answers.get(id)!, signal: closing.signal }).then((response) => response.status, () => 0);
      if (status > 0 && status < 500 && status !== 429) answers.delete(id);
      else await rest(retryMs, closing.signal);
    }
  };

  const start = (job: Job) => {
    if (doing.has(job.id) || answers.has(job.id)) return;
    const stop = new AbortController();
    doing.set(job.id, stop);
    carryOut(job, stop.signal)
      .then((said) => ({ said }), (error: unknown) => ({ wrong: error instanceof Error ? error.message : 'That didn’t work.' }))
      .then((answer) => {
        doing.delete(job.id);
        if (stop.signal.aborted) return;
        answers.set(job.id, JSON.stringify(answer));
        return handOver(job.id);
      });
  };

  const drop = (id: string) => {
    doing.get(id)?.abort();
    answers.delete(id);
  };

  const follow = (order: Order) => {
    if (order.type === 'job') start(order.job);
    else if (order.type === 'drop') drop(order.job);
    else if (order.type === 'over') throw new Ended('This computer was taken off there.');
    else {
      [...doing.keys(), ...answers.keys()].filter((id) => !order.jobs.includes(id)).forEach(drop);
      tell(order.isIn ? 'in' : 'asking');
    }
  };

  /** Says what there is here now. Gives back what was said, so it's only said again when it changed. */
  const say = async (before: string | null, signal: AbortSignal): Promise<string> => {
    const now = JSON.stringify(offer());
    if (now === before) return now;
    const response = await call('/computers/me', { method: 'PUT', body: now, signal });
    if ([401, 403, 422].includes(response.status)) throw new Ended(await wrongIn(response));
    if (!response.ok) throw new Error(await wrongIn(response));
    return now;
  };

  const once = async () => {
    const line = new AbortController();
    const end = () => line.abort();
    closing.signal.addEventListener('abort', end, { once: true });
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(quiet);
      quiet = setTimeout(end, QUIET_MS);
    };
    let looking: Promise<void> | undefined;
    try {
      let said = await say(null, line.signal);
      const response = await call(`/computers/me/work?doing=${[...doing.keys(), ...answers.keys()].join(',')}`, { signal: line.signal });
      if (!response.ok || !response.body) throw response.status === 401 ? new Ended(await wrongIn(response)) : new Error(await wrongIn(response));
      looking = (async () => {
        while (!line.signal.aborted) {
          await rest(LOOK_MS, line.signal);
          if (!line.signal.aborted) said = await say(said, line.signal);
        }
      })().catch(end);
      heard();
      const decoder = new TextDecoder();
      let words = '';
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        heard();
        words += decoder.decode(bytes, { stream: true });
        const whole = words.split('\n\n');
        words = whole.pop()!;
        whole.filter((each) => each.startsWith('data: ')).forEach((each) => follow(JSON.parse(each.slice(6)) as Order));
      }
    } finally {
      clearTimeout(quiet);
      closing.signal.removeEventListener('abort', end);
      end();
      await looking;
    }
  };

  const done = (async () => {
    while (!closing.signal.aborted) {
      try {
        await once();
      } catch (error) {
        if (error instanceof Ended) {
          tell('ended', error.message);
          break;
        }
        if (!closing.signal.aborted) tell('away', error instanceof Error ? error.message : undefined);
      }
      if (!closing.signal.aborted) await rest(retryMs, closing.signal);
    }
    doing.forEach((stop) => stop.abort());
  })();
  return { close: () => closing.abort(), done };
}

async function wrongIn(response: Response): Promise<string> {
  const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
  return typeof error === 'string' ? error : `It answered ${response.status}.`;
}

function rest(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const over = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', over);
      resolve();
    };
    const timer = setTimeout(over, ms);
    signal.addEventListener('abort', over, { once: true });
    if (signal.aborted) over();
  });
}
