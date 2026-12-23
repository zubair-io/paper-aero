import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { Markdown } from '../chat/markdown';
import { Places } from '../core/host';
import { Close } from './close';

@Component({
  selector: 'aero-document',
  imports: [Close, Markdown],
  templateUrl: './document.html',
  styleUrl: './plain.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DocumentView {
  private readonly places = inject(Places);
  readonly id = input.required<string>();
  protected readonly document = httpResource<{ name: string; text: string }>(() =>
    this.places.api(`/files/${this.id()}/text`),
  );
}
