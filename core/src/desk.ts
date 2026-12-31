import { Lane, type Priority } from './lane.ts';
import { Lock } from './lock.ts';
import { CompatibleModel, ModelError, type Effort, type Model, type Reply, type Tool, type Turn } from './model.ts';
import type { Store } from './store.ts';

export type Period = 'day' | 'week' | 'month';

export interface Connection {
  id: string;
  name: string;
  url: string;
  key: string | null;
  slots: number;
  fromHost: boolean;
  tokenLimit: number | null;
  period: Period | null;
  emptyUntil: number;
}

export interface ModelInfo {
  id: string;
  connection: string;
  name: string;
  inUse: boolean;
  /** 1 is quick and cheap, 5 is the cleverest and costs the most. */
  rating: number;
  context: number | null;
}

/** A model chosen for one piece of work, and why it was chosen. */
export interface Choice {
  model: ModelInfo;
  connection: Connection;
  why: string;
}

/** A connection the app around Paper Aero already has. It's kept in step on every start. */
export interface HostConnection {
  id: string;
  name: string;
  url: string;
  key: string | null;
  /** How many answers it can give at once. Left out, a server at home gets one and the others six. */
  slots?: number | undefined;
  models?: string[];
  /** Asks an Ollama server not to unload the model that talks to you, because loading it again can take minutes. */
  keepLoaded?: boolean;
  /** Runs before every request. Throws when this address may not be used, or not any more. */
  check?: () => Promise<void>;
}

export interface Request {
  turns: Turn[];
  tools?: Tool[];
  purpose: string;
  priority: Priority;
  signal: AbortSignal;
  effort?: Effort;
  /** The most tokens it may write. */
  most?: number;
  /** Called when it has its place and the model begins. */
  onStart?: () => void;
  onText?: (text: string) => void;
}

type ConnectionRow = Omit<Connection, 'fromHost' | 'tokenLimit' | 'emptyUntil'> & {
  from_host: number;
  token_limit: number | null;
  empty_until: number;
};
type ModelRow = Omit<ModelInfo, 'inUse'> & { in_use: number };

export type Connect = (connection: Connection, name: string, isOllama: boolean) => Model;

const connectCompatible: Connect = ({ url, key }, name, isOllama) =>
  new CompatibleModel(url, key ?? undefined, name, isOllama);

const CHAT_MODEL = 'chat model';
const WORKER_MODEL = 'worker model';
const LOOK_MS = 8_000;
const LOAD_MS = 5 * 60_000;
/** Something else can have pushed it out, or its server can have started anew. */
const TOLD_FOR_MS = 5 * 60_000;
/** A model can be loaded anew with another size at any time. */
const LEARNED_FOR_MS = 5 * 60_000;
const USED_UP_MS = 3_600_000;
const NEARLY_EMPTY = 0.15;
const NOT_CHAT = /embed|whisper|tts|dall-e|image|moderation|rerank|transcribe|audio|realtime|bge-|sora/i;

/** Every model you've connected, which one does what, and how much is left on each plan. */
export class Desk {
  private readonly lanes = new Map<string, Lane>();
  private readonly ollama = new Map<string, Promise<boolean>>();
  /** When each model’s size was last asked for. */
  private readonly learned = new Map<string, number>();
  /** Keys that belong to the app around this one stay in memory, so there's no second copy to look after. */
  private readonly hostKeys = new Map<string, string | null>();
  private readonly closed = new AbortController();
  private readonly checks = new Map<string, () => Promise<void>>();
  private readonly keptLoaded = new Set<string>();
  /** When each model was last asked to stay. */
  private readonly toldToStay = new Map<string, number>();
  /** Told when a request has to wait for its turn. What it gives back is called when the wait is over. */
  onWait?: (signal: AbortSignal) => (() => void) | undefined;

  constructor(
    private readonly store: Store,
    private readonly connect: Connect = connectCompatible,
    private readonly now: () => number = Date.now,
    private readonly lock = new Lock(),
  ) {}

  private get db() {
    return this.store.db;
  }

