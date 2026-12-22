const pw = require("playwright"),
  fs = require("fs"),
  cp = require("child_process"),
  http = require("http"),
  assert = require("assert");
const home = fs.mkdtempSync("/tmp/pa-check-"),
  root = home + "/Example";
fs.mkdirSync(root);
let b, s, ep, body;
(async () => {
  ep = http
    .createServer(async (req, res) => {
      let data = "";
      for await (const c of req) data += c;
      body = JSON.parse(data);
      if (data.includes("trigger failure")) res.writeHead(503);
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: body.response_format
                  ? JSON.stringify({
                      stages: [
                        { title: "Write the answer", file: "output.txt" },
                      ],
                    })
                  : "Fixture response",
              },
            },
          ],
        }),
      );
    })
    .listen(0, "127.0.0.1");
  s = cp.spawn("target/debug/paperaerod", [], {
    cwd: __dirname + "/..",
    env: {
      ...process.env,
      PAPER_OPEN: undefined,
      PAPER_PORT: "0",
      PAPER_HOME: home + "/profile",
    },
  });
  s.stderr.on("data", (d) => console.error(String(d).slice(0, 200)));
  const url = await new Promise((r) =>
    s.stdout.once("data", (d) => r(String(d).trim())),
  );
  async function api(op, v) {
    const res = await fetch(url.split("#")[0] + "api", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + url.split("#")[1],
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ op, ...v }),
    });
    const j = await res.json();
    if (j.error) throw Error(j.error);
    return j;
  }
  const id = await api("project", { path: root });
  const endpoint = await api("endpoint", {
    kind: "compatible",
    name: "Mock",
    model: "tiny",
    url: "http://127.0.0.1:" + ep.address().port + "/v1",
    prices: [0, 0, 0],
  });
  b = await pw.chromium.launch({
    executablePath:
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  });
  const p = await b.newPage({ viewport: { width: 1280, height: 831 } });
  p.setDefaultTimeout(3500);
  p.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 400));
  });
  p.on("pageerror", (e) => console.error(e.message.slice(0, 320)));
  await p.goto(url);
  const click = async (t) => {
      console.log(t);
      return p.getByText(t, { exact: true }).first().click();
    },
    send = async (t) => {
      await p.locator(".bar input").fill(t);
      await p.locator(".bar input").press("Enter");
    };
  await p.locator(".bar input").waitFor();
  await send("What is open?");
  await p.getByText("0 open items.", { exact: true }).waitFor();
  assert.equal((await api("workList", { id })).items.length, 0);
  await p.locator(".model").click();
  await click("Mock · tiny");
  await send("What is the project?");
  await p.getByText("Fixture response").waitFor();
  assert.equal(body.model, "tiny");
  await send("Build a viewer");
  await click("Track work ↗");
  await click("Set up a new session ↗");
  assert.equal(await p.locator("#sessionTitle").inputValue(), "Build a viewer");
  await p.keyboard.press("Escape");
  await p.getByText("+ Linked fix").waitFor();
  await click("+ Linked fix");
  await p.locator("textarea").fill("Fix orientation");
  await click("Track work ↗");
  await click("Close ticket only");
  await p.reload();
  await p.getByText("Fix orientation", { exact: false }).first().waitFor();
  const a = await api("workList", { id });
  assert.equal(a.items[0].parent, a.items[1].number);
  assert.equal(a.items[0].decision, "Closed");
  await p.locator(".model").click();
  await click("Mock · tiny");
  await send("trigger failure");
  await p.locator(".error").first().waitFor();
  assert.equal(
    (await api("workList", { id })).turns[0].content,
    "trigger failure",
  );
  await p.locator(".error").first().click();
  await click("Workspace ↗");
  await click("Timeline");
  await p.locator(".bar input").waitFor(); // Simulate a prior completed session without executing any commands or calling an external provider.
  assert.match(id, /^[a-z0-9-]+$/i);
  assert.match(endpoint, /^[a-z0-9-]+$/i);
  cp.execFileSync("sqlite3", [
    home + "/profile/state.db",
    `insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at) values('original','${id}','${endpoint}','tiny','fixture','Build a viewer','completed',unixepoch());
update work_items set session='original' where number=1;`,
  ]);
  await p.reload();
  await p.locator(".row button").filter({ hasText: "viewer" }).first().click();
  await click("Inspect evidence");
  await p.locator("pa-proof").waitFor();
  await p.keyboard.press("Escape");
  await click("+ Linked fix");
  await p.locator("textarea").fill("Fix white balance");
  await click("Track work ↗");
  await click("Link and draft in parent session ↗");
  const draft = p.locator("pa-talk textarea, .workView textarea").first();
  await draft.waitFor();
  assert.match(await draft.inputValue(), /Fix white balance/);
  assert.equal((await api("workList", { id })).items[0].status, "Linked");
  await p.keyboard.press("Escape");
  await p.locator(".bar input").waitFor();
  await p.locator(".model").click();
  await click("Mock · tiny");
  await send("Build a simple answer");
  await click("Run autonomously…");
  await click("Authorize and run");
  await p
    .getByText("Inspect blocker", { exact: true })
    .waitFor({ timeout: 11000 });
  await click("Inspect blocker");
  await p
    .getByText(/No independent verifier configured/)
    .last()
    .waitFor();
  const work = (await api("workList", { id })).items;
  assert.equal(work[0].parent, work[1].number);
  assert.equal(work[1].phase, "blocked");
  console.log("Live OK");
})()
  .catch((e) => {
    console.log(e.message.slice(0, 600));
    process.exitCode = 1;
  })
  .finally(async () => {
    await b?.close();
    if (s && s.exitCode == null) {
      const done = new Promise((r) => s.once("exit", r));
      s.kill();
      await done;
    }
    ep?.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
