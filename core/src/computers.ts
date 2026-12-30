import type { Database } from 'bun:sqlite';
import type { After, Ask, Review } from './capability.ts';
import type { Checked } from './check.ts';
import type { FileNow, Files } from './step-files.ts';
import { ModelError } from './model.ts';
import type { Pack } from './project.ts';
import type { Worker } from './workers.ts';

export type System = 'mac' | 'linux' | 'windows' | 'other';

/** What a computer says of itself, and which of its folders someone there picked. */
export interface Lent {
  name: string;
  system: System;
  works: boolean;
  why: string | null;
  /** Programs a worker can build with there. */
  tools: string[];
  projects: LentProject[];
}

export interface LentProject {
  folder: string;
  name: string;
  remote: string | null;
  works: boolean;
  why: string | null;
}

export interface OtherComputer extends Lent {
  id: string;
  /** Nothing is asked of it until the person said yes to it. */
  isIn: boolean;
  on: boolean;
  seen: number;
}

/** The part of a worker that its folder is kept by. */
export type WorkerThere = Pick<Worker, 'id' | 'number' | 'title' | 'summary'>;

export type Task =
  | { do: 'use'; tool: string; input: Record<string, unknown> }
  /** An older computer doesn't know `guide`, and says everything. */
  | { do: 'now'; guide?: number }
  | { do: 'filesFor'; texts: string[] }
  | { do: 'filesNow'; paths: string[]; room: number }
  | { do: 'check' }
  | { do: 'receipt' }
  | { do: 'whenDone' }
  | { do: 'afterYes'; input: Record<string, unknown> }
  | { do: 'known' }
  | { do: 'pack'; known: string[] }
  | { do: 'try'; pack: Pack; command: string };

export type Job = Task & { id: string; folder: string; worker: WorkerThere };

/** What goes to a computer that lends itself. The first says which jobs are still wanted, so it drops the rest. */
export type Order = { type: 'wanted'; jobs: string[]; isIn: boolean } | { type: 'over' } | { type: 'job'; job: Job } | { type: 'drop'; job: string };

export interface Answers {
  use: string;
  now: string;
  filesFor: Files | null;
  filesNow: FileNow[];
  check: Checked | null;
  receipt: string;
  whenDone: Ask | null;
  afterYes: After;
  known: string[];
  pack: Pack | null;
  try: string;
}

interface Row {
  id: string;
  device: string;
  lent: string;
  state: 'asking' | 'in' | 'out';
  seen: number;
}

interface Waiting {
  computer: string;
  job: Job;
  answer: (value: unknown) => void;
  fail: (error: Error) => void;
}

export class ComputerProblem extends Error {}

const PATIENCE_MS = 30_000;
const MOST_ASKING = 10;
const MOST_PROJECTS = 200;
const SYSTEMS: System[] = ['mac', 'linux', 'windows', 'other'];

