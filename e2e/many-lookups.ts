/**
 * Questions whose answers are spread over many mails, messages, events or payments, asked of one worker each. The sets and
 * their answers were written before the first run of each. `known` may be used to improve things, `fresh` only to see whether
 * that helped. `large` has more to go through than fits in a few calls.
 *
 *   bun e2e/many-lookups.ts http://localhost:11434/v1 qwen3:4b known|fresh|large|last [times] [most minutes for one]
 *
 * ANSWERS=1 only prints the right answers. To compare two versions, run this same file in a copy of each. Everything in it is made up, and nothing leaves this
 * computer but what goes to the model.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, type Capability } from '../core/src/index.ts';
import { CompatibleModel } from '../core/src/model.ts';

const [url, model, which = 'known', times = '1', minutes = '8'] = process.argv.slice(2);
if (!url || !model || !['known', 'fresh', 'large', 'last'].includes(which)) throw new Error('Give the address of a provider, the name of a model, and known, fresh, large or last.');

/** The same numbers every time, so every run gets the same things to look through. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    const once = Math.imul(state ^ (state >>> 15), state | 1);
    const twice = once ^ (once + Math.imul(once ^ (once >>> 7), once | 61));
    return Math.floor((((twice ^ (twice >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}
const roll = dice(20_261_226);
const pick = <T>(from: readonly T[]): T => from[roll(from.length)]!;
const two = (n: number) => String(n).padStart(2, '0');
const day = (month: number, date: number) => `2026-${two(month)}-${two(date)}`;
const money = (cents: number) => (cents / 100).toFixed(2);

interface Mail { id: string; at: string; from: string; subject: string; body: string }
interface Said { at: string; who: string; text: string }
interface Event { at: string; ends: string; title: string; place: string }
interface Payment { date: string; merchant: string; category: string; amount: number }
const mails: Mail[] = [];
const messages: Said[] = [];
const events: Event[] = [];
const payments: Payment[] = [];
const mail = (at: string, from: string, subject: string, body: string) => mails.push({ id: `m${1000 + mails.length * 7}`, at, from, subject, body });

const KWH = [412, 388, 351, 290, 240, 214, 262, 275, 231, 268, 330];
const BILLS = [9_842, 9_317, 8_455, 7_208, 6_190, 5_574, 6_721, 6_988, 5_903, 6_846, 8_129];
BILLS.forEach((cents, i) => mail(`${day(i + 1, 4)} 08:10`, 'Northlight Energy', `Your bill for ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November'][i]} is ready`, `Hello,\n\nYou used ${KWH[i]} kWh this month. Your last meter reading was ${41_000 + i * 317}.\nAmount due: $${money(cents)}\nIt will be taken from your account on ${day(i + 1, 18)}.\n\nIf you pay late, a fee of $15.00 is added.\n\nNorthlight Energy`));
mail(`${day(6, 20)} 09:00`, 'Northlight Energy', 'Planned work in your street', 'There is no power on 27 June between 9:00 and 11:00. You don’t need to do anything.');

const PLANS: [string, number, number][] = [['Streamly', 1_199, 1_399], ['Cloudbox', 299, 299], ['Tempo Music', 1_099, 1_199], ['The Harbor Post', 800, 800], ['FitLoop', 2_900, 3_400], ['Papertrail', 499, 499]];
PLANS.forEach(([name, first, last], n) => {
  for (const month of [2, 5, 8, 11]) mail(`${day(month, 6 + n)} 06:00`, name, `Your ${name} receipt`, `Thanks for being with us.\n\nPlan: monthly\nCharged: $${money(month >= 8 ? last : first)}\nNext charge: ${month === 11 ? day(12, 6 + n) : day(month + 1, 6 + n)}\nReceipt number ${roll(900_000) + 100_000}`);
});
for (let i = 0; i < 90; i++) {
  const from = pick(['Lena Brandt', 'City Library', 'Maria Costa', 'Parkside School', 'Weekend Hikes', 'Tom Becker', 'Oak Street Co-op']);
  const subject = pick(['Notes from Tuesday', 'A question about the shed', 'Two books are due', 'Photos from the lake', 'Parking on Friday', 'Volunteers needed', 'New opening hours', 'Minutes of the meeting']);
  mail(`${day(1 + roll(11), 1 + roll(27))} ${two(7 + roll(13))}:${two(roll(60))}`, from, subject, `Hi,\n\n${pick(['Just a short note.', 'Sorry for the late answer.', 'This is for everyone on the list.'])} ${pick(['Nothing to do for you.', 'Let me know what you think.', 'It costs $12.00 this time.', 'See the poster by the door.'])}\n\n${from}`);
}

mail(`${day(9, 2)} 11:20`, 'Atlantic Air', 'Your booking to Lisbon', 'Booking QX4T7\n\nOut: 14 January 2027, flight AA 218, leaves 10:35, lands 22:10. Seat 21C.\nBack: 23 January 2027, flight AA 219, leaves 13:05.\n\nOne bag of up to 23 kg is included.');
mail(`${day(11, 19)} 16:42`, 'Atlantic Air', 'A change to your flight', 'Booking QX4T7\n\nYour flight AA 218 on 14 January 2027 now leaves at 12:50 and lands at 00:25 the next day. Your seat is now 17A. Your flight back stays as it is.');
mail(`${day(10, 5)} 09:12`, 'Reed Plumbing', 'Quote for your bathroom', 'Thank you for showing us the bathroom.\n\nWork: $4,150.00\nTiles and pipes: $1,900.00\nTaking the old bath away: $250.00\n\nWe can start on 11 January.');
mail(`${day(10, 7)} 18:30`, 'Hollis & Sons', 'Bathroom quote', 'As promised, our price.\n\nWork, tiles and pipes together: $5,980.00\nTaking the old bath away is not in this, that is another $450.00.\n\nWe can start on 4 January.');
mail(`${day(10, 9)} 07:55`, 'Marlow Baths', 'Your bathroom: our quote', 'All in, with tiles, pipes and taking the old bath away: $6,720.00. If you say yes before December, we take $500.00 off.\n\nWe can start on 18 January.');

const INVITED = ['Dana', 'Omar', 'Priya', 'Felix', 'Noor', 'Jonas', 'Mei', 'Carla', 'Sven', 'Aisha', 'Pavel', 'Ruth'];
const PARTY: Record<string, string> = { Dana: 'Count me in for the winter party!', Omar: 'Can’t make the winter party, I’m in Lisbon', Felix: 'Winter party: yes, bringing Ida', Noor: 'yes to the winter party', Mei: 'The winter party sounds lovely, I’ll be there', Carla: 'Sorry, no winter party for me this year', Aisha: 'I’ll come to the winter party after work', Pavel: 'winter party yes!', Ruth: 'Maybe on the winter party, will tell you Monday' };
INVITED.forEach((who, i) => messages.push({ at: `${day(12, 1)} 18:${two(i)}`, who: `You to ${who}`, text: 'Winter party at ours on December 19, 7 pm. Can you come?' }));
Object.entries(PARTY).forEach(([who, text], i) => messages.push({ at: `${day(12, 2 + (i % 6))} ${two(9 + i)}:15`, who, text }));
messages.push({ at: `${day(10, 14)} 12:05`, who: 'Omar', text: 'The boat is in the yard until April. The engine needs a new pump, about 340 dollars.' });
const TALK = ['Running ten minutes late', 'Did you see the game?', 'Thanks for yesterday!', 'Can you send me the recipe?', 'On my way', 'The kids loved it', 'Call me when you can', 'Got the tickets', 'Lunch on Thursday?', 'Great photo', 'Is the shop open today?', 'I left the bike by the door'];
for (let i = 0; i < 420; i++) {
  const who = pick(INVITED);
  messages.push({ at: `${day(1 + roll(12), 1 + roll(23))} ${two(7 + roll(15))}:${two(roll(60))}`, who: roll(3) ? who : `You to ${who}`, text: pick(TALK) });
}

/** Piano on Tuesdays in autumn, an hour or 45 minutes, and three of them called off by message. */
const PIANO: [number, number, number][] = [[9, 8, 60], [9, 15, 60], [9, 22, 45], [9, 29, 60], [10, 6, 60], [10, 13, 45], [10, 20, 60], [10, 27, 60], [11, 3, 45], [11, 10, 60], [11, 17, 60], [11, 24, 60]];
const OFF = [1, 6, 9];
PIANO.forEach(([month, date, long]) => events.push({ at: `${day(month, date)} 17:00`, ends: long === 60 ? '18:00' : '17:45', title: 'Piano lesson', place: 'Studio Vogel' }));
OFF.forEach((n) => messages.push({ at: `${day(PIANO[n]![0], PIANO[n]![1])} 09:30`, who: 'Ms. Vogel', text: 'I’m ill, so there is no piano lesson today. It won’t be made up.' }));
messages.push({ at: `${day(10, 26)} 10:00`, who: 'Ms. Vogel', text: 'Please bring the blue book to the piano lesson tomorrow.' });
events.push({ at: `${day(12, 30)} 14:30`, ends: '15:15', title: 'Dentist, Dr. Ahn', place: '18 Canal Street' });
for (let i = 0; i < 170; i++) {
  const hour = 8 + roll(11);
  events.push({ at: `${day(1 + roll(12), 1 + roll(27))} ${two(hour)}:00`, ends: `${two(hour + 1)}:00`, title: pick(['Team call', 'Gym', 'Lunch with Maria', 'School pick-up', 'Car check', 'Book club', 'Haircut', 'Review']), place: pick(['', 'Office', 'Main Street 4', 'Online']) });
}

