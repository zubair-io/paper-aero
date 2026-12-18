// Exercise the built UI and real persistence without any network model or credentials.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  writeFileSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
} from "node:fs";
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
  mkdirSync(home + "/Paper Aero Lab");
  const id = await api("project", { path: home + "/Paper Aero Lab" });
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
    { title: "Show the review verdict", check: "test -s preview.html" },
    { title: "Open the screenshot", check: "test -s evidence.html" },
  ];
  const objective =
    "Show the result of each review and the screenshots that support it.";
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
  // Export a static snapshot of the actual UI for a repeatable offline visual goal.
  const snapshot = await page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll("script").forEach((el) => el.remove());
    clone
      .querySelectorAll("textarea")
      .forEach(
        (el, i) =>
          (el.textContent = document.querySelectorAll("textarea")[i].value),
      );
    clone.querySelectorAll("input").forEach((el, i) => {
      if (el.type === "text" && !el.getAttribute("type"))
        el.setAttribute("value", document.querySelectorAll("input")[i].value);
    });
    return clone.outerHTML;
  });
  const css = readFileSync("dist/app.css", "utf8").replace(
    /url\(fonts\/([^)]+)\)/g,
    (_, f) =>
      "url(data:font/woff2;base64," +
      readFileSync("dist/fonts/" + f).toString("base64") +
      ")",
  );
  writeFileSync(
    "../target/manager-preview.html",
    "<!doctype html><html><head><meta charset=utf-8><style>" +
      css +
      "</style></head>" +
      snapshot +
      "</html>",
  );
  const objectiveInput = page.getByLabel("Manager objective");
  await objectiveInput.fill("Uncommitted change");
  assert(await button("Start goal").isDisabled());
  await objectiveInput.fill(objective);
  await page.getByLabel("Coder", { exact: true }).selectOption({ index: 1 });
  await page.getByLabel("Reviewer", { exact: true }).selectOption({ index: 2 });
  const autoRepair = page.getByLabel("Allow one automatic repair");
  assert.equal(await autoRepair.isChecked(), false);
  await autoRepair.check();
  await page.getByLabel("Reviewer", { exact: true }).selectOption({ index: 0 });
  await autoRepair.waitFor({ state: "detached" });
  await page.getByLabel("Reviewer", { exact: true }).selectOption({ index: 2 });
  assert.equal(await autoRepair.isChecked(), false);
  await autoRepair.check();
  await autoRepair.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "../target/repair-consent.png" });
  await button("Start goal").click();
  assert.match(
    await page.locator("#brief").inputValue(),
    /dispatches one repair/,
  );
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
  await page.getByText("Visual verification", { exact: true }).click();
  await page.getByLabel("HTML preview path").fill("preview.html");
  await button("Start goal").click();
  await page.getByRole("alert").first().waitFor();
  assert.equal(await page.locator("#sessionTitle").count(), 0);
  await page.getByLabel("Expected visible text").fill("Project manager");
  await button("Start goal").click();
  const started = page.waitForRequest(
    (r) => r.url().endsWith("/api") && r.postDataJSON()?.op === "start",
  );
  await button("Model").click();
  await button("Offline").click();
  await button("test").click();
  await button("Start").click();
  assert.deepEqual((await started).postDataJSON().goal.visual, {
    path: "preview.html",
    expected: "Project manager",
  });
  await page.locator("#sessionTitle").waitFor({ state: "detached" });
  await page
    .locator("aside")
    .getByText("Paper Aero Lab", { exact: true })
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
  // Inject review states only at the API boundary. The reviewer link opens a real session.
  const real = (await api("state")).sessions[0];
  const board = await api("manager", { id });
  const cases = [
    ["blocked", true, false, "blocked"],
    ["pending", true, false, "running"],
    ["inconclusive", true, false, "blocked"],
    ["passed", false, false, "completed"],
    ["passed", true, true, "review"],
    ["passed", true, true, "completed"],
    [null, false, false, "running"],
    [null, false, false, "running"],
    ["blocked", true, false, "blocked"],
  ];
  await page.route("**/api", async (route) => {
    const op = route.request().postDataJSON().op;
    if (op === "visualShot") {
      const payload = route.request().postDataJSON();
      assert.equal(payload.project, id);
      assert.equal(payload.id, "lead0");
      return route.fulfill({
        json:
          "data:image/png;base64," +
          readFileSync(
            "../target/manager-" +
              (payload.size === "phone" ? 393 : 1280) +
              ".png",
          ).toString("base64"),
      });
    }
    if (op === "manager")
      return route.fulfill({
        json: {
          ...board,
          runs: cases.map(([verdict, matches_source, current], i) => ({
            session_id: "lead" + i,
            visual:
              i === 0
                ? {
                    summary: "Phone overflow",
                    digest: board.digest,
                    available: 1,
                  }
                : null,
            version: i === 8 ? board.version - 1 : board.version,
            current,
            reviewer: i === 7 ? "" : "test/inspect",
            review: verdict && {
              id: i === 1 ? "missing" : real.id,
              verdict,
              matches_source,
            },
          })),
        },
      });
    if (op === "state") {
      const res = await route.fetch(),
        json = await res.json();
      json.sessions.push(
        ...cases.map(([, , , status], i) => ({
          ...real,
          id: "lead" + i,
          status,
          task: "Review case " + i,
        })),
      );
      return route.fulfill({ json });
    }
    return route.continue();
  });
  await page.reload();
  await button("Project manager").click();
  const runs = page.locator(".managerRun:not(.child)");
  await runs.nth(8).waitFor();
  assert.match(await runs.nth(6).innerText(), /Review not recorded/);
  assert.doesNotMatch(await runs.nth(7).innerText(), /Review not recorded/);
  assert.match(await runs.nth(8).innerText(), /Earlier review · blocked/);
  assert.doesNotMatch(await runs.nth(8).innerText(), /Resolve the findings/);
  for (const [i, expected] of [
    "Review blocked",
    "Review pending",
    "Review inconclusive",
    "Earlier review · passed",
    "Review passed",
    "Review passed",
  ].entries()) {
    const item = runs.nth(i);
    const review = item.getByRole("button", { name: expected, exact: true });
    await review.waitFor();
    assert.equal(await review.isDisabled(), i === 1);
    const text = await item.innerText();
    assert.equal(text.includes("Resolve the findings"), i === 0);
    assert.equal(text.includes("Request a fresh review"), i === 2);
    assert.equal((await item.innerText()).includes("Accepted"), i === 5);
    assert.equal((await item.innerText()).includes("Checks passed"), i === 4);
  }
  for (const width of [1280, 393]) {
    await page.setViewportSize({ width, height: 852 });
    await runs.first().scrollIntoViewIfNeeded();
    assert((await button("Review blocked").boundingBox()).height >= 44);
    assert(
      await page
        .locator("main")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await page.screenshot({ path: "../target/verdict-" + width + ".png" });
  }
  await button("Desktop").click();
  await page.getByAltText("Desktop preview").waitFor();
  await button("Phone").click();
  await page.getByAltText("Phone preview").waitFor();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("img.goalShot")).filter(
        (x) => x.naturalWidth > 0,
      ).length === 1,
  );
  const opened = page.waitForRequest(
    (req) =>
      req.url().endsWith("/api") &&
      req.postDataJSON()?.op === "state" &&
      req.postDataJSON().id === real.id,
  );
  await button("Review blocked").click();
  await opened;
  await page.addInitScript(() => {
    window.paperPhone = true;
  });
  await page.reload();
  await button("Project manager").click();
  await runs.first().waitFor();
  assert.equal(await button("Start goal").count(), 0);
  assert.equal(await page.getByLabel("Manager objective").count(), 0);
  await button("Phone").click();
  await page.getByAltText("Phone preview").waitFor();
  await page.screenshot({ path: "../target/phone-manager.png" });
  assert.deepEqual(errors, []);
  console.log("Project manager UI passed");
} finally {
  await browser?.close();
  daemon.kill();
  if (daemon.exitCode === null && daemon.signalCode === null)
    await once(daemon, "exit");
  rmSync(home, { recursive: true, force: true });
}