/** The person's other computers. Each one connects to this home by itself, so none of them has to be reachable. */
export class Computers {
  private readonly lines = new Map<string, (order: Order) => void>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly db: Database,
    private readonly changed: () => void,
    private readonly patienceMs = PATIENCE_MS,
  ) {}

  all(): OtherComputer[] {
    return this.rows()
      .filter(({ state }) => state !== 'out')
      .map(({ id, lent, state, seen }) => ({ ...(JSON.parse(lent) as Lent), id, isIn: state === 'in', on: this.lines.has(id), seen }));
  }

  get(id: string): OtherComputer | null {
    return this.all().find((each) => each.id === id) ?? null;
  }

  /** Comes with every start and whenever a folder is picked there. The yes stays with the device it was given to, and may have come with its key. */
  offer(device: string, said: Record<string, unknown>, hasYes = false): { id: string; isIn: boolean } {
    const lent = read(said);
    const known = this.of(device);
    if (known?.state === 'out') throw new ComputerProblem('This computer was taken off. To use it again, connect it anew.');
    const isIn = hasYes || known?.state === 'in';
    if (known && known.lent === JSON.stringify(lent) && isIn === (known.state === 'in')) return { id: known.id, isIn };
    if (!known && !isIn && this.rows().filter(({ state }) => state === 'asking').length >= MOST_ASKING) throw new ComputerProblem('Too many computers are waiting for a yes already.');
    const id = known?.id ?? crypto.randomUUID();
    this.db
      .query('INSERT INTO computers (id, device, lent, state, seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET lent = excluded.lent, state = excluded.state, seen = excluded.seen')
      .run(id, device, JSON.stringify(lent), isIn ? 'in' : 'asking', Date.now());
    this.changed();
    return { id, isIn };
  }

  letIn(id: string): void {
    if (!this.db.query("UPDATE computers SET state = 'in' WHERE id = ? AND state != 'out' RETURNING id").get(id)) throw new ComputerProblem('That computer isn’t there any more.');
    this.lines.get(id)?.(this.wanted(id));
    this.changed();
  }

  takeOff(id: string): void {
    if (!this.db.query("UPDATE computers SET state = 'out' WHERE id = ? AND state != 'out' RETURNING id").get(id)) throw new ComputerProblem('That computer isn’t there any more.');
    this.lines.get(id)?.({ type: 'over' });
    this.lines.delete(id);
    this.dropAll(id, 'was taken off');
    this.changed();
  }

  /** Its key is gone, so it can't come back as the same one. */
  left(device: string): void {
    const known = this.of(device);
    if (known && known.state !== 'out') this.takeOff(known.id);
  }

  /** The line orders go out on. `doing` is what the computer still has in hand, so what got lost there isn't waited for. */
  connect(device: string, doing: string[], send: (order: Order) => void): () => void {
    const row = this.of(device);
    if (!row || row.state === 'out') throw new ComputerProblem('Say first what this computer has to offer.');
    const { id } = row;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.lines.set(id, send);
    const wanted = [...this.waiting.values()].filter(({ computer }) => computer === id);
    send(this.wanted(id));
    // It never heard of these, or it started anew. Each is safe to begin again, because they only touch the worker's copy.
    wanted.filter(({ job }) => !doing.includes(job.id)).forEach(({ job, fail }) => (job.do === 'afterYes' ? fail(this.lost(id)) : send({ type: 'job', job })));
    this.seen(id);
    this.changed();
    return () => {
      if (this.lines.get(id) !== send) return;
      this.lines.delete(id);
      this.seen(id);
      this.timers.set(id, setTimeout(() => this.dropAll(id, 'is off'), this.patienceMs));
      this.changed();
    };
  }

  answer(device: string, job: string, { said, wrong }: Record<string, unknown>): boolean {
    const waiting = this.waiting.get(job);
    if (!waiting || this.of(device)?.id !== waiting.computer) return false;
    if (typeof wrong === 'string') waiting.fail(new ModelError(wrong.slice(0, 500) || 'That didn’t work.', false));
    else if (fits(waiting.job.do, said)) waiting.answer(said);
    else waiting.fail(new ModelError('The other computer gave an answer that makes no sense.', false));
    return true;
  }

  async ask<T extends Task>(computer: string, folder: string, { id: worker, number, title, summary }: WorkerThere, task: T, signal?: AbortSignal): Promise<Answers[T['do']]> {
    signal?.throwIfAborted();
    const there = this.get(computer);
    if (!there?.isIn) throw new ModelError('That computer isn’t connected any more.', false);
    const job = { ...task, id: crypto.randomUUID(), folder, worker: { id: worker, number, title, summary } } as Job;
    const drop = () => {
      this.waiting.get(job.id)?.fail(new DOMException('Stopped', 'AbortError'));
      this.lines.get(computer)?.({ type: 'drop', job: job.id });
    };
    try {
      return await new Promise<Answers[T['do']]>((answer, fail) => {
        this.waiting.set(job.id, { computer, job, answer: answer as (value: unknown) => void, fail });
        signal?.addEventListener('abort', drop, { once: true });
        const line = this.lines.get(computer);
        if (line) line({ type: 'job', job });
        else if (!this.timers.has(computer)) this.timers.set(computer, setTimeout(() => this.dropAll(computer, 'is off'), this.patienceMs));
      });
    } finally {
      this.waiting.delete(job.id);
      signal?.removeEventListener('abort', drop);
    }
  }

  close(): void {
    this.timers.forEach((timer) => clearTimeout(timer));
    this.lines.clear();
  }

  private wanted(id: string): Order {
    return { type: 'wanted', jobs: [...this.waiting.values()].filter(({ computer }) => computer === id).map(({ job }) => job.id), isIn: this.get(id)?.isIn === true };
  }

  private lost(id: string): ModelError {
    return new ModelError(`${this.get(id)?.name ?? 'That computer'} was cut off, so I can’t tell whether it happened.`, false);
  }

  private dropAll(id: string, what: string): void {
    this.timers.delete(id);
    const name = this.get(id)?.name ?? 'That computer';
    [...this.waiting.values()].filter(({ computer }) => computer === id).forEach(({ fail }) => fail(new ModelError(`${name} ${what}, so I can’t go on. Try again when it’s on.`, false)));
  }

  private seen(id: string): void {
    this.db.query('UPDATE computers SET seen = ? WHERE id = ?').run(Date.now(), id);
  }

  private of(device: string): Row | null {
    return this.db.query('SELECT * FROM computers WHERE device = ?').get(device) as Row | null;
  }

  private rows(): Row[] {
    return this.db.query('SELECT * FROM computers ORDER BY rowid').all() as Row[];
  }
}

