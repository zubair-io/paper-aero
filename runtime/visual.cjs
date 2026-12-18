// The helper receives bytes, never a URL or executable from a workspace.
const fs = require("node:fs");
const { chromium } = require(process.argv[2]);
const inspect = require("./inspect.cjs");
async function run() {
  const { html, expected } = JSON.parse(fs.readFileSync(0, "utf8"));
  const browser = await chromium.launch({
    channel: "chrome",
    chromiumSandbox: true,
  });
  try {
    const reports = [];
    for (const [name, width, height] of [
      ["desktop", 1280, 800],
      ["phone", 393, 852],
    ]) {
      const context = await browser.newContext({
        viewport: { width, height },
        javaScriptEnabled: false,
        serviceWorkers: "block",
        acceptDownloads: false,
        offline: true,
      });
      const page = await context.newPage();
      const url = "https://preview.invalid/";
      let served = false;
      await context.route("**/*", (route) => {
        if (served || route.request().url() !== url) return route.abort();
        served = true;
        return route.fulfill({
          body: html,
          contentType: "text/html; charset=utf-8",
          headers: {
            "Content-Security-Policy":
              "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox",
          },
        });
      });
      await page.goto(url, { waitUntil: "load", timeout: 10000 });
      const result = await page.evaluate(inspect, expected);
      if (
        result.width !== width ||
        result.height !== height ||
        !Array.isArray(result.errors) ||
        page.url() !== url
      )
        throw Error("Invalid viewport or navigation");
      const image = await page.screenshot({
        type: "png",
        animations: "disabled",
        timeout: 7000,
      });
      reports.push({ name, ...result, image: image.toString("base64") });
      await context.close();
    }
    process.stdout.write(JSON.stringify(reports));
  } finally {
    await browser.close();
  }
}
run().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
