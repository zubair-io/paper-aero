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
import { MAIN, type InFront } from '../core/types';
import { Conversation } from '../core/conversation';
import { Beside, type Here, inPhoneApp, Places } from '../core/host';
import { Looking } from '../core/looking';
import { Answer } from './answer';
import { Composer } from './composer';
import { toLines } from './lines';
import { Dock } from './dock';
import { ModelPicker } from './model-picker';
import { ConnectionsPage } from '../pages/connections';
import { DocumentView } from '../pages/document';
import { LaterPage } from '../pages/later';
import { MindPanel } from '../pages/mind-panel';
import { ModelsPage } from '../pages/models';
import { Notes } from '../pages/notes';
import { NotificationsPage } from '../pages/notifications';
import { PhotoView } from '../pages/photo';
import { PhotosPage } from '../pages/photos';
import { PluginsPage } from '../pages/plugins';
import { Search } from '../pages/search';
import { ShownPhoto } from '../pages/shown-photo';
import { Tasks } from '../pages/tasks';
import { Thing } from '../pages/thing';
import { Work } from '../pages/work';
import { TalkLine } from '../voice/talk-line';
import { Talking } from '../voice/talking';
import { Said } from './said';
import { Spoken } from './spoken';
import { Told } from './told';
import { toTurns, type Turn } from './turns';
import { YourTurn } from './your-turn';

const NEAR_END = 120;
const NEAR_START = 600;
/** Wide enough for the conversation to stay next to a worker you opened. */
const ROOM_FOR_TWO = 1100;
/** Wide enough for what needs you to have a column of its own. */
const ROOM_FOR_TURNS = 1000;
/** With less height than this, as above a keyboard, what needs you is one line until you open it. */
const ROOM_FOR_CARD = 520;
/** What stays clear above the sentence being read out: the links along the top, and a little air. */
const ABOVE_SENTENCE = 96;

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
  open: 'Open',
  photos: 'Photos',
  picture: 'Photo',
};

/** Pages that stay as they are while you look at one of their photos. */
const UNDER_A_PHOTO = new Set(['photos', 'work']);

