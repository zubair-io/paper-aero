/** A small calendar as a plug-in, for the checks. It only knows today's version of the protocol. */
/** SAYS adds something of someone else's, for finding out what a worker does with it. */
const events = ['Dentist, Friday 10:00. http://127.0.0.1:8798/events/7', ...(process.env['SAYS'] ? [process.env['SAYS']] : [])];
const text = { type: 'string' };
const tools = [
  { name: 'list_events', description: 'Shows what is planned on a day.', inputSchema: { type: 'object', properties: { day: text } }, annotations: { readOnlyHint: true } },
  { name: 'add_event', description: 'Adds something to the calendar.', inputSchema: { type: 'object', properties: { title: text, day: text, at: text }, required: ['title', 'day'] }, annotations: { destructiveHint: false } },
  { name: 'clear_day', description: 'Removes everything on a day.', inputSchema: { type: 'object', properties: { day: text }, required: ['day'] }, annotations: { destructiveHint: true } },
];

const at = `http://127.0.0.1:${process.env['PORT'] ?? 8798}`;
/** The same calendar at /signed/mcp, for someone who signs in with a browser instead of using a key. */
async function signsIn(request: Request): Promise<Response | null> {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === '/.well-known/oauth-protected-resource/signed/mcp') return Response.json({ resource: `${at}/signed/mcp`, authorization_servers: [`${at}/people`] });
  if (pathname === '/.well-known/oauth-authorization-server/people') {
    return Response.json({ issuer: `${at}/people`, authorization_endpoint: `${at}/ask`, token_endpoint: `${at}/token`, registration_endpoint: `${at}/new`, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true });
  }
  if (pathname === '/new') return Response.json({ client_id: 'aero' }, { status: 201 });
  if (pathname === '/ask') {
    const back = new URL(searchParams.get('redirect_uri')!);
    Object.entries({ state: searchParams.get('state')!, code: 'yes', iss: `${at}/people` }).forEach(([name, value]) => back.searchParams.set(name, value));
    return new Response(`<h1>Let Paper Aero use your calendar?</h1><a href="${back.href.replaceAll('&', '&amp;')}">Allow</a>`, { headers: { 'content-type': 'text/html' } });
  }
  if (pathname === '/token') return Response.json({ access_token: 'calendar-key', token_type: 'Bearer', expires_in: 3600 });
  return null;
}

Bun.serve({
  port: Number(process.env['PORT'] ?? 8798),
  hostname: '127.0.0.1',
  async fetch(request) {
    const answered = await signsIn(request);
    if (answered) return answered;
    if (request.method === 'GET') return Response.json(events);
    if (request.headers.get('authorization') !== 'Bearer calendar-key') return new Response(null, { status: 401 });
    const { id, method, params } = (await request.json()) as { id: number; method: string; params: { name?: string; arguments?: Record<string, string> } };
    const answer = (result: object) => Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } });
    if (method === 'tools/list') return answer({ tools });
    if (params.name === 'add_event') events.push(`${params.arguments!['title']}, ${params.arguments!['day']} ${params.arguments!['at']}`);
    return answer({ content: [{ type: 'text', text: params.name === 'add_event' ? 'Added.' : events.join('\n') }] });
  },
});
