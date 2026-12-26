import { McpError } from './mcp.ts';
import { dayOf, everyPage, fields, knownLabels, lineOf, list, names, numberOf, pageOf, pageSaid, PER_PAGE, TaskProblem, text, thenAlso, tool, type TaskApi, type TaskPlace, type TaskProvider } from './tasks.ts';

type Fields = Record<string, unknown>;

const DUE = ['overdue', 'today', 'tomorrow', 'week', 'month', 'any', '0'];
const LINKS = ['relates_to', 'blocks', 'is_blocked_by'];
const LABELS = { type: 'array', about: 'Labels, exactly as list_labels gives them' } as const;
const ASSIGNEES = { type: 'array', about: 'Usernames, or "me". This replaces who has it now' } as const;
const CONFIDENTIAL = { type: 'boolean', about: 'Whether only members of the project can see it' } as const;
const WEIGHT = { type: 'integer', about: 'How much work it is. Not on every GitLab' } as const;
const NUMBER = { type: 'integer', about: 'The number of the task, such as 12' } as const;

const TOOLS = [
  tool('find_tasks', 'Finds issues and tasks, those changed last first. Everything left out doesn’t matter.', {
    words: 'Words in the title or the description',
    state: { about: 'Open ones when left out', oneOf: ['opened', 'closed', 'all'] },
    labels: { ...LABELS, about: 'Only those with all of these labels' },
    milestone: 'The title of a milestone',
    assignee: 'A username, or "me"',
    due: { about: 'When it’s due. "week" and "month" are this one, "0" is without a day', oneOf: DUE },
    page: { type: 'integer', about: 'For more of a long list' },
  }, 'looks'),
  tool('read_task', 'Everything about one issue: its description, child tasks, linked issues and latest comments.', { 'number!': NUMBER }, 'looks'),
  tool('list_labels', 'The labels and open milestones there are.', {}, 'looks'),
  tool('add_task', 'Adds an issue, or with under, a child task of an issue.', {
    'title!': 'A short title that says what is to be done',
    text: 'The description, in Markdown',
    labels: LABELS,
    milestone: 'The title of a milestone',
    assignees: ASSIGNEES,
    due: 'A day, such as 2027-01-31',
    weight: WEIGHT,
    confidential: CONFIDENTIAL,
    under: { type: 'integer', about: 'The number of the issue it’s a part of' },
  }, 'adds'),
  tool('change_task', 'Changes an issue, closes it or opens it again. What is left out stays as it is.', {
    'number!': NUMBER,
    state: { about: 'To close it or open it again', oneOf: ['closed', 'opened'] },
    title: 'A new title',
    text: 'A new description, in Markdown. It replaces all of the old one, so read that first',
    add_labels: LABELS,
    remove_labels: LABELS,
    milestone: 'The title of a milestone, or "none"',
    assignees: ASSIGNEES,
    due: 'A day, such as 2027-01-31, or "none"',
    weight: WEIGHT,
    confidential: CONFIDENTIAL,
    under: { type: 'integer', about: 'The number of the issue it becomes a child task of. Only a task can be one' },
  }, 'changes'),
  tool('comment', 'Adds a comment to an issue.', { 'number!': NUMBER, 'text!': 'The comment, in Markdown' }, 'adds'),
  tool('link_tasks', 'Says how two issues belong together.', { 'number!': NUMBER, 'other!': { type: 'integer', about: 'The number of the other one' }, how: { about: 'What the first does to the other. "relates_to" when left out', oneOf: LINKS } }, 'adds'),
];

/** A line that starts with a slash is a command to GitLab, such as `/close`. Nobody asked for that, so it stays words. */
function withoutCommands(words: string): string {
  let isCode = false;
  return words.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) isCode = !isCode;
    return isCode ? line : line.replace(/^(\s*)\//, '$1\\/');
  }).join('\n');
}

const at = ({ in: path }: TaskPlace): string => `/api/v4/projects/${encodeURIComponent(path)}`;
const issue = (place: TaskPlace, number: number): string => `${at(place)}/issues/${number}`;

const labelsIn = async (place: TaskPlace, api: TaskApi): Promise<string[]> =>
  (await everyPage((page) => api.get(`${at(place)}/labels`, { per_page: 100, page }))).map(({ name }) => text(name));

const checked = async (value: unknown, place: TaskPlace, api: TaskApi): Promise<string[]> => {
  const wanted = names(value);
  return wanted.length ? knownLabels(wanted, await labelsIn(place, api)) : [];
};

async function milestoneId(title: string, place: TaskPlace, api: TaskApi): Promise<number> {
  const [found] = list(await api.get(`${at(place)}/milestones`, { title, include_ancestors: 'true' }));
  if (!found) throw new TaskProblem(`There is no milestone “${title}”.`);
  return Number(found['id']);
}

