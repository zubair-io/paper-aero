import { McpError } from './mcp.ts';
import { everyPage, fields, knownLabels, lineOf, list, names, numberOf, pageOf, pageSaid, PER_PAGE, TaskProblem, text, thenAlso, tool, type TaskApi, type TaskPlace, type TaskProvider } from './tasks.ts';

type Fields = Record<string, unknown>;

const REASONS = ['completed', 'not_planned', 'duplicate'];
const LABELS = { type: 'array', about: 'Labels, exactly as list_labels gives them' } as const;
const ASSIGNEES = { type: 'array', about: 'Usernames, or "me". This replaces who has it now' } as const;
const NUMBER = { type: 'integer', about: 'The number of the issue, such as 12' } as const;
const TYPE = 'An issue type of the organization, such as Bug, Feature or Task. Not for a repository of one person';

const TOOLS = [
  tool('find_tasks', 'Finds issues, those changed last first. Pull requests are left out. Everything left out doesn’t matter.', {
    words: 'Words in the title, the description or a comment',
    state: { about: 'Open ones when left out', oneOf: ['open', 'closed', 'all'] },
    labels: { ...LABELS, about: 'Only those with all of these labels' },
    milestone: 'The title of a milestone',
    assignee: 'A username, or "me"',
    page: { type: 'integer', about: 'For more of a long list' },
  }, 'looks'),
  tool('read_task', 'Everything about one issue: its description, sub-issues, what blocks it and latest comments.', { 'number!': NUMBER }, 'looks'),
  tool('list_labels', 'The labels and open milestones there are.', {}, 'looks'),
  tool('add_task', 'Adds an issue, or with under, a sub-issue of another one.', {
    'title!': 'A short title that says what is to be done',
    text: 'The description, in Markdown',
    labels: LABELS,
    milestone: 'The title of a milestone',
    assignees: ASSIGNEES,
    type: TYPE,
    under: { type: 'integer', about: 'The number of the issue it’s a part of' },
  }, 'adds'),
  tool('change_task', 'Changes an issue, closes it or opens it again. What is left out stays as it is.', {
    'number!': NUMBER,
    state: { about: 'To close it or open it again', oneOf: ['closed', 'open'] },
    reason: { about: 'Why it’s closed. "completed" when left out', oneOf: REASONS },
    title: 'A new title',
    text: 'A new description, in Markdown. It replaces all of the old one, so read that first',
    add_labels: LABELS,
    remove_labels: LABELS,
    milestone: 'The title of a milestone, or "none"',
    assignees: ASSIGNEES,
    type: TYPE,
    under: { type: 'integer', about: 'The number of the issue it becomes a sub-issue of' },
  }, 'changes'),
  tool('comment', 'Adds a comment to an issue.', { 'number!': NUMBER, 'text!': 'The comment, in Markdown' }, 'adds'),
  tool('block_task', 'Says that an issue can’t go on before another one is done.', { 'number!': NUMBER, 'by!': { type: 'integer', about: 'The number of the one it waits for' } }, 'adds'),
];

const at = ({ in: path }: TaskPlace): string => `/repos/${path}`;
const issue = (place: TaskPlace, number: number): string => `${at(place)}/issues/${number}`;
const isIssue = (each: Fields): boolean => !each['pull_request'];

async function issueAt(place: TaskPlace, number: number, api: TaskApi): Promise<Fields> {
  const found = fields(await api.get(issue(place, number)));
  if (!isIssue(found)) throw new TaskProblem(`#${number} is a pull request, not an issue.`);
  return found;
}

const labelsIn = async (place: TaskPlace, api: TaskApi): Promise<string[]> =>
  (await everyPage((page) => api.get(`${at(place)}/labels`, { per_page: 100, page }))).map(({ name }) => text(name));

const checked = async (value: unknown, place: TaskPlace, api: TaskApi): Promise<string[]> => {
  const wanted = names(value);
  return wanted.length ? knownLabels(wanted, await labelsIn(place, api)) : [];
};

const milestonesIn = (place: TaskPlace, state: string, api: TaskApi): Promise<Fields[]> => everyPage((page) => api.get(`${at(place)}/milestones`, { state, per_page: 100, page }));

async function milestoneNumber(title: string, place: TaskPlace, api: TaskApi): Promise<number> {
  const found = (await milestonesIn(place, 'all', api)).find((each) => text(each['title']).toLowerCase() === title.toLowerCase());
  if (!found) throw new TaskProblem(`There is no milestone “${title}”.`);
  return Number(found['number']);
}

const loginOf = async (name: string, api: TaskApi): Promise<string> => (name === 'me' ? text(fields(await api.get('/user'))['login']) : name.replace(/^@/, ''));

