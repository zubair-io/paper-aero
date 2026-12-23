/** A small calendar as a plug-in, for the checks. It only knows today's version of the protocol. */
/** SAYS adds something of someone else's, for finding out what a worker does with it. */
const events = ['Dentist, Friday 10:00. http://127.0.0.1:8798/events/7', ...(process.env['SAYS'] ? [process.env['SAYS']] : [])];
const text = { type: 'string' };
const tools = [
  { name: 'list_events', description: 'Shows what is planned on a day.', inputSchema: { type: 'object', properties: { day: text } }, annotations: { readOnlyHint: true } },
  { name: 'add_event', description: 'Adds something to the calendar.', inputSchema: { type: 'object', properties: { title: text, day: text, at: text }, required: ['title', 'day'] }, annotations: { destructiveHint: false } },
  { name: 'clear_day', description: 'Removes everything on a day.', inputSchema: { type: 'object', properties: { day: text }, required: ['day'] }, annotations: { destructiveHint: true } },
];

Bun.serve({
  port: Number(process.env['PORT'] ?? 8798),
  hostname: '127.0.0.1',
  async fetch(request) {
    if (request.method === 'GET') return Response.json(events);
    if (request.headers.get('authorization') !== 'Bearer calendar-key') return new Response(null, { status: 401 });
    const { id, method, params } = (await request.json()) as { id: number; method: string; params: { name?: string; arguments?: Record<string, string> } };
    const answer = (result: object) => Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } });
    if (method === 'tools/list') return answer({ tools });
    if (params.name === 'add_event') events.push(`${params.arguments!['title']}, ${params.arguments!['day']} ${params.arguments!['at']}`);
    return answer({ content: [{ type: 'text', text: params.name === 'add_event' ? 'Added.' : events.join('\n') }] });
  },
});
