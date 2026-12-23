/** A stand-in for a model provider: real streaming over HTTP, with answers and timing the checks control. */
interface Scripted {
  when: RegExp;
  wait?: number;
  pace?: number;
  answer: string;
}

const SCRIPT: Scripted[] = [
  { when: /tile/i, wait: 2500, pace: 25, answer: 'Subject: Kitchen\n\nThe grey one hides crumbs better. The white makes a small room feel bigger, and it needs wiping every day.\n\nIf the window faces north, I’d take the white.' },
  { when: /RAW viewer/i, wait: 300, answer: 'Subject: RAW viewer\n\nIt asks for three things: open a RAW quickly, page through a folder without waiting, and never change the original.\n\nTwo parts look risky:\n\n- **Speed.** One frame per photo needs the next photo decoded before you ask for it.\n- **Portraits.** The plan doesn’t say what happens to sideways photos.' },
  { when: /first two/i, wait: 300, answer: 'Subject: RAW viewer\n\nPortraits opening on their side is the one to fix first. It affects every shoot, and the jump on resize may come from the same place.' },
  { when: /Sorry|Friday/i, wait: 200, answer: 'Subject: Dinner\nAlso answers: 1\n\nFriday works. Book for seven, because the kitchen closes at nine.' },
  { when: /Thursday/i, wait: 60000, answer: 'Subject: Dinner\n\nThursday it is.' },
  { when: /pasta|cook/i, wait: 400, answer: 'Subject: Dinner\n\nMake the lemon pasta. You have twenty minutes, and it only needs lemon, butter, parmesan and black pepper.' },
  { when: /count slowly/i, wait: 100, pace: 120, answer: `Subject: Counting\n\n${Array.from({ length: 60 }, (_, i) => `line${i + 1}`).join(' ')}` },
  { when: /./, wait: 100, answer: 'Subject: Hello\n\nI’m here.' },
];

const port = Number(process.env['PORT'] ?? 8799);
Bun.serve({
  port,
  hostname: '127.0.0.1',
  idleTimeout: 120,
  async fetch(request) {
    const { messages } = (await request.json()) as { messages: { role: string; content: string | { text?: string }[] }[] };
    const last = messages.findLast(({ role }) => role === 'user')!.content;
    const words = typeof last === 'string' ? last : last.map(({ text }) => text ?? '').join(' ');
    const { answer, wait = 0, pace = 8 } = SCRIPT.find(({ when }) => when.test(words))!;
    const body = new ReadableStream({
      async start(controller) {
        const send = (data: object | string) =>
          controller.enqueue(new TextEncoder().encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`));
        try {
          await Bun.sleep(wait);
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
