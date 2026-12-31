import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Job, Lent, LentProject, Order } from './computers.ts';
import { nameHere, systemHere } from './here.ts';
import { Folders, RECORDS, remoteFor } from './folders.ts';
import { NO_WALLS } from './projects.ts';
import type { Worker } from './workers.ts';
import { canShut, carryOut, toolsHere, workshop, type Shop } from './workshop.ts';

export interface LendOptions {
  /** Asks the home. `path` is what comes after the address of its API. */
  call: (path: string, init?: RequestInit) => Promise<Response>;
  /** The folders someone picked on this computer. Looked at anew each time, and nothing else is ever used. */
  folders: () => string[];
  /** Where workers' copies are kept. */
  copies: string;
  name?: string;
  /** Told how things stand: `asking` until the person said yes to this computer at home, which knows it as `computer`. */
  tell?: (state: 'asking' | 'in' | 'away' | 'ended', why?: string, computer?: string) => void;
  retryMs?: number;
}

/** What a home is told of these folders, with what is wrong with one in `why`. */
export const offeredFrom = (folders: string[], known: Folders): LentProject[] =>
  folders.map((folder) => {
    const project = known.at(folder);
    const why = !existsSync(folder) ? 'Its folder isn’t there now.' : project?.path === folder ? null : 'It isn’t a git repository, so what workers get of it has to be picked again. Remove it and add it again.';
    return { folder, name: project?.name ?? folder.split(/[/\\]/).at(-1)!, remote: project && remoteFor(project), works: canShut() && why === null, why: why ?? (canShut() ? null : NO_WALLS) };
  });

const RETRY_MS = 3_000;
const LOOK_MS = 5_000;
const QUIET_MS = 45_000;

class Ended extends Error {}

/** Lets a home on another computer have work done in folders here. It's this side that connects, and this side that shuts commands in. */
export function lend({ call, folders, copies, name = nameHere(), tell = () => {}, retryMs = RETRY_MS }: LendOptions): { close: () => void; done: Promise<void> } {
  const closing = new AbortController();
  const known = new Folders(join(copies, RECORDS));
  const shops = new Map<string, Shop>();
  const doing = new Map<string, AbortController>();
  /** Finished, and not handed over yet. */
  const answers = new Map<string, string>();
  let computer: string | undefined;

  const offer = (): Lent => ({
    name,
    system: systemHere(),
    works: canShut(),
    why: canShut() ? null : NO_WALLS,
    tools: toolsHere(),
    projects: offeredFrom(folders(), known),
  });

  const shopAt = (folder: string): Shop => {
    const project = folders().includes(folder) ? known.at(folder) : null;
    if (!project) throw new Error('That folder isn’t one that was picked on this computer.');
    // It can have become a git repository since, or stopped being one.
    const key = JSON.stringify([folder, Boolean(project.record)]);
    const shop = shops.get(key) ?? workshop({ folder: join(copies, new Bun.CryptoHasher('sha256').update(folder).digest('hex').slice(0, 16)), project });
    if (!shop) throw new Error(NO_WALLS);
    shops.set(key, shop);
    return shop;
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
    (async () => carryOut(shopAt(job.folder), job, workerFrom(job.worker), stop.signal))()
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
      tell(order.isIn ? 'in' : 'asking', undefined, computer);
    }
  };

  /** Says what there is here now. Gives back what was said, so it's only said again when it changed. */
  const say = async (before: string | null, signal: AbortSignal): Promise<string> => {
    const now = JSON.stringify(offer());
    if (now === before) return now;
    const response = await call('/computers/me', { method: 'PUT', body: now, signal });
    if ([401, 403, 422].includes(response.status)) throw new Ended(await wrongIn(response));
    if (!response.ok) throw new Error(await wrongIn(response));
    const { id } = (await response.json().catch(() => ({}))) as { id?: unknown };
    computer = typeof id === 'string' ? id : undefined;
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
        if (!closing.signal.aborted) tell('away', error instanceof Error ? error.message : undefined, computer);
      }
      if (!closing.signal.aborted) await rest(retryMs, closing.signal);
    }
    doing.forEach((stop) => stop.abort());
  })();
  return { close: () => closing.abort(), done };
}

/** Its number names a folder here. */
function workerFrom(worker: Job['worker']): Worker {
  if (!Number.isInteger(worker.number)) throw new Error('That worker makes no sense.');
  return worker as Worker;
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
