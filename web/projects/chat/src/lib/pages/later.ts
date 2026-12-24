import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, signal } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import type { Later } from '../core/types';
import { Close } from './close';
import { describeDue, describeRepeat } from './due';

const KINDS: Record<Later['kind'], string> = { timer: 'Timer', reminder: 'Reminder', work: 'Work' };

/** Everything that is set to happen by itself, soonest first. */
@Component({
  selector: 'aero-later',
  imports: [Close],
  templateUrl: './later.html',
  styleUrl: './later.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LaterPage {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  protected readonly laters = signal<Later[] | null>(null);
  protected readonly problem = signal<string | null>(null);

  constructor() {
    effect(() => {
      this.conversation.latersChanged();
      void this.take(
        this.http.get<{ laters: Later[] }>(this.places.api('/laters')),
        'I couldn’t load what is set.',
      );
    });
  }

  protected when({ due }: Later): string {
    return describeDue(new Date(due), new Date());
  }

  protected about({ kind, what, repeat }: Later): string {
    return [what ? KINDS[kind] : '', repeat ? describeRepeat(repeat) : ''].filter(Boolean).join(', ');
  }

  protected name({ kind, what }: Later): string {
    return what || KINDS[kind];
  }

  protected async cancel({ number }: Later): Promise<void> {
    await this.take(
      this.http.delete<{ laters: Later[] }>(this.places.api(`/laters/${number}`)),
      'That didn’t work. Try once more.',
    );
  }

  private async take(answer: Observable<{ laters: Later[] }>, otherwise: string): Promise<void> {
    try {
      this.laters.set((await firstValueFrom(answer)).laters);
      this.problem.set(null);
    } catch (error) {
      this.problem.set(reason(error, otherwise));
    }
  }
}
