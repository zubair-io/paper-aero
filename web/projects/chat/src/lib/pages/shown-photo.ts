import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Picture } from '../chat/picture';
import { Places } from '../core/host';
import { photosUnder } from '../core/photos';
import { dayOf, describePhoto, timeOf } from '../core/taken';
import { Close } from './close';

/** One photo from an answer as large as it goes, with the others below it. */
@Component({
  selector: 'aero-shown-photo',
  imports: [Close, Picture, RouterLink],
  templateUrl: './shown-photo.html',
  styleUrl: './shown-photo.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.arrowleft)': 'step(-1)', '(document:keydown.arrowright)': 'step(1)' },
})
export class ShownPhoto {
  readonly id = input.required<string>();
  protected readonly places = inject(Places);
  private readonly router = inject(Router);
  protected readonly describe = describePhoto;
  protected readonly query = computed(() => this.places.here().query);
  protected readonly photos = photosUnder(computed(() => this.query()['of'] ?? ''));
  protected readonly at = computed(() => (this.photos() ?? []).findIndex(({ id }) => id === this.id()));
  protected readonly photo = computed(() => this.photos()?.[this.at()] ?? null);
  protected readonly when = computed(() => {
    const photo = this.photo();
    return photo && (dayOf(photo) || 'Photo');
  });
  protected readonly where = computed(() => {
    const photo = this.photo();
    const all = this.photos()?.length ?? 0;
    const count = all > 1 ? `${this.at() + 1} of ${all}` : '';
    return photo && [timeOf(photo), photo.place, count].filter(Boolean).join(' · ');
  });
  protected readonly opens = computed(() => {
    const opens = this.photo()?.opens;
    return opens && { name: opens.name, to: this.router.parseUrl(opens.to) };
  });
  protected readonly back = computed(() =>
    this.places.to(...(this.query()['from'] ?? '').split('/').filter(Boolean)),
  );

  constructor() {
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterRenderEffect(() => {
      this.at();
      element.querySelector('.strip .on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
    });
  }

  /** Going from photo to photo is one step back, wherever you got to. */
  protected step(by: number): void {
    const next = this.photo() && this.photos()?.[this.at() + by];
    if (!next) return;
    void this.router.navigate(this.places.to('picture', next.id), {
      queryParams: this.query(),
      replaceUrl: true,
    });
  }
}
