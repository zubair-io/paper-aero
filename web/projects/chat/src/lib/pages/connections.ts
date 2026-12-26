import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom, type Observable } from 'rxjs';
import { describeTime } from '../chat/lines';
import { Conversation } from '../core/conversation';
import { Places } from '../core/host';
import { ModelChoices } from '../core/models';
import { reason } from '../core/reason';
import { mayOf, ROLES } from '../core/roles';
import type { Computer, Connected, FoundProject, KnownProject, ProjectCheck } from '../core/types';
import { Close } from './close';

const SYSTEMS: Record<Computer['system'], string> = {
  mac: 'Mac',
  linux: 'Linux',
  windows: 'Windows',
  other: 'Computer',
};
const AS_EVERYWHERE = 'everywhere';
/** More than this and a box to narrow them down helps. */
const EASY_TO_READ = 8;

/** Everything Paper Aero reaches: your computers, the projects on them, and your data. */
@Component({
  selector: 'aero-connections',
  imports: [Close, RouterLink],
  templateUrl: './connections.html',
  styleUrl: './connections.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConnectionsPage {
  private readonly http = inject(HttpClient);
  private readonly conversation = inject(Conversation);
  protected readonly asEverywhere = AS_EVERYWHERE;
  protected readonly roles = ROLES;
  protected readonly mayOf = mayOf;
  protected readonly minutes = [2, 10, 30, 60];
  protected readonly places = inject(Places);
  protected readonly models = inject(ModelChoices);
  protected readonly all = signal<Connected | null>(null);
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly search = signal('');
  /** Null until someone looks for projects to add. */
  protected readonly toAdd = signal<{ within: boolean; found: FoundProject[] } | null>(null);
  /** By project, as soon as it's known. */
  protected readonly checks = signal<Record<string, ProjectCheck>>({});
  /** How often each was asked for, so an answer that comes late can't replace a newer one. */
  private readonly checksAsked = new Map<string, number>();
  protected readonly needsSearch = computed(() => (this.toAdd()?.found.length ?? 0) > EASY_TO_READ);
  protected readonly home = computed(() => this.all()?.computers.find(({ isHome }) => isHome));
  protected readonly shown = computed(() => {
    const words = this.search().trim().toLowerCase();
    return (this.toAdd()?.found ?? []).filter(({ folder }) => folder.toLowerCase().includes(words));
  });
  protected readonly modelsInWords = computed(() => {
    const count = this.models.inUse().length;
    if (!count) return 'None yet';
    return `${count} in use`;
  });

  constructor() {
    effect(() => {
      this.conversation.connectedChanged();
      void this.take(this.http.get<Connected>(this.places.api('/connected')));
    });
    effect(() => {
      const all = this.all();
      if (!all?.mayAdd) return;
      all.projects.filter((project) => this.isHere(project)).forEach(({ id }) => void this.loadCheck(id));
    });
    void this.models.load().catch(() => undefined);
  }

  protected about({ system, on, seen }: Computer): string {
    const last = seen === null ? '' : `, last on ${describeTime(new Date(seen), new Date())}`;
    return `${SYSTEMS[system]}, ${on ? 'on now' : `off${last}`}`;
  }

  protected nameOf(computer: string): string {
    return this.all()?.computers.find(({ id }) => id === computer)?.name ?? 'Another computer';
  }

  protected async look(): Promise<void> {
    this.busy.set(true);
    try {
      const url = this.places.api('/projects/found');
      this.toAdd.set(await firstValueFrom(this.http.get<{ within: boolean; found: FoundProject[] }>(url)));
      this.problem.set(null);
    } catch (error) {
      this.problem.set(reason(error, 'I couldn’t look for projects. Try once more.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async add({ folder }: FoundProject): Promise<void> {
    if (!(await this.take(this.http.post<Connected>(this.places.api('/projects'), { folder })))) return;
    this.toAdd.update((now) => now && { ...now, found: now.found.filter((each) => each.folder !== folder) });
  }

  protected async remove({ id }: KnownProject, computer: string): Promise<void> {
    const removed = await this.take(
      this.http.delete<Connected>(this.places.api(`/projects/${id}/places/${computer}`)),
    );
    if (removed && this.toAdd()) await this.look();
  }

  /** For one project, or for everything without one. AS_EVERYWHERE takes a project's own pick back. */
  protected pick(project: KnownProject | null, harness: string): void {
    void this.take(
      this.http.put<Connected>(`${this.settingsOf(project)}/harness`, {
        harness: harness === AS_EVERYWHERE ? null : harness,
      }),
    );
  }

  protected allow(project: KnownProject | null, minutes: string): void {
    void this.take(
      this.http.put<Connected>(`${this.settingsOf(project)}/minutes`, {
        minutes: minutes === AS_EVERYWHERE ? null : Number(minutes),
      }),
    );
  }

  protected async checkWith({ id }: KnownProject, command: string): Promise<void> {
    const line = command.trim();
    const picked = line === this.checks()[id]?.found ? null : line || null;
    await this.take(this.http.put<Connected>(this.places.api(`/projects/${id}/check`), { command: picked }));
  }

  private async loadCheck(id: string): Promise<void> {
    const asked = (this.checksAsked.get(id) ?? 0) + 1;
    this.checksAsked.set(id, asked);
    const check = await firstValueFrom(
      this.http.get<ProjectCheck>(this.places.api(`/projects/${id}/check`)),
    ).catch(() => null);
    if (check && this.checksAsked.get(id) === asked)
      this.checks.update((checks) => ({ ...checks, [id]: check }));
  }

  protected hold(project: KnownProject | null, role: string): void {
    void this.take(
      this.http.put<Connected>(`${this.settingsOf(project)}/role`, {
        role: role === AS_EVERYWHERE ? null : role,
      }),
    );
  }

  protected harnessName(id: string): string {
    return this.all()?.harnesses.find((each) => each.id === id)?.label ?? (id || 'Paper Aero');
  }

  private settingsOf(project: KnownProject | null): string {
    return this.places.api(project ? `/projects/${project.id}` : '/everywhere');
  }

  protected share({ id }: KnownProject, packages: boolean): void {
    void this.take(this.http.put<Connected>(this.places.api(`/projects/${id}/packages`), { packages }));
  }

  protected isHere({ places }: KnownProject): boolean {
    return places.some(({ computer }) => computer === this.home()?.id);
  }

  protected letIn({ id }: Computer): void {
    void this.take(this.http.post<Connected>(this.places.api(`/computers/${id}/let-in`), {}));
  }

  protected takeOff({ id }: Computer): void {
    void this.take(this.http.delete<Connected>(this.places.api(`/computers/${id}`)));
  }

  private async take(change: Observable<Connected>): Promise<boolean> {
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
