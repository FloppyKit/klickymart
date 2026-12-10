import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const dist = resolve(root, "dist");
const staticDir = resolve(root, "static");
const sitePublic = resolve(root, "../site/public");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [resolve(root, "src/app.ts")],
  outfile: resolve(dist, "app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  nodePaths: [resolve(root, "node_modules"), resolve(root, "../site/node_modules")],
  alias: {
    "@klickymart/protocol": resolve(root, "../packages/protocol/dist/index.js"),
  },
});

for (const name of ["index.html", "styles.css", "sw.js", "manifest.webmanifest"]) {
  cpSync(resolve(staticDir, name), resolve(dist, name));
}
for (const icon of ["favicon.svg", "favicon-32.png", "icon-192.png", "logo-512.png", "apple-touch-icon.png"]) {
  cpSync(resolve(sitePublic, icon), resolve(dist, icon));
}

const sync = resolve(root, "../site/scripts/sync-client.js");
const { spawnSync } = await import("node:child_process");
const child = spawnSync(process.execPath, [sync], { stdio: "inherit" });
if (child.status !== 0) process.exit(child.status ?? 1);
console.log("client build ok");
