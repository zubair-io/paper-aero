import type { Card } from './card.ts';
import type { Checked } from './check.ts';
import type { FileNow, Files } from './step-files.ts';
import type { Tool } from './model.ts';
import type { Found, PictureSize } from './pictures.ts';
import type { Worker } from './workers.ts';

/**
 * Something a worker can do beyond thinking. The app around Paper Aero hands these in, so new ones
 * don't change the core.
 */
export interface Capability {
  name: string;
  /** For the main conversation, to decide who gets it: "web: search the web and read pages". */
  summary: string;
  /** For the worker that has it. */
  about: string;
  /** For a worker that may only look, where `about` speaks of changing things. */
  aboutLooking?: string;
  tools: Tool[];
  /** True when it brings in text from outside. A worker that has one can't also look through private things. */
  readsOutside: boolean;
  /** All that leaves is a question to look up. Before one goes that needs their yes, it is cut down to what they want to know. */
  onlyLooksUp?: boolean;
  /** The tools that change something instead of only looking. */
  acts?: string[];
  /**
   * What its `acts` make or change is one thing in the person's own app, which they see at once and can take back. So
   * it's one step of work however much they wrote about it, and nobody is told that they'll be asked first.
   */
  makesOne?: boolean;
  /** For one that makes things: the tools that only look. Using nothing else means nothing was made. */
  looks?: string[];
  /** The tools that have nothing left to give this worker, so it isn't offered them any more. */
  spent?(worker: Worker): string[];
  /** What it's doing with this input, for the status line: `Reading example.com`. */
  doing(input: Record<string, unknown>): string;
  /** True when it makes things instead of writing about them, so its words are a record of what it did. */
  handsOn?: boolean;
  /**
   * How things stand before a part begins, so it doesn't have to go and look. With `guide`, only what its folder says
   * about working on it, in at most that many characters.
   */
  now?(worker: Worker, guide?: number): string | Promise<string>;
  /** The files that these texts point to, the most important text first. Null where that can't be looked up. */
  filesFor?(worker: Worker, texts: string[]): Promise<Files | null>;
  /** These files as they are now, with the text of those that take no more than `room`. */
  filesNow?(worker: Worker, paths: string[], room: number): Promise<FileNow[]>;
  /** Runs the project's own check on what the worker made, by this program and not by the model. Null when there is nothing to check. */
  check?(worker: Worker, signal: AbortSignal): Promise<Checked | null>;
  /** What that is, for the status line. Left out, it's the project's own check. */
  checking?: string;
  /** What it makes is a plug-in, which is one step of work, and done with nothing else at hand that is private or a project. */
  makesPlugins?: boolean;
  /** Lets another harness work in the folder this worker has. Null where that can't be done, such as on another computer. */
  house?(worker: Worker): Promise<House | null>;
  /** The harness the person picked for this. Left out, it's Paper Aero's own. */
  harness?: string;
  /** What really happened since the last time this was called, as this program saw it. Added to the worker's own words. */
  receipt?(worker: Worker): string | Promise<string>;
  /** Everything it was used for in this work, from the record, so the work can say so. Empty when it wasn't. Left out, the work of a private one only says that it was used. */
  used?(worker: Worker): string;
  /** This work is over or was stopped, so what was only allowed for it is over too. */
  ended?(worker: string): void;
  /** How often it may use tools in one part, where the usual isn't enough. */
  rounds?: number;
  /** What the person calls it. */
  label?: string;
  /** How to do in plain words what a call keeps failing at, for a model whose calls get lost. */
  inWords?: string;
  /** The steps it wrote that way. */
  fromWords?(said: string): { tool: string; input: Record<string, unknown> }[];
  use(tool: string, input: Record<string, unknown>, context: Use): Promise<string>;
  /**
   * One of the photos it told `pictured` about, asked for each time someone looks at it. Null once it's gone, or isn't
   * theirs to see any more. Always a JPEG, PNG, WebP or GIF, upright. `small` is for a grid, about 640 pixels wide, and
   * `large` fills a screen.
   */
  picture?(id: string, size: PictureSize, signal: AbortSignal): Promise<{ mime: string; body: Blob | ReadableStream<Uint8Array> } | null>;
  /**
   * True when it shows a worker something private, so that worker can never also reach outside. One that is private and
   * reads outside, like a calendar others can write in, is only ever used by a worker it was given to.
   */
  isPrivate?: boolean;
  /** It's kept apart like something private, but what it shows anybody could look up. Having used it puts nothing of the person's at risk. */
  onlyPublic?: boolean;
  /** What it shows can be different a moment later, like a window, so the next part looks for itself. */
  passes?: boolean;
  /** The project it changes, by its id. */
  project?: string;
  /** How it is in work for this project, or for none, the way the person set it there. Null where it's off. Left out, it's the same everywhere. */
  within?(project: string | null): Capability | null;
  /** Set once a role left it with nothing but looking. */
  onlyLooks?: boolean;
  /** It holds itself to the worker's role, because what its tools do can change while the work goes on. */
  knowsRoles?: boolean;
  /** What the conversation looks up itself while the person waits. Only counts on one that is private and doesn't reach outside. */
  quick?: Quick;
  /** What to ask before this call may happen, or null when it's free to. */
  needsYes?(tool: string, input: Record<string, unknown>, worker: Worker): Promise<Ask | null>;
  /** The question for a call that is only asked about because the person wants to be asked before each. Without it, one is made from the name of the tool. */
  askFirst?(tool: string, input: Record<string, unknown>, worker: Worker): Ask | null;
  /** What to ask when the work is finished, such as whether it may go in. */
  whenDone?(worker: Worker, signal?: AbortSignal): Promise<Ask | null>;
  /** Does what they said yes to. Only ever called by this program, with the input that was in the question. */
  afterYes?(input: Record<string, unknown>, context: Use): Promise<After>;
}

