import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Picture } from '../chat/picture';
import { Close } from './close';

@Component({
  selector: 'aero-photo',
  imports: [Close, Picture],
  template: `<aero-close /><aero-picture [id]="id()" alt="Photo" />`,
  styleUrl: './photo.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhotoView {
  readonly id = input.required<string>();
}
