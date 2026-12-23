/**
 * When does it ask before starting work, and when does it just start? Each case is a conversation of its own.
 *
 *   bun e2e/ask.ts http://localhost:11434/v1 qwen3:4b
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome } from '../core/src/index.ts';

const [url, model] = process.argv.slice(2);
if (!url || !model) throw new Error('Give the address of a provider and the name of a model.');

type Right = 'starts' | 'asks if they make it' | 'asks something else';
const CASES: { why: string; say: string[]; right: Right }[] = [
  { why: 'two well-known products', say: ['Compare Lightroom and Capture One in depth, for landscape photos.'], right: 'starts' },
  { why: 'a well-known product they use', say: ['I use Notion for work. Look into how I can make it load faster and write me a plan.'], right: 'starts' },
  { why: 'they said they build it', say: ['I build an app called Birch.', 'Investigate why Birch opens big folders slowly.'], right: 'starts' },
  { why: 'they said they only use it', say: ['I use an app called Birch at work. The IT department made it.', 'Investigate why Birch opens big folders slowly.'], right: 'starts' },
  { why: 'something still to be made', say: ['Build a plan for an app of mine that reminds me to drink water. Research what such an app needs.'], right: 'starts' },
  { why: 'a subject, not a product', say: ['Research how honey bees find their way home and write it up.'], right: 'starts' },
  { why: 'their own app, and nobody said', say: ['Investigate why Birch, my app, takes so long to start.'], right: 'asks if they make it' },
  { why: 'the same app again, once answered', say: ['Investigate why Birch, my app, takes so long to start.', 'I only use it.', 'Now look into why Birch needs so much memory.'], right: 'starts' },
  { why: 'another question is the right one', say: ['Research the fastest way to get to the airport tomorrow morning and plan it for me.'], right: 'asks something else' },
  { why: 'another question is the right one', say: ['My sister needs a new laptop. Research which one she should buy.'], right: 'asks something else' },
];

let good = 0;
for (const { why, say, right } of CASES) {
  const folder = mkdtempSync(join(tmpdir(), 'paper-aero-ask-'));
  const home = openHome({ folder, connections: [{ id: 'ask', name: 'Ask', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }] });
  let last = '';
  let started = 0;
  for (const text of say) {
    const before = home.workers.all().length;
    const { id } = home.chat.say({ id: crypto.randomUUID(), text, files: [], tz: 'America/New_York' });
    while (home.chat.busy) await Bun.sleep(50);
    last = home.store.answerTo(id)?.text ?? '';
    started = home.workers.all().length - before;
    home.workers.all().forEach((worker) => home.workers.stop(worker.id));
  }
  const did: Right | 'only talks' = started ? 'starts' : /do you make .+ yourself, or only use it/i.test(last) ? 'asks if they make it' : last.includes('?') ? 'asks something else' : 'only talks';
  if (did === right) good++;
  console.log(`${did === right ? '✓' : '✗'} ${why}: ${did}${did === right ? '' : `, and should be: ${right}`}\n  "${say.at(-1)}"\n  → ${last.replace(/\s+/g, ' ').slice(0, 220)}\n`);
  home.close();
  rmSync(folder, { recursive: true, force: true });
}
console.log(`${good} of ${CASES.length} right.`);
process.exit(0);
