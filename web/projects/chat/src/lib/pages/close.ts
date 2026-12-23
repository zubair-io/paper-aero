import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Places } from '../core/host';

@Component({
  selector: 'aero-close',
  imports: [RouterLink],
  template: `<a class="close" [routerLink]="places.to()" aria-label="Close" title="Close">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
  </a>`,
  styleUrl: './close.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'close()' },
})
export class Close {
  protected readonly places = inject(Places);
  private readonly router = inject(Router);

  protected close(): void {
    void this.router.navigate(this.places.to());
  }
}