  connections(): Connection[] {
    return (this.db.query('SELECT * FROM connections ORDER BY rowid').all() as ConnectionRow[]).map(
      ({ from_host, token_limit, empty_until, ...row }) => ({
        ...row,
        key: from_host === 1 ? (this.hostKeys.get(row.id) ?? null) : row.key && this.lock.open(row.key, `connections.key.${row.id}`),
        fromHost: from_host === 1,
        tokenLimit: token_limit,
        emptyUntil: empty_until,
      }),
    );
  }

  models(): ModelInfo[] {
    return (this.db.query('SELECT * FROM models ORDER BY rating, name').all() as ModelRow[]).map(
      ({ in_use, ...row }) => ({ ...row, inUse: in_use === 1 }),
    );
  }

  /** The share of a plan that's left, from 0 to 1. A plan with no limit is always full. */
  left(connection: Connection): number {
    if (connection.emptyUntil > this.now()) return 0;
    if (!connection.tokenLimit || !connection.period) return 1;
    return Math.max(0, 1 - this.used(connection) / connection.tokenLimit);
  }

  used({ id, period }: Connection): number {
    const row = this.db
      .query('SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens FROM usage WHERE connection = ? AND at >= ?')
      .get(id, periodStart(period ?? 'month', this.now()));
    return (row as { tokens: number }).tokens;
  }

  defaults(): { chat: string | null; worker: string | null } {
    const inUse = this.models().filter(({ inUse }) => inUse);
    const known = (name: string) => inUse.find(({ id }) => id === this.store.setting(name))?.id;
    const [first] = this.db.query('SELECT id FROM models WHERE in_use = 1 ORDER BY rowid').all() as { id: string }[];
    const chat = known(CHAT_MODEL) ?? first?.id ?? null;
    return { chat, worker: known(WORKER_MODEL) ?? chat };
  }

  setDefault(role: 'chat' | 'worker', model: string): boolean {
    if (!this.models().some(({ id, inUse }) => id === model && inUse)) return false;
    this.store.saveSetting(role === 'chat' ? CHAT_MODEL : WORKER_MODEL, model);
    return true;
  }

  /** The model that talks to you. Another one stands in only while its plan is empty. */
  forChat(): Choice {
    const open = this.open();
    const wanted = open.find(({ model }) => model.id === this.defaults().chat);
    if (wanted && this.left(wanted.connection) > 0) return { ...wanted, why: 'You talk to this one.' };
    const target = wanted?.model.rating ?? 3;
    const [stand] = open
      .filter(({ connection }) => this.left(connection) > 0)
      .sort((a, b) => Math.abs(a.model.rating - target) - Math.abs(b.model.rating - target));
    if (stand) return { ...stand, why: wanted ? `${wanted.model.name} has nothing left on its plan.` : 'The only one connected.' };
    if (wanted) return { ...wanted, why: 'Nothing else is connected.' };
    throw new ModelError('No model is connected yet.', false);
  }

  /** The least costly model that's good enough for the work and has something left on its plan. */
  forWork(difficulty: number): Choice {
    const open = this.open();
    const able = open
      .map((choice) => ({ ...choice, left: this.left(choice.connection) }))
      .filter(({ model, left }) => left > 0 && model.rating >= difficulty)
      .sort((a, b) => a.model.rating - b.model.rating || b.left - a.left);
    const first = able[0];
    const roomier = first && first.left < NEARLY_EMPTY ? able.find(({ left }) => left > 0.5) : undefined;
    const pick = roomier ?? first;
    if (pick) {
      const level = `Difficulty ${difficulty}, and this model is rated ${pick.model.rating}.`;
      const plan = roomier
        ? ` ${first!.model.name} is nearly out on its plan.`
        : pick.connection.tokenLimit
          ? ` ${Math.round(pick.left * 100)}% of its plan is left.`
          : '';
      return { model: pick.model, connection: pick.connection, why: level + plan };
    }
    const fallback = open.find(({ model, connection }) => model.id === this.defaults().worker && this.left(connection) > 0);
    if (fallback) return { ...fallback, why: `Nothing is rated ${difficulty} or higher, so this is your usual model for workers.` };
    return this.forChat();
  }

