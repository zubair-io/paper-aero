import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert";
import { createServer } from "node:http";

const home = mkdtempSync(tmpdir() + "/paper-mcp-");
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const { method, id, params } = JSON.parse(raw);
  assert.equal(req.headers.authorization, "Bearer test-secret");
  if (method === "initialize") {
    res.writeHead(200, {
      "content-type": "application/json",
      "Mcp-Session-Id": "fixture",
    });
    return res.end(
      JSON.stringify({ id, result: { protocolVersion: "2025-06-18" } }),
    );
  }
  assert.equal(req.headers["mcp-session-id"], "fixture");
  assert.equal(req.headers["mcp-protocol-version"], "2025-06-18");
  if (!id) return res.writeHead(202).end();
  assert.equal(method, "tools/list");
  const result = params.cursor
    ? { tools: [{ name: "page_two" }] }
    : { tools: [{ name: "page_one" }], nextCursor: "more" };
  res
    .writeHead(200, { "content-type": "text/event-stream" })
    .end("data: " + JSON.stringify({ id, result }) + "\r\n\r\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
mkdirSync(home + "/.codex");
mkdirSync(home + "/example");
const codex =
  '[mcp_servers.docs]\ncommand="/usr/bin/python3"\nargs=[' +
  JSON.stringify(resolve("../tests/mcp.py")) +
  ']\ndisabled_tools=["restricted"]\n[mcp_servers.docs.env]\nAPI_TOKEN="test-secret"\n';
writeFileSync(home + "/.codex/config.toml", codex);
const url = "http://127.0.0.1:" + server.address().port + "/mcp";
writeFileSync(
  home + "/.claude.json",
  JSON.stringify({
    mcpServers: {
      remote: {
        type: "http",
        url,
        headers: { Authorization: "Bearer test-secret" },
      },
    },
  }),
);
writeFileSync(
  home + "/example/.mcp.json",
  JSON.stringify({
    mcpServers: { projectOnly: { command: "/usr/bin/false" } },
  }),
);
const daemon = spawn("../target/debug/paperaerod", [], {
  env: {
    ...process.env,
    HOME: home,
    CODEX_HOME: home + "/.codex",
    PAPER_HOME: home + "/db",
  },
});
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.route("**/api", async (route) => {
    const op = route.request().postDataJSON().op;
    if (op === "pickFolders")
      return route.fulfill({ json: [home + "/example"] });
    if (op !== "mcp") return route.continue();
    const res = await route.fetch();
    assert(!(await res.text()).includes("test-secret"));
    await route.fulfill({ response: res });
  });
  await page.goto((await once(daemon.stdout, "data"))[0].toString().trim());
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).last().click();
  const button = (name) => page.getByRole("button", { name });
  await click("Choose folder");
  await click("Add project");
  await click("Settings");
  await click("MCP servers →");
  await click("Import from Codex or Claude");
  await page.getByText("projectOnly", { exact: true }).waitFor();
  await click("Close");
  await page.getByLabel("Available to").selectOption("");
  await click("Import from Codex or Claude");
  await page.getByText("docs", { exact: true }).waitFor();
  assert.equal(await page.getByText("projectOnly", { exact: true }).count(), 0);
  const importServer = async (name) =>
    page
      .locator(".mcpItem")
      .filter({ hasText: name })
      .getByRole("button", { name: "Import", exact: true })
      .click();
  await importServer("docs");
  await click("Discover tools");
  await page.getByLabel("echo").check();
  assert.equal(await page.getByLabel("restricted").count(), 0);
  await click("Save access");
  await button(/docs.*1 enabled/).waitFor();
  writeFileSync(
    home + "/.codex/config.toml",
    codex.replace("test-secret", "changed"),
  );
  await click("Refresh tools");
  await page.getByText(/Server definition changed/).waitFor();
  await click("Import from Codex or Claude");
  await importServer("remote");
  await click("Discover tools");
  await page.getByLabel("page_one").check();
  await page.getByLabel("page_two").check();
  await page.getByLabel("Sub-agents").check();
  await click("Save access");
  await button(/remote.*2 enabled/).waitFor();
  await page.getByText("Access saved for remote.").waitFor();
  await click("Remove");
  await click("Confirm removal");
  await click("Add server");
  await page.getByLabel("Server name").fill("custom");
  await page.getByLabel("Command", { exact: true }).fill("/usr/bin/false");
  await click("Save server");
  await button(/custom.*Off/).waitFor();
  assert.deepEqual(errors, []);
  console.log("MCP settings passed");
} finally {
  await browser.close();
  daemon.kill();
  await once(daemon, "exit");
  server.close();
  rmSync(home, { recursive: true });
}
