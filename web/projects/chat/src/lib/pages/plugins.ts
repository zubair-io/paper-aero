import { NgTemplateOutlet } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom, type Observable } from 'rxjs';
import { Places } from '../core/host';
import { reason } from '../core/reason';
import type { Plugin, PluginTool, Rule, Tasks } from '../core/types';
import { Close } from './close';

interface Answer {
  /** Where to sign in first, before it can be used. */
  signIn: string | null;
  plugins: Plugin[];
  tasks: Tasks;
  /** The project they are shown for. Null is everywhere. */
  project: string | null;
  projects: { id: string; name: string }[];
  mayConnect: boolean;
  /** Workers can make new ones here. */
  makes: boolean;
  /** Listed on the server's computer, and not connected yet. */
  programs: { name: string; about: string }[];
  /** Apps on the Mac this runs on, for workers to use. Null where there is no such thing. */
  control: { why: string | null; picked: string[]; installed: string[] } | null;
}

const RULES: { value: Rule; name: string }[] = [
  { value: 'free', name: 'Goes ahead' },
  { value: 'ask', name: 'Asks you' },
  { value: 'off', name: 'Off' },
];

/** What you've connected for workers to use, and what each of them may do without asking. */
@Component({
  selector: 'aero-plugins',
  imports: [Close, NgTemplateOutlet],
  templateUrl: './plugins.html',
  styleUrl: './plugins.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PluginsPage {
  private readonly http = inject(HttpClient);
  private readonly places = inject(Places);
  private readonly router = inject(Router);
  /** This page, where signing in comes back to. */
  private readonly back = `${location.origin}${this.router.serializeUrl(this.router.createUrlTree(this.places.to('plugins')))}`;
  protected readonly rules = RULES;
  /** Set to change what holds for work on one project instead of everywhere. */
  private readonly project = signal(this.places.here().query['project'] ?? '');
  protected readonly all = signal<Answer | null>(null);
  protected readonly code = signal<{
    id: string;
    version: number;
    files: { name: string; text: string }[];
  } | null>(null);
  /** The one that is about to go, once it's pressed again. What was made here is gone for good then. */
  protected readonly leaving = signal<string | null>(null);
  /** Which kind of place for tasks is about to be connected. */
  private readonly kind = signal('');
  protected readonly provider = computed(() => {
    const providers = this.all()?.tasks.providers ?? [];
    return providers.find(({ id }) => id === this.kind()) ?? providers[0];
  });
  protected readonly keepers = computed(() => this.all()?.plugins.filter(({ tasks }) => tasks) ?? []);
  protected readonly busy = signal(false);
  protected readonly finishing = signal(false);
  protected readonly problem = signal<string | null>(null);
  /** What went wrong is said where it was tried. */
  protected readonly isAboutTasks = signal(false);
  protected readonly isAboutApps = signal(false);

  constructor() {
    void this.open();
  }

  private async open(): Promise<void> {
    const { state, code, iss, error, error_description: says } = this.places.here().query;
    if (!state) {
      await this.act(this.http.get<Answer>(this.url()));
      return;
    }
    // It works once, so it has no place in the history.
    await this.router.navigate(this.places.to('plugins'), { replaceUrl: true });
    this.finishing.set(true);
    const worked = await this.act(
      this.http.post<Answer>(this.places.api('/plugins/signed-in'), { state, code, iss, error, says }),
    );
    this.finishing.set(false);
    if (worked) return;
    const problem = this.problem();
    await this.act(this.http.get<Answer>(this.url()));
    this.problem.update((other) => other ?? problem);
  }

  protected async add(form: HTMLFormElement): Promise<void> {
    const plugin = { ...Object.fromEntries(new FormData(form)), back: this.back };
    if (await this.act(this.http.post<Answer>(this.url(), plugin))) form.reset();
  }

  protected addProgram(program: string): void {
    void this.act(this.http.post<Answer>(this.url(), { program }));
  }

  protected async useApp(app: string, on: boolean): Promise<void> {
    await this.act(this.http.put<Answer>(this.url('/control'), { app, on }), false, true);
  }

  protected choose(kind: string): void {
    this.kind.set(kind);
  }

  protected async addTasks(form: HTMLFormElement): Promise<void> {
    const isAdded = await this.act(
      this.http.post<Answer>(this.url(), Object.fromEntries(new FormData(form))),
      true,
    );
    if (!isAdded) return;
    form.querySelectorAll('input').forEach((input) => (input.value = ''));
    form.closest('details')?.removeAttribute('open');
  }

  /** Without a link it's where that one was connected to. Nothing picked takes the project's own pick back. */
  protected keepTasksIn(plugin: string, url: string | null = null): void {
    void this.act(this.http.put<Answer>(this.url('/tasks'), { plugin: plugin || null, url }), true);
  }

  /** `GitLab, ada/boat` */
  protected placeOf(pick: Tasks['pick']): string {
    const name = this.all()?.plugins.find(({ id }) => id === pick?.plugin)?.name;
    if (!pick || !name) return 'nowhere';
    return pick.url ? `${name}, ${new URL(pick.url).pathname.slice(1)}` : name;
  }

  protected async show(project: string): Promise<void> {
    this.project.set(project);
    await this.router.navigate(this.places.to('plugins'), {
      queryParams: { project: project || null },
      replaceUrl: true,
    });
    await this.act(this.http.get<Answer>(this.url()));
  }

  protected switch({ id }: Plugin, on: string): void {
    void this.act(this.http.put<Answer>(this.url(`/${id}/on`), { on: on ? on === 'yes' : null }));
  }

  protected nameOf(rule: Rule): string {
    return RULES.find(({ value }) => value === rule)!.name.toLowerCase();
  }

  /** An empty rule takes the project's own pick back. */
  protected rule({ id }: Plugin, { name }: PluginTool, rule: string): void {
    void this.act(this.http.put<Answer>(this.url(`/${id}/rule`), { tool: name, rule: rule || null }));
  }

  protected look({ id }: Plugin): void {
    void this.act(this.http.post<Answer>(this.url(`/${id}/look`), {}));
  }

  protected signIn({ id }: Plugin): void {
    void this.act(this.http.post<Answer>(this.url(`/${id}/sign-in`), { back: this.back }));
  }

  protected remove({ id, made }: Plugin): void {
    if (made && this.leaving() !== id) return this.leaving.set(id);
    this.leaving.set(null);
    void this.act(this.http.delete<Answer>(this.url(`/${id}`)));
  }

  protected change({ id }: Plugin, form: HTMLFormElement): void {
    const change = Object.fromEntries(new FormData(form));
    void this.act(this.http.patch<Answer>(this.url(`/${id}`), change));
  }

  protected async key({ id }: Plugin, form: HTMLFormElement): Promise<void> {
    const { key } = Object.fromEntries(new FormData(form));
    if (await this.act(this.http.put<Answer>(this.url(`/${id}/key`), { key }))) form.reset();
  }

  protected useVersion({ id }: Plugin, version: number): void {
    void this.act(this.http.put<Answer>(this.url(`/${id}/version`), { version }));
  }

  /** Shows the code of one version, or puts it away again. */
  protected async showCode({ id }: Plugin, version: number): Promise<void> {
    if (this.code()?.id === id && this.code()?.version === version) return this.code.set(null);
    try {
      const { code } = await firstValueFrom(
        this.http.get<{ code: Record<string, string> }>(
          this.places.api(`/plugins/${id}/code?version=${version}`),
        ),
      );
      this.code.set({ id, version, files: Object.entries(code).map(([name, text]) => ({ name, text })) });
    } catch (error) {
      this.problem.set(reason(error, 'The code couldn’t be fetched. Try once more.'));
    }
  }

  protected day(at: number): string {
    return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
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

  private url(path = ''): string {
    const project = this.project();
    return this.places.api(`/plugins${path}${project ? `?project=${encodeURIComponent(project)}` : ''}`);
  }

  private async act(change: Observable<Answer>, isAboutTasks = false, isAboutApps = false): Promise<boolean> {
    this.busy.set(true);
    this.isAboutTasks.set(isAboutTasks);
    this.isAboutApps.set(isAboutApps);
    try {
      const answer = await firstValueFrom(change);
      this.all.set(answer);
      this.problem.set(null);
      if (!answer.signIn) return true;
      location.assign(answer.signIn);
      return false;
    } catch (error) {
      this.problem.set(reason(error, 'That didn’t work. Try once more.'));
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
