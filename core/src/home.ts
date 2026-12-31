import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from './capability.ts';
import { Chat, type Update } from './chat.ts';
import { Control, type ControlOptions } from './control.ts';
import { Computers } from './computers.ts';
import { Connected } from './connected.ts';
import { openDatabase } from './db.ts';
import { Desk, type Connect, type HostConnection } from './desk.ts';
import { FileStore } from './files.ts';
import { Finder } from './finder.ts';
import { createHandler, type Confirm, type Handler } from './handler.ts';
import type { OtherHarness } from './harness.ts';
import { nameHere } from './here.ts';
import { Laters } from './later.ts';
import { Levels } from './levels.ts';
import { Lock } from './lock.ts';
import { Meanings, type Meaning } from './meaning.ts';
import { News, type Arrival, type NewsOptions } from './news.ts';
import { Notes } from './notes.ts';
import { Notices, type Notice, type Why } from './notices.ts';
import { making } from './making.ts';
import { Pictures } from './pictures.ts';
import { Plugins } from './plugins.ts';
import { github } from './github.ts';
import { gitlab } from './gitlab.ts';
import type { TaskProvider } from './tasks.ts';
import type { WayOutOptions } from './way-out.ts';
import { Projects, type ProjectsOptions } from './projects.ts';
import type { ProgramOptions } from './program.ts';
import { MAIN, Store, type Message } from './store.ts';
import { Tell, type Told } from './tell.ts';
import { VoiceModels } from './voice-models.ts';
import { Workers, type Runner } from './workers.ts';

export interface HomeOptions {
  /** A folder of its own. Everything this home knows is in here, so moving the folder moves the home. */
  folder: string;
  /** Models the app around Paper Aero already has. */
  connections?: HostConnection[];
  /**
   * Locks the keys of models and plug-ins, so a copy of the folder holds none that can be read. At least 32 characters
   * that nobody can guess, kept outside the folder. With another one, or none, those keys have to be put in again.
   */
  secret?: string;
  /** What workers can do beyond thinking. */
  capabilities?: Capability[];
  /** Plug-ins that run as programs here. They can do whatever this app can, so only someone who looks after the computer should list them. */
  programs?: ProgramOptions[];
  /** Whether workers can make plug-ins. Each is shut in, and only used once the person said yes to it. */
  makesPlugins?: boolean;
  /** For tests: how what a plug-in made here asks for goes out, once that was allowed. */
  reach?: WayOutOptions['send'];
  /** Projects on this computer that workers may change. Left out, there are none and none can be added. */
  projects?: ProjectsOptions;
  /** Other harnesses that can do the steps of work on a project, for the person to pick from. */
  harnesses?: OtherHarness[];
  /** Where the person can keep their tasks, to pick from. GitLab and GitHub when left out. */
  taskProviders?: TaskProvider[];
  /** Lets the person pick apps on this Mac for workers to use, one window at a time. Left out, there is no such thing. None are picked at first. */
  control?: ControlOptions;
  /**
   * Turns text into meaning, so that a search also finds what was said in other words. Everything said here goes through it, and so do
   * the documents. `meaningFrom` makes one from an address and a model. Left out, only words are searched.
   */
  meaning?: Meaning;
  /** What to call this computer. */
  computer?: string;
  /** Decides when workers run and keeps the time for what is set for later. Only for an app that already has something that does. */
  runner?: Runner;
  /** Shows the person a notification. Paper Aero decides what is worth one and when. Left out, there are none. */
  notify?: (notice: Notice) => void;
  /** They have these conversations in front of them: `main`, or a worker's id. What was shown about them can go. */
  seen?: (places: string[]) => void;
  /** What helps to tell whether something that came in matters. Hand what came in to `arrived`. */
  news?: NewsOptions;
  /**
   * Has the owner show that they're there, such as with a passkey, before a yes puts a change in a project. Being signed in isn't
   * enough then, and neither is a yes that was typed. Left out, a yes is enough.
   */
  confirm?: Confirm;
  /** For tests. */
  connect?: Connect;
  /** For tests: how speech model files are downloaded. */
  download?: typeof fetch;
  retryAfter?: number[];
  /** For tests: how long a computer that went off is waited for. */
  patienceMs?: number;
}

export interface Home extends Handler {
  store: Store;
  files: FileStore;
  desk: Desk;
  notes: Notes;
  finder: Finder;
  workers: Workers;
  laters: Laters;
  plugins: Plugins;
  projects: Projects;
  computers: Computers;
  chat: Chat;
  notices: Notices;
  news: News;
  /** Things that came in for the person, such as mail. It speaks up by itself when one matters. Without any, it only ever answers. */
  arrived: (arrivals: Arrival[]) => void;
  /**
   * Posts something in the main conversation, word for word and without a model, and lets them know the way news does.
   * False when this id was posted before. Then nothing happens.
   */
  tell: (told: Told) => boolean;
  listen: (listener: (update: Update) => void) => () => void;
  /** Resolves when nothing is being answered, noted or worked on. */
  idle: () => Promise<void>;
  close: () => void;
}

