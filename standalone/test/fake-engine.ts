#!/usr/bin/env bun
/** Stands in for Ollama: `serve` answers where OLLAMA_HOST says. The model comes in ten parts, and the first try breaks off. */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [hostname, port] = process.env['OLLAMA_HOST']!.split(':');
const kept = join(process.env['HOME']!, 'tries');
writeFileSync(join(process.env['HOME']!, 'pid'), String(process.pid));
Bun.serve({
  hostname: hostname!,
  port: Number(port),
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/version') return Response.json({ version: '0' });
    if (pathname === '/api/ps') return Response.json({ models: [] });
    if (pathname === '/v1/chat/completions') {
      const line = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
      return new Response(`${line({ choices: [{ delta: { content: 'Hello from here.' }, finish_reason: 'stop' }] })}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (pathname !== '/api/pull') return new Response(null, { status: 404 });
    const isFirst = !existsSync(kept);
    appendFileSync(kept, '.');
    return new Response(
      new ReadableStream({
        async start(controller) {
          const say = (line: object) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`));
          try {
            say({ status: 'pulling manifest' });
            for (let part = 1; part <= 10; part++) {
              await Bun.sleep(20);
              say({ status: `pulling ${part}`, digest: `sha256:${part}`, total: 100, completed: 40 });
              say({ status: `pulling ${part}`, digest: `sha256:${part}`, total: 100, completed: 100 });
              if (isFirst && part === 5) return (say({ error: 'connection reset by peer' }), controller.close());
            }
            say({ status: 'verifying sha256 digest' });
            say({ status: 'success' });
            controller.close();
          } catch {
            // Whoever asked has gone.
          }
        },
      }),
    );
  },
});
