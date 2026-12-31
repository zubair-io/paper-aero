import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { PhotoRows } from '../chat/photo-rows';
import { groupBy } from '../core/group';
import { photosUnder } from '../core/photos';
import { dayOf } from '../core/taken';
import { Close } from './close';

const COUNTS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const MOST_PLACES = 2;

/** All the photos under one answer, by day. */
@Component({
  selector: 'aero-photos',
  imports: [Close, PhotoRows],
  templateUrl: './photos.html',
  styleUrl: './photos.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhotosPage {
  /** Of the answer. */
  readonly id = input.required<string>();
  private readonly photos = photosUnder(this.id);
  protected readonly title = computed(() => {
    const count = this.photos()?.length;
    if (count === undefined) return 'Photos';
    return `${COUNTS[count] ?? count} ${count === 1 ? 'photo' : 'photos'}`;
  });
  protected readonly days = computed(() =>
    [...groupBy(this.photos() ?? [], (photo) => dayOf(photo))].map(([day, photos]) => ({
      day: day || 'Day not known',
      places: [...new Set(photos.flatMap(({ place }) => place ?? []))].slice(0, MOST_PLACES).join(', '),
      photos,
    })),
  );
}