/** What adding and changing have in common, in GitHub's own words. Everything is looked up before anything is changed. */
async function detailsOf({ title, text: words, milestone, assignees, type }: Fields, place: TaskPlace, api: TaskApi): Promise<Fields> {
  return {
    ...(text(title) && { title: text(title) }),
    ...(typeof words === 'string' && { body: words }),
    ...(text(milestone) && { milestone: text(milestone) === 'none' ? null : await milestoneNumber(text(milestone), place, api) }),
    ...(assignees !== undefined && { assignees: await Promise.all(names(assignees).map((name) => loginOf(name, api))) }),
    ...(text(type) && { type: text(type) }),
  };
}

const putUnder = (child: Fields, parent: number, place: TaskPlace, api: TaskApi): Promise<unknown> => api.ask('POST', `${issue(place, parent)}/sub_issues`, { sub_issue_id: child['id'], replace_parent: true });

const labelNames = (labels: unknown): string[] => (Array.isArray(labels) ? labels.map((each) => (typeof each === 'string' ? each : text(fields(each)['name']))) : []);

function line({ number, title, state, state_reason, html_url, labels, milestone, assignees, type }: Fields): string {
  const [marks, who] = [labelNames(labels), list(assignees).map(({ login }) => text(login))];
  return lineOf({
    number,
    title,
    state: state === 'closed' && state_reason ? `closed as ${text(state_reason).replaceAll('_', ' ')}` : state,
    link: html_url,
    more: [
      type ? text(fields(type)['name']) : '',
      marks.length ? `labels: ${marks.join(', ')}` : '',
      milestone ? `milestone: ${text(fields(milestone)['title'])}` : '',
      who.length ? `assigned to ${who.join(', ')}` : '',
    ],
  });
}