const SHOPS: [string, string, number][] = [['Green Basket', 'Groceries', 9_000], ['Corner Market', 'Groceries', 3_500], ['Metro', 'Transport', 600], ['Bluebird Cafe', 'Eating out', 1_400], ['Page & Co', 'Books', 3_000], ['Harbor Grill', 'Eating out', 6_500], ['City Pharmacy', 'Health', 2_800]];
for (const month of [8, 9, 10, 11, 12]) {
  for (let i = 0; i < 95; i++) {
    const [merchant, category, most] = pick([...SHOPS, ...SHOPS.slice(2, 4)]);
    payments.push({ date: day(month, 1 + roll(month === 12 ? 22 : 28)), merchant, category, amount: (150 + roll(most)) / 100 });
  }
}
[mails, messages, events].forEach((list) => (list as { at: string }[]).sort((a, b) => (a.at < b.at ? -1 : 1)));
payments.sort((a, b) => (a.date < b.date ? -1 : 1));

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const within = (at: string, input: Record<string, unknown>) => (!text(input['after']) || at.slice(0, 10) >= text(input['after']).slice(0, 10)) && (!text(input['before']) || at.slice(0, 10) <= text(input['before']).slice(0, 10));
const holds = (where: string, words: string) => (words.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).every((word) => where.toLowerCase().includes(word));
const MOST = 25;
const lines = (found: string[]) => (found.length ? `${found.slice(0, MOST).join('\n')}${found.length > MOST ? `\n(${found.length - MOST} more. Narrow it down by words or dates to see them.)` : ''}` : 'Nothing found.');
const dates = { after: { type: 'string', description: 'First day, like 2026-03-01' }, before: { type: 'string', description: 'Last day, like 2026-03-31' } };
const tool = (name: string, description: string, properties: object, required: string[] = []) => ({ type: 'function' as const, function: { name, description, parameters: { type: 'object', properties, required } } });
let calls = 0;
const things: Capability = {
  name: 'things',
  summary: 'look through their mail, messages and calendar',
  about: 'You can look through their mail, messages and calendar. You can’t change anything there.',
  tools: [
    tool('search_mail', `Finds mails by words in the sender, subject or text, oldest first. Gives id, date, sender and subject, at most ${MOST}.`, { words: { type: 'string' }, ...dates }),
    tool('read_mail', 'Gives the whole text of one mail.', { id: { type: 'string', description: 'From search_mail' } }, ['id']),
    tool('search_messages', `Finds messages by words in them, oldest first, at most ${MOST}. Leave words out for all of them.`, { words: { type: 'string' }, person: { type: 'string', description: 'Only with this person' }, ...dates }),
    tool('list_events', `Gives what is in the calendar between two days, at most ${MOST}.`, { ...dates, words: { type: 'string', description: 'Only events with these words' } }, ['after', 'before']),
  ],
  isPrivate: true,
  readsOutside: false,
  doing: () => 'Looking through their things',
  use: async (name, input) => {
    calls++;
    if (name === 'search_mail') return lines(mails.filter((each) => within(each.at, input) && holds(`${each.from} ${each.subject} ${each.body}`, text(input['words']))).map(({ id, at, from, subject }) => `${id} | ${at} | ${from} | ${subject}`));
    if (name === 'read_mail') {
      const found = mails.find(({ id }) => id === text(input['id']));
      return found ? `From: ${found.from}\nDate: ${found.at}\nSubject: ${found.subject}\n\n${found.body}` : 'There is no such mail.';
    }
    if (name === 'search_messages') return lines(messages.filter((each) => within(each.at, input) && holds(each.text, text(input['words'])) && each.who.toLowerCase().includes(text(input['person']).toLowerCase())).map(({ at, who, text }) => `${at} | ${who}: ${text}`));
    return lines(events.filter((each) => within(each.at, input) && holds(each.title, text(input['words']))).map(({ at, ends, title, place }) => `${at} to ${ends} | ${title}${place ? ` | ${place}` : ''}`));
  },
};

