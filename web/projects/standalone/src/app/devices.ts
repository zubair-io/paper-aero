import { HttpClient, httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { encode } from 'uqr';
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
    phones: boolean;
  }>(() => '/api/devices');

  /** What a phone's camera reads to be let in, for as long as it works. */
  protected readonly invitation = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected readonly code = computed(() => {
    const link = this.invitation();
    return link ? drawing(link) : null;
  });
  private waiting: ReturnType<typeof setInterval> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearInterval(this.waiting));
  }

  protected async invite(): Promise<void> {
    this.problem.set(null);
    this.copied.set(false);
    try {
      const answer = this.http.post<{ link: string; until: number }>('/api/phones/new', {});
      const { link, until } = await firstValueFrom(answer);
      this.invitation.set(link);
      this.waitForPhone(until);
    } catch (error) {
      this.problem.set(reason(error, "That didn't work. Try once more."));
    }
  }

  protected async copy(link: string): Promise<void> {
    await navigator.clipboard.writeText(link);
    this.copied.set(true);
  }

  private signedIn(): { id: string }[] {
    return this.list.hasValue() ? this.list.value().devices : [];
  }

  private waitForPhone(until: number): void {
    const known = new Set(this.signedIn().map(({ id }) => id));
    clearInterval(this.waiting);
    this.waiting = setInterval(() => {
      const isIn = this.signedIn().some(({ id }) => !known.has(id));
      if (isIn || Date.now() > until) {
        clearInterval(this.waiting);
        this.invitation.set(null);
      } else this.list.reload();
    }, 2_000);
  }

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

/** A QR code as one path, a square for each dark spot. */
function drawing(text: string): { size: number; path: string } {
  const { size, data } = encode(text, { ecc: 'M', border: 3 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return { size, path };
}
