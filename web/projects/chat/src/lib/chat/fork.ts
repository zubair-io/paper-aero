import { booleanAttribute, ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import type { Worker } from '../core/types';
import { ApprovalCard } from './approval';
import { Replies } from './replies';
import { describeState } from './work-state';

/** Work that left the conversation: a line from the answer above to each worker, which you can open. */
@Component({
  selector: 'aero-fork',
  imports: [ApprovalCard, Replies, RouterLink],
  template: `<ul>
    @for (worker of workers(); track worker.id) {
      <li [attr.data-work]="worker.id" [class]="worker.state">
        <a [routerLink]="places.to('work', worker.id)">
          <i aria-hidden="true"></i>
          <span class="words">
            <b>{{ worker.title }}</b>
            <span>{{ worker.asks && !speaking() ? worker.asks : describe(worker) }}</span>
          </span>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
        </a>
        @if (!speaking()) {
          <aero-replies [worker]="worker" />
          <aero-approval [worker]="worker" />
        }
      </li>
    }
  </ul>`,
  styleUrl: './fork.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.speaking]': 'speaking()' },
})
export class Fork {
  protected readonly places = inject(Places);
  protected readonly describe = describeState;
  readonly workers = input.required<Worker[]>();
  /** The worker is the one talking, so its name stands above its words with no line to it. */
  readonly speaking = input(false, { transform: booleanAttribute });
}
