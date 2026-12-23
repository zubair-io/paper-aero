// Runs the built app against a real server and a scripted model provider, and saves pictures to shots/.
const { spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');

const root = join(__dirname, '..');
const shots = join(root, 'shots');
const data = mkdtempSync(join(tmpdir(), 'paper-aero-e2e-'));
const origin = 'http://localhost:8790';
mkdirSync(shots, { recursive: true });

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
  const server = run(join(root, 'server'), ['src/main.ts'], {
    PORT: '8790',
    DATA: data,
    MODEL_URL: 'http://127.0.0.1:8799',
    MODEL_NAME: 'scripted',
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
  let server = await startServer();
  const browser = await chromium.launch();
  const phoneContext = await browser.newContext({ ...devices['iPhone 15 Pro'], colorScheme: 'dark' });
  phoneContext.setDefaultTimeout(8000);
  const phone = await phoneContext.newPage();
  pages.push(phone);
  const problems = [];
  const watch = (page, name) => {
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text()) && problems.push(`${name}: ${m.text()}`));
  };
  watch(phone, 'phone');
  const cdp = await phoneContext.newCDPSession(phone);
  await cdp.send('WebAuthn.enable');
  const options = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true };
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options });

  const box = (page) => page.getByRole('textbox', { name: 'Message' });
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
    for (const path of ['/api/open', '/api/updates?after=0', '/api/search?words=a']) {
      assert.equal((await stranger.request.get(origin + path)).status(), 401, path);
    }
    const forged = await phoneContext.request.post(`${origin}/api/messages`, { headers: { origin: 'https://evil.example' }, data: {} });
    assert.equal(forged.status(), 403);
    await stranger.close();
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
    assert.equal(await phone.locator('app-document li').count(), 2);
    assert.equal(await phone.locator('app-document td').count(), 2);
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
    const width = await phone.locator('app-said img').last().evaluate((img) => img.decode().then(() => img.naturalWidth));
    assert.ok(width > 0);
  });

  let mac;
  await check('a second device signs in with the same passkey and sees the same conversation', async () => {
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'dark' });
    context.setDefaultTimeout(8000);
    mac = await context.newPage();
    pages.push(mac);
    watch(mac, 'mac');
    const macCdp = await context.newCDPSession(mac);
    await macCdp.send('WebAuthn.enable');
    const added = await macCdp.send('WebAuthn.addVirtualAuthenticator', { options });
    await macCdp.send('WebAuthn.addCredential', { authenticatorId: added.authenticatorId, credential: { ...credentials[0], signCount: credentials[0].signCount + 10 } });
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
    await until('count finishes', async () => /line60/.test(await mac.locator('main').innerText()), 20000);
    await quiet(mac);
    const text = await mac.locator('main').innerText();
    assert.equal(text.match(/line60/g).length, 1);
    assert.equal(text.match(/Said while the server was down/g).length, 1);
    assert.equal(await box(mac).inputValue(), '', 'a sent message is not also left in the box');
    await phone.getByText('Said while the server was down').waitFor({ timeout: 25000 });
  });

  await check('search finds an old message and goes to it', async () => {
    await mac.getByRole('link', { name: 'Search' }).click();
    await mac.getByRole('searchbox').fill('sideways');
    await mac.getByRole('link', { name: /sideways/ }).first().waitFor();
    await mac.screenshot({ path: join(shots, 'mac-3-search.png') });
    await mac.getByRole('link', { name: /sideways/ }).first().click();
    await mac.locator('article.marked').waitFor();
  });

  await check('signing the phone out from the Mac cuts it off', async () => {
    await mac.goto(`${origin}/devices`);
    await mac.getByRole('listitem').filter({ hasText: 'iPhone' }).getByRole('button', { name: 'Sign out' }).click();
    await phone.getByRole('button', { name: 'Sign in with a passkey' }).waitFor();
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