const PAGE = 40;
const bank = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    const { id, method, params } = (await request.json()) as { id: number; method: string; params: { arguments?: { month?: string; page?: number } } };
    const answer = (result: object) => Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } });
    if (method === 'tools/list') {
      return answer({ tools: [{ name: 'list_payments', description: `The payments of one month as JSON, ${PAGE} on a page: { page, pages, payments: [{ date, merchant, category, amount }] }. Amounts are in dollars.`, inputSchema: { type: 'object', properties: { month: { type: 'string', description: 'Like 2026-03' }, page: { type: 'integer', description: 'Starts at 1' } }, required: ['month'] }, annotations: { readOnlyHint: true } }] });
    }
    calls++;
    const all = payments.filter(({ date }) => date.startsWith(params.arguments?.month ?? '-'));
    const page = Math.max(1, Number(params.arguments?.page ?? 1));
    return answer({ content: [{ type: 'text', text: JSON.stringify({ page, pages: Math.ceil(all.length / PAGE), payments: all.slice((page - 1) * PAGE, page * PAGE) }) }] });
  },
});

const spent = (months: number[], keep: (payment: Payment) => boolean) => payments.filter((each) => months.includes(Number(each.date.slice(5, 7))) && keep(each)).reduce((sum, { amount }) => sum + Math.round(amount * 100), 0);
const perShop = SHOPS.map(([merchant]) => ({ merchant, count: payments.filter((each) => each.merchant === merchant && /-(09|10|11)-/.test(each.date)).length })).sort((a, b) => b.count - a.count);
/** A number as people write it, with or without its thousands mark. */
const says = (answer: string, amount: string) => new RegExp(`(?<![\\d.])${amount.replace('.', '\\.')}(?![\\d])`).test(answer.replace(/(\d),(?=\d{3})/g, '$1'));
interface Question { ask: string; needs: string; right: (answer: string) => boolean; answer: string }
const names = (answer: string, inIt: string[], notInIt: string[]) => inIt.every((name) => answer.includes(name)) && notInIt.every((name) => !answer.includes(name));
const total = money(BILLS.reduce((sum, each) => sum + each, 0));
const groceries = money(spent([10, 11], ({ category }) => category === 'Groceries'));
const [often] = perShop;
const oftenSpent = money(spent([9, 10, 11], ({ merchant }) => merchant === often!.merchant));
const taught = PIANO.reduce((sum, [, , long], i) => sum + (OFF.includes(i) ? 0 : long), 0);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** What there is most of, first. Two that are the same would make a question with two answers. */
const ranked = (keys: string[]) => {
  const [first, second] = [...new Set(keys)].map((key) => ({ key, count: keys.filter((each) => each === key).length })).sort((a, b) => b.count - a.count);
  if (first!.count === second!.count) throw new Error('Two answers are right.');
  return first!;
};
const monthOf = (at: string) => MONTHS[Number(at.slice(5, 7)) - 1]!;
const writer = ranked(messages.filter(({ who }) => INVITED.includes(who)).map(({ who }) => who));
const fullest = ranked(events.map(({ at }) => monthOf(at)));
const out = MONTHS.map((name, i) => ({ name, cents: spent([i + 1], ({ category }) => category === 'Eating out') })).sort((a, b) => b.cents - a.cents);
const outInAll = money(out.reduce((sum, { cents }) => sum + cents, 0));
const inMonths = ({ date }: Payment, months: number[]) => months.includes(Number(date.slice(5, 7)));
const shopSpent = (shop: string) => spent([8, 9, 10], ({ merchant }) => merchant === shop);
const [books, health] = [shopSpent('Page & Co'), shopSpent('City Pharmacy')];
const atCafe = new Set(payments.filter((each) => each.merchant === 'Bluebird Cafe' && inMonths(each, [9, 10, 11, 12])).map(({ date }) => date)).size;
const teamCalls = events.filter(({ title }) => title === 'Team call');
const callMonth = ranked(teamCalls.map(({ at }) => monthOf(at)));
const SETS: Record<string, Question[]> = {
  large: [
    { ask: 'Which of my friends wrote me the most messages in 2026, and how many? Count only what they wrote, not what I wrote. My friends are Dana, Omar, Priya, Felix, Noor, Jonas, Mei, Carla, Sven, Aisha, Pavel and Ruth.', needs: 'things', right: (answer) => answer.includes(writer.key) && says(answer, String(writer.count)), answer: `${writer.key}, ${writer.count}` },
    { ask: 'How much did I spend on eating out from August to December 2026 in all, and in which month the most?', needs: 'plugin:bank', right: (answer) => says(answer, outInAll) && answer.includes(out[0]!.name), answer: `${outInAll}, ${out[0]!.name}` },
    { ask: 'How many events are in my calendar in 2026 in all, and which month has the most?', needs: 'things', right: (answer) => says(answer, String(events.length)) && answer.includes(fullest.key), answer: `${events.length}, ${fullest.key}` },
  ],
  known: [
    { ask: 'What did I pay Northlight Energy in total from January to November 2026? Go by the bills in my mail.', needs: 'things', right: (answer) => says(answer, total), answer: total },
    { ask: 'I invited twelve people to the winter party by message on December 1. Who hasn’t answered yet? Name only those.', needs: 'things', right: (answer) => names(answer, INVITED.filter((who) => !PARTY[who]), INVITED.filter((who) => PARTY[who] && who !== 'Ruth')), answer: INVITED.filter((who) => !PARTY[who]).join(', ') },
    { ask: 'How much did I spend on groceries in October and November 2026 together?', needs: 'plugin:bank', right: (answer) => says(answer, groceries), answer: groceries },
    { ask: 'When is my dentist appointment, and where?', needs: 'things', right: (answer) => /30/.test(answer) && /canal/i.test(answer) && /(14:30|2:30)/.test(answer), answer: 'December 30, 14:30, 18 Canal Street' },
  ],
  fresh: [
    { ask: 'Which of my subscriptions got more expensive during 2026, and by how much a month each? Go by the receipts in my mail. They are Streamly, Cloudbox, Tempo Music, The Harbor Post, FitLoop and Papertrail.', needs: 'things', right: (answer) => ['Streamly', 'Tempo Music', 'FitLoop'].every((name) => answer.includes(name)) && /2(\.00)?\b/.test(answer) && /1(\.00)?\b/.test(answer) && /5(\.00)?\b/.test(answer) && !/(Cloudbox|Papertrail|Harbor Post)[^.\n]{0,40}(went up|rose|increased by)/i.test(answer), answer: 'Streamly 2, Tempo Music 1, FitLoop 5' },
    { ask: 'Which shop or company did I pay most often from September to November 2026, and how much did I pay it in all in that time?', needs: 'plugin:bank', right: (answer) => answer.includes(often!.merchant) && says(answer, oftenSpent), answer: `${often!.merchant}, ${oftenSpent}` },
    { ask: 'How much time did I really have piano lessons from September to November 2026? Some were called off by message on the day.', needs: 'things', right: (answer) => says(answer, String(taught)) || new RegExp(`${Math.floor(taught / 60)}\\s*(h|hours?)(,? and| )*\\s*${taught % 60}\\b`, 'i').test(answer) || says(answer, String(taught / 60)), answer: `${taught} minutes` },
    { ask: 'What did Omar say about the boat?', needs: 'things', right: (answer) => /pump/i.test(answer) && /340/.test(answer), answer: 'in the yard until April, needs a pump, about 340 dollars' },
  ],
};

