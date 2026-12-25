import type { Capability } from './capability.ts';
import type { Computers, LentProject, System } from './computers.ts';
import { systemHere } from './here.ts';
import type { Plugin, Plugins } from './plugins.ts';
import type { OtherHarness } from './harness.ts';
import { HOME, NO_WALLS, NOT_ON, type KnownProject, type Projects } from './projects.ts';
import { canShut } from './workshop.ts';

export interface Computer {
  id: string;
  name: string;
  system: System;
  isHome: boolean;
  on: boolean;
  seen: number | null;
  /** Whether workers can change projects there, and if not, why, as a sentence. */
  works: boolean;
  why: string | null;
  /** Set while it waits for the person's yes: the projects they picked on it. Nothing is asked of it before that. */
  asks: Pick<LentProject, 'name' | 'folder' | 'remote'>[] | null;
}

export interface DataSource {
  id: string;
  name: string;
  about: string;
  where: string;
  problem: string | null;
  /** The page to change it on. */
  page: 'plugins' | null;
}


/** Everything this home reaches, in one answer: computers, the projects on them, and data. */
export class Connected {
  constructor(
    private readonly plugins: Plugins,
    private readonly projects: Projects,
    private readonly others: Computers,
    private readonly capabilities: Capability[],
    private readonly name: string,
    private readonly harnesses: OtherHarness[] = [],
  ) {}

  /** Folders and addresses only go to someone who may change them. */
  all(mayAdd: boolean, mayLetIn = mayAdd): { mayAdd: boolean; mayLetIn: boolean; computers: Computer[]; projects: KnownProject[]; everywhere: ReturnType<Projects['everywhere']>; harnesses: Pick<OtherHarness, 'id' | 'label' | 'about' | 'why'>[]; data: DataSource[] } {
    const why = !this.projects.isOn ? NOT_ON : canShut() ? null : NO_WALLS;
    const home: Computer = { id: HOME, name: this.name, system: systemHere(), isHome: true, on: true, seen: null, works: why === null, why, asks: null };
    const others = this.others.all().map(({ id, name, system, on, seen, works, why, isIn, projects }): Computer => ({
      id, name, system, isHome: false, on, seen, works, why,
      asks: isIn ? null : projects.map(({ name, folder, remote }) => ({ name, folder: mayAdd ? folder : '', remote })),
    }));
    const projects = this.projects.all();
    return {
      mayAdd,
      mayLetIn,
      computers: [home, ...others],
      projects: mayAdd ? projects : projects.map((project) => ({ ...project, places: project.places.map((place) => ({ ...place, folder: '' })) })),
      everywhere: this.projects.everywhere(),
      harnesses: this.harnesses.map(({ id, label, about, why }) => ({ id, label, about, why: mayAdd ? why : null })),
      data: [...this.capabilities.filter(({ handsOn }) => !handsOn).map(fromHost), ...this.plugins.all().map((plugin) => fromPlugin(plugin, mayAdd))],
    };
  }
}

function fromHost({ name, label, summary, isPrivate }: Capability): DataSource {
  return { id: name, name: capital(label ?? name), about: capital(summary), where: isPrivate ? 'In the app around this one' : 'Online', problem: null, page: null };
}

function fromPlugin({ id, name, about, url, signIn, tools, isOn, onIn }: Plugin, mayAdd: boolean): DataSource {
  const isAddress = URL.canParse(url) && /^https?:$/.test(new URL(url).protocol);
  return { id, name, about, where: mayAdd ? (isAddress ? new URL(url).host : url) : '', problem: !isOn ? (onIn.length ? `Switched off, but on for ${onIn.join(' and ')}.` : 'Switched off.') : problemWith(signIn, tools), page: 'plugins' };
}

function problemWith(signIn: Plugin['signIn'], tools: Plugin['tools']): string | null {
  if (signIn === 'ended') return 'Your sign-in has ended, so workers can’t use it.';
  if (signIn === 'more') return 'It wants to be allowed more than you allowed it.';
  return tools.some(({ rule }) => rule !== 'off') ? null : 'Everything in it is switched off.';
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
