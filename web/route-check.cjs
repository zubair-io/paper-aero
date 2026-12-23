const pw = require("playwright"),
  fs = require("fs"),
  cp = require("child_process"),
  http = require("http"),
  assert = require("assert");
const home = fs.mkdtempSync("/tmp/pa-check-"),
  root = home + "/Example";
fs.mkdirSync(root);
let b, s, ep, body, resume;
let failOnce = true;
function fixture(sql) {
  const db = new (require("node:sqlite").DatabaseSync)(
    home + "/profile/state.db",
  );
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
const gate = new Promise((resolve) => {
  resume = resolve;
});
(async () => {
  ep = http
    .createServer(async (req, res) => {
      let data = "";
      for await (const c of req) data += c;
      body = JSON.parse(data);
      const question = body.messages.at(-1).content;
      if (question === "wait for me") await gate;
      if (question === "trigger failure" && failOnce) {
        failOnce = false;
        res.writeHead(503);
      }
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
      process.env.CHROME_PATH ||
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : undefined),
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
      await p.locator(".bar textarea").fill(t);
      await p.locator(".bar textarea").press("Enter");
    };
  await p.locator(".bar textarea").waitFor();
  for (const text of ["Where are we?", "How’s the viewer going?", "status"]) {
    await api("workAsk", { id, text });
    assert.match(
      (await api("workList", { id })).turns[0].answer,
      /0 open items/,
    );
  }
  const doc = "# Plan\n\n" + "- A list item\n".repeat(1400) + "End";
  await send(doc);
  await p
    .getByText("Saved in this project.", { exact: false })
    .first()
    .waitFor();
  assert.equal((await api("workList", { id })).turns[0].content, doc);
  await send("What is open?");
  await p.getByText("0 open items.", { exact: true }).last().waitFor();
  assert.equal((await api("workList", { id })).items.length, 0);
  await p.locator(".model").click();
  await click("Mock · tiny");
  await p.locator(".model").filter({ hasText: "tiny" }).waitFor();
  await p.reload();
  await p.locator(".model").filter({ hasText: "tiny" }).waitFor();
  await send("wait for me");
  await p.locator(".bar textarea").fill("What is the project?");
  assert(await p.locator(".send").isEnabled());
  await p.locator(".bar textarea").press("Enter");
  await p.getByText("Fixture response").waitFor();
  assert.equal(body.model, "tiny");
  assert(!body.messages.some((m) => m.role === "assistant"));
  assert(
    (await api("workList", { id })).turns.some(
      (t) => t.content === "wait for me" && !t.answer,
    ),
  );
  await send("Build a viewer");
  await click("Track work ↗");
  await click("Set up a new session ↗");
  assert.equal(await p.locator("#sessionTitle").inputValue(), "Build a viewer");
  await p.keyboard.press("Escape");
  await p.getByText("+ Linked fix").waitFor();
  await click("+ Linked fix");
  await p.locator("dialog textarea").fill("Fix orientation");
  await click("Track work ↗");
  await click("Close ticket only");
  await p.getByText("Closed", { exact: false }).first().waitFor();
  resume();
  await p.reload();
  await p.getByText("Fix orientation", { exact: false }).first().waitFor();
  const a = await api("workList", { id });
  assert.equal(a.items[0].parent, a.items[1].number);
  assert.equal(a.items[0].decision, "Closed");
  await send("trigger failure");
  await p.locator(".error").first().waitFor({ timeout: 12000 });
  assert.equal(
    (await api("workList", { id })).turns[0].content,
    "trigger failure",
  );
  await p.locator(".error").first().click();
  const failed = (await api("workList", { id })).turns[0];
  assert.match(failed.failure, /503/);
  await p.reload();
  await click("History");
  await click("Retry with tiny");
  await p.getByText("Retry with tiny").waitFor({ state: "hidden" });
  const retried = (await api("workList", { id })).turns.filter(
    (t) => t.content === "trigger failure",
  );
  assert.equal(retried.length, 1);
  assert.equal(retried[0].id, failed.id);
  assert.equal(retried[0].answer, "Fixture response");
  await p.keyboard.press("Escape");
  await click("Workspace ↗");
  await click("Timeline");
  await p.locator(".bar textarea").waitFor(); // Simulate a prior completed session without executing any commands or calling an external provider.
  assert.match(id, /^[a-z0-9-]+$/i);
  assert.match(endpoint, /^[a-z0-9-]+$/i);
  fixture(`insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at) values('original','${id}','${endpoint}','tiny','fixture','Build a viewer','completed',unixepoch());
update work_items set session='original' where number=1;`);
  await p.reload();
  await p.locator(".row button").filter({ hasText: "viewer" }).first().click();
  await click("Inspect evidence");
  await p.locator("pa-proof").waitFor();
  await p.keyboard.press("Escape");
  await click("+ Linked fix");
  await p.locator("dialog textarea").fill("Fix white balance");
  await click("Track work ↗");
  await click("Link and draft in parent session ↗");
  const draft = p.locator("pa-talk textarea, .workView textarea").first();
  await draft.waitFor();
  assert.match(await draft.inputValue(), /Fix white balance/);
  const fix = (await api("workList", { id })).items[0];
  assert.equal(fix.linked, 1);
  assert.equal(fix.status, "completed");
  fixture(`
    update sessions set status='waiting_approval',error='Orientation mismatch' where id='original';
    insert into bridge_audit_logs(id,session_id,binary,args_json,relative_cwd,tier,verdict,reason,created_at) values('a','original','swift','["private-arg"]','','tier3_human','ASK_HUMAN','fixture',unixepoch());
    insert into goals(session_id,check_cmd,required_mac,review,result) values('original','true','',1,'review');
    insert into goal_plans(session_id,stages,stage) values('original','[{"title":"Orientation","check":"true"}]',0);
    insert into goal_checks(id,session_id,version,stage,result,digest,evidence) values('c','original',1,0,'failed','d','fixture');
  `);
  await api("workAsk", { id, text: "Where are we?" });
  const reply = (await api("workList", { id })).turns[0].answer;
  assert.match(reply, /waiting for approval/i);
  assert(!reply.includes("waiting_approval"));
  await api("workAsk", { id, text: "status", endpoint });
  const context = body.messages[1].content;
  assert.match(context, /Orientation mismatch/);
  assert.match(context, /1 pending approval/);
  assert.match(context, /failed/);
  assert(!context.includes("private-arg"));
  await p.goto(url);
  await p.reload();
  await p.setViewportSize({ width: 393, height: 852 });
  await p.locator(".bar textarea").fill("Line one");
  await p.locator(".bar textarea").press("Shift+Enter");
  assert.equal(await p.locator(".bar textarea").inputValue(), "Line one\n");
  const rect = await p.locator(".bar").boundingBox();
  assert(rect.x >= 0 && rect.x + rect.width <= 393 && rect.height >= 78);
  await p.locator(".brand").click();
  await p
    .locator("dialog .entry")
    .filter({ hasText: "white balance" })
    .first()
    .click();
  await p
    .locator(".status")
    .filter({ hasText: "Shared session · Waiting for approval" })
    .waitFor();
  await p.reload();
  await p.locator(".action").filter({ hasText: "Review request" }).click();
  await draft.waitFor();
  await p.keyboard.press("Escape");
  await p.setViewportSize({ width: 1280, height: 831 });
  await p.locator(".model").filter({ hasText: "tiny" }).waitFor();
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
    console.log(e.stack.slice(0, 600));
    process.exitCode = 1;
  })
  .finally(async () => {
    resume();
    await b?.close();
    if (s && s.exitCode == null) {
      const done = new Promise((r) => s.once("exit", r));
      s.kill();
      await done;
    }
    ep?.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
