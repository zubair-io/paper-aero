import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Close } from './close';

@Component({
  selector: 'app-photo',
  imports: [Close],
  template: `<app-close /><img [src]="'/api/files/' + id()" alt="Photo" />`,
  styleUrl: './photo.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhotoView {
  readonly id = input.required<string>();
}
