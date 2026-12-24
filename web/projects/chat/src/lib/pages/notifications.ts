import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import type { NoticeSettings } from '../core/types';
import { Close } from './close';

const NIGHT = { from: '22:00', to: '07:00' };

/** When it speaks up by itself, and what reaches a phone. */
@Component({
  selector: 'aero-notifications',
  imports: [Close],
  templateUrl: './notifications.html',
  styleUrl: './notifications.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationsPage {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  protected readonly settings = signal<NoticeSettings | null>(null);
  protected readonly problem = signal<string | null>(null);
  protected readonly night = NIGHT;
  protected readonly choices: { value: NoticeSettings['notify']; name: string }[] = [
    { value: 'all', name: 'Everything it brings up' },
    { value: 'needed', name: 'Only questions, timers and reminders' },
    { value: 'none', name: 'Nothing' },
  ];

  constructor() {
    void this.take(
      this.http.get<NoticeSettings>(this.places.api('/notices')),
      'I couldn’t load these settings.',
    );
  }

  protected change(change: Partial<NoticeSettings>): void {
    void this.take(
      this.http.put<NoticeSettings>(this.places.api('/notices'), change),
      'That didn’t work. Try once more.',
    );
  }

  protected quiet(from: string, to: string): void {
    if (from && to && from !== to) this.change({ quiet: { from, to } });
  }

  private async take(answer: Observable<NoticeSettings>, otherwise: string): Promise<void> {
    try {
      this.settings.set(await firstValueFrom(answer));
      this.problem.set(null);
    } catch (error) {
      this.problem.set(reason(error, otherwise));
      // Shows what is really set again.
      this.settings.update((settings) => settings && { ...settings });
    }
  }
}
