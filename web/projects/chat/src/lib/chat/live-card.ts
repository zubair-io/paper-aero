import { NgComponentOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, resource } from '@angular/core';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import type { Card } from '../core/types';

/** Something live in an answer. Where nothing draws its kind, or that doesn't load, its words show. */
@Component({
  selector: 'aero-live-card',
  imports: [NgComponentOutlet],
  template: `@if (isOpen()) {
      <p class="quiet">{{ card().title }} is open.</p>
    } @else if (drawn.hasValue() && drawn.value() && isShownBelow()) {
      <p class="quiet">{{ card().title }} is shown further down.</p>
    } @else if (drawn.hasValue() && drawn.value(); as component) {
      <ng-container *ngComponentOutlet="component; inputs: { card: card() }" />
    } @else if (!drawn.isLoading()) {
      <p>
        <b>{{ card().title }}</b> {{ card().words }}
      </p>
    }`,
  styles: `
    :host {
      display: block;
      margin-top: 20px;
    }
    p {
      margin: 0;
      overflow-wrap: anywhere;
    }
    b {
      display: block;
    }
    .quiet {
      font: var(--transit-caption-font);
      color: var(--transit-ink-2);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LiveCard {
  private readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  readonly card = input.required<Card>();
  /** Which message it's in. */
  readonly message = input.required<string>();
  private readonly kind = computed(() => this.card().kind);

  /** It's on the screen already, next to the conversation. */
  protected readonly isOpen = computed(() => {
    const { page, id, which } = this.places.here();
    return page === 'open' && id === this.kind() && which === this.card().id;
  });
  /** One thing is live in one place, the last it came up. The others would all show the same. */
  protected readonly isShownBelow = computed(() => {
    const { kind, id } = this.card();
    const last = this.conversation
      .messages()
      .filter(({ cards }) => cards?.some((card) => card.kind === kind && card.id === id))
      .at(-1);
    return last !== undefined && last.id !== this.message();
  });
  protected readonly drawn = resource({
    params: () => this.kind(),
    loader: async ({ params: kind }) => {
      const { draws = {} } = this.places.host;
      return Object.hasOwn(draws, kind) ? draws[kind]!.card() : null;
    },
  });
}
