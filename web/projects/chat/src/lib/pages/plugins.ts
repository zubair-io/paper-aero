import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import type { Plugin, PluginTool, Rule } from '../core/types';
import { Close } from './close';

interface Answer {
  plugins: Plugin[];
  mayConnect: boolean;
}

const RULES: { value: Rule; name: string }[] = [
  { value: 'free', name: 'Goes ahead' },
  { value: 'ask', name: 'Asks you' },
  { value: 'off', name: 'Off' },
];

/** What you've connected for workers to use, and what each of them may do without asking. */
@Component({
  selector: 'aero-plugins',
  imports: [Close],
  templateUrl: './plugins.html',
  styleUrl: './plugins.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PluginsPage {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  protected readonly rules = RULES;
  protected readonly all = signal<Answer | null>(null);
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);

  constructor() {
    void this.act(this.http.get<Answer>(this.places.api('/plugins')));
  }

  protected async add(form: HTMLFormElement): Promise<void> {
    const plugin = Object.fromEntries(new FormData(form));
    if (await this.act(this.http.post<Answer>(this.places.api('/plugins'), plugin))) form.reset();
  }

  protected rule({ id }: Plugin, { name }: PluginTool, rule: string): void {
    void this.act(this.http.put<Answer>(this.places.api(`/plugins/${id}/rule`), { tool: name, rule }));
  }

  protected look({ id }: Plugin): void {
    void this.act(this.http.post<Answer>(this.places.api(`/plugins/${id}/look`), {}));
  }

  protected remove({ id }: Plugin): void {
    void this.act(this.http.delete<Answer>(this.places.api(`/plugins/${id}`)));
  }

  protected change({ id }: Plugin, form: HTMLFormElement): void {
    const change = Object.fromEntries(new FormData(form));
    void this.act(this.http.patch<Answer>(this.places.api(`/plugins/${id}`), change));
  }

  protected inWords(tool: string): string {
    const words = tool.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
    return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
  }

  protected firstLine(description: string): string {
    const [first] = description.trim().split(/\n|(?<=[.!?])\s/);
    return first && first.length > 140 ? `${first.slice(0, 140)}…` : (first ?? '');
  }

  protected use({ used, lastUsed }: Plugin): string {
    if (!lastUsed) return 'Not used yet';
    const when = new Date(lastUsed).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    return `Used ${used === 1 ? 'once' : `${used} times`}, last on ${when}`;
  }

  private async act(change: Observable<Answer>): Promise<boolean> {
    this.busy.set(true);
    try {
      this.all.set(await firstValueFrom(change));
      this.problem.set(null);
      return true;
    } catch (error) {
      this.problem.set(reason(error, 'That didn’t work. Try once more.'));
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
