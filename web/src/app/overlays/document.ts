import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Markdown } from '../chat/markdown';
import { Close } from './close';

@Component({
  selector: 'app-document',
  imports: [Close, Markdown],
  templateUrl: './document.html',
  styleUrl: './plain.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DocumentView {
  readonly id = input.required<string>();
  protected readonly document = httpResource<{ name: string; text: string }>(
    () => `/api/files/${this.id()}/text`,
  );
}
