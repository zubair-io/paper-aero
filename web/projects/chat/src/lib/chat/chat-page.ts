import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { MAIN } from '../core/types';
import { Conversation } from '../core/conversation';
import { inPhoneApp, Places } from '../core/host';
import { Looking } from '../core/looking';
import { Answer } from './answer';
import { Composer } from './composer';
import { toLines } from './lines';
import { ModelPicker } from './model-picker';
import { ConnectionsPage } from '../pages/connections';
import { DocumentView } from '../pages/document';
import { LaterPage } from '../pages/later';
import { MindPanel } from '../pages/mind-panel';
import { ModelsPage } from '../pages/models';
import { Notes } from '../pages/notes';
import { NotificationsPage } from '../pages/notifications';
import { PhotoView } from '../pages/photo';
import { PluginsPage } from '../pages/plugins';
import { Search } from '../pages/search';
import { Tasks } from '../pages/tasks';
import { Work } from '../pages/work';
import { TalkPage } from '../voice/talk-page';
import { Said } from './said';
import { describeState } from './work-state';

/** More than this above the box would push the conversation away. */
const MOST_LISTED = 3;
const NEAR_END = 120;
const NEAR_START = 600;
/** Wide enough for the conversation to stay next to a worker you opened. */
const ROOM_FOR_TWO = 1100;
/** Talking shows few words at a time, so it stands next to the conversation on a tablet or an open Duo too. */
const ROOM_FOR_TALK = 720;

const PAGES: Readonly<Record<string, string>> = {
  work: 'Work',
  tasks: 'Tasks',
  mind: 'In mind',
  notes: 'Notes',
  later: 'Later',
  notifications: 'Notifications',
  connections: 'Connections',
  models: 'Models',
  plugins: 'Plug-ins',
  search: 'Search',
  document: 'Document',
  photo: 'Photo',
  talk: 'Talk',
};

/** The whole of Paper Aero's screens. It shows whatever the address below `Host.at` says. */
@Component({
  selector: 'paper-aero',
  imports: [
    Answer,
    Composer,
    DocumentView,
    ModelPicker,
    ConnectionsPage,
    LaterPage,
    MindPanel,
    ModelsPage,
    Notes,
    NotificationsPage,
    PhotoView,
    PluginsPage,
    RouterLink,
    Said,
    Search,
    TalkPage,
    Tasks,
    Work,
  ],
  templateUrl: './chat-page.html',
  styleUrl: './chat-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'paper-aero',
    '[class.beside]': 'hasRoomBeside()',
    '[class.along]': 'hasRoomAlong()',
    '[class.full]': 'full()',
    '[class.talk]': "overlay() === 'talk'",
    '[class.carrying]': "talking() && overlay() !== 'talk'",
    '[class.minding]': 'minding()',
    '[attr.role]': "places.host.at === '/' ? 'main' : null",
  },
})
export class PaperAero {
  protected readonly inPhoneApp = inPhoneApp;
  protected readonly places = inject(Places);
  protected readonly describe = describeState;
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  protected readonly conversation = inject(Conversation);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  private readonly composer = viewChild.required(Composer);
  /** The name of the page on top of the conversation, for an app that shows where you are. */
  readonly opened = output<string | null>();
  /** Words typed elsewhere in the app, put in the box for the person to send. A draft that's there stays below them. */
  readonly words = input<string | null>(null);
  /** The open page takes the whole width, also where it has room beside the conversation. */
  readonly full = input(false);
  /** The words are in the box, so the app can let go of them. */
  readonly tookWords = output<void>();

