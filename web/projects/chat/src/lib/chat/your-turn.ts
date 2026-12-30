import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { TurnCard } from './turn';
import { type Turn, verbFor } from './turns';
import { describeState } from './work-state';

const MOST_WORKING = 6;

/** Next to the conversation: everything that needs you, one of them open, and what is being worked on. */
@Component({
  selector: 'aero-your-turn',
  imports: [RouterLink, TurnCard],
  templateUrl: './your-turn.html',
  styleUrl: './your-turn.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class YourTurn {
  protected readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  readonly turns = input.required<Turn[]>();
  /** The one that is open. */
  readonly open = input.required<Turn | undefined>();
  readonly choose = output<string>();
  readonly own = output<Turn>();

  protected readonly others = computed(() => this.turns().filter(({ id }) => id !== this.open()?.id));
  protected readonly headline = computed(() => {
    const { length } = this.turns();
    return length ? `${length} ${length === 1 ? 'needs' : 'need'} you` : 'Nothing needs you';
  });
  protected readonly working = computed(() =>
    this.conversation.busyWorkers().filter(({ state }) => state !== 'needs_you'),
  );
  protected readonly shown = computed(() => this.working().slice(0, MOST_WORKING));
  protected readonly verbFor = verbFor;
  protected readonly describe = describeState;
}
