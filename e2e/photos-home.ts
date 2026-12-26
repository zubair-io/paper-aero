/** A home whose one capability finds photos, with a scripted model. The photos are drawn by photos.cjs. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openHome, type Capability, type Found } from '../core/src/index.ts';
import { call, everything, has } from '../core/test/help.ts';
import { createServer } from '../standalone/src/server.ts';

const [folder, port] = [process.env['DATA']!, Number(process.env['PORT'])];
const origin = `http://localhost:${port}`;
const PLACES = ['San Francisco', 'Muir Woods'];
const SHAPES = [
  [640, 427],
  [427, 640],
  [640, 480],
  [640, 360],
  [480, 480],
] as const;

const PHOTOS: Found[] = Array.from({ length: 9 }, (_, i) => {
  const [width, height] = SHAPES[i % SHAPES.length]!;
  const isLater = i > 5;
  return { id: `album:${i + 1}`, taken: `2025-10-0${isLater ? 9 : 8}T${10 + i}:15`, place: PLACES[Number(isLater)]!, about: `A hill, number ${i + 1}`, width, height, opens: { to: `/?photo=${i + 1}`, name: 'Album' } };
});

const album: Capability = {
  name: 'album',
  summary: 'look through their photos',
  about: 'You can search their photos.',
  tools: [{ type: 'function', function: { name: 'find_photos', description: 'Search their photos', parameters: { type: 'object', properties: {} } } }],
  readsOutside: false,
  isPrivate: true,
  doing: () => 'Looking through the photos',
  async use(_, __, { pictured }) {
    pictured?.(PHOTOS);
    return PHOTOS.map(({ id, taken, place }) => `${id}, ${taken}, ${place}`).join('\n');
  },
  async picture(id, size) {
    const path = join(folder, `${id.split(':')[1]}-${size}.jpg`);
    return existsSync(path) ? { mime: 'image/jpeg', body: Bun.file(path) } : null;
  },
};

const model = everything(async (turns, write, _, tools) => {
  if (has(tools, 'keep_notes') || has(tools, 'follow_up') || has(tools, 'before_start')) return {};
  const all = turns.map(({ content }) => String(content)).join('\n');
  const isOne = /Find the first photo of/.test(all);
  if (has(tools, 'hand_off')) {
    if (turns.at(-1)!.role === 'tool') return write('I’m looking.');
    const wantsOne = /first/.test(String(turns.at(-1)!.content));
    return call('hand_off', wantsOne ? { title: 'First photo', task: 'Find the first photo of the trip.', difficulty: 1, needs: ['album'] } : { title: 'Trip photos', task: 'Find all photos of the trip.', difficulty: 1, needs: ['album'] });
  }
  if (!has(tools, 'find_photos')) return write(isOne ? 'This is the first one, from San Francisco.' : 'Nine photos from the trip, over two days.');
  if (!all.includes('album:1,')) return call('find_photos', {});
  if (!all.includes('The person will see')) return call('show_photos', { ids: isOne ? ['album:1'] : PHOTOS.map(({ id }) => id) });
  write(isOne ? 'This is the first one, from San Francisco.' : 'Nine photos from the trip, over two days.');
});

const home = openHome({
  folder,
  connect: () => model,
  capabilities: [album],
  connections: [{ id: 'test', name: 'Test', url: 'https://model.example/v1', key: null, slots: 4, models: ['scripted'] }],
});
Bun.serve({ port, hostname: '127.0.0.1', idleTimeout: 60, fetch: createServer({ home, auth: null, entry: 'anyone', origin, phones: null, webFolder: join(import.meta.dir, '../web/dist/standalone/browser') }) });
console.log(`Paper Aero is at ${origin}`);
