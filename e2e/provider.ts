/** A stand-in for a model provider: real streaming over HTTP, with answers and timing the checks control. */
interface Scripted {
  when: RegExp;
  wait?: number;
  pace?: number;
  answer: string;
}

const SCRIPT: Scripted[] = [
  { when: /^Draft a reply/, wait: 100, answer: 'Subject: Reply to Ann\n\nHere it is:\n\n> Running late, there at 7:20.\n>\n> Order without me!' },
  { when: /tile/i, wait: 2500, pace: 25, answer: 'Subject: Kitchen\n\nThe grey one hides crumbs better. The white makes a small room feel bigger, and it needs wiping every day.\n\nIf the window faces north, I’d take the white.' },
  { when: /RAW viewer/i, wait: 300, answer: 'Subject: RAW viewer\n\nIt asks for three things: open a RAW quickly, page through a folder without waiting, and never change the original.\n\nTwo parts look risky:\n\n- **Speed.** One frame per photo needs the next photo decoded before you ask for it.\n- **Portraits.** The plan doesn’t say what happens to sideways photos.' },
  { when: /lemon tree/i, wait: 300, answer: 'A warm spot out of the wind is best.\n\nTurn the pot a little every week. Bring it in before the first frost.' },
  { when: /first two/i, wait: 300, answer: 'Subject: RAW viewer\n\nPortraits opening on their side is the one to fix first. It affects every shoot, and the jump on resize may come from the same place.' },
  { when: /Sorry|Friday/i, wait: 200, answer: 'Subject: Dinner\nAlso answers: 1\n\nFriday works. Book for seven, because the kitchen closes at nine.' },
  { when: /Thursday/i, wait: 60000, answer: 'Subject: Dinner\n\nThursday it is.' },
  { when: /pasta|cook/i, wait: 400, answer: 'Subject: Dinner\n\nMake the lemon pasta. You have twenty minutes, and it only needs lemon, butter, parmesan and black pepper.' },
  { when: /count slowly/i, wait: 100, pace: 120, answer: `Subject: Counting\n\n${Array.from({ length: 60 }, (_, i) => `line${i + 1}`).join(' ')}` },
  { when: /work is finished/, wait: 100, answer: 'Yes, if you show the preview inside the file first. The biggest risk is files without a full-size preview. Test with ten cameras before building anything else.' },
  { when: /^Where are we/, wait: 100, answer: 'Subject: Maple Preview\n\nThe speed test is waiting for you.' },
  { when: /original/, wait: 100, answer: 'Subject: Maple Preview\n\nIt was 250 ms. You changed it to 200 ms.' },
  { when: /rename/, wait: 100, answer: 'Subject: Transit\n\nTransit.' },
  { when: /./, wait: 100, answer: 'Subject: Hello\n\nI’m here.' },
];

type Call = { name: string; input: object };
type Words = { wait?: number; pace?: number; answer: string };

const PARTS = ['Launch', 'Embedded previews', 'Memory', 'Validation plan'];
const PARAGRAPH = 'Decode the embedded preview first, because it is already a JPEG. A full demosaic of 100 megapixels does not fit in the time, so it runs after the picture is on screen. ';