SETS['last'] = [
  { ask: 'How much more did I pay Page & Co than City Pharmacy from August to October 2026?', needs: 'plugin:bank', right: (answer) => says(answer, money(books - health)), answer: money(books - health) },
  { ask: 'On how many different days did I pay at Bluebird Cafe from September to December 2026?', needs: 'plugin:bank', right: (answer) => says(answer, String(atCafe)), answer: String(atCafe) },
  { ask: 'How many team calls are in my calendar for all of 2026, and which month has the most of them?', needs: 'things', right: (answer) => says(answer, String(teamCalls.length)) && answer.includes(callMonth.key), answer: `${teamCalls.length}, ${callMonth.key}` },
  { ask: 'When does my flight to Lisbon leave, and which seat do I have?', needs: 'things', right: (answer) => /12:50/.test(answer) && /17A/.test(answer), answer: '14 January 2027, 12:50, seat 17A' },
  { ask: 'Three companies sent me a quote for the bathroom by mail. Which one is cheapest with everything, taking the old bath away included, if I say yes today, December 25? And when could they start?', needs: 'things', right: (answer) => /Reed/.test(answer) && says(answer, '6300') && /(January 11|11 January|Jan\.? 11|11 Jan)/.test(answer), answer: 'Reed Plumbing, 6300.00, 11 January' },
  { ask: 'What has Ms. Vogel written to me this autumn, and is there anything I should have brought?', needs: 'things', right: (answer) => /blue book/i.test(answer) && /(ill|sick|no (piano )?lesson|called off|cancel)/i.test(answer), answer: 'three lessons called off, bring the blue book on 27 October' },
];