  /** The quickest model, for small jobs like keeping notes. */
  forSmallJobs(): Choice {
    const [quickest] = this.open()
      .filter(({ connection }) => this.left(connection) > 0)
      .sort((a, b) => a.model.rating - b.model.rating);
    return quickest ? { ...quickest, why: 'The quickest one.' } : this.forChat();
  }

  byId(model: string | null): Choice | null {
    const found = this.open().find((choice) => choice.model.id === model);
    return found ? { ...found, why: '' } : null;
  }

  /** Whether the app around it wants this model kept ready, so that what it has read is worth keeping too. */
  staysReady({ connection }: Choice): boolean {
    return this.keptLoaded.has(connection.id);
  }

  async ask({ model, connection }: Choice, request: Request): Promise<Reply> {
    const { turns, tools = [], purpose, priority, signal, effort, most, onStart, onText = () => {} } = request;
    await this.check(connection);
    const isOllama = await this.isOllama(connection);
    const lane = this.lane(connection);
    const waited = lane.full ? this.onWait?.(signal) : undefined;
    return lane.run(priority, signal, async (signal) => {
      waited?.();
      onStart?.();
      const started = this.now();
      let heard = 0;
      const save = (tokensIn: number, tokensOut: number) =>
        this.db
          .query('INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(started, connection.id, model.id, purpose, tokensIn, tokensOut, this.now() - started);
      try {
        const reply = await this.connect(connection, model.name, isOllama).reply(
          turns,
          tools,
          signal,
          (text) => {
            heard += text.length;
            onText(text);
          },
          effort,
          most,
        );
        save(reply.tokensIn, reply.tokensOut);
        if (isOllama && this.now() - (this.learned.get(model.id) ?? -Infinity) > LEARNED_FOR_MS) void this.learnContext(connection, model);
        if (model.id === this.defaults().chat) void this.keepLoaded(connection, model);
        return reply;
      } catch (error) {
        if (heard) save(Math.ceil(JSON.stringify(turns).length / 4), Math.ceil(heard / 4));
        if (error instanceof ModelError && error.usedUp) {
          const until = connection.period ? nextPeriod(connection.period, this.now()) : this.now() + USED_UP_MS;
          this.db.query('UPDATE connections SET empty_until = ? WHERE id = ?').run(until, connection.id);
        }
        throw error;
      }
    }).finally(() => waited?.());
  }

  /** Asks a provider which models it has. New ones start switched off, except the first ever. */
  async look(id: string): Promise<{ found: number }> {
    const connection = this.connections().find((c) => c.id === id);
    if (!connection) throw new ModelError('That connection is gone.', false);
    await this.check(connection);
    const response = await fetch(`${base(connection.url)}/models`, {
      redirect: 'error',
      headers: connection.key ? { authorization: `Bearer ${connection.key}` } : {},
      signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(LOOK_MS)]),
    }).catch(() => {
      throw new ModelError(`I couldn't reach ${connection.name} at ${connection.url}.`, true);
    });
    if (response.status === 401 || response.status === 403) throw new ModelError(`${connection.name} refused the key.`, false);
    const body = response.ok ? ((await response.json().catch(() => null)) as { data?: { id?: unknown }[] } | null) : null;
    if (!Array.isArray(body?.data)) {
      throw new ModelError(`${connection.name} didn't give a list of models. Check the address, or add one by name.`, false);
    }
    if (this.closed.signal.aborted) return { found: 0 };
    const names = body.data.flatMap(({ id }) => (typeof id === 'string' && !NOT_CHAT.test(id) ? [id.replace(/^models\//, '')] : []));
    names.forEach((name) => this.addModel(id, name, false));
    this.useSomething(id);
    return { found: names.length };
  }

  addModel(connection: string, name: string, inUse: boolean): string {
    this.db
      .query(
        `INSERT INTO models (id, connection, name, in_use, rating) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (connection, name) DO UPDATE SET in_use = MAX(in_use, excluded.in_use)`,
      )
      .run(crypto.randomUUID(), connection, name, inUse ? 1 : 0, guessRating(name));
    const row = this.db.query('SELECT id FROM models WHERE connection = ? AND name = ?').get(connection, name);
    return (row as { id: string }).id;
  }

  changeModel(id: string, change: { inUse?: boolean; rating?: number; context?: number | null }): boolean {
    const model = this.models().find((m) => m.id === id);
    if (!model) return false;
    const next = { ...model, ...change };
    this.db
      .query('UPDATE models SET in_use = ?, rating = ?, context = ? WHERE id = ?')
      .run(next.inUse ? 1 : 0, next.rating, next.context, id);
    return true;
  }

  saveConnection(input: {
    id: string;
    name: string;
    url: string;
    /** Left out keeps the key that's there. */
    key?: string | null;
    slots?: number | undefined;
    tokenLimit?: number | null;
    period?: Period | null;
    fromHost?: boolean;
  }): void {
    const old = this.connections().find(({ id }) => id === input.id);
    const row = {
      name: input.name,
      url: base(input.url),
      key: input.key === undefined ? (old?.key ?? null) : input.key,
      slots: input.slots ?? old?.slots ?? (isPrivate(input.url) ? 1 : 6),
      limit: input.tokenLimit === undefined ? (old?.tokenLimit ?? null) : input.tokenLimit,
      period: input.period === undefined ? (old?.period ?? null) : input.period,
      fromHost: (input.fromHost ?? old?.fromHost) ? 1 : 0,
    };
    this.db
      .query(
        `INSERT INTO connections (id, name, url, key, slots, token_limit, period, from_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, url = excluded.url, key = excluded.key, slots = excluded.slots,
           token_limit = excluded.token_limit, period = excluded.period, from_host = excluded.from_host, empty_until = 0`,
      )
      .run(input.id, row.name, row.url, row.key && this.lock.close(row.key, `connections.key.${input.id}`), row.slots, row.limit, row.period, row.fromHost);
    const lane = this.lanes.get(input.id);
    if (lane) lane.slots = row.slots;
    this.ollama.delete(input.id);
  }

  /** How much of a plan may be used each day, week or month. It starts counting as not used up. */
  setLimit(id: string, tokenLimit: number | null, period: Period | null): void {
    this.db.query('UPDATE connections SET token_limit = ?, period = ?, empty_until = 0 WHERE id = ?').run(tokenLimit, period, id);
  }

  removeConnection(id: string): void {
    this.db.query('DELETE FROM connections WHERE id = ?').run(id);
    this.hostKeys.delete(id);
    this.checks.delete(id);
    this.keptLoaded.delete(id);
    this.lanes.delete(id);
    this.ollama.delete(id);
  }

  /** A new home can answer straight away: the cleverest model it found is switched on. */
  private useSomething(connection?: string): void {
    const all = this.models();
    if (all.some(({ inUse }) => inUse)) return;
    const best = all.findLast((model) => !connection || model.connection === connection);
    if (best) this.changeModel(best.id, { inUse: true });
  }

  /**
   * Takes over the connections of the app around this one. Limits, ratings and choices made here stay.
   * A connection it knows no models of is asked for them.
   */
  keepInStep(host: HostConnection[]): void {
    this.db.transaction(() => {
      const wanted = new Set(host.map(({ id }) => id));
      this.connections()
        .filter(({ id, fromHost }) => fromHost && !wanted.has(id))
        .forEach(({ id }) => this.removeConnection(id));
      for (const { models = [], check, keepLoaded, ...connection } of host) {
        if (check) this.checks.set(connection.id, check);
        else this.checks.delete(connection.id);
        if (keepLoaded) this.keptLoaded.add(connection.id);
        else this.keptLoaded.delete(connection.id);
        const old = this.connections().find(({ id }) => id === connection.id);
        this.hostKeys.set(connection.id, connection.key);
        const same = old && old.name === connection.name && old.url === base(connection.url) && (connection.slots ?? old.slots) === old.slots;
        if (!same) this.saveConnection({ ...connection, key: null, fromHost: true });
        models.forEach((name) => this.addModel(connection.id, name, false));
      }
      this.useSomething();
    })();
    const { chat } = this.defaults();
    const talking = this.open().find(({ model }) => model.id === chat);
    if (talking) void this.keepLoaded(talking.connection, talking.model);
    const known = new Set(this.models().map(({ connection }) => connection));
    host
      .filter(({ id }) => !known.has(id))
      .forEach(({ id }) => {
        this.look(id).catch((error: unknown) => this.closed.signal.aborted || console.error(error instanceof ModelError ? error.message : error));
      });
  }

  close(): void {
    this.closed.abort();
  }

  private async check({ id, name }: Connection): Promise<void> {
    await this.checks.get(id)?.().catch(() => {
      throw new ModelError(`${name} can't be used at that address.`, false);
    });
  }

  private open(): Omit<Choice, 'why'>[] {
    const connections = new Map(this.connections().map((c) => [c.id, c]));
    return this.models()
      .filter(({ inUse }) => inUse)
      .map((model) => ({ model, connection: connections.get(model.connection)! }));
  }

  private lane({ id, slots }: Connection): Lane {
    const lane = this.lanes.get(id) ?? new Lane(slots);
    this.lanes.set(id, lane);
    return lane;
  }

  private isOllama({ id, url }: Connection): Promise<boolean> {
    const known = this.ollama.get(id);
    if (known) return known;
    const asked = isPrivate(url)
      ? fetch(`${base(url).replace(/\/v1$/, '')}/api/version`, { signal: AbortSignal.timeout(2_000) })
          .then(async (response) => response.ok && 'version' in ((await response.json()) as object))
          .catch(() => {
            this.ollama.delete(id);
            return false;
          })
      : Promise.resolve(false);
    this.ollama.set(id, asked);
    return asked;
  }

  /** An empty request loads it as it would be for a question, and changes only how long it stays. Later questions leave that as it is. */
  private async keepLoaded(connection: Connection, model: ModelInfo): Promise<void> {
    if (!this.keptLoaded.has(connection.id) || this.now() - (this.toldToStay.get(model.id) ?? -Infinity) < TOLD_FOR_MS) return;
    this.toldToStay.set(model.id, this.now());
    try {
      await this.check(connection);
      if (!(await this.isOllama(connection))) throw new Error('It keeps nothing loaded.');
      const response = await fetch(`${base(connection.url).replace(/\/v1$/, '')}/api/generate`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', ...(connection.key ? { authorization: `Bearer ${connection.key}` } : {}) },
        body: JSON.stringify({ model: model.name, keep_alive: -1, stream: false }),
        signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(LOAD_MS)]),
      });
      if (!response.ok) throw new Error(`It answered ${response.status}.`);
    } catch {
      // It answers all the same, only later. The next question asks again.
      this.toldToStay.delete(model.id);
    }
  }

