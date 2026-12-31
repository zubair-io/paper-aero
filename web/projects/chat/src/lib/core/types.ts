/** The main conversation. Any other place is a worker's id. */
export const MAIN = 'main';

export interface FileInfo {
  id: string;
  name: string;
  kind: 'document' | 'photo';
  mime: string;
  bytes: number;
  pages: number | null;
}

/** Something live in an answer. The app around the conversation draws the kinds it knows, and the words show for the rest. */
export interface Card {
  kind: string;
  id: string;
  title: string;
  words: string;
}

/** What is open next to the conversation. */
export type InFront = Pick<Card, 'kind' | 'id' | 'title'>;

/** A photo under an answer. Its address is made from its `id`, never from anything a model wrote. */
export interface Picture {
  id: string;
  /** By the clock there: 2026-10-08T15:02, or 2026-10-08 when only the day is known. */
  taken: string | null;
  place: string | null;
  /** What's in it, for someone who can't see it. */
  about: string | null;
  width: number | null;
  height: number | null;
  /** Where the app around the conversation shows it. */
  opens: { to: string; name: string } | null;
}

/** A worker's message that isn't something to read: a question to you, or only how its work is going. */
export type Tells = 'asks' | 'done' | 'failed' | 'going';

export interface Message {
  id: string;
  ord: number;
  rev: number;
  at: number;
  place: string;
  /** `main` is the main conversation speaking to a worker. */
  author: 'me' | 'chat' | 'main';
  text: string;
  state: 'sending' | 'answering' | 'answered' | 'writing' | 'done' | 'stopped' | 'failed' | 'replaced';
  replyTo: string | null;
  subject: string | null;
  error: string | null;
  model: string | null;
  /** The worker whose result or question this is. */
  worker: string | null;
  /** The question from Chat that this answers. */
  answers: string | null;
  files: FileInfo[];
  /** Not on a message that this device kept from before there were any. */
  pictures?: Picture[];
  noted: string[];
  /** Not on a message that this device kept from before there were any. Nor is the next. */
  cards?: Card[];
  /** What you had open when you wrote this. */
  inFront?: InFront | null;
  /** These three aren't on a message from a server or a device's own copy from before there were any. */
  tells?: Tells | null;
  /** What you said to the question in it. */
  settled?: string | null;
  /** Where the news in it came from, such as "Mail". */
  because?: string | null;
}

/** Something that waits for you to look at it, somewhere else. */
export interface Review {
  name: string;
  link: string;
}

export interface Part {
  title: string;
  text: string;
  state: 'waiting' | 'writing' | 'done';
}

export interface Approval {
  id: string;
  question: string;
  /** What is worth knowing before a yes. */
  mind: string[];
  yes: string;
  no: string;
  /** A yes needs the owner to show that they're there. */
  confirm?: true;
}

/** How much a worker may do: only look, act after a yes each time, or as each thing it uses is set. */
export type Role = 'look' | 'ask' | 'set';

export interface Worker {
  id: string;
  number: number;
  rev: number;
  title: string;
  task: string;
  question: string;
  state: 'queued' | 'working' | 'needs_you' | 'done' | 'failed' | 'stopped';
  doing: string;
  asks: string | null;
  /** Short answers to pick from. */
  replies: string[];
  /** Something it may only do when you say so. */
  approval: Approval | null;
  /** What it made, until you say that you reviewed it. */
  review?: Review | null;
  summary: string | null;
  error: string | null;
  difficulty: number;
  model: string | null;
  modelName: string | null;
  why: string;
  at: number;
  ended: number | null;
  basis: string;
  /** How much it may do, and how much is set for all work like it. */
  role: Role;
  roleSet: Role;
  parts: Part[];
}

/** Something Chat asked before work could start. That work begins once you answer. */
export interface Unanswered {
  /** The message that asked it. */
  id: string;
  ord: number;
  title: string;
  asks: string;
  at: number;
}

/** What the newest answer was built from. */
export interface InMind {
  about: string | null;
  used: number;
  /** Nothing has been answered yet when this is 0. */
  room: number;
  notes: Note[];
  files: FileInfo[];
  messages: { count: number; from: number; since: number } | null;
  /** Known, but left out until you mention it. */
  aside: Note[];
}

export interface Draft {
  place: string;
  text: string;
  files: FileInfo[];
  rev: number;
}

export type Update =
  | { type: 'message'; message: Message }
  | { type: 'words'; id: string; from: number; text: string }
  | { type: 'worker'; worker: Worker }
  | { type: 'part'; worker: string; position: number; from: number; text: string }
  | { type: 'draft'; draft: Draft; device: string }
  | { type: 'unanswered'; questions: Unanswered[] }
  | { type: 'mind' }
  | { type: 'notes' }
  | { type: 'connected' }
  | { type: 'laters' }
  | { type: 'now'; rev: number };

/** A timer, a reminder or work that waits for its time. */
export interface Later {
  number: number;
  kind: 'timer' | 'reminder' | 'work';
  what: string;
  repeat: 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | null;
  due: number;
}

