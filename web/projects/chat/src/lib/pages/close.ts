import { ChangeDetectionStrategy, Component, ElementRef, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Places } from '../core/host';

@Component({
  selector: 'aero-close',
  imports: [RouterLink],
  template: `@if (back(); as name) {
      <a class="back" [routerLink]="places.to()" [attr.aria-label]="'Back to ' + name">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5" /></svg>{{ name }}
      </a>
    }
    <a class="close" [routerLink]="to() ?? places.to()" aria-label="Close" title="Close">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
    </a>`,
  styleUrl: './close.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.named]': '!!back()', '(document:keydown.escape)': 'close()' },
})
export class Close {
  protected readonly places = inject(Places);
  /** What's underneath, named in a link back where there's no room to show it. */
  readonly back = input<string>();
  /** Where closing goes, when that isn't the conversation. */
  readonly to = input<string[]>();
  private readonly router = inject(Router);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected close(): void {
    // A page under another one stays open.
    if (this.element.closest('[inert]')) return;
    void this.router.navigate(this.to() ?? this.places.to());
  }
}
