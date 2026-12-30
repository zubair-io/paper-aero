// Runs the built app against a real server and a scripted model provider, and saves pictures to shots/.
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');

const root = join(__dirname, '..');
const shots = join(root, 'shots');
const data = mkdtempSync(join(tmpdir(), 'paper-aero-e2e-'));
const origin = 'http://localhost:8790';
const phonesAt = 'https://my-mac.local:8791';
mkdirSync(shots, { recursive: true });

/** A small project with a mistake in it, for a worker to put right. */
const project = join(data, 'calculator');
const git = (...args) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
mkdirSync(join(project, 'src'), { recursive: true });
writeFileSync(join(project, 'src/add.sh'), 'echo $(($1 - $2))\n');
writeFileSync(join(project, 'check.sh'), 'test "$(sh src/add.sh 2 2)" = 4 && echo right\n');
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Ada');
git('config', 'user.email', 'ada@example.com');
git('add', '-A');
git('commit', '-qm', 'Start');

const programs = join(project, '..', 'programs.json');
writeFileSync(programs, JSON.stringify({ mcpServers: { 'My notes': { command: 'bun', args: [join(root, 'core/test/programs.ts'), 'before'], about: 'what I wrote down' } } }));

const children = [];
const pages = [];
function run(cwd, args, env) {
  const child = spawn('bun', args, { cwd, env: { ...process.env, ...env } });
  child.log = '';
  child.stdout.on('data', (d) => (child.log += d));
  child.stderr.on('data', (d) => (child.log += d));
  children.push(child);
  return child;
}
async function until(what, act, ms = 10000) {
  for (const end = Date.now() + ms; ; ) {
    const value = await act();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const startServer = async () => {
  const server = run(join(root, 'standalone'), ['src/main.ts'], {
    PORT: '8790',
    DATA: data,
    MODEL_URL: 'http://127.0.0.1:8799',
    MODEL_NAME: 'scripted',
    MODEL_FROM: 'At home',
    MODEL_SLOTS: '6',
    PROJECTS: project,
    PROJECTS_IN: join(data, 'more'),
    COMPUTER_NAME: 'Workshop',
    PROGRAMS: programs,
    PHONES_AT: phonesAt,
  });
  await until('server starts', () => server.log.includes('Paper Aero is at'));
  return server;
};
const stop = (child) => new Promise((r) => (child.once('exit', r), child.kill('SIGKILL')));

async function check(name, act) {
  await act();
  console.log(`✓ ${name}`);
}

(async () => {
  run(__dirname, ['provider.ts'], { PORT: '8799' });
  run(__dirname, ['calendar.ts'], { PORT: '8798' });
  let server = await startServer();
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP my-mac.local 127.0.0.1'] });
  const phoneContext = await browser.newContext({ ...devices['iPhone 15 Pro'], colorScheme: 'dark' });
  phoneContext.setDefaultTimeout(8000);
  const phone = await phoneContext.newPage();
  pages.push(phone);
  const problems = [];
  const looked = new Set();
  const watch = (page, name) => {
    page.on('request', (r) => r.url().endsWith('/api/looking') && r.postDataJSON().yes && looked.add(r.postDataJSON().places.map((place) => (place === 'main' ? place : 'worker')).join()));
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text()) && problems.push(`${name}: ${m.text()}`));
  };
  watch(phone, 'phone');
  const cdp = await phoneContext.newCDPSession(phone);
  await cdp.send('WebAuthn.enable');
  const options = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true };
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options });

  /** The same passkey on another page. It has to have been used more often there than the server last saw. */
  const givePasskey = async (page, ahead) => {
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const there = await page.context().newCDPSession(page);
    await there.send('WebAuthn.enable');
    const added = await there.send('WebAuthn.addVirtualAuthenticator', { options });
    await there.send('WebAuthn.addCredential', { authenticatorId: added.authenticatorId, credential: { ...credentials[0], signCount: credentials[0].signCount + ahead } });
    return (isUserVerified) => there.send('WebAuthn.setUserVerified', { authenticatorId: added.authenticatorId, isUserVerified });
  };

  const box = (page) => page.getByRole('textbox', { name: 'Message', exact: true });
  const say = async (page, text) => {
    await box(page).fill(text);
    await page.getByRole('button', { name: 'Send' }).click();
  };
  const quiet = (page) => until('all answered', async () => (await page.getByLabel('Answering').count()) === 0, 15000);

  await check('a wrong setup code is refused, the right one makes a passkey', async () => {
    await phone.goto(origin);
    await phone.getByLabel('Setup code').fill('WRONG');
    await phone.getByRole('button', { name: 'Make my passkey' }).click();
    await phone.getByRole('alert').waitFor();
    await phone.getByLabel('Setup code').fill(/Setup code: (\S+)/.exec(server.log)[1]);
    await phone.getByRole('button', { name: 'Make my passkey' }).click();
    await phone.getByText('What’s on your mind?').waitFor();
    await phone.screenshot({ path: join(shots, 'phone-1-empty.png') });
  });

  await check('without signing in, nothing can be read', async () => {
    const stranger = await browser.newContext();
    for (const path of ['/api/open', '/api/updates?after=0', '/api/search?words=a', '/api/voice/models/onnx-community/silero-vad/onnx/model.onnx']) {
      assert.equal((await stranger.request.get(origin + path)).status(), 401, path);
    }
    const forged = await phoneContext.request.post(`${origin}/api/messages`, { headers: { origin: 'https://evil.example' }, data: {} });
    assert.equal(forged.status(), 403);
    await stranger.close();
  });

  await check('the speech programs are sent again only when they changed', async () => {
    const url = `${origin}/voice/phonon_tts_simd_bg.wasm`;
    const etag = (await phoneContext.request.get(url)).headers()['etag'];
    const again = (known) => phoneContext.request.get(url, { headers: { 'if-none-match': known } });
    assert.equal((await again(etag)).status(), 304);
    assert.equal((await again(`W/${etag}`)).status(), 304, 'also after a proxy compressed it');
    assert.equal((await again('"older"')).status(), 200);
  });

  await check('a pasted document folds to a page and keeps its headings and lists', async () => {
    const html = `<h1>Native RAW viewer</h1><p>${'A fast viewer for a photographer. '.repeat(80)}</p><h2>Must</h2><ul><li>Open a RAW in one frame</li><li>Never change the original</li></ul><table><tr><th>Camera</th><th>Size</th></tr><tr><td>L3D</td><td>100 MP</td></tr></table>`;
    await box(phone).focus();
    await phone.evaluate((html) => {
      const clipboard = new DataTransfer();
      clipboard.setData('text/html', html);
      clipboard.setData('text/plain', new DOMParser().parseFromString(html, 'text/html').body.textContent);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, html);
    await phone.getByText('Native RAW viewer').waitFor();
    await say(phone, 'Read this RAW viewer plan. What worries you?');
    await phone.getByText('The plan doesn’t say').waitFor();
    await quiet(phone);
    await phone.screenshot({ path: join(shots, 'phone-2-document.png') });
    await phone.getByRole('link', { name: /Native RAW viewer/ }).click();
    await phone.getByRole('heading', { name: 'Must' }).waitFor();
    assert.equal(await phone.locator('aero-document li').count(), 2);
    assert.equal(await phone.locator('aero-document td').count(), 2);
    await phone.reload();
    await phone.getByRole('heading', { name: 'Must' }).waitFor();
    await phone.getByRole('link', { name: 'Close' }).click();
  });

  await check('a photo goes with a message, and a file it cannot read says so', async () => {
    const picture = await phone.screenshot({ clip: { x: 0, y: 300, width: 300, height: 200 } });
    const picker = phone.getByLabel('Add a file or photo');
    await picker.setInputFiles({ name: 'song.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from([1, 0, 2]) });
    await phone.getByText("I can't read song.mp3 yet").waitFor();
    await picker.setInputFiles({ name: 'desk.png', mimeType: 'image/png', buffer: picture });
    await say(phone, 'What is this?');
    await phone.getByText('I’m here.').waitFor();
    const width = await phone.locator('aero-said img').last().evaluate((img) => img.decode().then(() => img.naturalWidth));
    assert.ok(width > 0);
  });

  await check('an empty box offers talking, and send takes its place when you type', async () => {
    const talk = phone.getByRole('button', { name: 'Talk' });
    await talk.waitFor();
    await box(phone).fill('typing');
    await until('send takes the place of talk', async () => (await talk.count()) === 0);
    await box(phone).fill('');
    await talk.waitFor();
  });

  await check('a talk happens in the conversation: your words as you say them, and the answer as it is read out', async () => {
    await phone.evaluate(() => {
      window.Worker = class {
        send(data) {
          setTimeout(() => this.onmessage({ data }));
        }
        postMessage({ type, id }) {
          if (type === 'start') window.ear = this;
          if (type === 'start' || type === 'load') this.send({ type: 'ready' });
          if (type === 'say') {
            this.send({ type: 'sound', id, samples: new Float32Array(24_000 * 3) });
            this.send({ type: 'said', id, ms: 100 });
          }
        }
        terminate() {}
      };
      navigator.mediaDevices.getUserMedia = async () =>
        (window.microphone = new AudioContext().createMediaStreamDestination().stream);
    });
    await phone.route('**/voice/models/**', (route) => route.fulfill({ body: 'x' }));
    await phone.getByRole('button', { name: 'Talk' }).click();
    const talk = phone.locator('aero-talk-line');
    await talk.getByText('Listening', { exact: true }).waitFor();
    assert.equal(new URL(phone.url()).pathname, '/', 'it is no page of its own');
    const hear = (type, text) => phone.evaluate((data) => window.ear.send(data), { type, text });
    await hear('started');
    await hear('held');
    await hear('hearing', 'Where should the');
    const live = phone.locator('aero-spoken');
    await live.getByText('Where should the').waitFor();
    await talk.getByText('Hearing you', { exact: true }).waitFor();
    await hear('heard', 'Where should the lemon tree stand?');
    await live.waitFor({ state: 'detached' });
    await phone.locator('aero-said').last().getByText('Where should the lemon tree stand?').waitFor();
    await talk.getByText('Speaking', { exact: true }).waitFor();
    const unsaid = () =>
      phone.evaluate(() =>
        [...(CSS.highlights.get('aero-unsaid') ?? [])].join(' '),
      );
    await until('the sentence being read is bright, and what comes later is dim', async () => {
      const dim = await unsaid();
      return dim.includes('first frost') && !dim.includes('warm spot');
    });
    await phone.screenshot({ path: join(shots, 'phone-9-talk.png') });
  });

  await check('a talk can be muted and paused, and goes on under a page opened from it', async () => {
    const size = phone.viewportSize();
    const talk = phone.locator('aero-talk-line');
    const hears = () => phone.evaluate(() => window.microphone.getAudioTracks()[0].enabled);
    await talk.getByRole('button', { name: 'Pause speaking' }).click();
    await talk.getByText('Paused', { exact: true }).waitFor();
    await talk.getByRole('button', { name: 'Mute the microphone' }).click();
    assert.equal(await hears(), false);
    await talk.getByRole('button', { name: 'Unmute the microphone' }).click();
    assert.equal(await hears(), true);
    await talk.getByRole('button', { name: 'Resume speaking' }).click();
    await talk.getByText('Speaking', { exact: true }).waitFor();
    await phone.setViewportSize({ width: 890, height: 626 });
    await phone.getByRole('link', { name: 'Notes' }).click();
    const notes = phone.locator('aero-notes');
    await notes.waitFor();
    const under = phone.locator('aero-talk-line.under');
    assert.ok(await under.getByText('Speaking', { exact: true }).isVisible());
    const [line, page] = await Promise.all([under.boundingBox(), notes.boundingBox()]);
    assert.ok(line.height < 80 && page.y + page.height <= line.y + 1, 'it is one line below the page');
    await notes.getByRole('link', { name: 'Close' }).click();
    await under.waitFor({ state: 'detached' });
    await talk.getByRole('button', { name: 'End' }).click();
    await talk.waitFor({ state: 'detached' });
    assert.equal(await phone.evaluate(() => CSS.highlights.get('aero-unsaid').size), 0, 'all of the answer reads the same again');
    await phone.setViewportSize(size);
    await phone.unroute('**/voice/models/**');
  });

  let mac;
  await check('a second device signs in with the same passkey and sees the same conversation', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'dark' });
    context.setDefaultTimeout(8000);
    mac = await context.newPage();
    pages.push(mac);
    watch(mac, 'mac');
    await givePasskey(mac, 10);
    await mac.goto(origin);
    await mac.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await mac.getByText('The plan doesn’t say').waitFor();
  });

  await check('a draft started on the phone is on the Mac', async () => {
    await box(phone).fill('White tiles or');
    await until('draft arrives', async () => (await box(mac).inputValue()) === 'White tiles or');
    await mac.waitForTimeout(100);
  });

  await check('three messages in a row are each answered, and each answer says what it is about', async () => {
    await say(mac, 'White tiles or the grey ones, for the kitchen?');
    await say(mac, 'What can I cook in twenty minutes?');
    await mac.getByText('Make the lemon pasta').waitFor();
    await say(mac, 'Back to the viewer. Which of the first two worries do I fix first?');
    await mac.getByText('Portraits opening on their side').waitFor();
    await mac.screenshot({ path: join(shots, 'mac-1-overlapping.png') });
    await phone.waitForTimeout(100);
    await phone.screenshot({ path: join(shots, 'phone-3-overlapping.png') });
    await quiet(mac);
    assert.equal(await mac.getByRole('button', { name: /White tiles/ }).count(), 1);
    assert.equal(await box(phone).inputValue(), '', 'a sent draft clears everywhere');
    await mac.waitForTimeout(150);
    await mac.screenshot({ path: join(shots, 'mac-2-subjects.png') });
    await phone.screenshot({ path: join(shots, 'phone-4-subjects.png') });
  });

  await check('a correction takes over the answer in progress', async () => {
    await say(phone, 'Book dinner for Thursday?');
    await phone.getByLabel('Answering').waitFor();
    await say(phone, 'Sorry, Friday');
    await phone.getByText('Friday works.').waitFor();
    await quiet(phone);
    assert.equal(await phone.getByText('Thursday it is').count(), 0);
  });

  await check('a server killed halfway through an answer finishes it after a restart, once', async () => {
    await say(mac, 'Please count slowly');
    await mac.getByText('line5').first().waitFor();
    await stop(server);
    await box(mac).fill('Said while the server was down');
    await mac.getByRole('button', { name: 'Send' }).click();
    await mac.getByText("Sends when you're back online").waitFor();
    await mac.reload().catch(() => {});
    server = await startServer();
    await mac.goto(origin);
    await until('count finishes', async () => /line60/.test(await mac.locator('paper-aero section').first().innerText()), 20000);
    await quiet(mac);
    const text = await mac.locator('paper-aero section').first().innerText();
    assert.equal(text.match(/line60/g).length, 1);
    assert.equal(text.match(/Said while the server was down/g).length, 1);
    assert.equal(await box(mac).inputValue(), '', 'a sent message is not also left in the box');
    await phone.getByText('Said while the server was down').waitFor({ timeout: 25000 });
  });

  await check('words to send to somebody have a button that copies exactly those', async () => {
    await phoneContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await say(phone, 'Draft a reply to Ann that I’m late');
    const answer = phone.locator('aero-answer').last();
    await answer.getByText('Order without me!').waitFor();
    await answer.getByRole('button', { name: 'Copy', exact: true }).click();
    await answer.getByRole('button', { name: 'Copied' }).waitFor();
    assert.match(await phone.evaluate(() => navigator.clipboard.readText()), /^Running late, there at 7:20\.\s+Order without me!$/);
    await phone.screenshot({ path: join(shots, 'phone-copy.png') });
  });

  await check('search finds an old message and goes to it', async () => {
    await mac.getByRole('link', { name: 'Search' }).click();
    await mac.getByRole('searchbox').fill('sideways');
    await mac.getByRole('link', { name: /sideways/ }).first().waitFor();
    await mac.screenshot({ path: join(shots, 'mac-3-search.png') });
    await mac.getByRole('link', { name: /sideways/ }).first().click();
    await mac.locator('article.marked').waitFor();
  });

  const TEST = `Remember that Airport has been renamed to Transit.
All my applications should use the Transit design system.

I'm building a new application called Maple Preview.
Its primary goal is to open a 100-megapixel RAW photograph in under 250 milliseconds.

Investigate how we could achieve this. While you're working, I want to continue chatting.`;
  /** Everything that needs you: beside the conversation on the Mac, above the box on the phone. */
  const beside = (page) => page.getByRole('complementary', { name: 'What needs you' });

  await check('long work goes to a worker, and the conversation stays free', async () => {
    await say(mac, TEST);
    await mac.getByText('A worker is on it.').waitFor();
    await mac.getByText('Noted').first().waitFor();
    await mac.getByText(/Part \d of 4: /).first().waitFor();
    await say(mac, 'What can I cook in twenty minutes?');
    await mac.getByText('Make the lemon pasta').last().waitFor();
    await say(mac, 'What did we rename the design system to?');
    await mac.getByText('Transit.', { exact: true }).waitFor();
    await mac.getByText('Investigate how we could achieve this.', { exact: true }).first().waitFor();
    await until('work shows once', async () => (await mac.locator('aero-fork').count()) === 1);
    await beside(mac).getByRole('link', { name: /Fast RAW opening/ }).waitFor();
    await mac.screenshot({ path: join(shots, 'mac-5-working.png') });
    await phone.goto(origin);
    await phone.locator('aero-fork').or(phone.getByRole('link', { name: /^Working on/ })).first().waitFor();
    await phone.screenshot({ path: join(shots, 'phone-5-working.png') });
  });

  await check('a worker can be opened while it writes, and shows its words as they come', async () => {
    await mac.locator('aero-fork a').click();
    await mac.getByRole('heading', { name: 'Fast RAW opening' }).waitFor();
    await mac.getByText('The budget is 250 ms.').first().waitFor();
    await mac.screenshot({ path: join(shots, 'mac-6-worker.png') });
    await phone.goto(mac.url());
    await phone.getByText('The budget is 250 ms.').first().waitFor();
    await phone.screenshot({ path: join(shots, 'phone-6-worker.png') });
    await mac.getByRole('link', { name: 'Close' }).click();
    await until('the box is ready to type in', () => box(mac).evaluate((el) => el === document.activeElement));
  });

  await check('every task is on one page, which has its own address', async () => {
    await mac.getByRole('link', { name: 'Tasks' }).click();
    const panel = mac.locator('aero-mind-panel');
    await panel.getByRole('heading', { name: 'One task' }).waitFor();
    await mac.reload();
    const note = 'All their applications use the Transit design system.';
    await panel.getByRole('button', { name: `Let go: ${note}` }).click();
    await panel.getByRole('button', { name: `Bring back: ${note}` }).waitFor();
    await mac.screenshot({ path: join(shots, 'mac-6-mind.png') });
    await phone.goto(mac.url());
    await phone.locator('aero-mind-panel').getByRole('button', { name: `Bring back: ${note}` }).click();
    await panel.getByRole('button', { name: `Bring back: ${note}` }).waitFor({ state: 'detached' });
    await phone.screenshot({ path: join(shots, 'phone-6-mind.png') });
    await panel.getByRole('link', { name: 'See all tasks' }).click();
    await mac.locator('aero-tasks').getByRole('heading', { name: 'One task going' }).waitFor();
    await mac.reload();
    await mac.locator('aero-tasks').getByRole('link', { name: /Fast RAW opening/ }).waitFor();
    await mac.screenshot({ path: join(shots, 'mac-6-tasks.png') });
    await phone.goto(mac.url());
    await phone.locator('aero-tasks').getByRole('link', { name: /Fast RAW opening/ }).waitFor();
    await phone.screenshot({ path: join(shots, 'phone-6-tasks.png') });
    await mac.getByRole('link', { name: 'Close' }).click();
    await mac.locator('aero-tasks').waitFor({ state: 'detached' });
  });

  await check('a changed target reaches the worker, and the old one is still known', async () => {
    await say(mac, 'Actually, change the performance target to 200 ms.');
    await mac.getByText('the worker knows').waitFor();
    await say(mac, 'What was our original performance target?');
    await mac.getByText('It was 250 ms.').waitFor();
    await mac.getByText('Yes, if you show the preview').waitFor({ timeout: 60000 });
    await mac.waitForTimeout(200);
    await mac.screenshot({ path: join(shots, 'mac-7-result.png') });
    await mac.locator('aero-fork a').last().click();
    await mac.getByText('The budget is 200 ms.').first().waitFor();
    await mac.screenshot({ path: join(shots, 'mac-8-finished.png') });
  });

  await check('talking to the worker changes its work', async () => {
    await mac.getByRole('textbox', { name: 'Message Fast RAW opening' }).fill('Cover the iPad too');
    await mac.keyboard.press('Enter');
    await mac.getByText('I’ll work the iPad in.').waitFor();
    await mac.locator('aero-work').getByText(/^Done/).waitFor({ timeout: 60000 });
    await mac.screenshot({ path: join(shots, 'mac-9-talking.png') });
  });

  await check('a worker’s question shows in the conversation, and a press answers it', async () => {
    await mac.goto(origin);
    await say(mac, 'Time how fast 20 photos open.');
    await beside(mac).getByRole('group', { name: 'Answer Speed test' }).waitFor();
    await mac.getByRole('button', { name: 'Speed test has a question for you' }).waitFor();
    await mac.screenshot({ path: join(shots, 'mac-12-asked.png') });
    const dinners = mac.getByText('Make the lemon pasta');
    const before = await dinners.count();
    await say(mac, 'What can I cook in twenty minutes?');
    await until('dinner is answered', async () => (await dinners.count()) > before);
    await quiet(mac);
    await say(mac, 'Where are we?');
    await quiet(mac);
    // It waits in its own place, and only there.
    assert.equal(await beside(mac).getByRole('group', { name: 'Answer Speed test' }).count(), 1);
    assert.equal(await mac.locator('aero-fork').filter({ hasText: 'Speed test' }).count(), 0);
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-13-where-are-we.png') });
    await phone.goto(origin);
    await phone.locator('aero-dock').getByRole('group', { name: 'Answer Speed test' }).waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-13-where-are-we.png') });
    await beside(mac).getByRole('link', { name: 'See the work' }).click();
    await mac.getByRole('textbox', { name: 'Message Speed test' }).waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-14-asking-worker.png') });
    await phone.goto(mac.url());
    await phone.getByRole('link', { name: 'Back to Chat' }).waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-14-asking-worker.png') });
    // What it may do can be held to less while it's going, and every device sees that.
    await mac.getByText('What it was asked').click();
    await mac.getByLabel('This work may').selectOption('look');
    await phone.getByText('It may only look.').waitFor();
    await phone.getByText('What it was asked').click();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-14-held.png') });
    await phone.screenshot({ path: join(shots, 'phone-14-held.png') });
    await mac.getByLabel('This work may').selectOption('set');
    await until('it is let go again', async () => (await phone.getByText('It may only look.').count()) === 0);
    await phone.getByRole('link', { name: 'Back to Chat' }).click();
    await phone.locator('aero-dock').getByRole('button', { name: 'Tonight' }).click();
    await phone.getByText('Speed test, you said “Tonight”').waitFor();
    await until('the question is gone everywhere', async () => (await mac.getByRole('button', { name: 'Tonight' }).count()) === 0);
    await until('the worker carries on', () => mac.locator('aero-work').getByText('The budget is').first().isVisible());
    await mac.goto(origin);
    await mac.locator('aero-fork').filter({ hasText: 'Done' }).last().waitFor({ timeout: 60000 });
  });

  await check('a question that was passed over stays with the tasks, and can be answered there', async () => {
    await say(mac, 'Compare bike racks');
    await mac.getByText('Is it for the car or the wall?').first().waitFor();
    await say(mac, 'What can I cook in twenty minutes?');
    const card = beside(mac).getByRole('region', { name: 'Bike racks needs you' });
    await card.getByRole('button', { name: 'Answer' }).click();
    await mac.getByText('Your answer to Bike racks').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-8-answering.png') });
    await mac.getByRole('button', { name: 'Write to Paper Aero instead' }).click();
    await mac.getByText('Your answer to Bike racks').waitFor({ state: 'detached' });
    await mac.goto(`${origin}/tasks`);
    await mac.screenshot({ path: join(shots, 'mac-8-asked.png') });
    await mac.getByRole('textbox', { name: 'Is it for the car or the wall?' }).fill('The wall');
    await mac.getByRole('button', { name: 'Send' }).last().click();
    await mac.getByRole('textbox', { name: 'Is it for the car or the wall?' }).waitFor({ state: 'detached' });
    await mac.locator('aero-tasks').getByRole('link', { name: /Bike racks/ }).waitFor();
    await mac.getByRole('link', { name: 'Close' }).click();
  });

  await check('a worker changes a project in a copy, and only a yes with a passkey puts those changes in', async () => {
    const before = git('rev-parse', 'HEAD');
    await mac.goto(origin);
    await say(mac, 'Fix adding in my calculator.');
    const asked = mac.getByRole('group', { name: 'Asked by Fix adding' });
    await asked.waitFor({ timeout: 20000 });
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-15-may-it-go-in.png') });
    assert.equal(git('rev-parse', 'HEAD'), before);
    await asked.getByRole('button', { name: 'Details' }).click();
    await asked.getByText('+echo $(($1 + $2))').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-16-the-changes.png') });
    await phone.goto(origin);
    const onPhone = phone.getByRole('group', { name: 'Asked by Fix adding' });
    await onPhone.getByRole('button', { name: 'Details' }).click();
    await onPhone.getByText('+echo $(($1 + $2))').waitFor();
    await phone.waitForTimeout(800);
    await phone.screenshot({ path: join(shots, 'phone-16-the-changes.png') });
    // Being signed in isn't enough for a yes.
    const { workers } = await (await mac.context().request.get(`${origin}/api/open`)).json();
    const waiting = workers.find(({ approval }) => approval);
    const yes = await mac.context().request.post(`${origin}/api/workers/${waiting.id}/approvals/${waiting.approval.id}`, { headers: { origin }, data: { yes: true } });
    assert.equal(yes.status(), 403);
    assert.equal(git('rev-parse', 'HEAD'), before);
    // The Mac used the passkey last, and the server takes no older copy of one.
    await asked.getByRole('button', { name: 'Save changes' }).click();
    await mac.getByText(/Saved in calculator, on main/).waitFor();
    assert.equal(await asked.count(), 0);
    assert.match(readFileSync(join(project, 'src/add.sh'), 'utf8'), /\+/);
    assert.equal(git('log', '-1', '--format=%an %s'), 'Ada Fix adding');
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-17-in.png') });
  });

  await check('a project on a host with pull requests gets one, without a question', async () => {
    const git = (...args) => execFileSync('git', ['-C', project, ...args]).toString().trim();
    const bare = join(data, 'host.git');
    const address = 'git@gitlab.example.com:ada/calculator.git';
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['-C', bare, 'config', 'receive.advertisePushOptions', 'true']);
    // The host has the project from before it was put right, so there is something to do again.
    git('push', '-q', bare, 'HEAD~1:refs/heads/main');
    writeFileSync(join(bare, 'hooks/post-receive'), "#!/bin/sh\necho 'https://gitlab.example.com/ada/calculator/-/merge_requests/3'\n", { mode: 0o755 });
    git('config', 'remote.origin.url', address);
    git('config', `url.${bare}.insteadOf`, address);
    const before = git('rev-parse', 'HEAD');
    await say(mac, 'Fix adding in my calculator, once more.');
    const link = beside(mac).getByRole('link', { name: 'Open merge request 3' });
    await link.waitFor({ timeout: 20000 });
    assert.equal(await link.getAttribute('href'), 'https://gitlab.example.com/ada/calculator/-/merge_requests/3');
    assert.equal(await mac.getByRole('group', { name: 'Asked by Fix adding' }).count(), 0);
    assert.equal(git('rev-parse', 'HEAD'), before);
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-17-pull-request.png') });
    await phone.goto(origin);
    await phone.getByRole('link', { name: 'Open merge request 3' }).waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-17-pull-request.png') });
    // It stays with what needs you, on every device, until you say you looked at it.
    await beside(mac).getByRole('button', { name: 'I’ve reviewed it' }).click();
    await until('it is gone everywhere', async () => (await phone.getByRole('link', { name: 'Open merge request 3' }).count()) === 0);
    assert.equal(await beside(mac).getByRole('link', { name: 'Open merge request 3' }).count(), 0);
    for (const name of [`url.${bare}.insteadOf`, 'remote.origin.url']) git('config', '--unset', name);
  });

  await check('one page shows computers, projects and data, and a project can be added and removed there', async () => {
    const at = join(data, 'more/work/garden');
    execFileSync('git', ['clone', '-q', project, at]);
    execFileSync('git', ['-C', at, 'remote', 'set-url', 'origin', 'https://ada:fake-token@github.com/ada/garden.git']);
    await mac.goto(origin);
    await mac.getByRole('link', { name: 'Connections' }).click();
    const page = mac.locator('aero-connections');
    const [computers, projects, sources] = ['Computers', 'Projects', 'Data'].map((name) => page.getByRole('region', { name }));
    await computers.getByText('Workshop').waitFor();
    await projects.getByText(project).waitFor();
    assert.equal(await projects.getByRole('button', { name: /Remove/ }).count(), 0);
    await sources.getByText('Web', { exact: true }).waitFor();
    await phone.goto(`${origin}/connections`);
    await projects.getByRole('button', { name: 'Add a project' }).click();
    await projects.getByRole('button', { name: `Add ${at}` }).click();
    await projects.getByText('github.com/ada/garden').waitFor();
    assert.doesNotMatch(await page.innerText(), /fake-token/);
    // The other device hears of it by itself.
    await phone.getByText('github.com/ada/garden').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-17-connections.png') });
    await phone.screenshot({ path: join(shots, 'phone-17-connections.png') });
    const every = projects.getByRole('group', { name: 'In every project' });
    await every.getByLabel('A command may run for').selectOption('30');
    const garden = projects.getByRole('listitem').filter({ hasText: 'github.com/ada/garden' });
    const picked = (select) => select.evaluate((el) => el.selectedOptions[0].text.trim());
    const may = garden.getByLabel('Workers may');
    await page.getByRole('region', { name: 'Workers' }).getByLabel('Workers may').selectOption('ask');
    await until('it follows', async () => (await picked(may)) === 'As everywhere: act with your yes each time');
    await may.selectOption('look');
    await until('it has its own', async () => (await picked(may)) === 'only look');
    await page.getByRole('region', { name: 'Workers' }).getByLabel('Workers may').selectOption('set');
    await until('its own stays', async () => (await picked(may)) === 'only look');
    await may.selectOption('everywhere');
    const command = garden.getByLabel('After each step, check it with');
    await command.fill('make all');
    await command.press('Enter');
    await garden.getByText('You picked this.').waitFor();
    await command.fill('');
    await command.press('Enter');
    await garden.getByText('Its files don’t say how it’s checked.').waitFor();
    const minutes = garden.getByLabel('A command may run for');
    await until('it follows', async () => (await picked(minutes)) === 'As everywhere: 30 minutes');
    await minutes.selectOption('60');
    await every.getByLabel('A command may run for').selectOption('2');
    await until('it keeps its own', async () => (await picked(minutes)) === '60 minutes' && (await picked(every.getByLabel('A command may run for'))) === '2 minutes');
    await projects.screenshot({ path: join(shots, 'mac-17-in-every-project.png') });
    await phone.goto(origin);
    await box(phone).waitFor();
    await phone.screenshot({ path: join(shots, 'phone-17-bar.png') });
    await projects.getByRole('button', { name: 'Remove garden from Workshop' }).click();
    await projects.getByRole('button', { name: `Add ${at}` }).waitFor();
  });

  await check('a reminder comes by itself on every device, and what is set can be seen and cancelled', async () => {
    const say = async (page, words) => {
      await box(page).fill(words);
      await box(page).press('Enter');
    };
    const [onMac, onPhone] = [mac, phone].map((page) => page.locator('aero-later'));
    await mac.goto(origin);
    await phone.goto(`${origin}/later`);
    await onPhone.getByText('Nothing is set.').waitFor();
    await say(mac, 'Remind me to call the dentist');
    await onPhone.getByText('Call the dentist').waitFor();
    await mac.getByText('Reminder: Call the dentist.').waitFor();
    await onPhone.getByText('Nothing is set.').waitFor();
    await say(mac, 'Remind me every day to water the tomatoes');
    await onPhone.getByText('Reminder, every day').waitFor();
    await mac.getByRole('link', { name: 'Tasks' }).click();
    await mac.getByRole('link', { name: '1 set for later' }).waitFor();
    await mac.getByRole('link', { name: 'See all' }).click();
    await mac.locator('aero-tasks').getByRole('link', { name: /Water the tomatoes.*every day/ }).click();
    assert.equal(new URL(mac.url()).pathname, '/later');
    await mac.reload();
    await onMac.getByText('Water the tomatoes').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-18-later.png') });
    await phone.screenshot({ path: join(shots, 'phone-18-later.png') });
    // An update isn't sent again to a device that was away, so it has to look once it's back.
    await phone.route('**/api/updates*', (route) => route.abort());
    await phone.reload();
    await onPhone.getByText('Water the tomatoes').waitFor();
    await onMac.getByRole('button', { name: 'Cancel Water the tomatoes' }).click();
    await onMac.getByText('Nothing is set.').waitFor();
    assert.equal(await onPhone.getByText('Water the tomatoes').count(), 1);
    await phone.unroute('**/api/updates*');
    await onPhone.getByText('Nothing is set.').waitFor();
    await mac.goBack();
    await box(mac).waitFor();
  });

  await check('what it may bring up and send, and the quiet hours, can be set where the app around it can notify', async () => {
    // This server sends no notifications, so the page is told that it does. What is set goes to the real server.
    const canNotify = async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), canNotify: true, hasNews: true } });
    };
    await mac.route('**/api/notices', canNotify);
    await phone.route('**/api/notices', canNotify);
    await mac.goto(`${origin}/later`);
    await mac.getByRole('link', { name: 'Notifications, and speaking up by itself' }).click();
    const page = mac.locator('aero-notifications');
    await page.getByLabel('Send to your devices').selectOption('Only questions, timers and reminders');
    await page.getByLabel('From').fill('23:30');
    assert.equal(await page.getByLabel('Show what it’s about').isChecked(), false);
    await page.getByLabel('Show what it’s about').check();
    await until('it is kept', async () => {
      const kept = await (await phoneContext.request.get(`${origin}/api/notices`)).json();
      return kept.notify === 'needed' && kept.details && kept.quiet.from === '23:30' && kept.quiet.to === '07:00';
    });
    await phone.goto(`${origin}/notifications`);
    await phone.getByLabel('Quiet hours').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-19-notifications.png') });
    await phone.screenshot({ path: join(shots, 'phone-19-notifications.png') });
    await page.getByLabel('Quiet hours').uncheck();
    await page.getByLabel('From').waitFor({ state: 'detached' });
    // The conversation, a worker over it or beside it, and pages that are neither.
    assert.deepEqual([...looked].sort(), ['', 'main', 'main,worker', 'worker']);
    await mac.unroute('**/api/notices');
    await phone.unroute('**/api/notices');
    await phone.goto(`${origin}/notifications`);
    await phone.getByText('doesn’t send notifications').waitFor();
    await mac.goto(origin);
    await phone.goto(origin);
  });

  await check('another computer asks to be used, and works on its own copy of the same project after a yes', async () => {
    const at = join(data, 'elsewhere/calculator');
    execFileSync('git', ['clone', '-q', project, at]);
    for (const folder of [project, at]) execFileSync('git', ['-C', folder, 'config', 'remote.origin.url', 'https://github.com/ada/calculator.git']);
    const cookie = (await phoneContext.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
    const other = run(__dirname, ['computer.ts'], { HOME_AT: origin, COOKIE: cookie, FOLDER: at, COPIES: join(data, 'elsewhere/copies') });
    await mac.goto(`${origin}/connections`);
    const page = mac.locator('aero-connections');
    const computers = page.getByRole('region', { name: 'Computers' });
    await computers.getByText('It wants to be used for your projects.').waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-17-computer-asks.png') });
    await phone.goto(`${origin}/connections`);
    await phone.getByRole('button', { name: 'Use Study' }).waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-17-computer-asks.png') });
    await computers.getByRole('button', { name: 'Use Study' }).click();
    const projects = page.getByRole('region', { name: 'Projects' });
    await projects.getByText(`Study: ${at}`).waitFor();
    assert.equal(await projects.getByText('calculator', { exact: true }).count(), 1);
    assert.equal(await projects.getByText(/elsewhere-calculator/).count(), 0);
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-17-two-computers.png') });
    await stop(other);
    await page.getByText('Study is off.').waitFor();
    await computers.getByRole('button', { name: 'Remove Study' }).click();
    await computers.getByText('Study').waitFor({ state: 'detached' });
    await phone.goto(origin);
  });

  await check('a plug-in can be connected, reads by itself, and asks before it changes anything', async () => {
    const events = () => fetch('http://127.0.0.1:8798').then((r) => r.json());
    await mac.goto(origin);
    await mac.getByRole('link', { name: 'Connections' }).click();
    await mac.getByRole('link', { name: 'Connect more with a plug-in' }).click();
    const page = mac.locator('aero-plugins');
    await page.getByLabel('What to call it').fill('Calendar');
    await page.getByLabel('What it’s for').fill('what I have planned');
    await page.getByLabel('Address').fill('http://127.0.0.1:8798/mcp');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByText('It needs a key').waitFor();
    await page.getByLabel('Key, if it needs one').fill('calendar-key');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByRole('heading', { name: 'Calendar' }).waitFor();
    const rule = (name) => page.getByLabel(name).evaluate((el) => el.selectedOptions[0].text);
    assert.deepEqual([await rule('List events'), await rule('Add event')], ['Goes ahead', 'Asks you']);
    await page.getByLabel('Clear day').selectOption('Off');
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-18-plug-ins.png') });
    await page.getByLabel('For work on').selectOption('calculator');
    await until('it shows the project', async () => (await rule('Clear day')) === 'Same: off');
    await page.getByLabel('List events').selectOption('Asks you');
    await until('it has its own', async () => (await rule('List events')) === 'Asks you');
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-18-plug-ins-for-one.png') });
    await phone.goto(mac.url());
    await phone.getByLabel('List events').waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-18-plug-ins-for-one.png') });
    await page.getByLabel('Workers can use Calendar').selectOption('No');
    await page.getByLabel('List events').waitFor({ state: 'detached' });
    await page.getByLabel('For work on').selectOption('Everything');
    await until('everything else stays', async () => (await rule('List events')) === 'Goes ahead');
    await page.getByLabel('What to call it').last().fill('Shared calendar');
    await page.getByLabel('Address').fill('http://127.0.0.1:8798/signed/mcp');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await mac.getByRole('heading', { name: 'Let Paper Aero use your calendar?' }).waitFor();
    await mac.getByRole('link', { name: 'Allow' }).click();
    const shared = page.getByRole('region', { name: 'Shared calendar' });
    await shared.waitFor();
    assert.equal(mac.url(), `${origin}/plugins`);
    await shared.getByText('Name and connection').click();
    await shared.getByRole('button', { name: 'Sign in again' }).waitFor();
    await mac.waitForTimeout(300);
    await shared.screenshot({ path: join(shots, 'mac-18-signed-in.png') });
    await shared.getByRole('button', { name: 'Disconnect' }).click();
    await shared.waitFor({ state: 'detached' });
    await page.getByRole('region', { name: 'On this computer' }).screenshot({ path: join(shots, 'mac-18-programs.png') });
    await page.getByRole('button', { name: 'Connect My notes' }).click();
    const notes = page.getByRole('region', { name: 'My notes' });
    await notes.getByText('Reads the notes.').waitFor();
    await page.getByRole('button', { name: 'Connect My notes' }).waitFor({ state: 'detached' });
    await notes.getByText('Name and connection').click();
    await notes.getByText('A program on the computer').waitFor();
    await notes.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect My notes' }).waitFor();
    await phone.goto(`${origin}/plugins`);
    await phone.getByRole('heading', { name: 'Calendar' }).waitFor();
    assert.equal(await phone.getByLabel('Clear day').evaluate((el) => el.value), 'off');
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-18-plug-ins.png') });
    await phone.goto(origin);
    await say(phone, 'Put tea with Ann in my calendar on Friday.');
    const asked = phone.getByRole('group', { name: 'Asked by Put tea with Ann in my calendar' });
    await phone.getByText(/May I use Calendar to do “add event”/).first().waitFor({ timeout: 20000 });
    assert.equal((await events()).length, 1);
    await asked.getByRole('button', { name: 'Details' }).click();
    await asked.getByText('"title": "Tea with Ann"').waitFor();
    await phone.waitForTimeout(800);
    await phone.screenshot({ path: join(shots, 'phone-19-may-it-add.png') });
    await asked.getByRole('button', { name: 'Yes, do it' }).click();
    await mac.goto(origin);
    await mac.getByText('Tea with Ann is in your calendar, Friday at 15:00.').waitFor();
    assert.deepEqual((await events()).slice(1), ['Tea with Ann, Friday 15:00']);
    await mac.locator('aero-fork').filter({ hasText: 'Put tea with Ann in my calendar' }).last().getByRole('link').first().click();
    await mac.locator('aero-work').getByText(/Made with Calendar \(list_events; add_event, with your yes\)/).waitFor();
    await mac.waitForTimeout(300);
    await mac.screenshot({ path: join(shots, 'mac-19-what-it-did.png') });
  });

  await check('apps on this Mac can be put on the list and taken off again', async () => {
    // Only a Mac has any, so what the server would say is put in here. The server's own side is in core/test/control.test.ts.
    const control = { why: null, picked: [], installed: ['Notes', 'TextEdit'] };
    await mac.route(/\/plugins(\/control)?$/, async (route) => {
      const request = route.request();
      if (request.resourceType() === 'document') return route.continue();
      if (request.method() === 'PUT') {
        const { app, on } = request.postDataJSON();
        control.picked = on ? [...control.picked, app] : control.picked.filter((name) => name !== app);
      }
      const response = await route.fetch({ url: request.url().replace(/\/control$/, ''), method: 'GET', postData: undefined });
      await route.fulfill({ response, json: { ...(await response.json()), control } });
    });
    await mac.goto(`${origin}/plugins`);
    const apps = mac.locator('aero-plugins').getByRole('region', { name: 'Apps on this Mac' });
    await apps.getByText('None yet.').waitFor();
    await apps.getByLabel('Let workers use').selectOption('TextEdit');
    await apps.getByRole('button', { name: 'Add' }).click();
    await apps.getByRole('button', { name: 'Stop using TextEdit' }).waitFor();
    await mac.waitForTimeout(300);
    await apps.screenshot({ path: join(shots, 'mac-18-apps.png') });
    await apps.getByRole('button', { name: 'Stop using TextEdit' }).click();
    await apps.getByText('None yet.').waitFor();
    await mac.unroute(/\/plugins(\/control)?$/);
  });

  await check('tasks are kept in GitLab or GitHub, and a project can have a place of its own', async () => {
    const issues = [];
    const site = http.createServer((request, response) => {
      const answers = request.headers.authorization === 'Bearer tasks-key' && /\/(projects\/ada%2F(all|boat)|repos\/ada\/car)\/issues/.test(request.url);
      response.writeHead(answers ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify(answers ? issues : { message: '401 Unauthorized' }));
    });
    await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
    const at = `http://127.0.0.1:${site.address().port}`;
    await mac.goto(`${origin}/plugins`);
    const tasks = mac.locator('aero-plugins').getByRole('region', { name: 'Your tasks' });
    await tasks.screenshot({ path: join(shots, 'mac-20-tasks-nowhere.png') });
    await tasks.getByLabel('Link to the project').fill(`${at}/ada/all`);
    await tasks.getByLabel('Access token').fill('wrong');
    await tasks.getByRole('button', { name: 'Connect GitLab' }).click();
    await tasks.getByRole('alert').getByText('It refused the key').waitFor();
    await tasks.getByLabel('Access token').fill('tasks-key');
    await tasks.getByRole('button', { name: 'Connect GitLab' }).click();
    const kept = tasks.getByLabel('Kept in');
    await kept.waitFor();
    const keptIn = () => kept.evaluate((el) => el.selectedOptions[0].text.trim());
    assert.equal(await keptIn(), 'GitLab');
    await tasks.getByText('Connect another place').click();
    await tasks.locator('select[name=tasks]').selectOption('GitHub');
    await tasks.getByText('fine-grained').waitFor();
    await tasks.getByLabel('Link to the project').last().fill(`${at}/ada/car`);
    await tasks.getByLabel('Access token').fill('tasks-key');
    await tasks.screenshot({ path: join(shots, 'mac-20-tasks-another.png') });
    await tasks.getByRole('button', { name: 'Connect GitHub' }).click();
    await mac.locator('aero-plugins').getByRole('region', { name: 'GitHub' }).waitFor();
    assert.equal(await keptIn(), 'GitLab');
    await mac.waitForTimeout(300);
    await mac.getByRole('heading', { name: 'Your tasks' }).scrollIntoViewIfNeeded();
    await mac.screenshot({ path: join(shots, 'mac-20-tasks.png') });
    await mac.locator('aero-plugins').getByLabel('For work on').selectOption('calculator');
    await until('it follows the rest', async () => (await keptIn()) === 'Same: GitLab, ada/all');
    await kept.selectOption('GitHub');
    await tasks.getByLabel('Link to the project').waitFor();
    assert.equal(await tasks.getByLabel('Link to the project').inputValue(), `${at}/ada/car`);
    await kept.selectOption('GitLab');
    await until('the link follows', async () => (await tasks.getByLabel('Link to the project').inputValue()) === `${at}/ada/all`);
    await tasks.getByLabel('Link to the project').fill(`${at}/ada/boat/-/issues`);
    await tasks.getByRole('button', { name: 'Save the link' }).click();
    await until('it has its own', async () => (await tasks.getByLabel('Link to the project').inputValue()) === `${at}/ada/boat`);
    await phone.goto(mac.url());
    await phone.getByLabel('Kept in').waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-20-tasks-for-one.png') });
    await mac.locator('aero-plugins').getByLabel('For work on').selectOption('Everything');
    await until('everything else stays', async () => (await keptIn()) === 'GitLab');
    for (const name of ['GitHub', 'GitLab']) {
      const one = mac.locator('aero-plugins').getByRole('region', { name });
      await one.getByText('Name and connection').click();
      await one.getByRole('button', { name: 'Disconnect' }).click();
      await one.waitFor({ state: 'detached' });
    }
    await phone.goto(origin);
    site.close();
  });

  await check('a worker makes a plug-in, and it’s there once you saw what it can reach and said yes', async () => {
    await phone.goto(origin);
    await say(phone, 'Make a plug-in for train times.');
    const asked = phone.getByRole('group', { name: 'Asked by Make a plug-in for train times' });
    await asked.getByText('It can reach api.trains.example, only to look things up. Nothing else.').waitFor({ timeout: 30000 });
    await phone.waitForTimeout(800);
    await phone.screenshot({ path: join(shots, 'phone-20-may-it-be-added.png') });
    await asked.getByRole('button', { name: 'Details' }).click();
    await asked.getByText("about: 'The next trains from a station, with time and platform.',").waitFor();
    await phone.waitForTimeout(800);
    await phone.screenshot({ path: join(shots, 'phone-20-all-of-it.png') });
    await asked.getByRole('button', { name: 'Add it' }).click();
    await mac.goto(`${origin}/plugins`);
    const made = mac.locator('aero-plugins').getByRole('region', { name: 'Train times' });
    await until('it is there', async () => (await made.count()) || (await mac.reload(), false));
    await made.getByText('It needs its key first.').waitFor();
    await mac.waitForTimeout(300);
    await made.scrollIntoViewIfNeeded();
    await mac.screenshot({ path: join(shots, 'mac-20-made-here.png') });
    await made.getByLabel('Key').fill('trains-key');
    await made.getByRole('button', { name: 'Save the key' }).click();
    await made.getByText('It needs its key first.').waitFor({ state: 'detached' });
    assert.doesNotMatch(await mac.content(), /trains-key/);
    await made.getByText('Name and connection').click();
    await made.getByRole('button', { name: 'Code of version 1' }).click();
    await made.getByLabel('tools.ts').getByText('next_train').waitFor();
    await mac.waitForTimeout(300);
    await made.screenshot({ path: join(shots, 'mac-20-its-code.png') });
    await phone.goto(`${origin}/plugins`);
    await phone.getByRole('region', { name: 'Train times' }).scrollIntoViewIfNeeded();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: join(shots, 'phone-20-made-here.png') });
    await made.getByRole('button', { name: 'Remove', exact: true }).click();
    await made.getByRole('button', { name: 'Remove it for good' }).click();
    await made.waitFor({ state: 'detached' });
    await phone.goto(origin);
  });

  await check('notes show what is true, what was true, and can be fixed and forgotten', async () => {
    await mac.goto(`${origin}/notes`);
    await mac.locator('aero-notes').getByText('Maple Preview opens a RAW in under 200 ms.').waitFor();
    await mac.locator('aero-notes').getByText(/Until .*under 250 milliseconds/).waitFor();
    await mac.locator('aero-notes').getByText('All their applications use the Transit design system.').waitFor();
    await mac.getByText('also airport').waitFor();
    await mac.screenshot({ path: join(shots, 'mac-10-notes.png') });
    await phone.goto(`${origin}/notes`);
    await phone.getByText('also airport').waitFor();
    await phone.screenshot({ path: join(shots, 'phone-7-notes.png') });
    const transit = mac.getByRole('listitem').filter({ hasText: 'Airport has been renamed' });
    await transit.getByRole('button', { name: 'Edit' }).click();
    await mac.getByRole('textbox', { name: 'Note' }).fill('The design system is called Transit.');
    await mac.getByRole('button', { name: 'Save' }).click();
    await mac.getByText('The design system is called Transit.', { exact: true }).waitFor();
    await mac.getByRole('listitem').filter({ hasText: 'The design system is called Transit.' }).getByRole('button', { name: 'Forget' }).click();
    await until('forgotten', async () => (await mac.getByText('design system is called').count()) === 0);
  });

  await check('another provider can be connected, rated and limited', async () => {
    await mac.goto(`${origin}/models`);
    await mac.getByRole('button', { name: 'Something else' }).click();
    await mac.getByLabel('What to call it').last().fill('The clever plan');
    await mac.getByLabel('Address').fill('http://127.0.0.1:8799/v1');
    await mac.getByRole('button', { name: 'Connect', exact: true }).click();
    await mac.getByRole('button', { name: /more you could use/ }).last().click();
    await mac.getByRole('checkbox', { name: 'Use clever' }).first().check();
    await mac.getByRole('group', { name: 'How clever clever is' }).getByRole('radio', { name: /^5, / }).check({ force: true });
    await mac.getByText('Plan and connection').last().click();
    await mac.getByLabel('Limit, in millions of tokens').last().fill('2');
    await mac.getByRole('button', { name: 'Save' }).last().click();
    await mac.getByText(/100% left this month, of 2 million tokens/).waitFor();
    assert.equal(await mac.locator('aero-models').getByLabel('You talk to').evaluate((el) => el.selectedOptions[0].text.trim()), 'scripted');
    await mac.screenshot({ path: join(shots, 'mac-11-models.png'), fullPage: true });
    await phone.goto(`${origin}/models`);
    await phone.getByText('You talk to').waitFor();
    await phone.waitForTimeout(200);
    await phone.screenshot({ path: join(shots, 'phone-8-models.png') });
    await phone.goto(origin);
    await phone.getByRole('combobox', { name: 'Model you talk to' }).waitFor();
  });

  await check('signing the phone out from the Mac cuts it off', async () => {
    await mac.goto(`${origin}/devices`);
    await mac.getByRole('listitem').filter({ hasText: 'iPhone' }).getByRole('button', { name: 'Sign out' }).click();
    await phone.getByRole('button', { name: 'Sign in with a passkey' }).waitFor();
  });

  await check('a code from the Mac lets the iPhone app in, and only once', async () => {
    const answer = mac.waitForResponse((r) => r.url().endsWith('/api/phones/new'));
    await mac.getByRole('button', { name: 'Show the code' }).click();
    const link = new URL((await (await answer).json()).link);
    assert.equal(link.searchParams.get('home'), phonesAt);
    await mac.getByRole('img', { name: 'Code for your phone’s camera' }).waitFor();
    await mac.screenshot({ path: join(shots, 'mac-20-connect-a-phone.png') });
    const appContext = await browser.newContext({ ...devices['iPhone 15 Pro'], colorScheme: 'dark', ignoreHTTPSErrors: true });
    appContext.setDefaultTimeout(8000);
    const app = await appContext.newPage();
    pages.push(app);
    watch(app, 'app');
    await app.goto(phonesAt);
    await app.getByText('This device isn’t let in.').waitFor();
    const pair = () =>
      app.evaluate(async (code) => {
        const places = await (await fetch('/.well-known/paper-aero.json')).json();
        return (await fetch(places.pair, { method: 'POST', body: JSON.stringify({ code, name: 'Paper Aero on iPhone' }) })).status;
      }, link.searchParams.get('code'));
    assert.equal(await pair(), 200);
    await app.goto(phonesAt);
    await app.getByText('line60').waitFor();
    assert.equal(app.url(), `${phonesAt}/`);
    await mac.getByRole('button', { name: 'Show the code' }).waitFor();
    await mac.getByRole('listitem').filter({ hasText: 'iPhone' }).waitFor();
    await app.context().clearCookies();
    assert.equal(await pair(), 403);
    await app.goto(`${phonesAt}/devices`);
    await app.getByText('This device isn’t let in.').waitFor();
    await app.screenshot({ path: join(shots, 'phone-20-not-let-in.png') });
  });

  await check('an app that asks in the browser is let in by the person, and only that app', async () => {
    const proof = 'x'.repeat(43);
    const asks = new URLSearchParams({
      name: 'Paper Aero on Leto',
      state: 'mine',
      challenge: createHash('sha256').update(proof).digest('base64url'),
      back: 'http://127.0.0.1:8792/pair',
    });
    const places = await (await mac.context().request.get(`${origin}/.well-known/paper-aero.json`)).json();
    const page = await mac.context().newPage();
    pages.push(page);
    let answer;
    await page.route('http://127.0.0.1:8792/**', (route) => {
      answer = new URL(route.request().url()).searchParams;
      return route.fulfill({ body: 'Back in the app' });
    });
    const ask = async (button) => {
      await page.goto(`${origin}${places.connect}?${asks}`);
      await page.getByRole('heading', { name: 'Let Paper Aero on Leto in?' }).waitFor();
      await page.screenshot({ path: join(shots, 'mac-21-let-an-app-in.png') });
      await page.getByRole('button', { name: button, exact: true }).click();
      await page.getByText('Back in the app').waitFor();
      assert.equal(answer.get('state'), 'mine');
    };
    await ask('No');
    assert.equal(answer.get('error'), 'denied');
    await ask('Let it in');
    assert.equal(answer.get('home'), origin);
    const send = (path, data, token) =>
      fetch(`${origin}${path}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(data) });
    const code = answer.get('code');
    assert.equal((await send(places.pair, { code, token: true })).status, 403, 'a stolen code is no use');
    const { token } = await (await send(places.pair, { code, proof, name: 'Paper Aero on Leto', token: true })).json();
    const open = () => fetch(`${origin}${places.api}/open`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await open()).status, 200);
    assert.equal((await send('/api/connect', { challenge: asks.get('challenge') }, token)).status, 404, 'it can’t let others in');
    assert.equal((await send(places.leave, {}, token)).status, 204);
    assert.equal((await open()).status, 401);

    const isOwnerThere = await givePasskey(page, 100);
    const lend = async () => {
      await page.goto(`${origin}${places.connect}?${asks}&for=projects`);
      await page.getByRole('heading', { name: 'Use Paper Aero on Leto?' }).waitFor();
      await page.screenshot({ path: join(shots, 'mac-21-use-a-computer.png') });
      await page.getByRole('button', { name: 'Use it' }).click();
    };
    answer = null;
    await isOwnerThere(false);
    await lend();
    await page.getByRole('button', { name: 'Use it', disabled: false }).waitFor();
    assert.equal(answer, null, 'signed in, but nobody confirmed it');
    await isOwnerThere(true);
    await lend();
    await page.getByText('Back in the app').waitFor();
    const lender = await (await send(places.pair, { code: answer.get('code'), proof, name: 'Leto', token: true })).json();
    const asLender = (path, method, data) =>
      fetch(`${origin}${places.api}${path}`, { method, headers: { authorization: `Bearer ${lender.token}` }, ...(data ? { body: JSON.stringify(data) } : {}) });
    const offered = await asLender('/computers/me', 'PUT', { name: 'Leto', system: 'mac', works: true, tools: [], projects: [] });
    assert.equal((await offered.json()).isIn, true);
    assert.equal((await asLender('/open', 'GET')).status, 403, 'it can’t read the conversation');
    assert.equal((await send(places.leave, {}, lender.token)).status, 204);

    await page.goto(`${origin}${places.connect}?${new URLSearchParams({ ...Object.fromEntries(asks), back: 'https://evil.example/pair' })}`);
    await page.getByText('That didn’t come from an app I know').waitFor();
    await page.close();
  });

  await check('light follows the system', async () => {
    await mac.emulateMedia({ colorScheme: 'light' });
    await mac.goto(origin);
    await mac.getByText('line60').waitFor();
    await mac.screenshot({ path: join(shots, 'mac-4-light.png') });
  });

  assert.deepEqual(problems, []);
  console.log('All checks passed.');
  await browser.close();
})()
  .catch(async (error) => {
    for (const [i, page] of pages.entries()) await page.screenshot({ path: join(shots, `failed-${i}.png`) }).catch(() => {});
    console.error(error);
    console.error(children.map((c) => c.log).join('\n---\n').slice(-3000));
    process.exitCode = 1;
  })
  .finally(() => {
    children.forEach((c) => c.kill('SIGKILL'));
    rmSync(data, { recursive: true, force: true });
    setTimeout(() => process.exit(), 200);
  });
