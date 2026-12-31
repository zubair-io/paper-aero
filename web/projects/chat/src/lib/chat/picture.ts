import { type HttpErrorResponse, httpResource } from '@angular/common/http';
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
    :host(.fill) img,
    :host(.fit) img {
      width: 100%;
      height: 100%;
      max-height: none;
    }
    :host(.fill) img {
      object-fit: cover;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Picture {
  private readonly places = inject(Places);
  readonly id = input.required<string>();
  readonly alt = input('');
  /** Set for a photo that Chat shows. Without it, the photo is one they sent. */
  readonly size = input<'small' | 'large'>();
  private readonly photo = httpResource.blob(() => {
    const size = this.size();
    return this.places.api(size ? `/pictures/${this.id()}?size=${size}` : `/files/${this.id()}`);
  });
  readonly problem = computed(() => {
    const error = this.photo.error();
    return (
      error &&
      ((error as HttpErrorResponse).status === 404 ? 'That photo is gone.' : 'That photo didn’t load.')
    );
  });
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
