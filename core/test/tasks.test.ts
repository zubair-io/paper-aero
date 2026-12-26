import { afterEach, describe, expect, test } from 'bun:test';
import { github } from '../src/github.ts';
import { gitlab } from '../src/gitlab.ts';
import type { Tool, Turn } from '../src/model.ts';
import { TaskApi, TaskClient, type TaskProvider } from '../src/tasks.ts';
import { call, cleanUp, folder, has, openWith, scripted, until } from './help.ts';

const servers: { stop: (now?: boolean) => unknown }[] = [];
afterEach(() => {
  cleanUp();
  servers.splice(0).forEach((server) => server.stop(true));
});

type Fields = Record<string, unknown>;
interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Fields;
  key: string | null;
}

/** A site that answers with what is listed for `METHOD /path`, and remembers what it was asked. */
function site(answers: Record<string, unknown | ((seen: Seen) => unknown)>, key = 'secret') {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const text = await request.text();
      const one: Seen = { method: request.method, path: decodeURIComponent(pathname), query: searchParams, body: text ? (JSON.parse(text) as Fields) : {}, key: request.headers.get('authorization') };
      seen.push(one);
      if (one.key !== `Bearer ${key}`) return Response.json({ message: '401 Unauthorized' }, { status: 401 });
      const answer = answers[`${one.method} ${one.path}`];
      if (answer === undefined) return Response.json({ message: '404 Not found' }, { status: 404 });
      const said: unknown = typeof answer === 'function' ? (answer as (seen: Seen) => unknown)(one) : answer;
      return said instanceof Response ? said : Response.json(said);
    },
  });
  servers.push(server);
  return { url: `http://localhost:${server.port}`, seen, changes: () => seen.filter(({ method, path }) => method !== 'GET' && path !== '/api/graphql').map(({ method, path, body }) => ({ method, path, body })) };
}

const use = (provider: TaskProvider, url: string, tool: string, input: Fields) => new TaskClient(provider, provider.placeAt(new URL(url))!, 'secret').call(tool, input);

