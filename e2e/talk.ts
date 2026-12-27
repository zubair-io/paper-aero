/**
 * Holds one real conversation with a real model and prints what happened, as Markdown.
 *
 *   bun e2e/talk.ts http://localhost:11434/v1 qwen3:4b [seconds between messages] [target | hard | build | eclipse]
 *
 * A restart in the middle is part of the hard one. EFFORT=none keeps a small model from thinking for minutes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, web, workshop, type Home } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece } from '../core/src/workers.ts';

const [url, model, pause = '20', which = 'target'] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

/** `RESTART` closes everything mid-work and opens it again, as a server that was restarted would. */
const RESTART = Symbol('restart');
/** Said only when the last answer was a question. */
interface IfAsked {
  ifAsked: string;
}

const CONVERSATIONS: Record<string, (string | typeof RESTART | IfAsked)[]> = {
  target: [
    `Remember that Airport has been renamed to Transit.
All my applications should use the Transit design system.

I'm building a new application called Maple Preview.
Its primary goal is to open a 100-megapixel RAW
photograph in under 250 milliseconds.

Investigate how we could achieve this. Consider launch
performance, embedded previews, memory management and
rendering. Identify the biggest technical risks and
propose a validation plan.

While you're working, I want to continue chatting.`,
    'What should I make for dinner?',
    'Where are we with the investigation?',
    'What did we rename the design system to?',
    'Actually, change the performance target to 200 ms.',
    'What was our original performance target?',
  ],
  hard: [
    'I want photos to feel faster.',
    'I mean Maple, my photo app, when I open a folder with about 4,000 RAW files on a network drive. Look into it properly.',
    { ifAsked: 'I build it. It’s my own app, so anything in it can change.' },
    'Separately, compare SQLite and plain JSON files for keeping my notes. I have about 20,000 of them and edit them on three devices.',
    'For the photos, assume the drive is Wi-Fi only.',
    RESTART,
    'Sorry, scrap that, it’s wired at 2.5 gigabit after all.',
    'Actually no. Wi-Fi 7. That’s final.',
    'Where are we with both?',
    'Which network did I first say, and what is it now?',
    'What’s 15% of 84?',
  ],
  eclipse: [
    'I want to see the next total solar eclipse. Investigate when it is and where to go: compare three places by how long it lasts, the chance of a clear sky and how easy they are to reach. Name the biggest risks and give me a plan.',
  ],
  build: [
    `Build me the first piece of Maple Preview: a small command line tool in one language you have here, called preview, that opens a RAW photo file and gets the largest JPEG preview out of it as fast as possible. It should read the TIFF structure (the way DNG, NEF, ARW and CR2 files are laid out) and must not read the whole file into memory. It prints the size of the preview and how many milliseconds it took. Test it with files you make yourself, one of them at least 100 megabytes, and show me the times.`,
    'How is the build going?',
  ],
};

const conversation = CONVERSATIONS[which];
if (!conversation) throw new Error(`There is no conversation called ${which}.`);
/** KEEP=<folder> leaves the conversation there, to open in the app. BUILD=<folder> lets workers build. LOOK_UP=no keeps them off the web. */
const keep = process.env['KEEP'];
const folder = keep ?? mkdtempSync(join(tmpdir(), 'paper-aero-talk-'));
const build = process.env['BUILD'] ? workshop({ folder: process.env['BUILD'] }) : null;
if (process.env['BUILD'] && !build) throw new Error('Commands can’t be shut in on this computer, so workers can’t build.');
const effort = process.env['EFFORT'] as Effort | undefined;
const openIt = () => openHome({
  folder,
  capabilities: [...(process.env['LOOK_UP'] === 'no' ? [] : [web({ searchServer: process.env['SEARCH_SERVER'], searchKey: process.env['BRAVE_SEARCH_KEY'] })]), ...(build ? [build] : [])],
  ...(effort
    ? {
        connect: ({ url, key }, name) => {
          const model = new CompatibleModel(url, key ?? undefined, name, true);
          return { name, reply: (turns, tools, signal, onText) => model.reply(turns, tools, signal, onText, effort) };
        },
      }
    : {}),
  connections: [{ id: 'talk', name: 'Talk', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
});
const started = Date.now();
const clock = () => `${((Date.now() - started) / 1000).toFixed(0)} s`;
const firstWords = new Map<string, number>();
const seen = new Map<string, string>();
const watch = (home: Home) => home.listen((update) => {
  if (update.type === 'message' && update.message.state === 'writing') firstWords.set(update.message.replyTo ?? '', Date.now());
  if (update.type === 'worker' && seen.get(update.worker.id) !== update.worker.doing) {
    seen.set(update.worker.id, update.worker.doing);
    console.error(`[${clock()}] worker ${update.worker.number} ${update.worker.state}: ${update.worker.doing}`);
  }
});
let home = openIt();
watch(home);

const answered = async (id: string) => {
  while (home.store.message(id)!.state === 'answering') await Bun.sleep(50);
};
let lastAnswer = '';
for (const next of conversation) {
  if (typeof next === 'object' && !/\?\W*$/.test(lastAnswer)) continue;
  const text = typeof next === 'object' ? next.ifAsked : next;
  if (typeof text === 'symbol') {
    console.error(`[${clock()}] restarting`);
    home.close();
    home = openIt();
    watch(home);
    continue;
  }
  const { id, at } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: 'America/New_York' });
  console.error(`[${clock()}] said: ${text.slice(0, 60).replace(/\n/g, ' ')}`);
  await answered(id);
  lastAnswer = home.store.answerTo(id)?.text ?? '';
  console.error(`[${clock()}] answered. First words after ${(((firstWords.get(id) ?? Date.now()) - at) / 1000).toFixed(1)} s`);
  await Bun.sleep(Number(pause) * 1000);
}
await home.idle();

console.log(`# A conversation with ${model}\n`);
for (const message of home.store.latest(100)) {
  const who = message.author === 'me' ? 'Me' : message.worker ? `Worker, ${message.subject}` : `Paper Aero · ${message.subject ?? 'no subject'}`;
  const wait = firstWords.get(message.id) ? ` (first words after ${((firstWords.get(message.id)! - message.at) / 1000).toFixed(1)} s)` : '';
  console.log(`**${who}**${wait}\n\n${message.text || message.error}\n`);
  for (const { title, words } of message.cards) console.log(`> **${title}** ${words}\n`);
  if (message.noted.length) console.log(`_Noted: ${message.noted.join(' · ')}_\n`);
}
console.log('---\n\n## Notes\n');
for (const note of home.notes.current()) {
  console.log(`- **${note.about}** ${note.alsoKnownAs.length ? `(${note.alsoKnownAs.join(', ')}) ` : ''}${note.text}${note.before.map(({ text }) => ` _Before: ${text}_`).join('')}`);
}
for (const worker of home.workers.all().toReversed()) {
  console.log(`\n---\n\n_Worker ${worker.number}, ${worker.state}, ${worker.modelName}. ${worker.why}_\n\n${wholePiece(worker)}`);
}
home.close();
if (!keep) rmSync(folder, { recursive: true, force: true });
process.exit(0);
