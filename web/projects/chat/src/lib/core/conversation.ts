import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { computed, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom, type Subscription } from 'rxjs';
import { groupBy } from './group';
import { Places } from './host';
import { keep, type Unsent } from './keep';
import { reason } from './reason';
import { updatesFrom } from './stream';
import {
  MAIN,
  type Draft,
  type FileInfo,
  type InFront,
  type Message,
  type Unanswered,
  type Update,
  type Role,
  Worker,
} from './types';

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

export interface NotSent {
  message: Unsent;
  files: FileInfo[];
  problem: string | null;
}

interface Opened {
  rev: number;
  messages: Message[];
  draft: Draft;
  more: boolean;
  workers: Worker[];
  unanswered: Unanswered[];
}

const NO_DRAFT = { text: '', files: [], rev: 0, from: '' };
const BUSY = new Set<Worker['state']>(['queued', 'working', 'needs_you']);

/** The one conversation and its workers' own, kept in step with the server. */
@Injectable({ providedIn: 'root' })
export class Conversation {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly byId = signal<ReadonlyMap<string, Message>>(new Map());
  private readonly workersById = signal<ReadonlyMap<string, Worker>>(new Map());
  private readonly drafts = signal<ReadonlyMap<string, Draft & { from: string }>>(new Map());
  private readonly morePlaces = signal<ReadonlySet<string>>(new Set());
  private readonly openPlaces = signal<ReadonlySet<string>>(new Set());
  private stream: Subscription | null = null;
  private rev = 0;
  private failures = 0;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private sending = false;
  private started = false;

  /** Tells this browser window's own draft changes apart from another device's. */
  readonly window = crypto.randomUUID();
  readonly connected = signal(false);
  readonly unsent = signal<NotSent[]>([]);
  /** Goes up whenever a note was kept, changed or forgotten. */
  readonly notesChanged = signal(0);
  readonly connectedChanged = signal(0);
  readonly latersChanged = signal(0);
  /** Goes up whenever an answer was built from something new. */
  readonly mindChanged = signal(0);
  private readonly questions = signal<Unanswered[]>([]);
  /** What Chat asked and still waits for, without the ones your answer is on its way to. */
  readonly unanswered = computed(() => {
    const underway = new Set(
      this.unsent().flatMap(({ message, problem }) => (problem ? [] : (message.answers ?? []))),
    );
    return this.questions().filter(({ id }) => !underway.has(id));
  });
  readonly workers = computed(() => [...this.workersById().values()].sort((a, b) => a.number - b.number));
  readonly busyWorkers = computed(() => this.workers().filter(({ state }) => BUSY.has(state)));
  private readonly sorted = computed(() => {
    const shown = [...this.byId().values()]
      .filter(({ state }) => state !== 'replaced')
      .sort((a, b) => a.ord - b.ord);
    return groupBy(shown, ({ place }) => place);
  });

  messages(place = MAIN): Message[] {
    return this.sorted().get(place) ?? [];
  }

  opened(place = MAIN): boolean {
    return this.openPlaces().has(place);
  }

  more(place = MAIN): boolean {
    return this.morePlaces().has(place);
  }

  draft(place = MAIN): Omit<Draft & { from: string }, 'place'> {
    return this.drafts().get(place) ?? NO_DRAFT;
  }

  worker(id: string): Worker | undefined {
    return this.workersById().get(id);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    addEventListener('online', () => this.wake());
    document.addEventListener(
      'visibilitychange',
      () => document.visibilityState === 'visible' && this.wake(),
    );
    void this.restoreUnsent();
    void this.open();
  }

  /** Brings in a worker's own conversation when someone goes there. */
  async visit(place: string): Promise<void> {
    if (this.opened(place)) return;
    const all = await firstValueFrom(this.http.get<Opened>(this.places.api('/open'), { params: { place } }));
    this.fill(place, all);
  }

  message(id: string): Message | undefined {
    return this.byId().get(id);
  }