  /** A place in the conversation to open at, from search: /?at=120 */
  protected readonly at = computed(() => (this.overlay() ? undefined : this.places.here().query['at']));
  protected readonly lines = computed(() =>
    toLines(
      this.conversation.messages(),
      this.conversation.unsent().filter(({ message }) => (message.place ?? MAIN) === MAIN),
      this.conversation.workers(),
      new Date(),
    ),
  );
  protected readonly atEnd = signal(true);
  /** Work whose card you can see says how it's going itself. The rest is listed above the box. */
  protected readonly outOfSight = computed(() =>
    this.conversation.busyWorkers().filter(({ id }) => !this.inSight().has(id)),
  );
  /** The ones that need you first. */
  protected readonly listed = computed(() => {
    const all = this.outOfSight();
    const needing = all.filter(({ state }) => state === 'needs_you');
    return [...needing, ...all.filter((worker) => !needing.includes(worker))].slice(
      0,
      Math.max(0, MOST_LISTED - this.passedOver().length),
    );
  });
  /** Asked, and passed over: something else was said since. */
  protected readonly passedOver = computed(() => {
    const newest =
      this.conversation
        .messages()
        .filter(({ author }) => author === 'me')
        .at(-1)?.ord ?? 0;
    return this.conversation.unanswered().filter(({ ord }) => ord < newest);
  });
  protected readonly goingOn = computed(
    () => this.conversation.busyWorkers().length + this.conversation.unanswered().length,
  );
  private readonly inSight = signal<ReadonlySet<string>>(new Set());
  protected readonly marked = signal<string | null>(null);
  /** A page on top of the conversation. */
  protected readonly overlay = computed(() => {
    const { page } = this.places.here();
    return Object.hasOwn(PAGES, page) ? page : null;
  });
  private readonly width = signal(0);
  /** These two set how wide the conversation is, so a page that covers it for a while doesn't move it. */
  protected readonly hasRoomBeside = computed(
    () => this.overlay() === 'work' && this.width() >= ROOM_FOR_TWO,
  );
  protected readonly hasRoomAlong = computed(() => {
    const page = this.overlay();
    return (
      (page === 'mind' && this.width() >= ROOM_FOR_TWO) || (page === 'talk' && this.width() >= ROOM_FOR_TALK)
    );
  });
  protected readonly beside = computed(() => this.hasRoomBeside() && !this.full());
  /** The panel next to the conversation, which you can go on using. */
  protected readonly along = computed(() => this.hasRoomAlong() && !this.full());
  /** In mind as a sheet, with the box in view below it. */
  protected readonly minding = computed(
    () => this.overlay() === 'mind' && !this.hasRoomAlong() && !this.full(),
  );
  /** A talk goes on under the pages you open from it. */
  protected readonly talking = signal(false);
  private before: string | null = null;
  protected readonly showsConversation = computed(
    () => this.overlay() === null || this.beside() || this.along(),
  );
  /** The conversations that can be read right now. */
  private readonly inView = computed(
    () => {
      const worker = this.overlay() === 'work' ? [this.places.here().id] : [];
      return this.showsConversation() ? [MAIN, ...worker] : worker;
    },
    { equal: (a, b) => a.join() === b.join() },
  );
  private readonly showing = computed(() => {
    const page = this.overlay();
    if (!page) return null;
    const { id } = this.places.here();
    const worker = page === 'work' && this.conversation.workers().find((each) => each.id === id);
    return worker ? worker.title : PAGES[page]!;
  });
  private loading = false;
  /** Of the conversation, when it was last scrolled into place. */
  private height = 0;

