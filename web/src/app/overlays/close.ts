import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

@Component({
  selector: 'app-close',
  imports: [RouterLink],
  template: `<a class="close" routerLink="/" aria-label="Close" title="Close">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
  </a>`,
  styleUrl: './close.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'close()' },
})
export class Close {
  private readonly router = inject(Router);

  protected close(): void {
    void this.router.navigate(['/']);
  }
}