async function userId(name: string, api: TaskApi): Promise<number> {
  const found = name === 'me' ? fields(await api.get('/api/v4/user')) : list(await api.get('/api/v4/users', { username: name.replace(/^@/, '') }))[0];
  if (!found) throw new TaskProblem(`There is nobody called “${name}”.`);
  return Number(found['id']);
}

/** What adding and changing have in common, in GitLab's own words. Everything is looked up before anything is changed. */
async function detailsOf({ title, text: words, milestone, assignees, due, weight, confidential }: Fields, place: TaskPlace, api: TaskApi): Promise<Fields> {
  return {
    ...(text(title) && { title: text(title) }),
    ...(typeof words === 'string' && { description: withoutCommands(words) }),
    ...(text(milestone) && { milestone_id: text(milestone) === 'none' ? 0 : await milestoneId(text(milestone), place, api) }),
    ...(assignees !== undefined && { assignee_ids: await Promise.all(names(assignees).map((name) => userId(name, api))) }),
    ...(text(due) && { due_date: text(due) === 'none' ? '' : dayOf(due) }),
    ...(weight !== undefined && { weight: Number(weight) }),
    ...(typeof confidential === 'boolean' && { confidential }),
  };
}

/** Child tasks are only in GitLab's other API. An issue and its work item share one number there. */
async function graph(api: TaskApi, query: string, variables: Fields): Promise<Fields> {
  const { data, errors } = fields(await api.ask('POST', '/api/graphql', { query, variables }));
  const [problem] = list(errors);
  if (problem) throw new McpError(`It said: ${text(problem['message'])}`);
  return fields(data);
}

const workItem = ({ id }: Fields): string => `gid://gitlab/WorkItem/${text(id)}`;

async function putUnder(child: Fields, parent: Fields, api: TaskApi): Promise<void> {
  const { workItemUpdate } = await graph(api, 'mutation($id: WorkItemID!, $parent: WorkItemID) { workItemUpdate(input: { id: $id, hierarchyWidget: { parentId: $parent } }) { errors } }', { id: workItem(child), parent: workItem(parent) });
  const errors = fields(workItemUpdate)['errors'];
  if (Array.isArray(errors) && errors.length) throw new McpError(`It said: ${errors.map(text).join(' ')}`);
}

async function family(place: TaskPlace, number: number, api: TaskApi): Promise<string[]> {
  const { project } = await graph(api, 'query($path: ID!, $iid: String!) { project(fullPath: $path) { workItems(iid: $iid) { nodes { widgets(onlyTypes: [HIERARCHY]) { ... on WorkItemWidgetHierarchy { parent { iid title state webUrl } children(first: 50) { nodes { iid title state webUrl } } } } } } } }', { path: place.in, iid: String(number) });
  const [item] = list(fields(fields(project)['workItems'])['nodes']);
  const [widget] = list(item?.['widgets']);
  const one = ({ iid, title, state, webUrl }: Fields) => lineOf({ number: iid, title, state: text(state).toLowerCase(), link: webUrl, more: [] });
  const children = list(fields(widget?.['children'])['nodes']);
  return [...(widget?.['parent'] ? [`Part of: ${one(fields(widget['parent']))}`] : []), ...(children.length ? ['Child tasks:', ...children.map(one)] : [])];
}

function line({ iid, title, state, web_url, labels, milestone, assignees, due_date, weight, confidential, issue_type }: Fields): string {
  const who = list(assignees).map(({ username }) => text(username));
  return lineOf({
    number: iid,
    title,
    state,
    link: web_url,
    more: [
      issue_type && issue_type !== 'issue' ? text(issue_type) : '',
      confidential === true ? 'confidential' : '',
      Array.isArray(labels) && labels.length ? `labels: ${labels.map(text).join(', ')}` : '',
      milestone ? `milestone: ${text(fields(milestone)['title'])}` : '',
      who.length ? `assigned to ${who.join(', ')}` : '',
      due_date ? `due ${text(due_date)}` : '',
      weight == null ? '' : `weight ${text(weight)}`,
    ],
  });
}

async function find({ words, state, labels, milestone, assignee, due, page: wanted }: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const page = pageOf(wanted);
  const who = text(assignee).replace(/^@/, '');
  const found = list(
    await api.get(`${at(place)}/issues`, {
      state: text(state) || 'opened',
      search: text(words),
      labels: names(labels).join(','),
      milestone: text(milestone),
      ...(who === 'me' ? { scope: 'assigned_to_me' } : { assignee_username: who }),
      due_date: text(due),
      order_by: 'updated_at',
      per_page: PER_PAGE,
      page,
    }),
  );
  return pageSaid(found.map(line), page, found.length === PER_PAGE);
}

