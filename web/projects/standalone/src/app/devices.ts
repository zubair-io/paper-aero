import { HttpClient, httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { Close, describeTime, reason } from 'paper-aero-chat';
import { Session } from './session';

@Component({
  selector: 'app-devices',
  imports: [Close],
  templateUrl: './devices.html',
  styleUrl: './devices.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'paper-aero' },
})
export class Devices {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  protected readonly problem = signal<string | null>(null);
  protected readonly list = httpResource<{
    devices: { id: string; name: string; seen: number }[];
    current: string;
  }>(() => '/api/devices');

  protected when(seen: number): string {
    return describeTime(new Date(seen), new Date());
  }

  protected async remove(id: string): Promise<void> {
    try {
      await firstValueFrom(this.http.delete(`/api/devices/${id}`));
      if (id === this.list.value()?.current) this.session.left();
      else this.list.reload();
    } catch (error) {
      this.problem.set(reason(error, "That didn't work. Try once more."));
    }
  }
}
