import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Answer } from '../chat/answer';
import { Composer } from '../chat/composer';
import { describeTime, toLines } from '../chat/lines';
import { Markdown } from '../chat/markdown';
import { Said } from '../chat/said';
import { Shown } from '../chat/shown';
import { TurnCard } from '../chat/turn';
import { toTurns } from '../chat/turns';
import { describeState } from '../chat/work-state';
import { Conversation } from '../core/conversation';
import { mayOf, upTo } from '../core/roles';
import type { Role, Worker } from '../core/types';
import { Close } from './close';

const NEAR_END = 120;

/** One worker: what it was asked, what it has written, and a conversation about it. */
@Component({
  selector: 'aero-work',
  imports: [Answer, Close, Composer, Markdown, Said, Shown, TurnCard],
  templateUrl: './work.html',
  styleUrl: './work.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Work {
  protected readonly conversation = inject(Conversation);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  protected readonly composer = viewChild(Composer);
  readonly id = input.required<string>();
  /** A place in this conversation to open at, from search. */
  readonly at = input<string>();

  protected readonly worker = computed(() => this.conversation.worker(this.id()));
  /** What it waits for you to do. */
  protected readonly turn = computed(() => {
    const worker = this.worker();
    return worker && toTurns([worker], [])[0];
  });
  protected readonly state = computed(() => {
    const worker = this.worker();
    return worker ? describeState(worker) : '';
  });
  /** Its result in the main conversation, when that has photos under it. */
  protected readonly answer = computed(() => {
    const said = this.conversation
      .messages()
      .filter(({ worker }) => worker === this.id())
      .at(-1);
    return said?.pictures?.length ? said : null;
  });
  protected readonly busy = computed(() =>
    ['queued', 'working', 'needs_you'].includes(this.worker()?.state ?? ''),
  );
  protected readonly started = computed(() => describeTime(new Date(this.worker()?.at ?? 0), new Date()));
  /** The first message is the task, which has a place of its own at the top. */
  protected readonly lines = computed(() => {
    const unsent = this.conversation.unsent().filter(({ message }) => message.place === this.id());
    return toLines(this.conversation.messages(this.id()), unsent, [], new Date()).slice(1);
  });
  protected readonly mayOf = mayOf;
  protected readonly upTo = upTo;
  protected readonly gone = signal(false);
  protected readonly copied = signal(false);
  private followEnd = false;

  constructor() {
    effect(() => {
      const id = this.id();
      untracked(() => this.conversation.visit(id).catch(() => this.gone.set(!this.worker())));
    });
    afterRenderEffect(() => {
      this.lines();
      if (this.followEnd) this.toEnd();
    });
  }

  protected scrolled(): void {
    const { nativeElement: el } = this.scroller();
    if (el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_END) this.followEnd = false;
  }

  protected said(): void {
    this.followEnd = true;
    this.toEnd();
  }

  protected resized(): void {
    if (this.followEnd) this.toEnd();
  }

  protected hold(work: Worker, role: string): void {
    void this.conversation.holdWorker(work, role as Role);
  }

  protected async copy(): Promise<void> {
    const { title, parts, basis, state, summary } = this.worker()!;
    const short = state === 'done' && summary && parts.length > 1 ? [summary] : [];
    const body = parts.map((part) => (parts.length > 1 ? `## ${part.title}\n\n${part.text}` : part.text));
    await navigator.clipboard.writeText(
      [`# ${title}`, ...short, ...body, ...(basis ? [`---\n\n${basis}`] : [])].join('\n\n'),
    );
    this.copied.set(true);
    setTimeout(() => this.copied.set(false), 2_000);
  }

  private toEnd(): void {
    const { nativeElement: el } = this.scroller();
    el.scrollTop = el.scrollHeight;
  }
}