  /** Sends a message, and returns its id. */
  async say(
    text: string,
    files: FileInfo[],
    place = MAIN,
    {
      spoken = false,
      heard,
      answers,
      inFront,
    }: { spoken?: boolean; heard?: Unsent['heard']; answers?: string; inFront?: InFront | null } = {},
  ): Promise<string> {
    const message: Unsent = {
      id: crypto.randomUUID(),
      place,
      text,
      files: files.map(({ id }) => id),
      at: Date.now(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(spoken ? { spoken } : {}),
      ...(heard ? { heard } : {}),
      ...(answers ? { answers } : {}),
      ...(inFront ? { inFront } : {}),
    };
    await keep.message(message);
    this.unsent.update((list) => [...list, { message, files, problem: null }]);
    void this.sendAll();
    return message.id;
  }

  /** Takes back a message the server wouldn't accept. */
  async takeBack(id: string): Promise<NotSent | undefined> {
    const entry = this.unsent().find(({ message }) => message.id === id);
    await keep.dropMessage(id);
    this.unsent.update((list) => list.filter(({ message }) => message.id !== id));
    return entry;
  }

  stop(question: string): Promise<unknown> {
    return firstValueFrom(this.http.post(this.places.api(`/messages/${question}/stop`), {}));
  }

  again(question: string): Promise<unknown> {
    const { timeZone: tz } = Intl.DateTimeFormat().resolvedOptions();
    return firstValueFrom(this.http.post(this.places.api(`/messages/${question}/again`), { tz }));
  }

  /** Lets go of a question, and of the work that waited for it. */
  async leave(question: string): Promise<void> {
    await firstValueFrom(this.http.post(this.places.api(`/unanswered/${question}/drop`), {}));
    this.settled(question);
  }

  changeWorker(id: string, action: 'stop' | 'again'): Promise<unknown> {
    return firstValueFrom(this.http.post(this.places.api(`/workers/${id}/${action}`), {}));
  }

  /** You looked at what it made, so it no longer waits for you. */
  reviewed(id: string): Promise<unknown> {
    return firstValueFrom(this.http.post(this.places.api(`/workers/${id}/reviewed`), {}));
  }

  /** Holds one worker to less than is set, or takes that back. */
  holdWorker({ id, roleSet }: Worker, role: Role): Promise<unknown> {
    return firstValueFrom(
      this.http.put(this.places.api(`/workers/${id}/role`), { role: role === roleSet ? null : role }),
    );
  }

  async loadEarlier(place = MAIN): Promise<void> {
    const first = this.messages(place)[0];
    if (!first || !this.more(place)) return;
    await this.loadPage(place, { before: first.ord });
  }

  async loadBackTo(ord: number, place = MAIN): Promise<void> {
    const first = this.messages(place)[0];
    if (!first || first.ord <= ord) return;
    await this.loadPage(place, { before: first.ord, from: ord });
  }

  /** Sends a file ahead of its message. The device keeps it until the server has it. */
  async upload(id: string): Promise<FileInfo | null> {
    const held = await keep.heldFile(id);
    if (!held) return null;
    const info = await firstValueFrom(
      this.http.put<FileInfo>(this.places.api(`/files/${id}`), held.blob, {
        params: { name: held.name },
        headers: { 'content-type': held.mime || 'application/octet-stream' },
      }),
    );
    await keep.dropFile(id);
    return info;
  }

  private async loadPage(place: string, params: Record<string, number>): Promise<void> {
    const page = await firstValueFrom(
      this.http.get<{ messages: Message[]; more: boolean }>(this.places.api('/messages'), {
        params: { ...params, place },
      }),
    );
    this.put(page.messages);
    this.setMore(place, page.more);
  }

  private settled(question: string): void {
    this.questions.update((list) => list.filter(({ id }) => id !== question));
  }

  private setMore(place: string, more: boolean): void {
    this.morePlaces.update(
      (set) => new Set(more ? [...set, place] : [...set].filter((other) => other !== place)),
    );
  }

  private fill(place: string, all: Opened): void {
    this.put(all.messages);
    this.putWorkers(all.workers);
    this.setMore(place, all.more);
    this.drafts.update((map) => new Map(map).set(place, { ...all.draft, from: 'server' }));
    this.openPlaces.update((set) => new Set(set).add(place));
  }

  private async restoreUnsent(): Promise<void> {
    const kept = await keep.messages();
    const entries = await Promise.all(
      kept.map(async (message) => ({
        message,
        files: (await Promise.all(message.files.map((id) => keep.heldFile(id)))).flatMap(
          (file): FileInfo[] =>
            file
              ? [
                  {
                    id: file.id,
                    name: file.name,
                    mime: file.mime,
                    kind: file.mime.startsWith('image/') ? 'photo' : 'document',
                    bytes: file.blob.size,
                    pages: null,
                  },
                ]
              : [],
        ),
        problem: null,
      })),
    );
    this.unsent.update((list) => [
      ...entries.filter((e) => !list.some((l) => l.message.id === e.message.id)),
      ...list,
    ]);
    void this.sendAll();
  }

  private async sendAll(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      for (let failures = 0; ;) {
        const next = this.unsent().find(({ problem }) => problem === null);
        if (!next) return;
        const result = await this.send(next);
        if (result === 'later') {
          await this.pause(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!);
          if (!this.places.host.signedIn()) return;
          continue;
        }
        failures = 0;
        if (result === 'sent') await this.takeBack(next.message.id);
        else {
          this.unsent.update((list) =>
            list.map((entry) =>
              entry.message.id === next.message.id ? { ...entry, problem: result.problem } : entry,
            ),
          );
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private async send({ message }: NotSent): Promise<'sent' | 'later' | { problem: string }> {
    try {
      for (const id of message.files) await this.upload(id);
      const { id, place = MAIN, text, files, tz, spoken, heard, answers, inFront } = message;
      const body = {
        id,
        place,
        text,
        files,
        tz,
        ...(spoken ? { spoken } : {}),
        ...(heard ? { heard } : {}),
        ...(answers ? { answers } : {}),
        ...(inFront ? { inFront } : {}),
      };
      this.put([await firstValueFrom(this.http.post<Message>(this.places.api('/messages'), body))]);
      if (answers) this.settled(answers);
      return 'sent';
    } catch (error) {
      const status = error instanceof HttpErrorResponse ? error.status : 0;
      if (status === 0 || status === 401 || status === 429 || status >= 500) return 'later';
      return { problem: reason(error, "The server wouldn't take this message.") };
    }
  }

  private wakeSender: (() => void) | null = null;

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakeSender = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeSender = done;
    });
  }

  /** Phones cut connections quietly while the screen is off, so coming back always reconnects. */
  private wake(): void {
    this.failures = 0;
    this.wakeSender?.();
    if (!this.places.host.signedIn()) return;
    if (this.opened()) this.listen();
    else void this.open();
  }

  private async open(): Promise<void> {
    clearTimeout(this.reconnect);
    try {
      const all = await firstValueFrom(this.http.get<Opened>(this.places.api('/open')));
      this.rev = all.rev;
      this.fill(MAIN, all);
      this.questions.set(all.unanswered);
      this.listen();
    } catch {
      this.tryLater(() => void this.open());
    }
  }

  private listen(): void {
    clearTimeout(this.reconnect);
    this.stream?.unsubscribe();
    const url = `${this.places.api('/updates')}?after=${this.rev}&ngsw-bypass=yes`;
    this.stream = updatesFrom(this.http, url).subscribe({
      next: (update) => this.take(update),
      error: () => this.dropped(),
      complete: () => this.listen(),
    });
  }

  private dropped(): void {
    this.connected.set(false);
    this.places.host.lost?.();
    this.tryLater(() => this.listen());
  }

  private tryLater(act: () => void): void {
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(act, RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]);
  }

