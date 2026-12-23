import { HttpClient } from '@angular/common/http';
import { computed, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';
import { Places } from './host';
import type { ModelInfo, Models } from './types';

/** The models you've connected and which one does what. */
@Injectable({ providedIn: 'root' })
export class ModelChoices {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  readonly all = signal<Models | null>(null);
  readonly inUse = computed(() => this.all()?.models.filter(({ inUse }) => inUse) ?? []);

  async load(): Promise<void> {
    await this.take(this.http.get<Models>(this.places.api('/models')));
  }

  setDefault(role: 'chat' | 'worker', model: string): Promise<void> {
    return this.take(this.http.put<Models>(this.places.api('/defaults'), { [role]: model }));
  }

  change(model: string, change: Partial<Pick<ModelInfo, 'inUse' | 'rating'>>): Promise<void> {
    return this.take(this.http.patch<Models>(this.places.api(`/models/${model}`), change));
  }

  connect(connection: { name: string; url: string; key: string; model: string }): Promise<void> {
    return this.take(this.http.post<Models>(this.places.api('/connections'), connection));
  }

  changeConnection(id: string, change: object): Promise<void> {
    return this.take(this.http.patch<Models>(this.places.api(`/connections/${id}`), change));
  }

  setLimit(id: string, tokenLimit: number | null, period: string): Promise<void> {
    return this.take(
      this.http.put<Models>(this.places.api(`/connections/${id}/limit`), { tokenLimit, period }),
    );
  }

  disconnect(id: string): Promise<void> {
    return this.take(this.http.delete<Models>(this.places.api(`/connections/${id}`)));
  }

  look(id: string): Promise<void> {
    return this.take(this.http.post<Models>(this.places.api(`/connections/${id}/look`), {}));
  }

  private async take(answer: Observable<Models>): Promise<void> {
    this.all.set(await firstValueFrom(answer));
  }
}

/** Ollama adds `:latest` to every name, which says nothing. */
export function shortName(model: string): string {
  return model.replace(/:latest$/, '');
}
