import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { isToReview } from '../chat/turns';
import { describeState } from '../chat/work-state';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { Close } from './close';
import { readLaters } from './due';
import { Memory } from './memory';

const MOST_SHOWN = 3;
/** All that need you show, up to here. */
const MOST_NEEDING = 6;

/** Next to the conversation: what Chat has in mind, and your tasks in short. */
@Component({
  selector: 'aero-mind-panel',
  imports: [Close, Memory, RouterLink],
  templateUrl: './mind-panel.html',
  styleUrl: './mind-panel.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MindPanel {
  protected readonly places = inject(Places);
  protected readonly conversation = inject(Conversation);
  protected readonly laters = readLaters();
  /** What needs you, then what is going on, then what waits its turn. */
  protected readonly tasks = computed(() => {
    const asked = this.conversation.unanswered().map(({ id, ord, title, asks }) => ({
      id,
      title,
      about: asks,
      state: 'needs_you',
      to: this.places.to(),
      query: { at: ord },
    }));
    const working = this.conversation.busyWorkers().map((worker) => ({
      id: worker.id,
      title: worker.title,
      about: worker.asks ?? describeState(worker),
      state: worker.state as string,
      to: this.places.to('work', worker.id),
      query: {},
    }));
    const reviews = this.conversation
      .workers()
      .filter(isToReview)
      .map((worker) => ({
        id: worker.id,
        title: worker.title,
        about: 'Ready for your review',
        state: 'needs_you',
        to: this.places.to('work', worker.id),
        query: {},
      }));
    const inOrder = ['needs_you', 'working', 'queued'];
    return [...asked, ...working, ...reviews].sort(
      (a, b) => inOrder.indexOf(a.state) - inOrder.indexOf(b.state),
    );
  });
  protected readonly shown = computed(() =>
    this.tasks().slice(0, Math.max(MOST_SHOWN, Math.min(this.needing(), MOST_NEEDING))),
  );
  protected readonly needing = computed(
    () => this.tasks().filter(({ state }) => state === 'needs_you').length,
  );
}
