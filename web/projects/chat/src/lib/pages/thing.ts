import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  resource,
} from '@angular/core';
import { Beside, Places } from '../core/host';
import { Close } from './close';

/** A live thing in full, drawn by the app around the conversation. */
@Component({
  selector: 'aero-thing',
  imports: [Close, NgComponentOutlet],
  template: `@if (drawn.hasValue() && drawn.value(); as component) {
      <ng-container *ngComponentOutlet="component; inputs: { id: id() }" />
    } @else if (!drawn.isLoading()) {
      <aero-close />
      <div class="sheet"><p class="quiet">This can’t be shown here.</p></div>
    }`,
  styleUrl: './thing.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Thing {
  private readonly places = inject(Places);
  readonly kind = input.required<string>();
  readonly id = input.required<string>();
  private readonly draws = computed(() => {
    const { draws = {} } = this.places.host;
    return Object.hasOwn(draws, this.kind()) ? draws[this.kind()]! : null;
  });
  protected readonly drawn = resource({
    params: () => ({ drawer: this.draws() }),
    loader: async ({ params: { drawer } }) => (await drawer?.page?.()) ?? null,
  });

  constructor() {
    const { title } = inject(Beside);
    title.set(null);
    inject(DestroyRef).onDestroy(() => title.set(null));
  }
}
