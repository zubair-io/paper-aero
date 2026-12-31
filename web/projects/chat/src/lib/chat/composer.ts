import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Conversation } from '../core/conversation';
import { keep } from '../core/keep';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import { MAIN, type FileInfo, type InFront } from '../core/types';
import { TalkLine } from '../voice/talk-line';
import { Talking } from '../voice/talking';
import type { Turn } from './turns';
import { FileCard } from './file-card';
import { isDocument, nameDocument, readPaste } from './paste';

const SAVE_AFTER_MS = 500;
const LOCAL = 'paper-aero.draft.';

@Component({
  selector: 'aero-composer',
  imports: [FileCard, TalkLine],
  templateUrl: './composer.html',
  styleUrl: './composer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:dragover)': 'over($event)',
    '(window:dragleave)': 'dropping.set(false)',
    '(window:drop)': 'drop($event)',
    '(window:pagehide)': 'saveNow()',
  },
})
export class Composer {
  private readonly http = inject(HttpClient);
  private readonly conversation = inject(Conversation);
  private readonly box = viewChild.required<ElementRef<HTMLTextAreaElement>>('box');
  private readonly places = inject(Places);
  protected readonly talking = inject(Talking);
  readonly place = input(MAIN);
  readonly placeholder = input('Say anything');
  readonly label = input('Message');
  /** What is open next to the conversation, which goes with what is said. */
  readonly inFront = input<InFront | null>(null);
  /** What your next words answer, when they aren't for the conversation. */
  readonly to = input<Turn | null>(null);
  readonly dropped = output<void>();
  readonly said = output<void>();
  readonly resized = output<void>();

  /** A talk is with the conversation, so a worker's box has none. */
  protected readonly mayTalk = computed(() => this.talking.voice !== undefined && this.place() === MAIN);
  protected readonly text = signal('');
  protected readonly files = signal<FileInfo[]>([]);
  protected readonly arriving = signal<ReadonlySet<string>>(new Set());
  protected readonly problem = signal<string | null>(null);
  protected readonly dropping = signal(false);
  protected readonly ready = computed(() => this.text().trim().length > 0 || this.files().length > 0);
  private readonly touch = matchMedia('(pointer: coarse)').matches;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsaved = false;
  /** What this browser kept from last time is back in the box. */
  readonly restored = signal(false);

  constructor() {
    afterNextRender(() => {
      this.restore();
      this.restored.set(true);
    });
    effect(() => {
      const draft = this.conversation.draft(this.place());
      if (!draft.from || draft.from === this.conversation.window) return;
      untracked(() => {
        if (this.unsaved) return;
        this.text.set(draft.text);
        this.files.set(draft.files);
      });
    });
    afterRenderEffect(() => {
      this.files();
      this.problem();
      this.talking.problem();
      const { nativeElement: box } = this.box();
      if (box.value !== this.text()) box.value = this.text();
      box.style.height = 'auto';
      box.style.height = `${box.scrollHeight}px`;
      this.resized.emit();
    });
  }

  /** Not on a phone, where it would bring the keyboard up. */
  focus(): void {
    if (!this.touch) this.box().nativeElement.focus();
  }

  /** You pressed something to write here, so the keyboard may come up. */
  take(): void {
    this.box().nativeElement.focus();
  }

  putBack(text: string, files: FileInfo[]): void {
    this.text.update((now) => [text, now].filter(Boolean).join('\n\n'));
    this.files.update((now) => [...files, ...now]);
    this.changed();
    this.box().nativeElement.focus();
  }

  protected talk(): void {
    this.talking.begin();
    this.focus();
  }

  protected typed(): void {
    this.text.set(this.box().nativeElement.value);
    this.changed();
  }