describe('GitLab', () => {
  const PUMP = { id: 900, iid: 7, title: 'Fix the pump', state: 'opened', web_url: 'https://lab.example/ada/boat/-/issues/7', labels: ['bug'], assignees: [{ username: 'ada' }], due_date: '2027-01-31', description: 'It leaks.', author: { username: 'rosa' }, created_at: '2026-12-01T10:00:00Z' };
  const boat = (more: Record<string, unknown> = {}) =>
    site({
      'GET /api/v4/projects/ada/boat/issues': [PUMP],
      'GET /api/v4/projects/ada/boat/issues/7': PUMP,
      'GET /api/v4/projects/ada/boat/labels': [{ name: 'bug' }, { name: 'status::doing' }],
      'POST /api/v4/projects/ada/boat/issues': ({ body }: Seen) => ({ ...PUMP, id: 901, iid: 8, title: body['title'], issue_type: body['issue_type'] ?? 'issue', labels: String(body['labels'] ?? '').split(',').filter(Boolean) }),
      ...more,
    });

  test('a link to anything in a project leads to that project, on any server and in any depth', () => {
    const place = (link: string) => gitlab.placeAt(new URL(link));
    expect(place('https://gitlab.com/ada/boat')).toEqual({ site: 'https://gitlab.com', in: 'ada/boat' });
    expect(place('https://lab.example:8443/group/sub/boat.git')).toEqual({ site: 'https://lab.example:8443', in: 'group/sub/boat' });
    expect(place('https://lab.example/ada/boat/-/issues/7?x=1')).toEqual({ site: 'https://lab.example', in: 'ada/boat' });
    expect([place('https://gitlab.com/ada'), place('https://gitlab.com/a%2F..%2Fb/c')]).toEqual([null, null]);
  });

  test('finds with GitLab’s own filters, such as what is overdue', async () => {
    const { url, seen } = boat();
    const { said, worked } = await use(gitlab, `${url}/ada/boat`, 'find_tasks', { words: 'pump', labels: ['bug'], assignee: 'me', due: 'overdue' });
    expect([worked, said]).toEqual([true, '#7 Fix the pump (opened; labels: bug; assigned to ada; due 2027-01-31) https://lab.example/ada/boat/-/issues/7']);
    expect(Object.fromEntries(seen[0]!.query)).toMatchObject({ state: 'opened', search: 'pump', labels: 'bug', scope: 'assigned_to_me', due_date: 'overdue' });
  });

  test('puts a part of an issue under it, as a child task', async () => {
    const { url, seen, changes } = boat({ 'POST /api/graphql': { data: { workItemUpdate: { errors: [] } } } });
    const { said } = await use(gitlab, `${url}/ada/boat`, 'add_task', { title: 'Buy a seal', labels: 'BUG', under: '#7' });
    expect(changes()).toEqual([{ method: 'POST', path: '/api/v4/projects/ada/boat/issues', body: { title: 'Buy a seal', labels: 'bug', issue_type: 'task' } }]);
    expect(seen.at(-1)!.body['variables']).toEqual({ id: 'gid://gitlab/WorkItem/901', parent: 'gid://gitlab/WorkItem/900' });
    expect(said).toContain('Added: #8 Buy a seal (opened; task; labels: bug');
    expect(said).toContain('Putting it under #7: done.');
  });

  test('says so when it was added but couldn’t be put under the other', async () => {
    const { url } = boat({ 'POST /api/graphql': { data: { workItemUpdate: { errors: ['The parent is closed.'] } } } });
    const { said } = await use(gitlab, `${url}/ada/boat`, 'add_task', { title: 'Buy a seal', under: 7 });
    expect(said).toContain('Added: #8');
    expect(said).toContain('That was not done. It said: The parent is closed.');
  });

  test('a label, a day or a parent that isn’t there changes nothing', async () => {
    const { url, changes } = boat();
    const add = (input: Fields) => use(gitlab, `${url}/ada/boat`, 'add_task', { title: 'X', ...input });
    expect(await add({ labels: ['bgu'] })).toEqual({ worked: false, said: 'There is no label “bgu”. The labels are: bug, status::doing. Nothing was changed.' });
    expect((await add({ due: 'Friday' })).said).toContain('A day is given as');
    expect(add({ under: 99 })).rejects.toThrow('That isn’t there');
    await Bun.sleep(20);
    expect(changes()).toEqual([]);
  });

  test('closes one, and clears a day', async () => {
    const { url, changes } = boat({ 'PUT /api/v4/projects/ada/boat/issues/7': { ...PUMP, state: 'closed', due_date: null } });
    const { said } = await use(gitlab, `${url}/ada/boat`, 'change_task', { number: 7, state: 'closed', due: 'none', add_labels: ['status::doing'] });
    expect(changes()[0]!.body).toEqual({ due_date: '', add_labels: 'status::doing', state_event: 'close' });
    expect(said).toContain('It is now: #7 Fix the pump (closed;');
  });

  test('a line that GitLab would take for a command stays words', async () => {
    const { url, changes } = boat({ 'POST /api/v4/projects/ada/boat/issues/7/notes': { id: 1 } });
    await use(gitlab, `${url}/ada/boat`, 'comment', { number: 7, text: 'Done.\n/close\n```\n/usr/bin\n```' });
    expect(changes()[0]!.body).toEqual({ body: 'Done.\n\\/close\n```\n/usr/bin\n```' });
  });

  test('reads all of one, also where child tasks can’t be read', async () => {
    const { url } = boat({
      'GET /api/v4/projects/ada/boat/issues/7/notes': [{ author: { username: 'ada' }, created_at: '2026-12-03', body: 'Second' }, { author: { username: 'rosa' }, created_at: '2026-12-02', body: 'First' }, { system: true, body: 'changed the label' }],
      'GET /api/v4/projects/ada/boat/issues/7/links': [{ ...PUMP, iid: 3, title: 'Dry dock', link_type: 'is_blocked_by' }],
    });
    const { said } = await use(gitlab, `${url}/ada/boat`, 'read_task', { number: 7 });
    expect(said).toContain('(Its child tasks couldn’t be read.)');
    expect(said).toContain('is blocked by: #3 Dry dock');
    expect(said).toMatch(/It leaks\.[^]+First[^]+Second/);
    expect(said).not.toContain('changed the label');
  });

  test('doesn’t say that a change failed when it may have happened', async () => {
    const { url } = boat({ 'POST /api/v4/projects/ada/boat/issues': () => new Response('Bad gateway', { status: 502 }) });
    expect(use(gitlab, `${url}/ada/boat`, 'add_task', { title: 'X' })).rejects.toMatchObject({ mayHaveHappened: true });
  });
});

