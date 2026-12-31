import { computed, inject, Injectable, InjectionToken, signal, type Signal, type Type } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter, map, startWith } from 'rxjs';
import type { Voice } from '../voice/voice';

/** Draws one kind of live card, and the whole thing behind it. */
export interface Drawer {
  /** A component that shows it in an answer. It gets the card as its input `card`. */
  card: () => Promise<Type<unknown>>;
  /**
   * A component that shows all of it next to the conversation, at `open/<kind>/<id>`. It gets the id as its input
   * `id`, and says what the thing is called with `Beside`.
   */
  page?: () => Promise<Type<unknown>>;
}

/** What the app around the conversation tells it. */
export interface Host {
  /** Where the server's routes are: `/api` */
  api: string;
  /** Where these pages are in the app: `/` or `/chat`. Every address below it shows `<paper-aero>`. */
  at: string;
  signedIn: Signal<boolean>;
  /** Called when the connection drops, so the app can check that it's still signed in. */
  lost?: () => void;
  /** Where models are connected, when that's the job of the app around this one: `/settings/ai` */
  connectAt?: string;
  /** More links for the top bar. They are words, so an `icon` from an older host isn't shown. */
  links?: { to: string; name: string; icon?: string }[];
  /**
   * Has the owner show that they're there before a change goes in, and gives what the server wants to see of it. Null when
   * they stopped, or do it somewhere else. What it throws is shown when it's a `Problem`.
   */
  confirm?: (asked: { worker: string; approval: string }) => Promise<object | null>;
  /** What draws live cards, by their kind. Without one for its kind, a card's words show. */
  draws?: Readonly<Record<string, Drawer>>;
  /** Speech, for talking to the conversation out loud. Without it there's no way to talk. */
  voice?: Voice;
}

/** Something went wrong in a way that can be told to the person. */
export class Problem extends Error {}

/** The iPhone app says so in its web view. It opens `paperaero://` links itself. */
export const inPhoneApp = /\bPaperAero\//.test(navigator.userAgent);

export const PAPER_AERO = new InjectionToken<Host>('PAPER_AERO');

export interface Here {
  /** Empty for the conversation itself. */
  page: string;
  id: string;
  /** What comes after the id: which chart, in `open/chart/12`. */
  which: string;
  query: Readonly<Record<string, string | undefined>>;
}

/** Addresses that work wherever the conversation is mounted, and the one that's open now. */
@Injectable({ providedIn: 'root' })
export class Places {
  readonly host = inject(PAPER_AERO);
  private readonly router = inject(Router);
  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      map(({ urlAfterRedirects }) => urlAfterRedirects),
      startWith(this.router.url),
    ),
    { requireSync: true },
  );

  readonly here = computed((): Here => {
    const { root, queryParams } = this.router.parseUrl(this.url());
    const path = (root.children['primary']?.segments ?? []).map((segment) => segment.path);
    const base = this.to().slice(1);
    const inside = base.every((part, i) => part === path[i]);
    const [page = '', id = '', which = ''] = inside ? path.slice(base.length) : [];
    return { page, id, which, query: queryParams };
  });

  api(path: string): string {
    return `${this.host.api}${path}`;
  }

  to(...parts: string[]): string[] {
    return ['/', ...this.host.at.split('/').filter(Boolean), ...parts];
  }
}

/** What the thing next to the conversation is called, said by the page that shows it. */
@Injectable({ providedIn: 'root' })
export class Beside {
  readonly title = signal<string | null>(null);
}
