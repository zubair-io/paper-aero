/**
 * One job on a real project with a real model, from the first message to the pull request. It says yes only to opening
 * one, never to saving anything in the folder, and prints how it ended. Everything stays in the folder it names.
 *
 *   EFFORT=none bun e2e/one-job.ts http://localhost:11434/v1 qwen3:4b ~/work/calculator "Adding is broken. Fix it." [most minutes]
 *
 * This opens a real pull request, so give it a project where that is all right.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openHome, projectAt } from '../core/src/index.ts';
import { CompatibleModel, type Effort } from '../core/src/model.ts';
import { wholePiece } from '../core/src/workers.ts';
import { canShut } from '../core/src/workshop.ts';

const [url, model, at, request, minutes = '120'] = process.argv.slice(2);
if (!url || !model || !at || !request) throw new Error('Give the address of a provider, the name of a model, a project and what to ask.');

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-one-job-'));
const project = projectAt(resolve(at));
if (!project) throw new Error('There is no git repository there.');
if (!canShut()) throw new Error('There is no way to shut commands in here.');
const effort = process.env['EFFORT'] as Effort | undefined;
const home = openHome({
  folder: join(folder, 'home'),
  // As the app adds a project, so it's treated as one of theirs in every way.
  projects: { copies: join(folder, 'copies'), listed: [project.path] },
  connect: ({ url, key }, name) => {
    const behind = new CompatibleModel(url, key ?? undefined, name, true);
    return { name, reply: (turns, tools, signal, onText, wanted) => behind.reply(turns, tools, signal, onText, effort ?? wanted) };
  },
  connections: [{ id: 'job', name: 'Job', url, key: process.env['MODEL_KEY'] ?? null, models: [model] }],
});

const started = Date.now();
const end = started + Number(minutes) * 60_000;
const log: string[] = [];
const note = (words: string) => {
  log.push(`[${((Date.now() - started) / 60_000).toFixed(1)} min] ${words}`);
  console.error(log.at(-1));
};
const say = (text: string, place = 'main') => {
  note(`me: ${text}`);
  return home.chat.say({ id: crypto.randomUUID(), place, text, files: [], tz: 'America/New_York' });
};

console.error(`Everything is in ${folder}`);
let told = say(request).ord;
const seen = new Map<string, string>();
const asked: string[] = [];
for (let quiet = 0; Date.now() < end && quiet < 10; await Bun.sleep(1_000)) {
  for (const message of home.store.latest(50).filter(({ ord, author, state }) => ord > told && author !== 'you' && state !== 'answering').sort((a, b) => a.ord - b.ord)) {
    told = message.ord;
    note(`Chat: ${message.text}`);
  }
  const all = home.workers.all();
  for (const { id, number, title, state, doing, error, approval, asks } of all) {
    const now = `${state}: ${doing || (error ?? '')}`;
    if (seen.get(id) !== now) note(`worker ${number} (${title}) ${now}`);
    seen.set(id, now);
    if (approval) {
      const yes = /pull request|merge request/.test(approval.yes) || /to the (pull|merge) request/.test(approval.question);
      const detail = home.workers.detailOf(id, approval.id) ?? '';
      writeFileSync(join(folder, `asked-${asked.length + 1}.txt`), detail);
      asked.push(`${yes ? 'Yes' : 'No'} to: ${approval.question} ${approval.mind.join(' ')}`);
      note(asked.at(-1)!);
      home.workers.decide(id, approval.id, yes);
    } else if (state === 'needs_you') {
      asked.push(asks ?? '');
      say('Your choice.', id);
    }
  }
  const isOver = all.every(({ state }) => ['done', 'failed', 'stopped'].includes(state)) && home.store.latest(5).every(({ state }) => state !== 'answering');
  quiet = isOver ? quiet + 1 : 0;
}

const messages = home.store.latest(200).sort((a, b) => a.ord - b.ord);
const links = [...new Set(messages.flatMap(({ text }) => text.match(/https:\/\/\S+\/(?:pull|merge_requests)\/\d+/g) ?? []))];
const report = [
  `# ${request}`,
  `With ${model}, in ${Math.round((Date.now() - started) / 60_000)} minutes. ${links.length ? `Pull requests: ${links.join(', ')}` : 'No pull request.'}`,
  `## What I was asked\n\n${asked.map((each) => `- ${each}`).join('\n') || 'Nothing.'}`,
  `## The conversation\n\n${messages.map(({ author, text }) => `**${author}:** ${text}`).join('\n\n')}`,
  `## The work\n\n${home.workers.all().map((worker) => `### ${worker.number}. ${worker.title} (${worker.state})\n\nTask: ${worker.task}\n\n${wholePiece(worker)}`).join('\n\n')}`,
  `## As it went\n\n${log.map((line) => `- ${line.replaceAll('\n', ' ')}`).join('\n')}`,
].join('\n\n');
writeFileSync(join(folder, 'report.md'), `${report}\n`);
console.log(`${report}\n\nThe report and what I was asked about are in ${folder}.`);
home.close();
process.exit(links.length ? 0 : 1);