  protected key(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || this.touch) return;
    event.preventDefault();
    void this.send();
  }

  protected paste(event: ClipboardEvent): void {
    const data = event.clipboardData;
    if (!data) return;
    const text = readPaste(data);
    if (data.files.length && !text) {
      event.preventDefault();
      void this.add([...data.files]);
      return;
    }
    if (!text) return;
    event.preventDefault();
    if (isDocument(text)) {
      void this.add([new File([text], nameDocument(text), { type: 'text/markdown' })]);
      return;
    }
    // execCommand is the only insertion that keeps the browser's own Undo working.
    if (!document.execCommand('insertText', false, text)) {
      const { nativeElement: box } = this.box();
      box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end');
      this.typed();
    }
  }

  protected picked(event: Event): void {
    const input = event.target as HTMLInputElement;
    void this.add([...(input.files ?? [])]);
    input.value = '';
  }

  /** Another page is on top, with a box of its own. */
  private get covered(): boolean {
    return this.box().nativeElement.closest('[inert]') !== null;
  }

  protected over(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes('Files') || this.covered) return;
    event.preventDefault();
    this.dropping.set(true);
  }

  protected drop(event: DragEvent): void {
    this.dropping.set(false);
    if (!event.dataTransfer?.files.length || this.covered) return;
    event.preventDefault();
    void this.add([...event.dataTransfer.files]);
  }

  protected remove(id: string): void {
    this.files.update((files) => files.filter((file) => file.id !== id));
    void keep.dropFile(id);
    this.changed();
  }

  protected async send(): Promise<void> {
    if (!this.ready()) return;
    const text = this.text().trim();
    const files = this.files();
    const inFront = this.inFront();
    const to = this.to();
    this.text.set('');
    this.files.set([]);
    this.problem.set(null);
    this.said.emit();
    try {
      const id = await this.conversation.say(
        text,
        files,
        to?.worker?.id ?? this.place(),
        to ? (to.asked ? { answers: to.asked.id } : {}) : { inFront },
      );
      if (to) this.dropped.emit();
      if (this.mayTalk() && !to?.worker) this.talking.follow(id);
      this.changed();
      this.saveNow();
    } catch {
      this.putBack(text, files);
      this.problem.set("This browser couldn't keep the message, so it wasn't sent.");
    }
  }

  protected saveNow(): void {
    clearTimeout(this.timer);
    if (!this.unsaved) return;
    const draft = {
      text: this.text(),
      files: this.files().map(({ id }) => id),
      from: this.conversation.window,
      place: this.place(),
    };
    firstValueFrom(this.http.put(this.places.api('/draft'), draft)).then(
      () => {
        if (draft.text !== this.text() || draft.files.length !== this.files().length) return;
        this.unsaved = false;
        localStorage.removeItem(LOCAL + this.place());
      },
      () => {
        this.timer = setTimeout(() => this.saveNow(), 5_000);
      },
    );
  }

  private async add(files: File[]): Promise<void> {
    this.problem.set(null);
    for (const file of files) {
      const id = crypto.randomUUID();
      const photo = file.type.startsWith('image/');
      const info: FileInfo = {
        id,
        name: file.name,
        kind: photo ? 'photo' : 'document',
        mime: file.type,
        bytes: file.size,
        pages: null,
      };
      try {
        await keep.file({ id, name: file.name, mime: file.type, blob: file });
      } catch {
        this.problem.set(`This browser has no room for ${file.name}.`);
        continue;
      }
      this.files.update((list) => [...list, info]);
      this.arriving.update((set) => new Set(set).add(id));
      void this.upload(id);
    }
    this.box().nativeElement.focus();
  }

  private async upload(id: string): Promise<void> {
    try {
      const info = await this.conversation.upload(id);
      if (info) this.files.update((list) => list.map((file) => (file.id === id ? info : file)));
    } catch (error) {
      const refused = error instanceof HttpErrorResponse && [413, 415].includes(error.status);
      if (refused && this.files().some((file) => file.id === id)) {
        this.remove(id);
        this.problem.set(reason(error, "I can't read that file."));
      }
    } finally {
      this.arriving.update((set) => new Set([...set].filter((other) => other !== id)));
      this.changed();
    }
  }

  private changed(): void {
    this.unsaved = true;
    localStorage.setItem(LOCAL + this.place(), JSON.stringify({ text: this.text(), files: this.files() }));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.saveNow(), SAVE_AFTER_MS);
  }

  private restore(): void {
    const saved = localStorage.getItem(LOCAL + this.place());
    if (!saved) return;
    const { text, files } = JSON.parse(saved) as { text: string; files: FileInfo[] };
    this.text.set(text);
    this.files.set(files);
    this.unsaved = true;
    this.changed();
    files.forEach(({ id }) => void this.upload(id));
  }
}