/** What the model does when it's offered tools: notes, handing off, planning and changing the work. */
function act(tools: string[], words: string, all: string): Call | Words | null {
  if (tools.includes('keep_notes')) {
    const said = words.slice(words.indexOf('newest message'));
    if (/renamed to Transit/.test(said)) {
      return {
        name: 'keep_notes',
        input: {
          notes: [
            { do: 'add', about: 'Transit', other_names: ['Airport'], says: 'Airport has been renamed to Transit.', quote: 'Airport has been renamed to Transit' },
            { do: 'add', about: 'Transit', says: 'All their applications use the Transit design system.', quote: 'All my applications should use the Transit design system' },
            { do: 'add', about: 'Maple Preview', says: 'Maple Preview opens a RAW in under 250 milliseconds.', quote: 'in under 250 milliseconds' },
          ],
        },
      };
    }
    const number = /(\d+)\. Maple Preview/.exec(words)?.[1];
    return {
      name: 'keep_notes',
      input: {
        notes: /target to 200 ms/.test(said)
          ? [{ do: 'replace', note: Number(number), about: 'Maple Preview', says: 'Maple Preview opens a RAW in under 200 ms.', quote: 'target to 200 ms' }]
          : [],
      },
    };
  }
  if (/The task, .{0,2}Make a plug-in for train times/.test(all)) return makeTrains(tools, words, all);
  if (tools.includes('hand_off') && /^Make a plug-in/.test(words)) {
    return { name: 'hand_off', input: { title: 'Train times', task: 'Make a plug-in that gives the next trains from a station.', difficulty: 2, needs: ['make-plugin'] } };
  }
  if (/The task, .{0,2}Fix adding/.test(all)) return fix(tools, words, all);
  if (tools.includes('hand_off') && /^Fix adding/.test(words)) {
    return { name: 'hand_off', input: { title: 'Fix adding', task: 'add() in src/add.ts takes away instead of adding.', difficulty: 2, needs: ['project:calculator'] } };
  }
  if (tools.includes('before_start') && /Fix adding/.test(all)) return { name: 'before_start', input: { thing: 'calculator', kind: 'own_product', role: 'makes_it' } };
  if (tools.some((name) => name.startsWith('calendar__'))) {
    if (!/Dentist/.test(all)) return { name: 'calendar__list_events', input: { day: 'Friday' } };
    if (!/They said yes/.test(all)) return { name: 'calendar__add_event', input: { title: 'Tea with Ann', day: 'Friday', at: '15:00' } };
    return { answer: 'Tea with Ann is on Friday at 15:00, after [the dentist](http://127.0.0.1:8798/events/7).' };
  }
  if (/The task, .{0,2}Put tea with Ann in my calendar/.test(all)) return tools.includes('plan') ? { name: 'plan', input: { parts: ['Tea on Friday'] } } : { answer: 'Tea with Ann is in your calendar, Friday at 15:00.' };
  if (tools.includes('set_later') && /^Remind me/.test(words)) {
    return { name: 'set_later', input: /every day/.test(words) ? { kind: 'reminder', what: 'Water the tomatoes', in_seconds: 86_400, repeat: 'daily' } : { kind: 'reminder', what: 'Call the dentist', in_seconds: 4 } };
  }
  if (tools.includes('hand_off') && /^Put tea/.test(words)) {
    return { name: 'hand_off', input: { title: 'Tea on Friday', task: 'Put tea with Ann in the calendar on Friday, after what is there.', difficulty: 1, needs: ['plugin:calendar'] } };
  }
  if (tools.includes('before_start')) return { name: 'before_start', input: { thing: 'Maple Preview', kind: 'own_product', role: 'makes_it' } };
  if (tools.includes('plan')) return { name: 'plan', input: { parts: PARTS } };
  if (tools.includes('revise')) return { name: 'revise', input: { rewrite: [1] } };
  if (tools.includes('ask_person') && /The task, .{0,2}Speed test/.test(all) && !/- .{0,2}Tonight/.test(all)) {
    return { name: 'ask_person', input: { question: 'It needs your Mac for an hour. When can it run?', replies: ['Tonight', 'Tomorrow'] } };
  }
  if (tools.includes('ask_person')) {
    const target = /200 ms/.test(all) ? 200 : 250;
    return { wait: 300, pace: 12, answer: `**The budget is ${target} ms.** ${PARAGRAPH.repeat(3)}\n\n- Read only the preview\n- Map the file instead of copying it\n- Draw it before anything else` };
  }
  if (tools.includes('change_work') && /iPad/.test(words)) return { name: 'change_work', input: {} };
  if (tools.includes('hand_off') && /^Remember[\s\S]*Investigate/.test(words)) {
    return { name: 'hand_off', input: { title: 'Fast RAW opening', task: 'How could Maple Preview open a 100 MP RAW in 250 ms?', difficulty: 4 } };
  }
  if (tools.includes('hand_off') && /^Time how fast/.test(words)) {
    return { name: 'hand_off', input: { title: 'Speed test', task: 'Time how fast 20 photos open.', difficulty: 2 } };
  }
  if (tools.includes('hand_off') && /^Compare bike racks|^\[This answers[\s\S]*The wall/.test(words)) {
    const asks = words.startsWith('Compare') ? 'Is it for the car or the wall?' : '';
    return { name: 'hand_off', input: { ask_first: asks, title: 'Bike racks', task: 'Compare bike racks for the wall.', difficulty: 2 } };
  }
  if (tools.includes('tell_worker') && /target to 200 ms/.test(words)) {
    return { name: 'tell_worker', input: { worker: 1, message: 'The target is now 200 ms, not 250 ms.' } };
  }
  return null;
}

/** One worker that finds the mistake, puts it right and runs the check. */
function fix(tools: string[], words: string, all: string): Call | Words | null {
  if (tools.includes('plan')) return { name: 'plan', input: { parts: ['Add, not take away'] } };
  if (words.startsWith('Now write the record')) return { answer: '`add` used a minus. It uses a plus now, and `sh check.sh` prints "right".' };
  if (!tools.includes('run')) return { answer: '**Works:** adding is right again, and the check passes.' };
  if (!/Changed src/.test(all)) return { name: 'change_file', input: { path: 'src/add.sh', old: '$1 - $2', new: '$1 + $2' } };
  if (!/It worked/.test(all)) return { name: 'run', input: { command: 'sh check.sh' } };
  return { answer: 'It works.' };
}

const TRAINS: [string, string][] = [
  ['plugin.json', JSON.stringify({ name: 'Train times', about: 'when the next trains leave', sites: ['api.trains.example'], changes: false, key: { site: 'api.trains.example', header: 'X-Key' } }, null, 2)],
  [
    'tools.ts',
    `export const tools = {
  next_train: {
    about: 'The next trains from a station, with time and platform.',
    input: { station: 'Name of the station' },
    run: async ({ station }: { station: string }) => {
      const answer = await fetch('https://api.trains.example/next?from=' + encodeURIComponent(station));
      if (!answer.ok) throw new Error('The train service answered ' + answer.status + '.');
      return answer.json();
    },
  },
};
`,
  ],
  [
    'tools.test.ts',
    `import { expect, test } from 'bun:test';
import { tools } from './tools.ts';
test('gives the first train', async () => {
  globalThis.fetch = (async () => Response.json({ time: '14:05' })) as unknown as typeof fetch;
  expect(await tools.next_train.run({ station: 'Delft' })).toEqual({ time: '14:05' });
});
`,
  ],
];

/** Writes the three files of a plug-in, one after the other, and tries it. */
function makeTrains(tools: string[], words: string, all: string): Call | Words | null {
  if (words.startsWith('Now write the record')) return { answer: 'It gives the next trains from a station. Its test passes.' };
  if (!tools.includes('test_plugin')) return { answer: '**Works:** it gives the next trains from a station.' };
  const next = TRAINS.find(([path]) => !all.includes(`Saved ${path}`));
  if (next) return { name: 'write_file', input: { path: next[0], text: next[1] } };
  return /It starts, and its tests pass/.test(all) ? { answer: 'It works.' } : { name: 'test_plugin', input: { why: 'whether it works' } };
}

function afterwards(name: string): Words {
  if (name === 'hand_off') return { answer: 'Subject: Maple Preview\n\nA worker is on it. It will cover launch, embedded previews, memory and rendering, then the risks and a plan to test them. Transit it is, for all your apps.' };
  if (name === 'set_later') return { answer: 'Subject: Reminders\n\nIt’s set, and it comes by itself.' };
  if (name === 'tell_worker') return { answer: 'Subject: Maple Preview\n\nThe target is 200 ms now, and the worker knows.' };
  return { answer: 'Subject: Maple Preview\n\nI’ll work the iPad in.' };
}

const port = Number(process.env['PORT'] ?? 8799);
Bun.serve({
  port,
  hostname: '127.0.0.1',
  idleTimeout: 120,
  async fetch(request) {
    if (request.method === 'GET' && !new URL(request.url).pathname.endsWith('/models')) return new Response('No', { status: 404 });
    if (new URL(request.url).pathname.endsWith('/models')) return Response.json({ data: [{ id: 'scripted' }, { id: 'clever' }, { id: 'text-embedding' }] });
    const { messages, tools = [] } = (await request.json()) as {
      messages: { role: string; content: string | { text?: string }[]; tool_calls?: { function: { name: string } }[] }[];
      tools?: { function: { name: string } }[];
    };
    const last = messages.findLast(({ role }) => role === 'user')!.content;
    const words = typeof last === 'string' ? last : last.map(({ text }) => text ?? '').join(' ');
    const called = messages.at(-1)!.role === 'tool' ? messages.at(-2)!.tool_calls![0]!.function.name : null;
    const names = tools.map((tool) => tool.function.name);
    const action = called && (names.includes('hand_off') || names.includes('change_work')) ? afterwards(called) : act(names, words, JSON.stringify(messages));
    const { answer, wait = 0, pace = 8 }: Words = action && 'answer' in action ? action : SCRIPT.find(({ when }) => when.test(words))!;
    const body = new ReadableStream({
      async start(controller) {
        const send = (data: object | string) =>
          controller.enqueue(new TextEncoder().encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`));
        try {
          await Bun.sleep(wait);
          if (action && 'name' in action) {
            const call = { index: 0, id: crypto.randomUUID(), type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } };
            send({ choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] });
            send('[DONE]');
            controller.close();
            return;
          }
          for (const piece of answer.match(/\S+\s*/g)!) {
            send({ choices: [{ delta: { content: piece } }] });
            await Bun.sleep(pace);
          }
          send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 40 } });
          send('[DONE]');
          controller.close();
        } catch {
          // The server stopped this answer.
        }
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  },
});
console.log(`Scripted provider on ${port}`);
