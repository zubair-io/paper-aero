import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input } from '@angular/core';
import { Places } from '../core/host';

/** A photo, fetched like everything else so it's signed the same way. */
@Component({
  selector: 'aero-picture',
  template: `@if (address(); as src) {
    <img [src]="src" [alt]="alt()" />
  }`,
  styles: `
    :host {
      display: block;
    }
    img {
      display: block;
      max-width: 100%;
      max-height: var(--picture-height, 100%);
      margin: auto;
      object-fit: contain;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Picture {
  private readonly places = inject(Places);
  readonly id = input.required<string>();
  readonly alt = input('');
  private readonly photo = httpResource.blob(() => this.places.api(`/files/${this.id()}`));
  protected readonly address = computed(() => {
    const blob = this.photo.hasValue() ? this.photo.value() : null;
    return blob && URL.createObjectURL(blob);
  });

  constructor() {
    effect((onCleanup) => {
      const address = this.address();
      if (address) onCleanup(() => URL.revokeObjectURL(address));
    });
  }
}
