import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApprovalCard } from '../chat/approval';
import { Asked } from '../chat/asked';
import { describeTime } from '../chat/lines';
import { Replies } from '../chat/replies';
import { isToReview, openingOf } from '../chat/turns';
import { countNeeding } from '../chat/work-state';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import type { Later, Worker } from '../core/types';
import { Close } from './close';
import { describeDue, describeRepeat, nameLater, readLaters } from './due';
import { Memory } from './memory';

const LATELY_MS = 3 * 86_400_000;
const MOST_OVER = 8;
const ACROSS = 3;
const MOST_LATER = 5;

/** Every task at once: what needs you first, then what is going on, then what finished lately. */
@Component({
  selector: 'aero-tasks',
  imports: [ApprovalCard, Asked, Close, Memory, Replies, RouterLink],
  templateUrl: './tasks.html',
  styleUrl: './tasks.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Tasks {
  protected readonly places = inject(Places);
  protected readonly conversation = inject(Conversation);
  protected readonly needing = computed(() =>
    this.conversation.busyWorkers().filter(({ state }) => state === 'needs_you'),
  );
  protected readonly reviews = computed(() => this.conversation.workers().filter(isToReview));
  protected readonly waitsForYou = computed(
    () => this.needing().length + this.conversation.unanswered().length + this.reviews().length,
  );
  protected readonly working = computed(() =>
    this.conversation.busyWorkers().filter(({ state }) => state === 'working'),
  );
  protected readonly waiting = computed(() =>
    this.conversation.busyWorkers().filter(({ state }) => state === 'queued'),
  );
  protected readonly laters = readLaters();
  protected readonly soonest = computed(() => this.laters().slice(0, MOST_LATER));
  protected readonly over = computed(() =>
    this.conversation
      .workers()
      .filter((worker) => (worker.ended ?? 0) > Date.now() - LATELY_MS && !isToReview(worker))
      .sort((a, b) => b.ended! - a.ended!)
      .slice(0, MOST_OVER),
  );
  protected readonly headline = computed(() => {
    const [needing, working] = [this.waitsForYou(), this.working().length + this.waiting().length];
    if (needing) return countNeeding(needing);
    if (working) return working === 1 ? 'One task going' : `${working} tasks going`;
    return 'Nothing going on';
  });

  /** Cards for as many as fit next to each other. More than that read faster as a list. */
  protected readonly asList = computed(() => this.waitsForYou() > ACROSS);

  protected readonly name = nameLater;
  protected readonly opening = openingOf;

  protected when({ due, repeat }: Later): string {
    return [describeDue(new Date(due), new Date()), repeat ? describeRepeat(repeat) : '']
      .filter(Boolean)
      .join(', ');
  }

  protected ended({ state, ended }: Worker): string {
    const how = state === 'done' ? 'Done' : state === 'failed' ? 'Failed' : 'Stopped';
    return `${how} · ${describeTime(new Date(ended!), new Date())}`;
  }
}