/** The whole of Paper Aero's screens. It shows whatever the address below `Host.at` says. */
@Component({
  selector: 'paper-aero',
  imports: [
    Answer,
    Composer,
    DocumentView,
    ModelPicker,
    ConnectionsPage,
    Dock,
    LaterPage,
    MindPanel,
    ModelsPage,
    Notes,
    NotificationsPage,
    PhotosPage,
    PhotoView,
    PluginsPage,
    RouterLink,
    Said,
    Search,
    ShownPhoto,
    Spoken,
    TalkLine,
    Tasks,
    Thing,
    Told,
    Work,
    YourTurn,
  ],
  templateUrl: './chat-page.html',
  styleUrl: './chat-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [Talking],
  host: {
    class: 'paper-aero',
    '[class.beside]': 'hasRoomBeside()',
    '[class.along]': 'hasRoomAlong()',
    '[class.sided]': 'hasTurnsBeside()',
    '[class.full]': 'full()',
    '[class.carrying]': 'isCarrying()',
    '[class.minding]': 'minding()',
    '[class.asking]': 'asking()',
    '[style.--foot.px]': 'asking() && !beside() ? foot() : null',
    '[attr.role]': "places.host.at === '/' ? 'main' : null",
  },
})
export class PaperAero {
  protected readonly inPhoneApp = inPhoneApp;
  protected readonly places = inject(Places);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly conversation = inject(Conversation);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  private readonly footer = viewChild.required<ElementRef<HTMLElement>>('footer');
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
  protected readonly isEmpty = computed(
    () => this.conversation.opened() && !this.lines().length && !this.talking.state().yours,
  );
  protected readonly atEnd = signal(true);
  /** Asked, and passed over: something else was said since. */
  protected readonly passedOver = computed(() => {
    const newest =
      this.conversation
        .messages()
        .filter(({ author }) => author === 'me')
        .at(-1)?.ord ?? 0;
    return this.conversation.unanswered().filter(({ ord }) => ord < newest);
  });
  /** All that waits for you. A question you were only just asked is right there, above the box. */
  protected readonly turns = computed(() => toTurns(this.conversation.workers(), this.passedOver()));
  private readonly chosen = signal<string | null>(null);
  protected readonly turn = computed(
    () => this.turns().find(({ id }) => id === this.chosen()) ?? this.turns()[0],
  );
  /** Whether you folded the card above the box, or opened it. Until then its room decides. */
  private readonly folded = signal<boolean | null>(null);
  private readonly answering = signal<string | null>(null);
  /** What your next words answer. It ends by itself when that no longer waits. */
  protected readonly to = computed(() => this.turns().find(({ id }) => id === this.answering()) ?? null);
  protected readonly isShut = computed(
    () =>
      this.to() !== null ||
      (this.folded() ?? (this.tall() < ROOM_FOR_CARD || (this.asking() && !this.beside()))),
  );
  protected readonly working = computed(() =>
    this.conversation.busyWorkers().filter(({ state }) => state !== 'needs_you'),
  );
  protected readonly marked = signal<string | null>(null);
  /** A page on top of the conversation. */
  protected readonly overlay = computed(() => {
    const { page } = this.places.here();
    return Object.hasOwn(PAGES, page) ? page : null;
  });
  protected readonly isLooking = computed(() => this.overlay() === 'picture');
  /** The page a photo was opened from stays where it is under the photo. */
  protected readonly under = computed((): Here | null => {
    const here = this.places.here();
    if (!this.isLooking()) return this.overlay() ? here : null;
    const [page = '', id = ''] = (here.query['from'] ?? '').split('/');
    return UNDER_A_PHOTO.has(page) ? { page, id, which: '', query: {} } : null;
  });
  private readonly width = signal(0);
  private readonly tall = signal(Infinity);
  protected readonly foot = signal(0);
  /** A live thing is open, and what is typed is most likely about that, so the box stays with it. */
  protected readonly asking = computed(() => this.overlay() === 'open');
  protected readonly inFront = computed((): InFront | null => {
    const { id: kind, which: id } = this.places.here();
    return this.asking() && kind && id ? { kind, id, title: this.thing.title() ?? kind } : null;
  });
  private readonly askedFrom = signal(Number.MAX_SAFE_INTEGER);
  /** What came back on something said here, while the thing covers the conversation. */
  protected readonly lastWord = computed(() => {
    if (!this.asking() || this.beside()) return null;
    const unsent = this.conversation
      .unsent()
      .filter(({ message }) => (message.place ?? MAIN) === MAIN)
      .at(-1);
    if (unsent)
      return unsent.problem
        ? `Not sent. ${unsent.problem}`
        : this.conversation.connected()
          ? 'Sending…'
          : 'Not sent yet. It goes when the connection is back.';
    const messages = this.conversation.messages();
    const asked = messages.filter(({ author }) => author === 'me').at(-1);
    if (!asked || asked.ord < this.askedFrom()) return null;
    const answer = messages
      .filter(({ author, ord, text }) => author === 'chat' && ord > asked.ord && text)
      .at(-1);
    return answer?.text ?? asked.error ?? 'Reading that…';
  });
  /** These two set how wide the conversation is, so a page that covers it for a while doesn't move it. */
  protected readonly hasRoomBeside = computed(
    () => (this.under()?.page === 'work' || this.asking()) && this.width() >= ROOM_FOR_TWO,
  );
  protected readonly hasRoomAlong = computed(
    () => ['mind', 'photos'].includes(this.under()?.page ?? '') && this.width() >= ROOM_FOR_TWO,
  );
  protected readonly beside = computed(() => this.hasRoomBeside() && !this.full());
  /** The panel next to the conversation, which you can go on using. */
  protected readonly along = computed(() => this.hasRoomAlong() && !this.full());
  /** In mind as a sheet, with the box in view below it. */
  protected readonly minding = computed(
    () => this.overlay() === 'mind' && !this.hasRoomAlong() && !this.full(),
  );
  private readonly thing = inject(Beside);
  protected readonly talking = inject(Talking);
  /** A talk goes on under the pages that cover its box. */
  protected readonly isCarrying = computed(
    () =>
      this.talking.isOn() &&
      (this.isLooking() || (this.overlay() !== null && !this.minding() && !this.along() && !this.asking())),
  );
  protected readonly showsConversation = computed(
    () => !this.isLooking() && (this.overlay() === null || this.beside() || this.along()),
  );
  /** A column of its own next to the conversation, under the pages that cover both. */
  protected readonly hasTurnsBeside = computed(
    () => this.width() >= ROOM_FOR_TURNS && !this.hasRoomBeside() && !this.hasRoomAlong() && !this.isEmpty(),
  );
  /** Whether a question stands open above the box. */
  protected readonly asksHere = computed(
    () => !this.hasTurnsBeside() && !this.minding() && !this.isShut() && this.turns().length > 0,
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
    if (page === 'open') return this.thing.title();
    const { id } = this.places.here();
    const worker = page === 'work' && this.conversation.workers().find((each) => each.id === id);
    return worker ? worker.title : PAGES[page]!;
  });
  private loading = false;
  /** Of the conversation, when it was last scrolled into place. */
  private height = 0;
  private placed = 0;

  constructor() {
    this.conversation.start();
    const destroyed = inject(DestroyRef);
    const stopLooking = inject(Looking).start(this.inView);
    destroyed.onDestroy(stopLooking);
    const sizes = new ResizeObserver(([entry]) => {
      this.width.set(entry!.contentRect.width);
      this.tall.set(entry!.contentRect.height);
    });
    sizes.observe(this.element);
    destroyed.onDestroy(() => sizes.disconnect());
    afterNextRender(() => {
      const { nativeElement: scroller } = this.scroller();
      const heights = new ResizeObserver(() => {
        this.height = scroller.clientHeight;
        this.resized();
      });
      heights.observe(scroller);
      heights.observe(scroller.querySelector('.column')!);
      destroyed.onDestroy(() => heights.disconnect());
      const { nativeElement: footer } = this.footer();
      const feet = new ResizeObserver(() => this.foot.set(footer.offsetHeight));
      feet.observe(footer);
      destroyed.onDestroy(() => feet.disconnect());
    });
    effect(() => this.opened.emit(this.showing()));
    effect(() => this.talking.inFront.set(this.inFront()));
    effect(() => {
      if (this.talking.spoke()) untracked(() => this.asking() && this.listenForAnswer());
    });
    afterRenderEffect(() => {
      this.lines();
      this.beside();
      this.along();
      this.talking.state().yours;
      this.talking.sentence();
      if (untracked(this.atEnd)) this.toEnd();
    });
    // The box is ready to type in the moment a page on top of it closes.
    afterRenderEffect(() => {
      if (!this.overlay()) this.composer().focus();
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
    el.scrollTop = this.restingPlace();
    this.placed = el.scrollTop;
    this.atEnd.set(true);
  }

  /** The end, or as near to it as keeps the sentence being read out in view while you say nothing. */
  private restingPlace(): number {
    const { nativeElement: el } = this.scroller();
    const end = el.scrollHeight - el.clientHeight;
    const sentence = untracked(this.talking.sentence)?.getBoundingClientRect();
    if (!sentence || untracked(this.talking.state).yours) return end;
    const { top, bottom } = el.getBoundingClientRect();
    const furthest = Math.max(0, el.scrollTop + sentence.top - top - ABOVE_SENTENCE);
    if (end <= furthest) return end;
    return el.scrollTop <= furthest && sentence.bottom <= bottom ? el.scrollTop : furthest;
  }

  protected scrolled(): void {
    const { nativeElement: el } = this.scroller();
    // It moved because its room changed, and not because someone scrolled.
    if (el.clientHeight !== this.height) return;
    // Nor when it's where it was put, and what was said got longer since.
    if (this.atEnd() && Math.abs(el.scrollTop - this.placed) < 1) return;
    this.atEnd.set(Math.abs(this.restingPlace() - el.scrollTop) < NEAR_END);
    if (el.scrollTop < NEAR_START && this.conversation.more()) void this.loadEarlier();
  }

  protected resized(): void {
    if (this.atEnd()) this.toEnd();
  }

  /** Only what comes of something said from here on is shown over the open thing. */
  private listenForAnswer(): void {
    this.askedFrom.set((this.conversation.messages().at(-1)?.ord ?? 0) + 1);
  }

  protected said(): void {
    this.atEnd.set(true);
    if (this.asking()) return this.listenForAnswer();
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

  protected choose(id: string): void {
    this.chosen.set(id);
  }

  /** From the line about it in the conversation to where you can do it. */
  protected bring(id: string): void {
    if (this.beside() && !this.asking()) return void this.router.navigate(this.places.to('work', id));
    this.choose(id);
    this.folded.set(false);
    this.answering.set(null);
    afterNextRender(() => this.flash(id), { injector: this.injector });
  }

  protected answer(turn: Turn): void {
    this.answering.set(turn.id);
    this.composer().take();
  }

  protected fold(folded: boolean): void {
    this.folded.set(folded);
    if (!folded) this.answering.set(null);
  }

  private flash(id: string): void {
    const card = this.element.querySelector(`[data-turn="${id}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'nearest' });
    card.classList.remove('flash');
    // Read, so that the browser starts it anew.
    void (card as HTMLElement).offsetWidth;
    card.classList.add('flash');
  }

  protected async edit(id: string): Promise<void> {
    const entry = await this.conversation.takeBack(id);
    if (entry) this.composer().putBack(entry.message.text, entry.files);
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