describe('GitHub', () => {
  const REPO = '/api/v3/repos/ada/boat';
  const PUMP = { id: 900, number: 7, title: 'Fix the pump', state: 'open', html_url: 'https://hub.example/ada/boat/issues/7', labels: [{ name: 'bug' }, { name: 'old' }], assignees: [], type: { name: 'Bug' }, body: 'It leaks.', user: { login: 'rosa' }, created_at: '2026-12-01T10:00:00Z', comments: 0, repository_url: 'https://hub.example/api/v3/repos/Ada/Boat' };
  const PULL = { ...PUMP, number: 9, title: 'A pull request', pull_request: {} };
  const boat = (more: Record<string, unknown> = {}) => site({ [`GET ${REPO}/issues`]: [PUMP, PULL], [`GET ${REPO}/issues/7`]: PUMP, [`GET ${REPO}/issues/9`]: PULL, [`GET ${REPO}/labels`]: [{ name: 'bug' }, { name: 'old' }, { name: 'soon' }], ...more });

  test('knows a repository by its link, and where github.com is asked', () => {
    expect(github.placeAt(new URL('https://github.com/ada/boat/issues/7'))).toEqual({ site: 'https://github.com', in: 'ada/boat' });
    expect([github.placeAt(new URL('https://github.com/ada')), github.placeAt(new URL('https://github.com/ada/%2e%2e'))]).toEqual([null, null]);
    expect([github.api('https://github.com', 'k').base, github.api('https://hub.example', 'k').base]).toEqual(['https://api.github.com', 'https://hub.example/api/v3']);
  });

  test('leaves pull requests out, and never changes one', async () => {
    const { url, changes } = boat();
    const { said } = await use(github, `${url}/ada/boat`, 'find_tasks', {});
    expect(said).toBe('#7 Fix the pump (open; Bug; labels: bug, old) https://hub.example/ada/boat/issues/7');
    expect((await use(github, `${url}/ada/boat`, 'comment', { number: 9, text: 'Hi' })).said).toContain('#9 is a pull request');
    expect(changes()).toEqual([]);
  });

  test('words can’t lead to another repository', async () => {
    const { url, seen } = boat({ 'GET /api/v3/search/issues': { items: [PUMP, { ...PUMP, number: 1, title: 'Private', repository_url: 'https://hub.example/api/v3/repos/ada/diary' }] } });
    const { said } = await use(github, `${url}/ada/boat`, 'find_tasks', { words: 'pump OR repo:ada/diary "leak" -is:open' });
    expect(seen.at(-1)!.query.get('q')).toBe('pump or repo ada diary leak is open repo:ada/boat is:issue is:open');
    expect(said).not.toContain('Private');
  });

  test('closes one as not planned, and keeps the labels it wasn’t told about', async () => {
    const { url, changes } = boat({ [`PATCH ${REPO}/issues/7`]: ({ body }: Seen) => ({ ...PUMP, ...body }) });
    const { said } = await use(github, `${url}/ada/boat`, 'change_task', { number: 7, state: 'closed', reason: 'not_planned', add_labels: ['soon'], remove_labels: ['Old'] });
    expect(changes()).toEqual([{ method: 'PATCH', path: `${REPO}/issues/7`, body: { labels: ['bug', 'soon'], state: 'closed', state_reason: 'not_planned' } }]);
    expect(said).toContain('closed as not planned');
  });

  test('puts a part under its issue, and says what waits for what', async () => {
    const { url, changes } = boat({ [`POST ${REPO}/issues`]: { ...PUMP, id: 901, number: 8 }, [`POST ${REPO}/issues/7/sub_issues`]: {}, [`POST ${REPO}/issues/8/dependencies/blocked_by`]: {}, [`GET ${REPO}/issues/8`]: { ...PUMP, id: 901, number: 8 } });
    await use(github, `${url}/ada/boat`, 'add_task', { title: 'Buy a seal', type: 'Task', under: 7 });
    await use(github, `${url}/ada/boat`, 'block_task', { number: 8, by: 7 });
    expect(changes().map(({ path, body }) => [path, body])).toEqual([
      [`${REPO}/issues`, { title: 'Buy a seal', type: 'Task' }],
      [`${REPO}/issues/7/sub_issues`, { sub_issue_id: 901, replace_parent: true }],
      [`${REPO}/issues/8/dependencies/blocked_by`, { issue_id: 900 }],
    ]);
  });
});

