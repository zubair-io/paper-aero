import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from './capability.ts';
import { Chat, type Update } from './chat.ts';
import { Computers } from './computers.ts';
import { Connected } from './connected.ts';
import { openDatabase } from './db.ts';
import { Desk, type Connect, type HostConnection } from './desk.ts';
import { FileStore } from './files.ts';
import { createHandler, type Handler } from './handler.ts';
import type { OtherHarness } from './harness.ts';
import { nameHere } from './here.ts';
import { Laters } from './later.ts';
import { Lock } from './lock.ts';
import { Notes } from './notes.ts';
import { Plugins } from './plugins.ts';
import { Projects, type ProjectsOptions } from './projects.ts';
import type { ProgramOptions } from './program.ts';
import { Store } from './store.ts';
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
  /** Projects on this computer that workers may change. Left out, there are none and none can be added. */
  projects?: ProjectsOptions;
  /** Other harnesses that can do the steps of work on a project, for the person to pick from. */
  harnesses?: OtherHarness[];
  /** What to call this computer. */
  computer?: string;
  /** Decides when workers run and keeps the time for what is set for later. Only for an app that already has something that does. */
  runner?: Runner;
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
  workers: Workers;
  laters: Laters;
  plugins: Plugins;
  projects: Projects;
  computers: Computers;
  chat: Chat;
  listen: (listener: (update: Update) => void) => () => void;
  /** Resolves when nothing is being answered, noted or worked on. */
  idle: () => Promise<void>;
  close: () => void;
}

/** One person's Paper Aero: a conversation, what it knows, and the workers beside it. */
export function openHome({ folder, connections, secret, capabilities = [], programs, projects: work, harnesses = [], computer = nameHere(), connect, download, retryAfter, patienceMs, runner }: HomeOptions): Home {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const store = new Store(openDatabase(join(folder, 'paper-aero.sqlite')));
  const lock = new Lock(secret);
  lock.closeAll(store.db);
  const files = new FileStore(folder);
  const listeners = new Set<(update: Update) => void>();
  const announce = (update: Update) => listeners.forEach((listener) => listener(update));
  const listen = (listener: (update: Update) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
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
  const plugins = new Plugins(store.db, lock, programs);
  const computers: Computers = new Computers(store.db, () => {
    projects.refresh();
    announce({ type: 'connected' });
  }, patienceMs);
  const projects: Projects = new Projects(store.db, computers, work ?? null, computer);
  const able = () => [...capabilities, ...projects.capabilities(), ...plugins.capabilities()];
  const connected = new Connected(plugins, projects, computers, capabilities, computer, harnesses);
  const workers = new Workers(store, desk, notes, able, announce, retryAfter, runner, harnesses);
  const laters: Laters = new Laters(store.db, (later, late) => chat.happen(later, late), runner);
  const chat: Chat = new Chat(store, files, desk, notes, workers, laters, able, announce, retryAfter);
  const voiceModels = new VoiceModels(folder, download, download ? 0 : 1);
  const handler = createHandler({ store, chat, files, desk, notes, workers, laters, plugins, projects, computers, connected, harnesses, voiceModels, announce, listen });

  chat.resume();
  notes.resume();
  workers.resume();
  laters.resume();

  return {
    store,
    files,
    desk,
    notes,
    workers,
    laters,
    plugins,
    projects,
    computers,
    chat,
    listen,
    ...handler,
    async idle() {
      await chat.idle();
      await notes.idle();
      await workers.idle();
      if (chat.busy || workers.busy) await this.idle();
    },
    close() {
      listeners.clear();
      chat.close();
      notes.stop();
      workers.close();
      laters.close();
      computers.close();
      desk.close();
      plugins.close();
      store.db.close();
    },
  };
}
