import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom, type Observable } from 'rxjs';
import { describeTime } from '../chat/lines';
import { Conversation } from '../core/conversation';
import { groupBy } from '../core/group';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import { MAIN, type Note } from '../core/types';
import { Close } from './close';

/** Everything it knows about you, in your words, with a way to fix or forget each one. */
@Component({
  selector: 'aero-notes',
  imports: [Close, RouterLink],
  templateUrl: './notes.html',
  styleUrl: './notes.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Notes {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly conversation = inject(Conversation);
  protected readonly notes = signal<Note[] | null>(null);
  protected readonly editing = signal<string | null>(null);
  protected readonly problem = signal<string | null>(null);
  protected readonly things = computed(() => {
    const notes = this.notes();
    if (!notes) return null;
    return [...groupBy(notes, ({ about }) => about)].map(([name, of]) => ({
      name,
      others: of[0]!.alsoKnownAs,
      notes: of,
    }));
  });

  constructor() {
    effect(() => {
      this.conversation.notesChanged();
      void this.take(
        this.http.get<{ notes: Note[] }>(this.places.api('/notes')),
        'I couldn’t load your notes.',
      );
    });
  }

  protected when(at: number): string {
    return describeTime(new Date(at), new Date());
  }

  protected source({ place }: Note): string[] {
    return place === null || place === MAIN ? this.places.to() : this.places.to('work', place);
  }

  protected async save(note: Note, text: string): Promise<void> {
    this.editing.set(null);
    if (text.trim() === note.text) return;
    await this.take(
      this.http.put<{ notes: Note[] }>(this.places.api(`/notes/${note.id}`), { text }),
      'That wasn’t saved. Try once more.',
    );
  }

  protected async forget(note: Note): Promise<void> {
    await this.take(
      this.http.delete<{ notes: Note[] }>(this.places.api(`/notes/${note.id}`)),
      'That didn’t work. Try once more.',
    );
  }

  private async take(answer: Observable<{ notes: Note[] }>, otherwise: string): Promise<void> {
    try {
      this.notes.set((await firstValueFrom(answer)).notes);
      this.problem.set(null);
    } catch (error) {
      this.problem.set(reason(error, otherwise));
    }
  }
}
