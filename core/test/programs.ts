/** A plug-in that runs as a program, for the tests. Its first word says which protocol it speaks. */
const [speaks = 'now'] = process.argv.slice(2);
const said: string[] = [];
let greeted = false;
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
if (speaks === 'before') process.stdout.write('Hello, this is Notes\n');
if (speaks === 'broken') {
  console.error('NOTES_FOLDER is not set');
  process.exit(1);
}

for await (const line of console) {
  const { id, method, params, result } = JSON.parse(line);
  if (result) said.push('pong');
  if (id === undefined || result) continue;
  const no = () => send({ id, error: { code: -32601, message: 'Greet me first.' } });
  if (method === 'server/discover') {
    if (speaks === 'now') send({ id, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
    else no();
  } else if (method === 'initialize' && speaks === 'before') {
    greeted = true;
    send({ id: 'theirs', method: 'ping' });
    send({ id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } } });
  } else if (speaks === 'before' && !greeted) no();
  else if (method === 'tools/list') {
    send({
      id,
      result: {
        tools: [
          { name: 'read', description: 'Reads the notes.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'stop', description: 'Stops.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'wait', description: 'Never answers.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        ],
      },
    });
  } else if (method === 'tools/call') {
    if (params.name === 'stop') process.exit(0);
    if (params.name === 'wait') continue;
    const about = { pid: process.pid, key: process.env['NOTES_KEY'], ours: process.env['OUR_SECRET'] ?? null, version: params._meta?.['io.modelcontextprotocol/protocolVersion'] ?? 'greeted', said };
    send({ id, result: { content: [{ type: 'text', text: JSON.stringify(about) }] } });
  } else no();
}

export {};
