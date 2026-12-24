import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import type { InMind, Note } from '../core/types';

const MOST_NOTES = 5;
const MOST_ASIDE = 3;

/** What the newest answer was built from: your notes, the open files, and how full it is. */
@Component({
  selector: 'aero-memory',
  imports: [RouterLink],
  templateUrl: './memory.html',
  styleUrl: './memory.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Memory {
  private readonly http = inject(HttpClient);
  protected readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  protected readonly mind = signal<InMind | null>(null);
  protected readonly problem = signal<string | null>(null);
  protected readonly notes = computed(() => this.mind()?.notes.slice(0, MOST_NOTES) ?? []);
  protected readonly moreNotes = computed(() => (this.mind()?.notes.length ?? 0) - this.notes().length);
  /** The ones you let go yourself first, since only those can be brought back here. */
  protected readonly aside = computed(() =>
    [...(this.mind()?.aside ?? [])].sort((a, b) => Number(b.aside) - Number(a.aside)).slice(0, MOST_ASIDE),
  );
  protected readonly moreAside = computed(() => (this.mind()?.aside.length ?? 0) - this.aside().length);
  protected readonly share = computed(() => {
    const mind = this.mind();
    return mind?.room ? Math.min(1, mind.used / mind.room) : 0;
  });
  protected readonly fullness = computed(() => {
    const count = this.mind()?.messages?.count ?? 0;
    const messages = count === 1 ? ', with one message' : count ? `, with ${count} messages` : '';
    return describeFullness(this.share()) + messages;
  });
  private asked = 0;

  constructor() {
    effect(() => {
      this.conversation.mindChanged();
      this.conversation.notesChanged();
      void this.load();
    });
  }

  protected async setAside({ id }: Note, aside: boolean): Promise<void> {
    try {
      await firstValueFrom(this.http.put(this.places.api(`/notes/${id}/aside`), { aside }));
      await this.load();
    } catch (error) {
      this.problem.set(reason(error, 'That didn’t work. Try again.'));
    }
  }

  private async load(): Promise<void> {
    const mine = ++this.asked;
    try {
      const mind = await firstValueFrom(this.http.get<InMind>(this.places.api('/mind')));
      if (mine !== this.asked) return;
      this.mind.set(mind);
      this.problem.set(null);
    } catch (error) {
      if (mine === this.asked) this.problem.set(reason(error, 'I couldn’t load what Chat has in mind.'));
    }
  }
}

function describeFullness(share: number): string {
  if (share < 0.15) return 'Lots of room left';
  if (share < 0.45) return 'Less than half full';
  if (share < 0.55) return 'About half full';
  if (share < 0.7) return 'A little over half full';
  if (share < 0.9) return 'Mostly full';
  return 'Full';
}
