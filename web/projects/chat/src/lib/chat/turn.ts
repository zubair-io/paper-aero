import {
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import { ApprovalCard } from './approval';
import { Replies } from './replies';
import { openingOf, type Turn, verbFor } from './turns';

/** From here on a question is a paragraph, and no longer set large. */
const LARGE = 110;

/** One thing that is yours to do: what it's about, the question, and what you can say to it. */
@Component({
  selector: 'aero-turn',
  imports: [ApprovalCard, Replies, RouterLink],
  templateUrl: './turn.html',
  styleUrl: './turn.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.data-turn]': 'turn().id', '[class.tight]': 'tight()' },
})
export class TurnCard {
  protected readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  readonly turn = input.required<Turn>();
  /** Above the message box there is less room. */
  readonly tight = input(false, { transform: booleanAttribute });
  /** Its own page is open, so there's no link to it. */
  readonly inside = input(false, { transform: booleanAttribute });
  /** You'd rather say something else to it than what the buttons do. */
  readonly own = output<Turn>();

  protected readonly verb = computed(() => verbFor(this.turn()));
  protected readonly isLong = computed(() => this.turn().question.length > LARGE);
  protected readonly review = computed(() => {
    const { worker } = this.turn();
    return worker?.state === 'done' ? worker.review : null;
  });
  protected readonly opening = computed(() => openingOf(this.review()?.name ?? ''));
  /** With nothing to press, answering in words is the first thing to do. */
  protected readonly onlyWords = computed(() => {
    const { worker } = this.turn();
    return !this.review() && !worker?.approval && !worker?.replies.length;
  });
  protected readonly problem = signal('');

  protected leave(): void {
    this.attempt(this.conversation.leave(this.turn().id));
  }

  protected reviewed(): void {
    this.attempt(this.conversation.reviewed(this.turn().id));
  }

  private attempt(act: Promise<unknown>): void {
    this.problem.set('');
    act.catch((error: unknown) => this.problem.set(reason(error, 'That didn’t get through. Try again.')));
  }
}
