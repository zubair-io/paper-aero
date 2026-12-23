import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { computed, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { keep, type Unsent } from './keep';
import { reason, Session } from './session';
import type { Draft, FileInfo, Message, Update } from './types';

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

export interface NotSent {
  message: Unsent;
  files: FileInfo[];
  problem: string | null;
}

/** The one conversation, kept in step with the server. */
@Injectable({ providedIn: 'root' })
export class Conversation {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly byId = signal<ReadonlyMap<string, Message>>(new Map());
  private stream: EventSource | null = null;
  private rev = 0;
  private failures = 0;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private sending = false;
  private started = false;

  /** Tells this browser window's own draft changes apart from another device's. */
  readonly window = crypto.randomUUID();
  readonly opened = signal(false);
  readonly connected = signal(false);
  readonly more = signal(false);
  readonly unsent = signal<NotSent[]>([]);
  readonly draft = signal<Draft & { from: string }>({ text: '', files: [], rev: 0, from: '' });
  readonly messages = computed(() =>
    [...this.byId().values()].filter(({ state }) => state !== 'replaced').sort((a, b) => a.ord - b.ord),
  );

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

  message(id: string): Message | undefined {
    return this.byId().get(id);
  }

  async say(text: string, files: FileInfo[]): Promise<void> {
    const message: Unsent = {
      id: crypto.randomUUID(),
      text,
      files: files.map(({ id }) => id),
      at: Date.now(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    await keep.message(message);
    this.unsent.update((list) => [...list, { message, files, problem: null }]);
    void this.sendAll();
  }

  /** Takes back a message the server wouldn't accept. */
  async takeBack(id: string): Promise<NotSent | undefined> {
    const entry = this.unsent().find(({ message }) => message.id === id);
    await keep.dropMessage(id);
    this.unsent.update((list) => list.filter(({ message }) => message.id !== id));
    return entry;
  }

  stop(question: string): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/messages/${question}/stop`, {}));
  }

  again(question: string): Promise<unknown> {
    const { timeZone: tz } = Intl.DateTimeFormat().resolvedOptions();
    return firstValueFrom(this.http.post(`/api/messages/${question}/again`, { tz }));
  }

  async loadEarlier(): Promise<void> {
    const first = this.messages()[0];
    if (!first || !this.more()) return;
    await this.loadPage(`/api/messages?before=${first.ord}`);
  }

  async loadBackTo(ord: number): Promise<void> {
    const first = this.messages()[0];
    if (!first || first.ord <= ord) return;
    await this.loadPage(`/api/messages?before=${first.ord}&from=${ord}`);
  }

  /** Sends a file ahead of its message. The device keeps it until the server has it. */
  async upload(id: string): Promise<FileInfo | null> {
    const held = await keep.heldFile(id);
    if (!held) return null;
    const info = await firstValueFrom(
      this.http.put<FileInfo>(`/api/files/${id}`, held.blob, {
        params: { name: held.name },
        headers: { 'content-type': held.mime || 'application/octet-stream' },
      }),
    );
    await keep.dropFile(id);
    return info;
  }

  private async loadPage(url: string): Promise<void> {
    const page = await firstValueFrom(this.http.get<{ messages: Message[]; more: boolean }>(url));
    this.put(page.messages);
    this.more.set(page.more);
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
          if (this.session.state() !== 'in') return;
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
      const { id, text, files, tz } = message;
      this.put([await firstValueFrom(this.http.post<Message>('/api/messages', { id, text, files, tz }))]);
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
    if (this.session.state() !== 'in') return;
    if (this.opened()) this.listen();
    else void this.open();
  }

  private async open(): Promise<void> {
    clearTimeout(this.reconnect);
    try {
      const all = await firstValueFrom(
        this.http.get<{ rev: number; messages: Message[]; draft: Draft; more: boolean }>('/api/open'),
      );
      this.rev = all.rev;
      this.put(all.messages);
      this.more.set(all.more);
      this.draft.set({ ...all.draft, from: 'server' });
      this.opened.set(true);
      this.listen();
    } catch {
      this.tryLater(() => void this.open());
    }
  }

  private listen(): void {
    clearTimeout(this.reconnect);
    this.stream?.close();
    const stream = new EventSource(`/api/updates?after=${this.rev}`);
    this.stream = stream;
    stream.onmessage = ({ data }: MessageEvent<string>) => this.take(JSON.parse(data) as Update);
    stream.onerror = () => {
      if (this.stream !== stream) return;
      stream.close();
      this.connected.set(false);
      void this.session.check();
      this.tryLater(() => this.listen());
    };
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
        this.draft.set({ ...update.draft, from: update.device });
        break;
      case 'now':
        this.rev = update.rev;
        this.failures = 0;
        this.connected.set(true);
    }
  }

  private put(messages: Message[]): void {
    if (!messages.length) return;
    this.byId.update((known) => new Map([...known, ...messages.map((m) => [m.id, m] as const)]));
  }
}