/** Only what makes sense is kept, because names end up in what workers read. */
function read({ name, system, works, why, tools, projects }: Record<string, unknown>): Lent {
  if (!Array.isArray(projects) || projects.length > MOST_PROJECTS || !Array.isArray(tools)) throw new ComputerProblem('That offer makes no sense.');
  return {
    name: nameFrom(name) || 'A computer',
    system: SYSTEMS.find((each) => each === system) ?? 'other',
    works: works === true,
    why: works === true ? null : sentence(why),
    tools: tools.map(nameFrom).filter(Boolean).slice(0, 20),
    projects: projects.flatMap((each: unknown) => {
      const said = (each ?? {}) as Record<string, unknown>;
      const [folder, title] = [said['folder'], nameFrom(said['name'])];
      if (typeof folder !== 'string' || !folder || folder.length > 1_000 || !title) return [];
      const remote = typeof said['remote'] === 'string' && /^[\w.-]+\/[\w./~+-]+$/.test(said['remote']) ? said['remote'].slice(0, 300) : null;
      return [{ folder: folder.replace(/[\u0000-\u001f]/g, ''), name: title, remote, works: said['works'] === true, why: said['works'] === true ? null : sentence(said['why']) }];
    }),
  };
}

const nameFrom = (value: unknown): string => (typeof value === 'string' ? value.replace(/[^\p{L}\p{N}._ ’'-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '');
const sentence = (value: unknown): string => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : 'It can’t be used there now.');

const HOWS = new Set<unknown>(['passed', 'failed', 'before', 'unable', 'none'] satisfies Checked['how'][]);

function fits(what: Task['do'], said: unknown): boolean {
  const { question, detail, mind, yes, no, input, commit, bundle, count, found, how, command, said: words, review } = (said ?? {}) as Record<string, unknown>;
  const areWords = (...all: unknown[]) => all.every((each) => typeof each === 'string');
  const isSize = (each: unknown) => Number.isInteger(each) && (each as number) >= 0;
  if (what === 'whenDone') return said === null || (areWords(question, detail, yes, no) && Array.isArray(mind) && mind.every((each) => typeof each === 'string') && typeof input === 'object' && input !== null);
  if (what === 'known') return Array.isArray(said) && said.every((each) => typeof each === 'string');
  if (what === 'pack') return said === null || areWords(commit, bundle);
  if (what === 'afterYes') return areWords(words) && (review === undefined || areWords((review as Review | null)?.name, (review as Review | null)?.link));
  if (what === 'check') return said === null || (HOWS.has(how) && areWords(command, words));
  if (what === 'filesFor') return said === null || (isSize(count) && Array.isArray(found) && found.every((each) => areWords(each?.path) && isSize(each.size)));
  if (what === 'filesNow') return Array.isArray(said) && said.every((each) => areWords(each?.path) && (each.size === null || isSize(each.size)) && (each.text === null || areWords(each.text)));
  return typeof said === 'string';
}