  /** Ollama quietly drops the start of anything longer than it was loaded for, so find out how long that is. */
  private async learnContext({ url }: Connection, model: ModelInfo): Promise<void> {
    const response = await fetch(`${base(url).replace(/\/v1$/, '')}/api/ps`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
    const body = (await response?.json().catch(() => null)) as { models?: { name: string; context_length?: number }[] } | null;
    const loaded = body?.models?.find(({ name }) => name === model.name || name === `${model.name}:latest`)?.context_length;
    if (!loaded) return;
    this.learned.set(model.id, this.now());
    this.changeModel(model.id, { context: loaded });
  }
}

function base(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function isPrivate(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])|\.(local|lan|internal)$/.test(hostname);
  } catch {
    return false;
  }
}

/** A first guess from the name. It's there to be corrected. */
export function guessRating(name: string): number {
  if (/nano|tiny|flash-lite|[:-](0\.\d|1|1\.\d|2|3|4)b\b/i.test(name)) return 1;
  if (/mini|haiku|flash|small|[:-](7|8|9|12|14)b\b/i.test(name)) return 2;
  if (/opus|fable|ultra|\bpro\b|-pro|max/i.test(name)) return 5;
  if (/sonnet|gpt-[5-9]|gemini-[3-9]|large/i.test(name)) return 4;
  return 3;
}

function periodStart(period: Period, now: number): number {
  const date = new Date(now);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (period === 'day') return day;
  if (period === 'week') return day - ((date.getUTCDay() + 6) % 7) * 86_400_000;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function nextPeriod(period: Period, now: number): number {
  const start = periodStart(period, now);
  if (period === 'day') return start + 86_400_000;
  if (period === 'week') return start + 7 * 86_400_000;
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}
