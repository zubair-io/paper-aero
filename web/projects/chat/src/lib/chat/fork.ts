import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import type { Worker } from '../core/types';
import { describeState } from './work-state';

/** Work that left the conversation: a door to each worker, below the answer it belongs to. */
@Component({
  selector: 'aero-fork',
  imports: [RouterLink],
  template: `<ul>
    @for (worker of workers(); track worker.id) {
      <li [class]="worker.state">
        <a [routerLink]="places.to('work', worker.id)">
          <i>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 3.5h8l4 4v13H6zM14 3.5v4h4M9 12h6M9 15.5h6" />
            </svg>
          </i>
          <span>
            <b>{{ worker.title }}</b>
            <small>{{ describe(worker) }}</small>
          </span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
        </a>
      </li>
    }
  </ul>`,
  styleUrl: './fork.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Fork {
  protected readonly places = inject(Places);
  protected readonly describe = describeState;
  readonly workers = input.required<Worker[]>();
}