  private take(update: Update): void {
    switch (update.type) {
      case 'message':
        this.rev = Math.max(this.rev, update.message.rev);
        this.put([update.message]);
        break;
      case 'words': {
        const message = this.byId().get(update.id);
        if (!message) break;
        if (message.text.length === update.from) this.put([{ ...message, text: message.text + update.text }]);
        else {
          this.rev = Math.min(this.rev, message.rev - 1);
          this.listen();
        }
        break;
      }
      case 'draft':
        this.rev = Math.max(this.rev, update.draft.rev);
        this.drafts.update((map) =>
          new Map(map).set(update.draft.place, { ...update.draft, from: update.device }),
        );
        break;
      case 'worker':
        this.rev = Math.max(this.rev, update.worker.rev);
        this.putWorkers([update.worker]);
        break;
      case 'part': {
        const worker = this.worker(update.worker);
        const part = worker?.parts[update.position];
        if (!worker || !part || part.text.length < update.from) break;
        const text = part.text.slice(0, update.from) + update.text;
        this.putWorkers([
          { ...worker, parts: worker.parts.map((p) => (p === part ? { ...part, text } : p)) },
        ]);
        break;
      }
      case 'unanswered':
        this.questions.set(update.questions);
        break;
      case 'mind':
        this.mindChanged.update((n) => n + 1);
        break;
      case 'notes':
        this.notesChanged.update((n) => n + 1);
        break;
      case 'connected':
        this.connectedChanged.update((n) => n + 1);
        break;
      case 'laters':
        this.latersChanged.update((n) => n + 1);
        break;
      case 'now':
        this.rev = update.rev;
        this.failures = 0;
        this.connected.set(true);
        // What was set, cancelled or due while the connection was gone isn’t told again.
        this.latersChanged.update((n) => n + 1);
    }
  }

  private putWorkers(workers: Worker[]): void {
    if (!workers.length) return;
    this.workersById.update((known) => new Map([...known, ...workers.map((w) => [w.id, w] as const)]));
  }

  private put(messages: Message[]): void {
    if (!messages.length) return;
    this.byId.update((known) => new Map([...known, ...messages.map((m) => [m.id, m] as const)]));
  }
}
