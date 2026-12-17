import { chromium } from "playwright";
import { spawn } from "node:child_process";
import {
  writeFileSync,
  realpathSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
const catalog = createServer((req, res) => {
  if (req.url === "/v1/models") {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        data: [{ id: "second" }, { id: "fixture" }, { id: "fixture" }],
      }),
    );
  } else if (req.url === "/v1/chat/completions") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const { messages, model } = JSON.parse(raw);
      if (model === "second") return res.writeHead(404).end();
      const prompt = messages[1].content;
      const content =
        prompt.includes("Check sandbox") && prompt.includes("Follow up")
          ? "Follow-up confirmed"
          : "Ready for chat";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_tokens_details: { cached_tokens: 50 },
            },
            choices: [{ delta: { content }, finish_reason: "stop" }],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    });
  } else {
    res.writeHead(404).end();
  }
});
catalog.listen(0, "127.0.0.1");
await once(catalog, "listening");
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
  // A design project can be outside Git while its attached app is a repository.
  for (const path of refs) {
    assert.equal(spawnSync("git", ["init", "-q", path]).status, 0);
    writeFileSync(path + "/style.css", "original\n");
    assert.equal(spawnSync("git", ["-C", path, "add", "style.css"]).status, 0);
    assert.equal(
      spawnSync("git", [
        "-C",
        path,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "-qm",
        "initial",
      ]).status,
      0,
    );
    writeFileSync(
      path + "/style.css",
      "updated " + path.split("/").pop() + "\n",
    );
  }
  let signedIn = false;
  const lookups = [];
  let planRequest;
  await page.route("**/api", async (route) => {
    const req = route.request().postDataJSON();
    if(["models","catalog"].includes(req.op)) lookups.push(req.op);
    if (req.op === "endpoint" && req.kind === "chatgpt") {
      assert.equal(req.model, "test-chat-model");
      return route.fulfill({ json: "plan-fixture-id" });
    }
    if (req.op === "start" && req.endpoint === "plan-fixture-id") {
      planRequest = req;
      return route.fulfill({
        status: 400,
        json: { error: "Fixture stopped before inference" },
      });
    }
    if (req.op === "state" && signedIn) {
      const res = await route.fetch();
      return route.fulfill({ json: { ...(await res.json()), chatgpt: true } });
    }
    if (req.op === "models")
      return route.fulfill({
        json: [{ slug: "test-chat-model", display_name: "Plan model" }],
      });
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
  await click("Changes");
  await page.getByText("Editable", { exact: true }).waitFor();
  await page.getByText("Reference files", { exact: true }).waitFor();
  assert.equal(await page.getByText("Not a Git repository.").count(), 0);
  await page.keyboard.press("Escape");
  await click("Project options");
  await click("Folder access · 3 folders →");
  assert.equal(
    await page
      .getByLabel("Access for " + refs[1])
      .locator("option:checked")
      .innerText(),
    "Read and write",
  );
  await page
    .getByRole("button", { name: "Remove", exact: true })
    .first()
    .click();
  await click("Save access");
  await click("Project options");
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
  await fill("url", "http://example.org/v1");
  await page.getByText(/private LAN IP address/).waitFor();
  assert.equal(
    await page
      .getByRole("status")
      .filter({ hasText: /model ID manually/ })
      .count(),
    0,
  );
  await fill("url", "http://127.0.0.1:" + catalog.address().port + "/missing");
  await page.getByText(/enter a model ID manually/i).waitFor();
  await fill("url", "http://127.0.0.1:" + catalog.address().port + "/v1");
  await page.locator("select[name=model]").selectOption("fixture");
  assert.equal(await page.locator("select[name=model] option").count(), 3);
  signedIn = true;
  await click("Add endpoint");
  assert.equal(
    await page.getByRole("button", { name: "api", exact: true }).count(),
    0,
  );
  await page.waitForTimeout(300);
  await page.locator(".defaultModel").click();
  assert.deepEqual(lookups, []);
  await page.getByLabel("Project provider").selectOption({ label: "Test" });
  await page
    .getByLabel("Project model", { exact: true })
    .selectOption({ label: "second" });
  await page.locator(".defaultModel").filter({ hasText: "second" }).waitFor();
  await page.locator(".projectTeam summary").click();
  await page
    .getByRole("button", { name: /Allow Test .*second for delegation/ })
    .click();
  await click("Remove access");
  await page
    .locator(".projectTeam summary")
    .filter({ hasText: "0 grants" })
    .waitFor();
  lookups.length=0;
  await page.reload();
  await page.locator(".defaultModel").filter({ hasText: "second" }).waitFor();
  await click("Usage & spend");
  await page.getByText("Set rates for second").click();
  await page.locator(".editRates input").first().fill("1.5");
  await click("Save rates");
  await page.getByText(/Rates saved/).waitFor();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: "/tmp/aero-active.png" });
  await click("+ New session");
  await page.getByLabel("Title", { exact: true }).waitFor();
  await page.screenshot({ path: "../target/session-built.png" });
  assert.equal(await page.locator(".ftb").evaluate((e) => e.offsetWidth), 800);
  assert.equal(
    await page
      .locator(".ptitle")
      .evaluate((e) => e.getBoundingClientRect().top),
    104,
  );
  await page.setViewportSize({ width: 393, height: 852 });
  await page.screenshot({ path: "../target/session-phone.png" });
  assert(
    await page.locator(".ftb").evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel("Title", { exact: true }).fill("Test session");
  await page.getByLabel("Task", { exact: true }).fill("Check sandbox");
  await click("Model");
  const search = page.getByLabel("Find provider or model");
  await search.fill("ChatGPT");
  await page.waitForTimeout(500);
  await search.fill("");
  assert.deepEqual(lookups, []);
  await click("ChatGPT");
  await click("Plan model");
  assert.deepEqual(lookups, ["models"]);
  await page.getByText("ChatGPT · Plan model", { exact: true }).waitFor();
  await click("Model");
  await page.keyboard.press("Escape");
  await click("Start");
  await page
    .getByRole("alert")
    .filter({ hasText: "Fixture stopped" })
    .waitFor();
  assert.equal(planRequest.confirmReview, false);
  assert.equal(planRequest.confirmCode, false);
  assert.equal(planRequest.task, "Test session\n\nCheck sandbox");
  await click("Model");
  await click("ACP agent");
  await click("Agent default");
  await click("Start");
  await page.getByText("Start coding", { exact: true }).waitFor();
  await click("Cancel");
  await click("Model");
  await click("ACP agent");
  await click("Review");
  await click("Agent default");
  await click("Review");
  await page.getByText("Run review", { exact: true }).waitFor();
  await click("Cancel");
  await click("Model");
  await click("Test");
  await click("second");
  assert.equal(
    await page.getByRole("button", { name: "Folder", exact: true }).count(),
    0,
  );
  await click("Completion rules");
  await page
    .getByLabel("Finish when")
    .selectOption({ label: "Goal · checks pass" });
  await page.getByLabel("Sandbox check").fill("test -d /workspace");
  await click("Add milestone");
  await page.getByLabel("Milestone 2").fill("Check workspace access");
  await page.getByLabel("Sandbox check").last().fill("test -r /workspace");
  await click("Done");
  await click("Safety");
  await page.getByText("Strict", { exact: true }).last().click();
  await click("Start");
  await page.getByLabel("Message agent").waitFor();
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
  const run = (await state()).sessions[0];
  assert.equal(run.task, "Test session\n\nCheck sandbox");
  assert.equal(run.subfolder_cwd, "");
  assert.equal(run.model, "second");
  assert.equal(JSON.parse(run.stages)[1].title, "Check workspace access");
  await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".sessionRow").filter({ hasText: "Test session" }).click();
  await click("Change model");
  await click("Test");
  await click("fixture");
  await click("Run again");
  await page.getByText("Ready for chat").nth(1).waitFor({ timeout: 15000 });
  await click("Accept completed goal");
  await page.getByRole("status").filter({ hasText: "Completed" }).waitFor();
  const composer = page.getByLabel("Message agent");
  await composer.fill("Follow up");
  await composer.press("Enter");
  await page.getByText("Follow-up confirmed").waitFor({ timeout: 15000 });
  await page.getByText("Editable", { exact: true }).waitFor();
  assert.equal(
    await page.getByText("Reference files", { exact: true }).count(),
    0,
  );
  await page.getByText(/Modified +style.css/).click();
  await page.getByText(/\+updated Editable/).waitFor();
  writeFileSync(refs[1] + "/style.css", "live edit\n");
  await page.getByText(/\+live edit/).waitFor();
  assert(
    await page
      .locator(".contextPanel")
      .evaluate((panel) => panel.scrollWidth <= panel.clientWidth),
  );
  await page.screenshot({ path: "../target/real-chat.png" });
  const resumed = (await state()).sessions;
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, run.id);
  vm = run.container_name;
  await page.setViewportSize({ width: 393, height: 852 });
  await composer.fill("Draft");
  await click("Details");
  await page.getByText("Original request", { exact: true }).click();
  await click("Return to chat");
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "Draft");
  await page.screenshot({ path: "/tmp/aero-mobile.png" });
  await page.keyboard.press("Escape");
  await click("Usage & spend");
  await page.locator(".measure").first().waitFor();
  assert.match(await page.locator(".measure").first().innerText(), /Unpriced/);
  assert.equal(
    await page
      .locator("main")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  );
  await page.screenshot({ path: "../target/spend-phone.png" });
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
  catalog.close();
  await browser.close();
  d.kill();
  await once(d, "exit");
  rmSync(home, { recursive: true });
}

assert.notEqual(spawnSync("container", ["inspect", vm]).status, 0);
