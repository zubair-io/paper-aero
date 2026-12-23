/**
 * Holds one real conversation with a real model and prints what happened, as Markdown.
 *
 *   bun e2e/talk.ts http://localhost:11434/v1 qwen3:4b [seconds between messages]
 *
 * EFFORT=none keeps a small model from thinking for minutes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece } from '../core/src/workers.ts';

const [url, model, pause = '20'] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

const CONVERSATION = [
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
];

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-talk-'));
const effort = process.env['EFFORT'] as Effort | undefined;
const home = openHome({
  folder,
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
home.listen((update) => {
  if (update.type === 'message' && update.message.state === 'writing') firstWords.set(update.message.replyTo ?? '', Date.now());
  if (update.type === 'worker' && seen.get(update.worker.id) !== update.worker.doing) {
    seen.set(update.worker.id, update.worker.doing);
    console.error(`[${clock()}] worker ${update.worker.number} ${update.worker.state}: ${update.worker.doing}`);
  }
});

const answered = async (id: string) => {
  while (home.store.message(id)!.state === 'answering') await Bun.sleep(50);
};
for (const text of CONVERSATION) {
  const { id, at } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: 'America/New_York' });
  console.error(`[${clock()}] said: ${text.slice(0, 60).replace(/\n/g, ' ')}`);
  await answered(id);
  console.error(`[${clock()}] answered. First words after ${(((firstWords.get(id) ?? Date.now()) - at) / 1000).toFixed(1)} s`);
  await Bun.sleep(Number(pause) * 1000);
}
await home.idle();

console.log(`# A conversation with ${model}\n`);
for (const message of home.store.latest(100)) {
  const who = message.author === 'me' ? 'Me' : message.worker ? `Worker, ${message.subject}` : `Paper Aero · ${message.subject ?? 'no subject'}`;
  const wait = firstWords.get(message.id) ? ` (first words after ${((firstWords.get(message.id)! - message.at) / 1000).toFixed(1)} s)` : '';
  console.log(`**${who}**${wait}\n\n${message.text || message.error}\n`);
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
rmSync(folder, { recursive: true, force: true });
process.exit(0);
