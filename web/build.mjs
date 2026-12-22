import { build } from "esbuild";
import { cpSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
mkdirSync("dist", { recursive: true });
cpSync("../design/fonts", "dist/fonts", { recursive: true });
cpSync("index.html", "dist/index.html");
const base = readFileSync("../design/src/style.css", "utf8")
  .split(".caps{")[0]
  .replaceAll("242,239,233", "221,218,216")
  .replaceAll("#f2efe9", "#dddad8");
writeFileSync(
  "dist/app.css",
  base + readFileSync("app.css", "utf8") + readFileSync("system.css", "utf8"),
);
await build({
  entryPoints: ["app.ts"],
  bundle: true,
  minify: true,
  outfile: "dist/app.js",
  loader: { ".html": "text", ".css":"text" },
  define: { ngDevMode: "false" },
});
cpSync("plane.svg", "dist/plane.svg");
