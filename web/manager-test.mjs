// Exercise the built UI and real persistence without any network model or credentials.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const home = mkdtempSync(realpathSync(tmpdir()) + "/aero-manager-");
const daemon = spawn("../target/debug/paperaerod", [], {
  env: {
    ...process.env,
    PAPER_HOME: home + "/db",
    PAPER_ACP_BIN: "/usr/bin/false",
  },
});
let browser;
try {
  const link = (await once(daemon.stdout, "data"))[0].toString().trim();
  const api = async (op, payload = {}) => {
    const res = await fetch(link.split("#")[0] + "api", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + link.split("#")[1],
      },
      body: JSON.stringify({ op, ...payload }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  mkdirSync(home + "/Gallery");
  const id = await api("project", { path: home + "/Gallery" });
  await api("endpoint", {
    name: "Offline",
    model: "test",
    url: "http://127.0.0.1:1/v1",
    prices: [0, 0, 0],
  });
  for (const model of ["implement", "inspect"]) {
    const endpoint = await api("endpoint", {
      name: model,
      model,
      url: "http://127.0.0.1:1/v1",
      prices: [1, 1, 1],
    });
    await api("delegate", { id, endpoint, model, allow: true });
  }
  await api("endpoint", {
    kind: "acp",
    name: "ACP agent",
    model: "default",
    prices: [0, 0, 0],
  });
  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 850 },
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 350));
  });
  const button = (name) =>
    page.getByRole("button", { name, exact: true }).last();
  await page.goto(link);
  await button("Project manager").click();
  await page.screenshot({ path: "../target/manager-empty.png" });
  const stages = [
    { title: "Show the grid", check: "test -s grid.html" },
    { title: "Open a tile", check: "test -s detail.html" },
  ];
  const objective = "Open a RAW photo and return to the same tile";
  await page.getByLabel("Manager objective").fill(objective);
  await button("Add criterion").click();
  for (const [i, row] of stages.entries()) {
    await page.getByLabel("Criterion title").nth(i).fill(row.title);
    await page.getByLabel("Sandbox check command").nth(i).fill(row.check);
  }
  await button("Save version").click();
  await page.getByText("Saved version 1.").waitFor();
  assert.deepEqual((await api("manager", { id })).stages, stages);
  await page.reload();
  await page.locator(".projectHome .primary").first().click();
  await page.locator("#sessionTitle").fill("Unrelated work");
  await page.locator("#brief").fill("Preserve this draft");
  await button("Close").click();
  await button("Project manager").click();
  await button("Start goal").waitFor();
  for (const width of [1280, 393]) {
    await page.setViewportSize({ width, height: 852 });
    await page.screenshot({ path: "../target/manager-" + width + ".png" });
    assert(
      await page
        .locator("main")
        .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    );
  }
  const objectiveInput = page.getByLabel("Manager objective");
  await objectiveInput.fill("Uncommitted change");
  assert(await button("Start goal").isDisabled());
  await objectiveInput.fill(objective);
  await page.getByLabel("Coder", { exact: true }).selectOption({ index: 1 });
  await page.getByLabel("Reviewer", { exact: true }).selectOption({ index: 2 });
  await button("Start goal").click();
  const brief = await page.locator("#brief").inputValue();
  assert(brief.includes("/implement") && brief.includes("/inspect"));
  assert.equal(await page.locator("#sessionTitle").inputValue(), objective);
  await button("Completion rules").click();
  await page.getByText("Project goal · version 1").waitFor();
  await button("Completion rules").click();
  await button("Model").click();
  await button("ACP agent").click();
  await button("Review").click();
  await button("Agent default").click();
  await button("Review").click();
  await page
    .getByRole("alert")
    .filter({ hasText: "supports goal checks" })
    .waitFor();
  assert.equal((await api("state")).sessions.length, 0);
  await button("Close").click();
  await page.setViewportSize({ width: 1280, height: 852 });
  await page.locator(".projectHome .primary").first().click();
  assert.equal(
    await page.locator("#sessionTitle").inputValue(),
    "Unrelated work",
  );
  assert.equal(
    await page.locator("#brief").inputValue(),
    "Preserve this draft",
  );
  await button("Close").click();
  await button("Project manager").click();
  await button("Start goal").click();
  await button("Model").click();
  await button("Offline").click();
  await button("test").click();
  await button("Start").click();
  await page.locator("#sessionTitle").waitFor({ state: "detached" });
  await page
    .locator("aside")
    .getByText("Gallery", { exact: true })
    .first()
    .click();
  await page.locator(".projectHome .primary").first().click();
  assert.equal(
    await page.locator("#sessionTitle").inputValue(),
    "Unrelated work",
  );
  assert.equal(
    await page.locator("#brief").inputValue(),
    "Preserve this draft",
  );
  assert.deepEqual(errors, []);
  console.log("Project manager UI passed");
} finally {
  await browser?.close();
  daemon.kill();
  if (daemon.exitCode === null && daemon.signalCode === null)
    await once(daemon, "exit");
  rmSync(home, { recursive: true, force: true });
}