/** One person's Paper Aero: a conversation, what it knows, and the workers beside it. */
export function openHome({ folder, connections, secret, capabilities = [], programs, makesPlugins = false, reach, projects: work, harnesses = [], control: controls, taskProviders = [gitlab, github], computer = nameHere(), connect, download, retryAfter, patienceMs, runner, notify, seen, news: newsOptions, confirm, meaning }: HomeOptions): Home {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const store = new Store(openDatabase(join(folder, 'paper-aero.sqlite')));
  const lock = new Lock(secret);
  lock.closeAll(store.db);
  const files = new FileStore(folder);
  const listeners = new Set<(update: Update) => void>();
  const announce = (update: Update) => {
    listeners.forEach((listener) => listener(update));
    if (update.type === 'message') meanings.catchUp();
  };
  const listen = (listener: (update: Update) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const notices = new Notices(store, notify, (places) => {
    if (places.includes(MAIN)) chat.looked();
    seen?.(places);
  });
  /** The same, and lets them know when something came by itself. */
  const telling = (why: (message: Message) => Why) => (update: Update, brief?: string) => {
    announce(update);
    if (update.type === 'message' && update.news) notices.about(update.message, why(update.message), brief);
  };
  const desk = new Desk(store, connect, Date.now, lock);
  if (connections) desk.keepInStep(connections);
  const notes = new Notes(
    store,
    desk,
    (message) => {
      if (message) announce({ type: 'message', message });
      announce({ type: 'notes' });
    },
    retryAfter?.[0],
  );
  const meanings = new Meanings(store, meaning ?? null, () => chat.busy, retryAfter?.[0]);
  const finder = new Finder(store, notes, meanings);
  const levels = new Levels(store.db);
  const pictures = new Pictures(store.db);
  const plugins = new Plugins(store.db, lock, programs, levels, join(folder, 'made'), reach, taskProviders);
  const makers = makesPlugins ? making(join(folder, 'making'), plugins) : null;
  const computers: Computers = new Computers(store.db, () => {
    projects.refresh();
    announce({ type: 'connected' });
  }, patienceMs);
  const projects: Projects = new Projects(store.db, computers, work ?? null, computer, levels);
  const control = controls ? new Control(levels, controls) : null;
  const able = () => [...capabilities, ...(control?.capabilities() ?? []), ...(makers?.() ?? []), ...projects.capabilities(), ...plugins.capabilities()];
  const connected = new Connected(plugins, projects, computers, capabilities, computer, harnesses);
  const workers = new Workers(store, desk, notes, finder, able, (update) => announceWork(update), retryAfter, runner, harnesses, levels, confirm !== undefined, pictures);
  const announceWork = telling(({ worker }) => (worker && workers.get(worker)?.state === 'needs_you' ? 'needs_you' : 'finished'));
  const laters: Laters = new Laters(store.db, (later, late) => chat.happen(later, late), runner);
  const chat: Chat = new Chat(store, files, desk, notes, finder, workers, laters, pictures, able, telling(() => 'set'), retryAfter, () => [control?.notYet(), projects.notYet()].filter(Boolean).join('\n\n'), () => projects.whyNone());
  const announceNews = telling(() => 'news');
  const news = new News(store, desk, notes, notices, (message, brief) => announceNews({ type: 'message', message, news: true }, brief), newsOptions);
  const told = new Tell(store, notices, (message) => announce({ type: 'message', message, news: true }));
  const voiceModels = new VoiceModels(folder, download, download ? 0 : 1);
  const handler = createHandler({ store, chat, files, desk, notes, finder, workers, laters, plugins, projects, computers, connected, harnesses, makesPlugins: makers !== null, voiceModels, confirm, notices, news, pictures, able, control, announce, listen });

  chat.resume();
  notes.resume();
  workers.resume();
  laters.resume();
  notices.resume();
  news.resume();
  meanings.catchUp();

  return {
    store,
    files,
    desk,
    notes,
    finder,
    workers,
    laters,
    plugins,
    projects,
    computers,
    chat,
    notices,
    news,
    arrived: (arrivals) => news.arrived(arrivals),
    tell: (what) => told.post(what),
    listen,
    ...handler,
    async idle() {
      await chat.idle();
      await notes.idle();
      await workers.idle();
      await news.idle();
      if (chat.busy || workers.busy) return this.idle();
      await meanings.idle();
    },
    close() {
      listeners.clear();
      chat.close();
      notes.stop();
      workers.close();
      laters.close();
      news.close();
      meanings.close();
      notices.close();
      computers.close();
      desk.close();
      plugins.close();
      control?.close();
      store.db.close();
    },
  };
}
