import { existsSync, readdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import type { Home, HostConnection } from '../../core/src/index.ts';
import type { Engine } from './engine.ts';

const GB = 1024 ** 3;
const LOOK_MS = 1_500;
const AGAIN_MS = 10_000;
/** Left free on the disk after a download. */
const ROOM = 5 * GB;
const OWN = 'own';

/** A model to get for someone who has none. */
export interface Offer {
  model: string;
  name: string;
  bytes: number;
  /** How much memory, in GB, it's known to work well with, and the least it may work with. */
  memory: { good: number; least: number };
}

export const MUSE: Offer = { model: 'muse-glimmer-1.5:30b-nvfp4', name: 'Muse Glimmer 1.5', bytes: 19_300_096_979, memory: { good: 48, least: 32 } };

/** How many tokens a conversation may have, which is what takes the memory besides the model itself. */
export const contextFor = (memory: number): number => (memory >= MUSE.memory.good ? 65_536 : 32_768);

export const memoryHere = (): number => Math.round(totalmem() / GB);

/** What runs models here already, with where it answers and how to ask which it has. */
const KNOWN = [
  { from: 'ollama', name: 'Ollama', url: 'http://127.0.0.1:11434', list: '/api/tags', app: '/Applications/Ollama.app' },
  { from: 'lmstudio', name: 'LM Studio', url: 'http://127.0.0.1:1234', list: '/v1/models', app: '/Applications/LM Studio.app' },
] as const;
const NOT_CHAT = /embed|rerank|bge-|whisper/i;

interface Found {
  from: string;
  name: string;
  models: string[];
  /** It's on this computer and doesn't answer. */
  isOff: boolean;
}

/** `waiting` tries again by itself. `stopped` is for the person to put right. */
type State = 'none' | 'going' | 'checking' | 'waiting' | 'paused' | 'stopped' | 'here';

interface Kept {
  model: string;
  state: 'going' | 'paused' | 'here';
}

/** Our own engine as a connection, once its model is here. */
export function ownConnection(engine: Engine | null, folder: string): HostConnection[] {
  const kept = read(folder);
  if (!engine || kept?.state !== 'here') return [];
  return [{ id: OWN, name: 'This computer', url: `${engine.url}/v1`, key: null, slots: 1, models: [kept.model], check: () => engine.up() }];
}

export interface StarterOptions {
  home: Pick<Home, 'desk'>;
  /** Null when no engine came with the app. */
  engine: Engine | null;
  folder: string;
  offer?: Offer;
  memory?: number;
  known?: readonly { from: string; name: string; url: string; list: string; app: string }[];
  againMs?: number;
}

/** Gets someone who has just started to a first answer: with a model that is here already, or one it downloads. */
export class Starter {
  private state: State;
  private done = 0;
  private why: string | null = null;
  private pulling: AbortController | null = null;
  private readonly offer: Offer;

  constructor(private readonly options: StarterOptions) {
    this.offer = options.offer ?? MUSE;
    const kept = read(options.folder);
    this.state = kept?.model === this.offer.model ? kept.state : 'none';
    if (this.state === 'paused') this.done = this.onDisk();
    if (this.state === 'going') this.download();
  }

  async handle(request: Request, what: string): Promise<Response> {
    if (request.method === 'GET' && what === '') return Response.json(await this.standing(), { headers: { 'cache-control': 'no-store' } });
    if (request.method !== 'POST') return refusal('There is nothing here.', 404);
    switch (what) {
      case '/download':
        if (!this.options.engine) return refusal('This Paper Aero can’t run models itself.', 409);
        this.download();
        return Response.json(await this.standing());
      case '/pause':
        this.pause();
        return Response.json(await this.standing());
      case '/use': {
        const { from, model } = (await request.json().catch(() => ({}))) as { from?: unknown; model?: unknown };
        const found = (await this.look()).find((each) => each.from === from);
        if (!found || typeof model !== 'string' || !found.models.includes(model)) return refusal('That model isn’t there any more.', 409);
        this.use(this.known.find((each) => each.from === from)!, model);
        return Response.json(await this.standing());
      }
      default:
        return refusal('There is nothing here.', 404);
    }
  }

  close(): void {
    this.pulling?.abort();
  }

  private get known() {
    return this.options.known ?? KNOWN;
  }

  private async standing() {
    const memory = this.options.memory ?? memoryHere();
    const { model, name, bytes, memory: needs } = this.offer;
    return {
      ready: this.options.home.desk.models().some(({ inUse }) => inUse),
      memory,
      found: await this.look(),
      offer: this.options.engine ? { model, name, bytes, fits: memory >= needs.good ? 'well' : memory >= needs.least ? 'maybe' : 'no', memory: needs.good } : null,
      download: { state: this.state, done: Math.min(this.done, bytes), why: this.why },
    };
  }

  private look(): Promise<Found[]> {
    return Promise.all(
      this.known.map(async ({ from, name, url, list, app }) => {
        const body = (await fetch(url + list, { signal: AbortSignal.timeout(LOOK_MS) })
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null)) as { models?: { name?: unknown; remote_host?: unknown }[]; data?: { id?: unknown }[] } | null;
        const names = [
          // One that Ollama only passes on to a server of theirs isn't on this computer.
          ...(Array.isArray(body?.models) ? body.models.flatMap((each) => (each.remote_host ? [] : [each.name])) : []),
          ...(Array.isArray(body?.data) ? body.data.map(({ id }) => id) : []),
        ];
        return { from, name, models: names.filter((name): name is string => typeof name === 'string' && !NOT_CHAT.test(name)), isOff: body === null && existsSync(app) };
      }),
    ).then((all) => all.filter(({ models, isOff }) => models.length || isOff));
  }

  private use({ name, url }: { name: string; url: string }, model: string): void {
    const { desk } = this.options.home;
    const at = `${url}/v1`;
    const old = desk.connections().find((each) => each.url === at);
    const id = old?.id ?? crypto.randomUUID();
    if (!old) desk.saveConnection({ id, name, url: at });
    this.answerWith(desk.addModel(id, model, true));
  }

  private answerWith(id: string): void {
    this.options.home.desk.setDefault('chat', id);
    this.options.home.desk.setDefault('worker', id);
  }

  private download(): void {
    if (this.pulling || this.state === 'here') return;
    const missing = this.offer.bytes - this.onDisk() + ROOM - roomIn(this.options.folder);
    if (missing > 0) {
      this.stand('stopped', `There isn’t enough room on this computer. Free up another ${Math.ceil(missing / 1e9)} GB, then try again.`);
      return;
    }
    const pulling = new AbortController();
    this.pulling = pulling;
    this.stand('going');
    this.keep('going');
    void this.pull(pulling.signal).finally(() => {
      if (this.pulling === pulling) this.pulling = null;
    });
  }

  private async pull(signal: AbortSignal): Promise<void> {
    const engine = this.options.engine!;
    while (!signal.aborted) {
      try {
        await engine.pull(this.offer.model, signal, (done, isChecking) => {
          if (signal.aborted) return;
          // It counts from nothing again before it says what was here already.
          this.done = Math.max(this.done, done);
          this.stand(isChecking ? 'checking' : 'going');
        });
        if (signal.aborted) return;
        this.keep('here');
        this.stand('here');
        const { desk } = this.options.home;
        desk.keepInStep(ownConnection(engine, this.options.folder));
        this.answerWith(desk.addModel(OWN, this.offer.model, true));
        return;
      } catch (error) {
        if (signal.aborted) return;
        console.error('The model didn’t arrive:', error);
        if (/no space left/i.test(String(error))) return this.stand('stopped', 'This computer’s disk is full. Free up some room, then try again.');
        this.stand('waiting', 'The download stopped. Trying again by itself.');
        await Bun.sleep(this.options.againMs ?? AGAIN_MS);
      }
    }
  }

  private pause(): void {
    if (!this.pulling) return;
    this.pulling.abort();
    this.pulling = null;
    this.stand('paused');
    this.keep('paused');
  }

  private stand(state: State, why: string | null = null): void {
    [this.state, this.why] = [state, why];
  }

  private keep(state: Kept['state']): void {
    const file = fileIn(this.options.folder);
    writeFileSync(`${file}.new`, JSON.stringify({ model: this.offer.model, state } satisfies Kept));
    renameSync(`${file}.new`, file);
  }

  private onDisk(): number {
    const blobs = join(this.options.engine?.models ?? '', 'blobs');
    if (!existsSync(blobs)) return 0;
    // A part that isn't whole yet has its full length already, with holes, so what it takes up is what counts.
    return readdirSync(blobs).reduce((sum, name) => sum + (statSync(join(blobs, name), { throwIfNoEntry: false })?.blocks ?? 0) * 512, 0);
  }
}

function roomIn(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}

const fileIn = (folder: string) => join(folder, 'model.json');

function read(folder: string): Kept | null {
  try {
    return JSON.parse(readFileSync(fileIn(folder), 'utf8')) as Kept;
  } catch {
    return null;
  }
}

const refusal = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