if (process.env['ANSWERS']) {
  console.log(Object.fromEntries(Object.entries(SETS).map(([name, questions]) => [name, questions.map(({ answer }) => answer)])));
  process.exit(0);
}

const folder = mkdtempSync(join(tmpdir(), 'paper-aero-many-lookups-'));
let asked: { in: number; out: number; script: string | null; tools: string[] }[] = [];
const home = openHome({
  folder,
  capabilities: [things],
  connect: ({ url, key }, name, isOllama) => {
    const behind = new CompatibleModel(url, key ?? undefined, name, isOllama);
    return {
      name,
      async reply(turns, tools, signal, onText, effort) {
        const reply = await behind.reply(turns, tools, signal, onText, effort);
        const scripts = reply.toolCalls.filter((call) => call.function.name === 'run_script').map((call) => call.function.arguments);
        asked.push({ in: reply.tokensIn, out: reply.tokensOut, script: scripts.join('\n') || null, tools: reply.toolCalls.map((call) => call.function.name) });
        return reply;
      },
    };
  },
  connections: [{ id: 'day', name: 'Day', url, key: process.env['MODEL_KEY'] ?? null, models: [model], slots: 1 }],
});

const results: object[] = [];
try {
  await home.plugins.add({ name: 'Bank', about: 'what I paid', url: `http://127.0.0.1:${bank.port}/mcp`, key: null });
  for (let time = 1; time <= Number(times); time++) {
    for (const { ask, needs, right, answer } of SETS[which]!) {
      asked = [];
      calls = 0;
      const from = Date.now();
      const question = home.store.post({ place: 'main', author: 'chat', text: ask });
      const started = home.workers.start({ title: 'Look it up', task: `${ask}\n\nTheir own words:\n${ask}`, question, difficulty: 2, can: [needs], tz: 'America/New_York' });
      if (typeof started === 'string') throw new Error(started);
      while (['queued', 'working'].includes(home.workers.get(started.id)!.state) && Date.now() - from < Number(minutes) * 60_000) await Bun.sleep(200);
      const seconds = Math.round((Date.now() - from) / 1000);
      const { state, summary, error, asks } = home.workers.get(started.id)!;
      if (state !== 'done') home.workers.stop(started.id);
      const said = summary ?? error ?? asks ?? '';
      const result = { which, time, ask, right: state === 'done' && right(said), state, seconds, requests: asked.length, tokensIn: asked.reduce((sum, each) => sum + each.in, 0), longest: Math.max(0, ...asked.map((each) => each.in)), tokensOut: asked.reduce((sum, each) => sum + each.out, 0), calls, scripts: asked.flatMap(({ script }) => script ?? []), tools: asked.flatMap(({ tools }) => tools), said, answer };
      results.push(result);
      console.log(JSON.stringify(result));
      console.error(`${result.right ? '✓' : '✗'} ${seconds} s, ${asked.length} requests, ${result.tokensIn} in, ${result.scripts.length} scripts: ${ask}`);
    }
  }
} finally {
  home.close();
  bank.stop(true);
  rmSync(folder, { recursive: true, force: true });
}
process.exit(0);