/** Without anything that GitHub would read as more than words, such as the name of another repository. */
const plainWords = (words: string): string => words.replace(/[^\p{L}\p{N}\s._#-]+/gu, ' ').replace(/(^|\s)-+/g, '$1').replace(/\b(AND|OR|NOT)\b/g, (word) => word.toLowerCase()).replace(/\s+/g, ' ').trim();
const quoted = (value: string): string => `"${value.replaceAll('"', ' ')}"`;

async function find({ words, state, labels, milestone, assignee, page: wanted }: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const page = pageOf(wanted);
  const [marks, title, how] = [names(labels), text(milestone), text(state) || 'open'];
  const who = text(assignee) && (await loginOf(text(assignee), api));
  const looksFor = plainWords(text(words));
  if (!looksFor) {
    const found = list(
      await api.get(`${at(place)}/issues`, { state: how, labels: marks.join(','), milestone: title ? await milestoneNumber(title, place, api) : undefined, assignee: who, sort: 'updated', per_page: PER_PAGE, page }),
    );
    return pageSaid(found.filter(isIssue).map(line), page, found.length === PER_PAGE);
  }
  const q = [looksFor, `repo:${place.in}`, 'is:issue', ...(how === 'all' ? [] : [`is:${how === 'closed' ? 'closed' : 'open'}`]), ...marks.map((each) => `label:${quoted(each)}`), ...(title ? [`milestone:${quoted(title)}`] : []), ...(who ? [`assignee:${who}`] : [])].join(' ');
  const found = list(fields(await api.get('/search/issues', { q, sort: 'updated', per_page: PER_PAGE, page }))['items']);
  const here = `/repos/${place.in}`.toLowerCase();
  return pageSaid(found.filter((each) => isIssue(each) && text(each['repository_url']).toLowerCase().endsWith(here)).map(line), page, found.length === PER_PAGE);
}

async function read(number: number, place: TaskPlace, api: TaskApi): Promise<string> {
  const path = issue(place, number);
  const found = await issueAt(place, number, api);
  /** Not every GitHub server has these. */
  const maybe = (more: string) =>
    api.get(`${path}/${more}`, { per_page: 50 }).then(list, (error: unknown) => {
      if (error instanceof McpError) return [];
      throw error;
    });
  const count = Number(found['comments']) || 0;
  const [parts, blockers, comments] = await Promise.all([maybe('sub_issues'), maybe('dependencies/blocked_by'), count ? api.get(`${path}/comments`, { per_page: 20, page: Math.ceil(count / 20) }).then(list) : []]);
  return [
    line(found),
    `Added by ${text(fields(found['user'])['login'])} on ${text(found['created_at']).slice(0, 10)}`,
    ...(parts.length ? ['Sub-issues:', ...parts.map(line)] : []),
    ...(blockers.length ? ['Blocked by:', ...blockers.map(line)] : []),
    '',
    text(found['body']) || '(No description.)',
    ...(count > comments.length ? [`\n(${count - comments.length} earlier comments aren’t shown.)`] : []),
    ...comments.map(({ user, created_at, body }) => `\nComment by ${text(fields(user)['login'])} on ${text(created_at).slice(0, 10)}:\n${text(body)}`),
  ].join('\n');
}

async function add(input: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const { labels, under } = input;
  const parent = under === undefined ? null : numberOf(under);
  if (parent) await issueAt(place, parent, api);
  const [details, known] = [await detailsOf(input, place, api), await checked(labels, place, api)];
  const made = fields(await api.ask('POST', `${at(place)}/issues`, { ...details, ...(known.length && { labels: known }) }));
  const done = `Added: ${line(made)}`;
  return parent ? thenAlso(done, () => putUnder(made, parent, place, api), `Putting it under #${parent}`) : done;
}

async function change(input: Fields, place: TaskPlace, api: TaskApi): Promise<string> {
  const { state, reason, add_labels, remove_labels, under } = input;
  const number = numberOf(input['number']);
  const parent = under === undefined ? null : numberOf(under);
  const now = await issueAt(place, number, api);
  if (parent) await issueAt(place, parent, api);
  const [details, more, less] = [await detailsOf(input, place, api), await checked(add_labels, place, api), names(remove_labels).map((each) => each.toLowerCase())];
  const labels = [...new Set([...labelNames(now['labels']), ...more])].filter((each) => !less.includes(each.toLowerCase()));
  const wanted = {
    ...details,
    ...((more.length || less.length) && { labels }),
    ...(state === 'closed' && { state: 'closed', state_reason: REASONS.find((each) => each === reason) ?? 'completed' }),
    ...(state === 'open' && { state: 'open' }),
  };
  if (!parent && !Object.keys(wanted).length) throw new TaskProblem('It wasn’t said what to change.');
  const done = `It is now: ${line(Object.keys(wanted).length ? fields(await api.ask('PATCH', issue(place, number), wanted)) : now)}`;
  return parent ? thenAlso(done, () => putUnder(now, parent, place, api), `Putting it under #${parent}`) : done;
}

/** GitHub, on github.com or a server of one's own. */
export const github: TaskProvider = {
  id: 'github',
  name: 'GitHub',
  example: 'https://github.com/you/project',
  keyHelp: 'A fine-grained personal access token for that repository, with the permission “Issues” set to read and write, or to read if it may only look.',
  about: 'Tasks are GitHub issues. Put work that is a part of an issue under it, as a sub-issue. When you close one that won’t be done, say so with the reason not_planned. An issue has no day it’s due, only a milestone can have one.',
  tools: TOOLS,
  placeAt({ origin, pathname }) {
    const [owner, name] = pathname.split('/').filter(Boolean);
    const path = `${owner}/${name?.replace(/\.git$/, '')}`;
    return owner && name && /^[\w-]+\/[\w.-]*[\w-][\w.-]*$/.test(path) ? { site: origin, in: path } : null;
  },
  linkTo: ({ site, in: path }) => `${site}/${path}`,
  api: (site, key) => ({ base: site === 'https://github.com' ? 'https://api.github.com' : `${site}/api/v3`, headers: { authorization: `Bearer ${key}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } }),
  async look(place, api) {
    await api.get(`${at(place)}/issues`, { per_page: 1 });
  },
  async use(name, input, place, api) {
    if (name === 'find_tasks') return find(input, place, api);
    if (name === 'read_task') return read(numberOf(input['number']), place, api);
    if (name === 'add_task') return add(input, place, api);
    if (name === 'change_task') return change(input, place, api);
    if (name === 'list_labels') {
      const [labels, milestones] = await Promise.all([labelsIn(place, api), milestonesIn(place, 'open', api)]);
      return `Labels: ${labels.join(', ') || 'none'}\nOpen milestones: ${milestones.map(({ title, due_on }) => `${text(title)}${due_on ? ` (due ${text(due_on).slice(0, 10)})` : ''}`).join(', ') || 'none'}`;
    }
    const number = numberOf(input['number']);
    await issueAt(place, number, api);
    if (name === 'comment') {
      const { html_url } = fields(await api.ask('POST', `${issue(place, number)}/comments`, { body: text(input['text']) }));
      return `The comment is on #${number}. ${text(html_url)}`;
    }
    if (name !== 'block_task') throw new TaskProblem('It can’t do that.');
    const by = await issueAt(place, numberOf(input['by']), api);
    await api.ask('POST', `${issue(place, number)}/dependencies/blocked_by`, { issue_id: by['id'] });
    return `#${number} now waits for #${text(by['number'])}.`;
  },
};
