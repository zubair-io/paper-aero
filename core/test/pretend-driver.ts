/**
 * Stands in for Cua Driver 0.87.0, for the tests: `serve` with its limits, and `mcp` to talk to it. What it answers was
 * copied from the real one where that is known. The world it moves in is a file, so a new run finds things as they were.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

interface Part {
  role: string;
  label?: string;
  value?: string;
  subrole?: string;
  enabled?: boolean;
  in_web_content?: boolean;
  /** What pressing it does to the first text. */
  sets?: string;
  plain?: boolean;
}
export interface World {
  /** It doesn't know the app until it was started this often after that. */
  unknown?: number;
  /** What macOS allows isn't known yet for this many calls. */
  pending?: number;
  /** Writes nothing, and says it did. */
  isDeaf?: boolean;
  bundle: string;
  windows: { window_id: number; title: string; file?: string; parts: Part[] }[];
  opens?: { window_id: number; title: string; file?: string; parts: Part[] };
}

const [at, command, ...args] = process.argv.slice(2);
const world = (): World => JSON.parse(readFileSync(`${at}/world.json`, 'utf8')) as World;
const keep = (next: World) => writeFileSync(`${at}/world.json`, JSON.stringify(next));
const log = (line: unknown) => appendFileSync(`${at}/log`, `${JSON.stringify(line)}\n`);
const PID = 4242;

if (command === 'serve') {
  const after = (name: string) => args[args.indexOf(name) + 1]!;
  log({ serve: process.pid, limits: readFileSync(after('--capability-manifest'), 'utf8'), mode: after('--permission-mode'), quiet: process.env['DO_NOT_TRACK'], secret: process.env['OUR_SECRET'] ?? null });
  writeFileSync(after('--socket'), '');
  setInterval(() => {}, 1_000);
} else {
  let reads = 0;
  const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const elements = (parts: Part[]) => [
    { element_index: 0, role: 'AXWindow', depth: 0, label: 'window', element_token: 's0:0' },
    ...parts.map(({ sets: _, plain, ...part }, i) => ({ element_index: i + 1, depth: 1, parent_index: 0, element_token: `s${reads}:${i + 1}`, ...(plain ? {} : { actions: ['press'] }), ...part, ...(part.value !== undefined && { value: part.value.trim() }) })),
    { element_index: 90, role: 'AXMenuBar', depth: 0 },
    { element_index: 91, role: 'AXMenuBarItem', label: 'File', depth: 1, parent_index: 90, actions: ['press'] },
  ];
  const ok = (text: string, structuredContent: object = {}) => ({ content: [{ type: 'text', text }], structuredContent });
  const no = (text: string) => ({ ...ok(text), isError: true });
  const answer = (name: string, input: Record<string, any>) => {
    const now = world();
    if (now.pending) return (keep({ ...now, pending: now.pending - 1 }), no('permissions_pending: macOS Accessibility or Screen Recording permission is still pending; no action started, retry after the permission gate completes'));
    if (name === 'launch_app') {
      if (input['bundle_id'] !== now.bundle) return no(`Permission denied: launch_app bundle_id '${input['bundle_id']}' is outside the capability manifest`);
      if (now.opens) keep({ ...now, windows: [...now.windows, now.opens], opens: undefined });
      return ok(`Launched (pid ${PID}) in background.`, { pid: PID, bundle_id: now.bundle, windows: [] });
    }
    if (now.unknown) return (keep({ ...now, unknown: now.unknown - 1 }), no(`protected resource is outside the capability manifest: desktop application pid ${PID} is outside the capability manifest. Do not retry or work around it: tell the user what was refused, and ask them to allow it if the task needs it`));
    if (name === 'list_windows') return ok('Found.', { windows: now.windows.map(({ window_id, title }, z_index) => ({ window_id, title, pid: PID, layer: 0, z_index })) });
    const window = now.windows.find(({ window_id }) => window_id === input['window_id']);
    if (input['pid'] !== PID || !window) return no(`window_id ${input['window_id']} is closed, stale, or unknown`);
    if (name === 'get_window_state') {
      reads++;
      return ok('The tree is in structuredContent.', { window_title: window.title, snapshot_id: `s${reads}`, elements: elements(window.parts), observations: [{ role: 'AXStaticText', label: 'Some words', depth: 1, parent_index: 0 }], truncated: false });
    }
    const [read, index] = String(input['element_token'] ?? '').slice(1).split(':');
    if (input['element_token'] && Number(read) !== reads) return no('stale element_token');
    const part = window.parts[Number(index) - 1];
    if (name === 'set_value' || name === 'type_text') {
      if (!now.isDeaf) part!.value = name === 'set_value' ? input['value'] : `${part!.value ?? ''}${input['text']}`;
      keep(now);
      return ok('✅ Done.');
    }
    if (name === 'click') {
      if (part?.sets !== undefined) window.parts[0]!.value = part.sets;
      keep(now);
      return ok('Pressed.');
    }
    if (name === 'press_key' && input['key'] === 's' && window.file) {
      writeFileSync(window.file, window.parts[0]!.value ?? '');
      return ok(`Verified: ${window.file} was written to disk.`);
    }
    return ok('Sent.');
  };
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === 'server/discover') send({ id, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
    else if (method === 'tools/list') send({ id, result: { tools: [] } });
    else {
      log({ call: params.name, input: params.arguments });
      send({ id, result: answer(params.name, params.arguments) });
    }
  }
}
