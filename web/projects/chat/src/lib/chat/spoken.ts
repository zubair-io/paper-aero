import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** What you say while you say it, until it's a message. Asking how work goes never becomes one, and is answered here. */
@Component({
  selector: 'aero-spoken',
  templateUrl: './spoken.html',
  styleUrl: './spoken.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Spoken {
  readonly words = input.required<string>();
  readonly isLive = input.required<boolean>();
  readonly answer = input.required<string>();
}
