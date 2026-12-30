import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { Conversation } from '../core/conversation';
import { reason } from '../core/reason';
import type { Unanswered } from '../core/types';

/** A place to answer what Chat asked a while ago, or to let the work go. */
@Component({
  selector: 'aero-asked',
  template: `<form (submit)="$event.preventDefault(); answer(words.value)">
      <input
        #words
        type="text"
        autocomplete="off"
        placeholder="Your answer"
        [attr.aria-label]="question().asks"
        (input)="typed.set(!!words.value.trim())"
      />
      @if (typed()) {
        <button type="submit" class="send">Send</button>
      } @else {
        <button type="button" (click)="leave()">Leave it</button>
      }
    </form>
    @if (problem(); as said) {
      <p role="alert">{{ said }}</p>
    }`,
  styles: `
    form {
      display: flex;
      align-items: center;
      gap: 16px;
      margin-top: 0;
    }
    input {
      flex: 1;
      min-width: 0;
      height: 44px;
      padding: 0 14px;
      border: 0;
      border-radius: 10px;
      background: var(--transit-float);
      color: var(--transit-ink-1);
      font: var(--transit-body-font);
    }
    input::placeholder {
      color: var(--transit-ink-3);
    }
    button {
      min-height: 44px;
      font: 700 16px / 22px var(--transit-sans-family);
      color: var(--transit-ink-2);
    }
    .send {
      color: var(--transit-ink-1);
    }
    p {
      margin: 8px 0 0;
      color: var(--transit-ink-2);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Asked {
  private readonly conversation = inject(Conversation);
  readonly question = input.required<Unanswered>();
  protected readonly typed = signal(false);
  protected readonly problem = signal<string | null>(null);

  protected answer(words: string): void {
    const text = words.trim();
    if (text) void this.conversation.say(text, [], undefined, { answers: this.question().id });
  }

  protected leave(): void {
    this.conversation
      .leave(this.question().id)
      .catch((error: unknown) => this.problem.set(reason(error, 'That didn’t work. Try again.')));
  }
}