async function read(number: number, place: TaskPlace, api: TaskApi): Promise<string> {
  const path = issue(place, number);
  const found = fields(await api.get(path));
  const [notes, links, relatives] = await Promise.all([
    api.get(`${path}/notes`, { sort: 'desc', order_by: 'created_at', per_page: 50, activity_filter: 'only_comments' }).then(list),
    api.get(`${path}/links`).then(list),
    family(place, number, api).catch((error: unknown) => {
      if (error instanceof McpError) return ['(Its child tasks couldn’t be read.)'];
      throw error;
    }),
  ]);
  const comments = notes.filter(({ system }) => system !== true).slice(0, 20).reverse();
  return [
    line(found),
    `Added by ${text(fields(found['author'])['username'])} on ${text(found['created_at']).slice(0, 10)}`,
    ...relatives,
    ...links.map((each) => `${text(each['link_type']).replaceAll('_', ' ')}: ${line(each)}`),
    '',
    text(found['description']) || '(No description.)',
    ...comments.map(({ author, created_at, body }) => `\nComment by ${text(fields(author)['username'])} on ${text(created_at).slice(0, 10)}:\n${text(body)}`),
  ].join('\n');
}

async function add(input: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const { labels, under } = input;
  const parent = under === undefined ? null : fields(await api.get(issue(place, numberOf(under))));
  const [details, known] = [await detailsOf(input, place, api), await checked(labels, place, api)];
  const made = fields(await api.ask('POST', `${at(place)}/issues`, { ...details, ...(known.length && { labels: known.join(',') }), ...(parent && { issue_type: 'task' }) }));
  const done = `Added: ${line(made)}`;
  return parent ? thenAlso(done, () => putUnder(made, parent, api), `Putting it under #${text(parent['iid'])}`) : done;
}

async function change(input: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const { number, state, add_labels, remove_labels, under } = input;
  const path = issue(place, numberOf(number));
  const parent = under === undefined ? null : fields(await api.get(issue(place, numberOf(under))));
  const [details, more, less] = [await detailsOf(input, place, api), await checked(add_labels, place, api), names(remove_labels)];
  const wanted = { ...details, ...(more.length && { add_labels: more.join(',') }), ...(less.length && { remove_labels: less.join(',') }), ...(state === 'closed' && { state_event: 'close' }), ...(state === 'opened' && { state_event: 'reopen' }) };
  if (!parent && !Object.keys(wanted).length) throw new TaskProblem('It wasn’t said what to change.');
  if (!parent) return `It is now: ${line(fields(await api.ask('PUT', path, wanted)))}`;
  const child = fields(await (Object.keys(wanted).length ? api.ask('PUT', path, wanted) : api.get(path)));
  return thenAlso(`It is now: ${line(child)}`, () => putUnder(child, parent, api), `Putting it under #${text(parent['iid'])}`);
}

/** GitLab, on gitlab.com or a server of one's own. */
export const gitlab: TaskProvider = {
  id: 'gitlab',
  name: 'GitLab',
  example: 'https://gitlab.com/you/project',
  keyHelp: 'An access token with the scope “api”, or “read_api” if it may only look.',
  about: 'Tasks are GitLab issues. Put work that is a part of an issue under it, as a child task. A label with :: in it, such as status::doing, takes the place of the one with the same beginning.',
  tools: TOOLS,
  placeAt({ origin, pathname }) {
    const path = pathname.split('/-/')[0]!.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    return /^[\w.-]+(\/[\w.-]+)+$/.test(path) && !path.split('/').some((part) => /^\.+$/.test(part)) ? { site: origin, in: path } : null;
  },
  linkTo: ({ site, in: path }) => `${site}/${path}`,
  api: (site, key) => ({ base: site, headers: { authorization: `Bearer ${key}` } }),
  async look(place, api) {
    await api.get(`${at(place)}/issues`, { per_page: 1 });
  },
  async use(name, input, place, api) {
    if (name === 'find_tasks') return find(input, place, api);
    if (name === 'read_task') return read(numberOf(input['number']), place, api);
    if (name === 'add_task') return add(input, place, api);
    if (name === 'change_task') return change(input, place, api);
    if (name === 'list_labels') {
      const [labels, milestones] = await Promise.all([labelsIn(place, api), everyPage((page) => api.get(`${at(place)}/milestones`, { state: 'active', include_ancestors: 'true', per_page: 100, page }))]);
      return `Labels: ${labels.join(', ') || 'none'}\nOpen milestones: ${milestones.map(({ title, due_date }) => `${text(title)}${due_date ? ` (due ${text(due_date)})` : ''}`).join(', ') || 'none'}`;
    }
    const number = numberOf(input['number']);
    if (name === 'comment') {
      await api.ask('POST', `${issue(place, number)}/notes`, { body: withoutCommands(text(input['text'])) });
      return `The comment is on #${number}. ${gitlab.linkTo(place)}/-/issues/${number}`;
    }
    if (name !== 'link_tasks') throw new TaskProblem('It can’t do that.');
    const [other, how] = [numberOf(input['other']), LINKS.find((each) => each === input['how']) ?? 'relates_to'];
    await api.ask('POST', `${issue(place, number)}/links`, { target_project_id: place.in, target_issue_iid: String(other), link_type: how });
    return `#${number} now ${how.replaceAll('_', ' ')} #${other}.`;
  },
};