  constructor() {
    this.conversation.start();
    const destroyed = inject(DestroyRef);
    const stopLooking = inject(Looking).start(this.inView);
    destroyed.onDestroy(stopLooking);
    const sizes = new ResizeObserver(([entry]) => this.width.set(entry!.contentRect.width));
    sizes.observe(inject<ElementRef<HTMLElement>>(ElementRef).nativeElement);
    destroyed.onDestroy(() => sizes.disconnect());
    afterNextRender(() => {
      const { nativeElement: scroller } = this.scroller();
      const heights = new ResizeObserver(() => {
        this.height = scroller.clientHeight;
        this.resized();
      });
      heights.observe(scroller);
      destroyed.onDestroy(() => heights.disconnect());
    });
    effect(() => this.opened.emit(this.showing()));
    effect(() => {
      const page = this.overlay();
      const { before } = this;
      this.before = page;
      if (page || !untracked(this.talking)) return;
      if (before === 'talk') this.talking.set(false);
      else void this.router.navigate(this.places.to('talk'), { replaceUrl: true });
    });
    afterRenderEffect(() => {
      this.lines();
      this.beside();
      this.along();
      if (untracked(this.atEnd)) this.toEnd();
    });
    afterRenderEffect((onCleanup) => {
      this.lines();
      const cards = [...this.scroller().nativeElement.querySelectorAll<HTMLElement>('[data-work]')];
      const watcher = new IntersectionObserver((seen) => this.noticeCards(seen), {
        root: this.scroller().nativeElement,
        threshold: [0, 1],
      });
      cards.forEach((card) => watcher.observe(card));
      onCleanup(() => watcher.disconnect());
    });
    afterRenderEffect(() => {
      this.outOfSight();
      this.passedOver();
      if (untracked(this.atEnd)) this.toEnd();
    });
    // The box is ready to type in the moment a page on top of it closes.
    afterRenderEffect(() => {
      if (!this.overlay() && !untracked(this.talking)) this.composer().focus();
    });
    // After the page is drawn, when the box has its draft back.
    afterRenderEffect(() => {
      const words = this.words()?.trim();
      const composer = this.composer();
      if (!words || !this.conversation.opened() || !composer.restored()) return;
      untracked(() => {
        composer.putBack(words, []);
        this.tookWords.emit();
      });
    });
    effect(() => {
      const ord = Number(this.at());
      if (this.at() && Number.isSafeInteger(ord) && this.conversation.opened())
        untracked(() => void this.goTo(ord));
    });
  }

  protected toEnd(): void {
    const { nativeElement: el } = this.scroller();
    el.scrollTop = el.scrollHeight;
    this.atEnd.set(true);
  }

  protected scrolled(): void {
    const { nativeElement: el } = this.scroller();
    // It moved because its room changed, and not because someone scrolled.
    if (el.clientHeight !== this.height) return;
    this.atEnd.set(el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END);
    if (el.scrollTop < NEAR_START && this.conversation.more()) void this.loadEarlier();
  }

  protected resized(): void {
    if (this.atEnd()) this.toEnd();
  }

  protected said(): void {
    this.atEnd.set(true);
    if (this.at() || (this.overlay() && !this.along())) void this.router.navigate(this.places.to());
  }

  protected show(id: string): void {
    const element = this.scroller().nativeElement.querySelector<HTMLElement>(`[data-id="${id}"]`);
    if (!element) return;
    this.atEnd.set(false);
    element.scrollIntoView({ block: 'center' });
    this.marked.set(id);
    setTimeout(() => this.marked.update((now) => (now === id ? null : now)), 2_000);
  }

  protected async edit(id: string): Promise<void> {
    const entry = await this.conversation.takeBack(id);
    if (entry) this.composer().putBack(entry.message.text, entry.files);
  }

  /** Half a card changes nothing, or the list appearing could push a card out and bring itself back forever. */
  private noticeCards(seen: IntersectionObserverEntry[]): void {
    const now = new Set(this.inSight());
    for (const { target, isIntersecting, intersectionRatio } of seen) {
      const id = (target as HTMLElement).dataset['work']!;
      if (intersectionRatio >= 0.99) now.add(id);
      else if (!isIntersecting) now.delete(id);
    }
    if (now.size !== this.inSight().size || [...now].some((id) => !this.inSight().has(id)))
      this.inSight.set(now);
  }

  private async goTo(ord: number): Promise<void> {
    this.atEnd.set(false);
    await this.conversation.loadBackTo(ord);
    const message = this.conversation.messages().find((m) => m.ord === ord);
    if (message) afterNextRender(() => this.show(message.id), { injector: this.injector });
  }

  private async loadEarlier(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    const { nativeElement: el } = this.scroller();
    try {
      await this.conversation.loadEarlier();
      const fromEnd = el.scrollHeight - el.scrollTop;
      afterNextRender(
        () => {
          el.scrollTop = el.scrollHeight - fromEnd;
          this.loading = false;
        },
        { injector: this.injector },
      );
    } catch {
      setTimeout(() => (this.loading = false), 3_000);
    }
  }
}