/** Looking that takes no longer than a moment and changes nothing, so it needs no worker. */
export interface Quick {
  tools: Tool[];
  /** `pictured` is told about photos that came up, as with a worker. Only there when the capability has `picture`. */
  use(tool: string, input: Record<string, unknown>, signal: AbortSignal, pictured?: (photos: Found[]) => void): Promise<string>;
  /**
   * The answer to these words without any model, such as which lights are on. Null unless they ask that and nothing
   * else: a model can still answer what this passes over, and nothing puts right what it gets wrong.
   */
  answer?(words: string, signal: AbortSignal, pictured?: (photos: Found[]) => void): Promise<string | null>;
}

/** A program that works in a worker's folder, shut in the same way as the worker's commands. */
export interface Guest {
  line: string[];
  /** A folder it can write to besides the worker's. */
  own: string;
  /** Folders it can read, such as the one it's installed in. */
  reads: string[];
  /** The one port of this computer it can reach. Null where it needs none. */
  port: number | null;
  env: Record<string, string>;
  /** It may start no other programs. */
  isAlone?: boolean;
}

export interface House {
  start(guest: Guest): {
    /** One message, on one line. */
    tell(message: object): void;
    /** Hears each line, until it ends. Then gives the last it had to say about what went wrong. */
    listen(hear: (line: string) => void): Promise<string>;
    /** Ends it, and everything it started. */
    end(): void;
  };
  /** Puts a command it ran in the record. */
  ran(command: string, how: string): void;
  /** How long a command may run. */
  longestMs: number;
}

/** Something only the person can allow. What they see and what then happens are the same thing. */
export interface Ask {
  question: string;
  /** Exactly what would happen, in full, as plain text. */
  detail: string;
  /** What is worth knowing before saying yes. */
  mind: string[];
  yes: string;
  no: string;
  input: Record<string, unknown>;
  /** It only proposes, and the person decides where it's proposed. So nobody has to be asked, unless they want to be each time. */
  proposes?: boolean;
  /**
   * A mistake in it could let someone in, or can't be taken back. A yes only counts once the person has shown that
   * they're there, and where the app has no way to ask for that, it isn't done.
   */
  sensitive?: boolean;
  /** A yes also puts something on the list of what workers can use, as adding a plug-in does. So only a device that may do that can say it. */
  adds?: boolean;
}

export interface After {
  said: string;
  /** Set when it didn't happen and the worker has to do something first. */
  task?: string;
  /** Set when it didn't happen for a reason that is the person's to clear, so the question stays. */
  blocked?: boolean;
  /** Set when it's now somewhere for them to review, such as a pull request. It stays with them until they say they did. */
  review?: Review;
}

export interface Review {
  /** Such as "Pull request 12 in calculator". */
  name: string;
  link: string;
}

export interface Use {
  worker: Worker;
  signal: AbortSignal;
  /** Set only when the person said yes to this very call. */
  approved?: boolean;
  /** The answer is wanted in one go, so a search opens the likeliest few pages instead of one. */
  atOnce?: boolean;
  /** Puts something live in the message that tells what came of this work. */
  shows?: (card: Card) => void;
  /** Told about links that came up, so the worker may show them. */
  linked?: (links: string[]) => void;
  /** Told about photos that came up, so the worker may show them. What it gives back has to name each by the same id. */
  pictured?: (photos: Found[]) => void;
  /**
   * Told about each page that was really read, so nothing else can be given as a source. What it answers stands in for
   * the page. `more` reads other passages of the same page.
   */
  opened?: (link: string, page: string, more: (lookFor: string) => Promise<string>) => Promise<string>;
}
