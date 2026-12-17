// A managed goal can bundle this check for Bun before entering an offline workspace.
import { parseTemplate } from "@angular/compiler";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const template = readFileSync(
  new URL("../web/app.html", import.meta.url),
  "utf8",
);
const { errors } = parseTemplate(template, "app.html");
assert.deepEqual(errors?.map((e) => e.toString()) ?? [], []);
const row = template
  .split("@for (r of managerRuns;")[1]
  .split("@for (c of managerChildren")[0];
for (const verdict of ["blocked", "inconclusive"]) {
  assert.match(
    row,
    new RegExp("r\\.review\\.verdict\\s*===\\s*['\"]" + verdict + "['\"]"),
    "Missing exact " + verdict + " condition",
  );
}
console.log("Manager review template passed");
