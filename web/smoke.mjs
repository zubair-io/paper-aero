import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { realpathSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
let vm;
let home = mkdtempSync(realpathSync(tmpdir()) + "/aero-");
mkdirSync(home + "/example/api", { recursive: true });
let d = spawn("../target/debug/paperaerod", [], {
  env: {
    ...process.env,
    PAPER_ACP_BIN: "/usr/bin/false",
    PAPER_HOME: home + "/db",
  },
});
let link = (await once(d.stdout, "data"))[0].toString().trim();
let browser = await chromium.launch({ channel: "chrome" });
try {
  let page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let errors = [];
  page.on("pageerror", (e) => {
    errors.push(e);
    console.log(e.stack?.slice(0, 800));
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 300));
  });
  page.setDefaultTimeout(6000);
  await page.goto(link);
  await page.waitForTimeout(400);
  await page.screenshot({ path: "/tmp/aero-start.png" });
  let click = (name) =>
    page.getByRole("button", { name, exact: true }).last().click();
  let fill = (name, s) => page.locator('[name="' + name + '"]').fill(s);
  const refs = [home + "/Reference files", home + "/Editable"];
  refs.forEach((path) => mkdirSync(path));
  await page.route("**/api", async (route) => {
    const req = route.request().postDataJSON();
    if (req.op !== "pickFolders") return route.continue();
    await route.fulfill({ json: req.multiple ? refs : [home + "/example"] });
  });
  await click("Choose folder");
  await click("Add folders");
  await page
    .getByLabel("Access for " + refs[1])
    .selectOption({ label: "Read and write" });
  await page.screenshot({ path: "/tmp/aero-picked.png" });
  await click("Add project");
  await click("Folder access · 3 folders →");
  assert.equal(
    await page
      .getByLabel("Access for " + refs[1])
      .locator("option:checked")
      .innerText(),
    "Read and write",
  );
  await click("Remove");
  await click("Save access");
  await page.getByText("Folder access · 2 folders").waitFor();
  await click("Add endpoint");
  await page.getByText("Continue with ChatGPT", { exact: true }).waitFor();
  await page
    .locator(".row")
    .filter({ hasText: "ACP agent" })
    .getByRole("button", { name: "Add agent" })
    .click();
  await page.getByText("ACP agent · CLI", { exact: true }).waitFor();
  await page.getByLabel("API provider").selectOption("anthropic");
  assert.equal(await page.locator('[name="url"]').count(), 0);
  await page.getByLabel("API provider").selectOption("compatible");
  await fill("name", "Test");
  await fill("url", "http://127.0.0.1:1/v1");
  await fill("model", "fixture");
  await click("Add endpoint");
  await click("api");
  await page.waitForTimeout(300);
  await page.screenshot({ path: "/tmp/aero-active.png" });
  await click("+ New session");
  await page.getByLabel("Task").fill("Check sandbox");
  const model = page.getByLabel("Model", { exact: true });
  await model.selectOption({ label: "ACP agent · CLI" });
  const code = page.getByRole("button", { name: "Start coding" });
  assert(await code.isDisabled());
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", { name: "Start coding", disabled: false })
    .waitFor();
  await page.getByLabel("Agent mode").selectOption("review");
  assert(await page.getByRole("button", { name: "Run review" }).isDisabled());
  await model.selectOption({ label: "Test · fixture" });
  await click("Start");
  await page.getByText("Host commands →").waitFor();
  const state = async () =>
    await (
      await fetch(link.split("#")[0] + "api", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + link.split("#")[1],
          "Content-Type": "application/json",
        },
        body: '{"op":"state"}',
      })
    ).json();
  vm = (await state()).sessions[0].container_name;
  await page.setViewportSize({ width: 393, height: 852 });
  await page.screenshot({ path: "/tmp/aero-mobile.png" });
  await click("Navigation");
  await click("Settings");
  await click("Switch light and dark");
  assert.equal(
    await page.evaluate(
      () => document.querySelector("main").scrollWidth > innerWidth,
    ),
    false,
  );
  assert.deepEqual(errors, []);
  console.log("UI passed", vm);
} finally {
  await browser.close();
  d.kill();
  await once(d, "exit");
  rmSync(home, { recursive: true });
}

assert.notEqual(spawnSync("container", ["inspect", vm]).status, 0);
