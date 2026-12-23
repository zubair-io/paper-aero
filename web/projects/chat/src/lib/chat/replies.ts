import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { Conversation } from '../core/conversation';
import type { Worker } from '../core/types';

/** Short answers to a worker's question. What you press is said to that worker. */
@Component({
  selector: 'aero-replies',
  template: `@if (open()) {
    @for (reply of worker().replies; track reply) {
      <button type="button" (click)="say(reply)">{{ reply }}</button>
    }
  }`,
  styles: `
    :host {
      display: flex;
      flex-wrap: wrap;
      gap: 0 28px;
    }
    button {
      min-height: 44px;
      font: 700 16px / 22px var(--transit-sans-family);
      color: var(--transit-ink-2);
    }
    button:first-child {
      color: var(--accent);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'group', '[attr.aria-label]': '"Answer " + worker().title', '[hidden]': '!open()' },
})
export class Replies {
  private readonly conversation = inject(Conversation);
  readonly worker = input.required<Worker>();
  private readonly answered = signal<string | null>(null);
  protected readonly open = computed(() => {
    const { state, asks, replies } = this.worker();
    return state === 'needs_you' && replies.length > 0 && this.answered() !== asks;
  });

  protected say(reply: string): void {
    const { id, asks } = this.worker();
    this.answered.set(asks);
    this.conversation.say(reply, [], id).catch(() => this.answered.set(null));
  }
}