export interface Hit {
  message: string;
  ord: number;
  at: number;
  place: string;
  author: Message['author'];
  file: string | null;
  snippet: string;
}

export interface Note {
  id: string;
  about: string;
  alsoKnownAs: string[];
  text: string;
  quote: string;
  message: string | null;
  /** Where the message is, to go back to it. */
  place: string | null;
  ord: number | null;
  at: number;
  before: { text: string; at: number; until: number }[];
  /** You let it go for now. */
  aside: boolean;
}

export interface Connection {
  id: string;
  name: string;
  url: string;
  hasKey: boolean;
  fromHost: boolean;
  /** How many answers it can give at once. */
  slots: number;
  tokenLimit: number | null;
  period: 'day' | 'week' | 'month' | null;
  used: number;
  left: number;
}

export interface ModelInfo {
  id: string;
  connection: string;
  name: string;
  inUse: boolean;
  rating: number;
  /** How many tokens it was loaded for, when that is known. */
  context: number | null;
}

export interface Models {
  connections: Connection[];
  models: ModelInfo[];
  defaults: { chat: string | null; worker: string | null };
  mayConnect: boolean;
}

/** Whether a worker may just do it, has to ask each time, or can't at all. */
export type Rule = 'free' | 'ask' | 'off';

export interface PluginTool {
  name: string;
  description: string;
  readsOnly: boolean;
  destroys: boolean;
  rule: Rule;
  /** The rule was picked for the project that is shown. */
  ownRule: boolean;
  /** The rule where no project has its own. */
  generalRule: Rule;
  changed: boolean;
}

/** Where you keep your tasks. */
export interface Tasks {
  /** What can be connected. */
  providers: { id: string; name: string; example: string; keyHelp: string }[];
  /** For work on the project that is shown, or for everything. `url` is the link to them. */
  pick: { plugin: string; url: string } | null;
  /** That was picked for the project that is shown. */
  isOwn: boolean;
  /** Where they are when no project has its own pick. */
  general: { plugin: string; url: string } | null;
}

export interface Plugin {
  id: string;
  name: string;
  about: string;
  url: string;
  hasKey: boolean;
  /** Null when it wasn't signed in to. "more" is when it wants to be allowed more than it was. */
  signIn: 'in' | 'ended' | 'more' | null;
  tools: PluginTool[];
  isOn: boolean;
  /** That was picked for the project that is shown. */
  ownOn: boolean;
  /** For one that was made here: which version is in use, and all there are, newest first. */
  made: { number: number; versions: { number: number; at: number; worker: string }[] } | null;
  /** Which kind it is, for one that tasks can be kept in. */
  tasks: string | null;
  /** It can't be used before its key is typed in. */
  needsKey: boolean;
  /** Whether it's on where no project has its own pick. */
  generalOn: boolean;
  used: number;
  lastUsed: number | null;
}

export interface Computer {
  id: string;
  name: string;
  system: 'mac' | 'linux' | 'windows' | 'other';
  isHome: boolean;
  on: boolean;
  seen: number | null;
  works: boolean;
  /** Why workers can't change projects there, as a sentence. */
  why: string | null;
  /** Set while it waits for your yes: the projects picked on it. */
  asks: { name: string; folder: string; remote: string | null }[] | null;
}

export interface KnownProject {
  id: string;
  name: string;
  remote: string | null;
  /** What does the steps of work on it. Empty for Paper Aero's own way. */
  harness: string;
  /** How many minutes a worker's command may run on it. */
  minutes: number;
  /** How much workers may do in work on it. */
  role: Role;
  /** Which of those were picked for this project. The others are as they are everywhere. */
  own: { harness: boolean; minutes: boolean; role: boolean };
  /** Whether work on it may use what is installed for it on this computer. */
  packages: boolean;
  places: { computer: string; folder: string; works: boolean; why: string | null; fromSettings: boolean }[];
}

/** The command that a project is checked with after each step. */
export interface ProjectCheck {
  /** Null when nobody picked one. */
  picked: string | null;
  /** What its own files say, or empty. */
  found: string;
}

export interface FoundProject {
  folder: string;
  name: string;
}

export interface DataSource {
  id: string;
  name: string;
  about: string;
  where: string;
  problem: string | null;
  page: 'plugins' | null;
}

export interface Connected {
  mayAdd: boolean;
  mayLetIn: boolean;
  computers: Computer[];
  projects: KnownProject[];
  /** What holds for projects without a pick of their own. */
  everywhere: { harness: string; minutes: number; role: Role };
  /** Other harnesses that are set up here, with why one can't be used, if so. */
  harnesses: { id: string; label: string; about: string; why: string | null }[];
  data: DataSource[];
}

export interface NoticeSettings {
  speaksUp: boolean;
  notify: 'all' | 'needed' | 'none';
  /** Whether a notification says what it's about. */
  details: boolean;
  quiet: { from: string; to: string } | null;
  /** Whether the app around Paper Aero shows notifications. */
  canNotify: boolean;
  /** Whether it hands over what comes in. */
  hasNews: boolean;
}
