// Photos under an answer, in the built app: in the answer, all of them, and one by itself. Pictures go to shots/.
const { spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');

const shots = join(__dirname, '../shots');
const data = mkdtempSync(join(tmpdir(), 'paper-aero-photos-'));
const origin = 'http://localhost:8792';
mkdirSync(shots, { recursive: true });

const SHAPES = [[640, 427], [427, 640], [640, 480], [640, 360], [480, 480]];
/** Hills under a sky, a different one each time. */
async function drawPhotos(browser) {
  const page = await browser.newPage();
  for (let i = 0; i < 9; i++) {
    for (const [size, scale] of [['small', 1], ['large', 2.5]]) {
      const [width, height] = SHAPES[i % SHAPES.length].map((side) => Math.round(side * scale));
      const drawn = await page.evaluate(({ width, height, i }) => {
        const canvas = Object.assign(document.createElement('canvas'), { width, height });
        const paint = canvas.getContext('2d');
        const sky = paint.createLinearGradient(0, 0, 0, height);
        sky.addColorStop(0, `hsl(${200 + i * 17} 45% 45%)`);
        sky.addColorStop(1, `hsl(${30 + i * 9} 60% 75%)`);
        paint.fillStyle = sky;
        paint.fillRect(0, 0, width, height);
        for (let hill = 0; hill < 3; hill++) {
          paint.fillStyle = `hsl(${120 + i * 11} 25% ${34 - hill * 9}%)`;
          paint.beginPath();
          paint.ellipse(width * (0.2 + hill * 0.35 + (i % 3) * 0.05), height * (1.05 + hill * 0.05), width * 0.5, height * (0.55 - hill * 0.1), 0, 0, 7);
          paint.fill();
        }
        return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
      }, { width, height, i });
      writeFileSync(join(data, `${i + 1}-${size}.jpg`), Buffer.from(drawn, 'base64'));
    }
  }
  await page.close();
}

const server = spawn('bun', [join(__dirname, 'photos-home.ts')], { env: { ...process.env, DATA: data, PORT: '8792' } });
let log = '';
const started = new Promise((resolve) => server.stdout.on('data', (words) => String(words).includes('is at') && resolve()));
server.stderr.on('data', (words) => (log += words));
const pages = [];

async function check(name, act) {
  await act();
  console.log(`✓ ${name}`);
}

(async () => {
  await started;
  const browser = await chromium.launch();
  await drawPhotos(browser);
  const problems = [];
  const open = async (name, options) => {
    const page = await (await browser.newContext({ deviceScaleFactor: 2, colorScheme: 'dark', locale: 'en-US', ...options })).newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', ({ message }) => problems.push(`${name}: ${message}`));
    page.on('request', (request) => !/^(blob|data):/.test(request.url()) && !request.url().startsWith(origin) && problems.push(`${name} asked ${request.url()}`));
    pages.push(page);
    await page.goto(origin);
    return page;
  };
  const mac = await open('mac', { viewport: { width: 1440, height: 900 } });
  const say = async (text) => {
    await mac.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
    await mac.getByRole('button', { name: 'Send' }).click();
  };
  /** Every photo in sight has come in. */
  const drawn = (page, within) => page.waitForFunction((within) => {
    const all = [...document.querySelectorAll(`${within} aero-picture`)];
    return all.length > 0 && all.every((each) => each.querySelector('img')?.naturalWidth > 0);
  }, within);
  const shoot = (page, name) => page.screenshot({ path: join(shots, `${name}.png`) });
  const noSideways = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out');

  await check('one photo is large, and nine show the first six', async () => {
    await say('Show me the first photo of the trip');
    await mac.locator('aero-shown .one img').waitFor();
    await say('Show me the photos of the trip');
    await mac.getByRole('link', { name: 'See all 9 photos' }).waitFor();
    assert.equal(await mac.locator('aero-photo-rows a').count(), 6);
    await drawn(mac, 'aero-photo-rows');
    const end = await mac.locator('section[aria-label=Conversation]').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    assert.ok(end < 2, `the newest answer is in view: ${end}`);
    await shoot(mac, 'photos-mac-1-answer');
  });

  await check('all of them open beside the conversation, by day', async () => {
    await mac.getByRole('link', { name: 'See all 9 photos' }).click();
    await mac.getByRole('heading', { name: 'Nine photos' }).waitFor();
    assert.deepEqual(await mac.locator('aero-photos h2').allInnerTexts(), ['Wednesday, October 8, 2025 San Francisco', 'Thursday, October 9, 2025 Muir Woods']);
    assert.equal(await mac.locator('aero-photos aero-photo-rows a').count(), 9);
    await mac.getByRole('textbox', { name: 'Message', exact: true }).fill('Still here');
    await mac.getByRole('textbox', { name: 'Message', exact: true }).fill('');
    await drawn(mac, 'aero-photos');
    await shoot(mac, 'photos-mac-2-all');
  });

  await check('one opens over everything, keys go through them, and closing goes back', async () => {
    await mac.locator('aero-photos').getByRole('link', { name: /number 5/ }).click();
    const viewer = mac.locator('aero-shown-photo');
    await viewer.getByText('2:15 PM · San Francisco · 5 of 9').waitFor();
    await viewer.getByText('Wednesday, October 8, 2025').waitFor();
    await mac.keyboard.press('ArrowRight');
    await viewer.getByText('6 of 9').waitFor();
    await viewer.getByRole('button', { name: 'Previous photo' }).click();
    await viewer.getByText('5 of 9').waitFor();
    assert.ok((await viewer.getByRole('link', { name: 'Open in Album' }).getAttribute('href')).endsWith('/?photo=5'));
    await drawn(mac, 'aero-shown-photo');
    await shoot(mac, 'photos-mac-3-one');
    await mac.reload();
    await viewer.getByText('5 of 9').waitFor();
    await mac.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    await mac.getByRole('heading', { name: 'Nine photos' }).waitFor();
    await mac.keyboard.press('Escape');
    await mac.locator('aero-photos').waitFor({ state: 'detached' });
  });

  const phone = await open('phone', { ...devices['iPhone 15 Pro'] });
  await check('on a phone they fit, and Back goes to where you were', async () => {
    const all = phone.getByRole('link', { name: 'See all 9 photos' });
    await all.waitFor();
    await drawn(phone, 'aero-photo-rows');
    await noSideways(phone);
    await shoot(phone, 'photos-phone-1-answer');
    await all.click();
    await phone.getByRole('heading', { name: 'Nine photos' }).waitFor();
    await shoot(phone, 'photos-phone-2-all');
    const last = phone.locator('aero-photos').getByRole('link', { name: /number 9/ });
    await last.scrollIntoViewIfNeeded();
    const before = await phone.locator('aero-photos').evaluate((el) => el.scrollTop);
    await last.click();
    const viewer = phone.locator('aero-shown-photo');
    await viewer.getByText('9 of 9').waitFor();
    await viewer.getByRole('link', { name: /number 8/ }).click();
    await viewer.getByText('8 of 9').waitFor();
    await drawn(phone, 'aero-shown-photo');
    await noSideways(phone);
    await shoot(phone, 'photos-phone-3-one');
    await phone.goBack();
    await viewer.waitFor({ state: 'detached' });
    assert.equal(await phone.locator('aero-photos').evaluate((el) => el.scrollTop), before);
  });

  await check('light keeps the photo on dark', async () => {
    await phone.emulateMedia({ colorScheme: 'light' });
    await phone.locator('aero-photos').getByRole('link', { name: /number 9/ }).click();
    const viewer = phone.locator('aero-shown-photo');
    await viewer.getByText('9 of 9').waitFor();
    await drawn(phone, 'aero-shown-photo');
    assert.equal(await viewer.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(20, 18, 16)');
    await shoot(phone, 'photos-phone-4-light');
  });

  await check('a photo that was deleted says it is gone', async () => {
    rmSync(join(data, '1-large.jpg'));
    const fresh = await open('fresh', { viewport: { width: 1440, height: 900 } });
    await fresh.locator('aero-photo-rows a').first().click();
    await fresh.getByText('That photo is gone.').waitFor();
    await fresh.goto(`${origin}/picture/nothing?of=nothing`);
    await fresh.getByText('That photo is gone.').waitFor();
  });

  assert.deepEqual(problems, []);
  console.log('All checks passed.');
  await browser.close();
})()
  .catch(async (error) => {
    for (const [i, page] of pages.entries()) await page.screenshot({ path: join(shots, `photos-failed-${i}.png`) }).catch(() => {});
    console.error(error, log.slice(-3000));
    process.exitCode = 1;
  })
  .finally(() => {
    server.kill('SIGKILL');
    rmSync(data, { recursive: true, force: true });
    setTimeout(() => process.exit(), 200);
  });
