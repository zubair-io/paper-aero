import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Places } from '../core/host';
import type { Worker } from '../core/types';
import { describeState } from './work-state';

/** A piece of work you can open. The sheet fills in as its parts get written. */
@Component({
  selector: 'aero-work-card',
  imports: [RouterLink],
  template: `<a [routerLink]="places.to('work', worker().id)" [class]="worker().state">
    <span class="sheet" aria-hidden="true">
      @for (part of sheet(); track $index) {
        <i [class]="part"></i>
      }
    </span>
    <span class="words">
      <b>{{ worker().title }}</b>
      <small>{{ state() }}</small>
    </span>
  </a>`,
  styleUrl: './work-card.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkCard {
  protected readonly places = inject(Places);
  readonly worker = input.required<Worker>();
  protected readonly state = computed(() => describeState(this.worker()));
  protected readonly sheet = computed(() => {
    const parts = this.worker().parts.map(({ state }) => state);
    return parts.length ? parts.slice(0, 7) : ['waiting', 'waiting', 'waiting'];
  });
}
