// Screenshot helper: node shots.mjs <url-with-token> <outdir> [script.json]
// Opens the UI at desktop 1280x800 and phone 393x852 and saves PNGs.
import { chromium } from "playwright";
import { mkdirSync, readFileSync } from "node:fs";
const [url, out = "shots", plan] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const steps = plan ? JSON.parse(readFileSync(plan, "utf8")) : [{ name: "home" }];
const browser = await chromium.launch({ channel: "chrome" });
for (const [tag, viewport] of [["desk", { width: 1280, height: 800 }], ["phone", { width: 393, height: 852 }]]) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => console.error(tag, "pageerror", e.message));
  await page.goto(url);
  await page.waitForTimeout(1200);
  for (const s of steps) {
    if (s.only && s.only !== tag) continue;
    for (const c of s.click || []) {
      await page.locator(c).first().click({ timeout: 4000 }).catch((e) => console.error(tag, s.name, "click", c, e.message.split("\n")[0]));
      await page.waitForTimeout(500);
    }
    if (s.eval) await page.evaluate(s.eval).catch((e) => console.error(tag, "eval", e.message));
    await page.waitForTimeout(s.wait || 700);
    await page.screenshot({ path: `${out}/${s.name}-${tag}.png` });
  }
  await page.close();
}
await browser.close();
