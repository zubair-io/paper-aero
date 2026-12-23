import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink, RouterOutlet } from '@angular/router';
import { Conversation } from '../core/conversation';
import { Answer } from './answer';
import { Composer } from './composer';
import { toLines } from './lines';
import { Said } from './said';

const NEAR_END = 120;
const NEAR_START = 600;

@Component({
  selector: 'app-chat-page',
  imports: [Answer, Composer, RouterLink, RouterOutlet, Said],
  templateUrl: './chat-page.html',
  styleUrl: './chat-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatPage {
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  protected readonly conversation = inject(Conversation);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  private readonly composer = viewChild.required(Composer);

  /** A place in the conversation to open at, from search: /?at=120 */
  readonly at = input<string>();
  protected readonly lines = computed(() =>
    toLines(this.conversation.messages(), this.conversation.unsent(), new Date()),
  );
  protected readonly atEnd = signal(true);
  protected readonly marked = signal<string | null>(null);
  protected readonly overlay = signal(false);
  private loading = false;

  constructor() {
    this.conversation.start();
    afterRenderEffect(() => {
      this.lines();
      if (untracked(this.atEnd)) this.toEnd();
    });
    effect(() => {
      const ord = Number(this.at());
      if (this.at() && Number.isSafeInteger(ord) && this.conversation.opened())
        untracked(() => void this.goTo(ord));
    });
  }

  protected toEnd(): void {
    const { nativeElement: el } = this.scroller();
    el.scrollTop = el.scrollHeight;
    this.atEnd.set(true);
  }

  protected scrolled(): void {
    const { nativeElement: el } = this.scroller();
    this.atEnd.set(el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END);
    if (el.scrollTop < NEAR_START && this.conversation.more()) void this.loadEarlier();
  }

  protected resized(): void {
    if (this.atEnd()) this.toEnd();
  }

  protected said(): void {
    this.atEnd.set(true);
    if (this.at()) void this.router.navigate(['/']);
  }

  protected show(id: string): void {
    const element = this.scroller().nativeElement.querySelector<HTMLElement>(`[data-id="${id}"]`);
    if (!element) return;
    this.atEnd.set(false);
    element.scrollIntoView({ block: 'center' });
    this.marked.set(id);
    setTimeout(() => this.marked.update((now) => (now === id ? null : now)), 2_000);
  }

  protected async edit(id: string): Promise<void> {
    const entry = await this.conversation.takeBack(id);
    if (entry) this.composer().putBack(entry.message.text, entry.files);
  }

  private async goTo(ord: number): Promise<void> {
    this.atEnd.set(false);
    await this.conversation.loadBackTo(ord);
    const message = this.conversation.messages().find((m) => m.ord === ord);
    if (message) afterNextRender(() => this.show(message.id), { injector: this.injector });
  }

  private async loadEarlier(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    const { nativeElement: el } = this.scroller();
    try {
      await this.conversation.loadEarlier();
      const fromEnd = el.scrollHeight - el.scrollTop;
      afterNextRender(
        () => {
          el.scrollTop = el.scrollHeight - fromEnd;
          this.loading = false;
        },
        { injector: this.injector },
      );
    } catch {
      setTimeout(() => (this.loading = false), 3_000);
    }
  }
}