test('the key never follows to another address', async () => {
  const elsewhere = site({});
  const { url } = site({ 'GET /x': () => new Response(null, { status: 301, headers: { location: `${elsewhere.url}/x` } }) });
  expect(new TaskApi(url, { authorization: 'Bearer secret' }).get('/x')).rejects.toThrow('has moved');
  await Bun.sleep(20);
  expect(elsewhere.seen).toEqual([]);
});

describe('where they keep their tasks', () => {
  const device = { id: 'phone', mayConnect: true };
  const [BOAT, CAR] = [crypto.randomUUID(), crypto.randomUUID()];
  const both = () => {
    const issues = (path: string) => ({ [`GET /api/v4/projects/${path}/issues`]: [], [`POST /api/v4/projects/${path}/issues`]: ({ body }: Seen) => ({ iid: 1, title: body['title'], state: 'opened', web_url: `https://lab.example/${path}/-/issues/1` }) });
    return { lab: site({ ...issues('ada/all'), ...issues('ada/boat') }), hub: site({ 'GET /api/v3/repos/ada/car/issues': [] }) };
  };
  const open = (script: Parameters<typeof scripted>[0] = async (_, write) => write('Hello.'), at = folder(), options = {}) => {
    const home = openWith(scripted(script), at, options);
    home.store.db.query("INSERT OR IGNORE INTO projects (id, name, at) VALUES (?, 'Boat', 0), (?, 'Car', 0)").run(BOAT, CAR);
    const ask = async (method: string, path: string, body?: object) => {
      const response = await home.handle(new Request(`http://localhost${path}`, { method, ...(body && { body: JSON.stringify(body) }) }), path.split('?')[0]!, device);
      return { status: response.status, ...((await response.json()) as { error?: string; tasks: ReturnType<typeof home.plugins.tasks>; plugins: ReturnType<typeof home.plugins.all> }) };
    };
    const connect = (tasks: string, url: string, key = 'secret') => ask('POST', '/plugins', { tasks, url, key });
    const summary = (slug: string) => home.plugins.capabilities().find(({ name }) => name === `plugin:${slug}`)!.summary;
    return { ...home, ask, connect, summary };
  };

  test('the first one connected is where they are, and a project can have its own', async () => {
    const { lab, hub } = both();
    const home = open();
    expect((await home.ask('GET', '/plugins')).tasks).toMatchObject({ providers: [{ id: 'gitlab' }, { id: 'github' }], pick: null });
    const gitlabId = (await home.connect('gitlab', `${lab.url}/ada/all/-/issues`)).plugins[0]!.id;
    const second = await home.connect('github', `${hub.url}/ada/car`);
    const githubId = second.plugins[1]!.id;
    expect(second.tasks.pick).toEqual({ plugin: gitlabId, url: `${lab.url}/ada/all` });
    expect(second.plugins.map(({ name, tasks, url }) => [name, tasks, url])).toEqual([['GitLab', 'gitlab', `${lab.url}/ada/all`], ['GitHub', 'github', `${hub.url}/ada/car`]]);

    await home.ask('PUT', `/plugins/tasks?project=${CAR}`, { plugin: githubId });
    const { tasks } = await home.ask('PUT', `/plugins/tasks?project=${BOAT}`, { plugin: gitlabId, url: `${lab.url}/ada/boat` });
    expect(tasks).toMatchObject({ isOwn: true, pick: { url: `${lab.url}/ada/boat` }, general: { url: `${lab.url}/ada/all` } });
    expect(home.summary('gitlab')).toContain('This is where they keep their tasks, except those for Car.');
    expect(home.summary('github')).toContain('This is where they keep their tasks for Car.');

    expect((await home.ask('PUT', `/plugins/tasks?project=${BOAT}`, { plugin: null })).tasks).toMatchObject({ isOwn: false, pick: { url: `${lab.url}/ada/all` } });
    expect((await home.ask('GET', '/plugins')).tasks.pick?.plugin).toBe(gitlabId);
    home.plugins.remove(gitlabId);
    expect(home.plugins.tasks().pick).toBeNull();
    expect(home.summary('github')).toContain('for Car');
  });

  test('a wrong link, key or site connects nothing', async () => {
    const { lab, hub } = both();
    const home = open();
    expect((await home.connect('gitlab', lab.url)).error).toContain('isn’t a link to a project on GitLab');
    expect((await home.connect('gitlab', `${lab.url}/ada/all`, 'wrong')).error).toContain('refused the key');
    expect((await home.connect('gitlab', `${lab.url}/ada/nothing`)).error).toContain('isn’t there');
    expect((await home.connect('gitlab', 'http://gitlab.com/ada/all')).error).toContain('has to start with https://');
    expect((await home.connect('jira', `${lab.url}/ada/all`)).error).toContain('can’t be kept there');
    expect(home.plugins.all()).toEqual([]);
    const { plugins } = await home.connect('gitlab', `${lab.url}/ada/all`);
    expect((await home.ask('PUT', '/plugins/tasks', { plugin: plugins[0]!.id, url: `${hub.url}/ada/car` })).error).toContain('its key only goes there');
    expect(hub.seen).toEqual([]);
    expect((await home.ask('PUT', `/plugins/${plugins[0]!.id}/key`, { key: 'wrong' })).error).toContain('refused the key');
    expect((await home.ask('PUT', `/plugins/${plugins[0]!.id}/key`, { key: 'secret' })).status).toBe(200);
  });

  test('an app can hand in its own', async () => {
    const paper: TaskProvider = { ...gitlab, id: 'paper', name: 'Paper', look: async () => {}, use: async () => 'A list.' };
    const home = open(undefined, folder(), { options: { taskProviders: [paper] } });
    const { tasks, plugins } = await home.connect('paper', 'https://paper.example/ada/all');
    expect(tasks.providers.map(({ name }) => name)).toEqual(['Paper']);
    expect(plugins[0]!.name).toBe('Paper');
  });

  test('what a newer app can do is there after a restart, and asks first', async () => {
    const { lab } = both();
    const at = folder();
    const old: TaskProvider = { ...gitlab, tools: [{ ...gitlab.tools[0]!, name: 'add_task' }] };
    const before = open(undefined, at, { options: { taskProviders: [old] } });
    await before.connect('gitlab', `${lab.url}/ada/all`);
    before.close();
    const [plugin] = open(undefined, at).plugins.all();
    expect(plugin!.tools.map(({ name }) => name)).toEqual(gitlab.tools.map(({ name }) => name));
    expect(plugin!.tools.find(({ name }) => name === 'add_task')).toMatchObject({ rule: 'ask', changed: true });
  });

  /** Hands one piece of work to a worker that adds a task. */
  const adds = (input: Fields) => async (turns: Turn[], write: (text: string) => void, _: AbortSignal, tools: Tool[]) => {
    if (has(tools, 'plan')) return call('plan', { parts: ['The task'] });
    if (JSON.stringify(turns).includes('The work is finished')) return write('It is done.');
    if (has(tools, 'ask_person')) return turns.at(-1)!.role === 'tool' ? write(`It said: ${String(turns.at(-1)!.content)}`) : call('gitlab__add_task', input);
    if (turns.at(-1)!.role === 'tool' || !has(tools, 'hand_off')) return write('A worker has it.');
    return call('hand_off', { title: 'Note a task', task: 'Add a task to buy a seal', difficulty: 1, needs: ['plugin:gitlab'] });
  };

  test('adding a task asks first, says where, and only then does it', async () => {
    const { lab } = both();
    const home = open(adds({ title: 'Buy a seal', in: 'ada/boat' }));
    const { plugins } = await home.connect('gitlab', `${lab.url}/ada/all`);
    await home.ask('PUT', `/plugins/tasks?project=${BOAT}`, { plugin: plugins[0]!.id, url: `${lab.url}/ada/boat` });
    home.say('Add a task for the boat: buy a seal');
    await until('it asks', () => home.workers.all()[0]?.approval);
    const [{ id, approval }] = home.workers.all() as [ReturnType<typeof home.workers.all>[0]];
    expect(approval!.question).toBe('May I use GitLab to do “add task”? With title: Buy a seal, in: ada/boat.');
    expect(lab.changes()).toEqual([]);
    home.workers.decide(id, approval!.id, true);
    await home.idle();
    expect(lab.changes()).toEqual([{ method: 'POST', path: '/api/v4/projects/ada/boat/issues', body: { title: 'Buy a seal' } }]);
  });

  test('a place nobody picked is out of reach, also with a key that could', async () => {
    const { lab } = both();
    const home = open(adds({ title: 'Buy a seal', in: 'ada/boat' }));
    await home.connect('gitlab', `${lab.url}/ada/all`);
    home.say('Add a task: buy a seal');
    await until('it is finished', () => home.workers.all()[0]?.state === 'done');
    expect(lab.seen.some(({ path }) => path.includes('ada/boat'))).toBe(false);
  });
});
