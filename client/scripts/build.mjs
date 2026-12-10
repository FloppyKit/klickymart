import { build } from "esbuild";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const staticDir = resolve(root, "static");
const sitePublic = resolve(root, "../site/public");

function outDir() {
  const i = process.argv.indexOf("--out");
  if (i === -1) return resolve(root, "dist");
  const value = process.argv[i + 1];
  if (!value || value.startsWith("-")) {
    console.error("build: --out requires a directory");
    process.exit(1);
  }
  return resolve(value);
}

const dist = outDir();
const syncAfter = !process.argv.includes("--no-sync") && !process.argv.includes("--out");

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

for (const name of ["index.html", "styles.css", "manifest.webmanifest"]) {
  cpSync(resolve(staticDir, name), resolve(dist, name));
}
for (const icon of ["favicon.svg", "favicon-32.png", "icon-192.png", "logo-512.png", "apple-touch-icon.png"]) {
  cpSync(resolve(sitePublic, icon), resolve(dist, icon));
}

const hash = createHash("sha256");
for (const name of ["index.html", "app.js", "styles.css", "manifest.webmanifest"]) {
  hash.update(name);
  hash.update("\0");
  hash.update(readFileSync(resolve(dist, name)));
  hash.update("\0");
}
const iconSvg = existsSync(resolve(dist, "icon.svg")) ? resolve(dist, "icon.svg") : resolve(dist, "favicon.svg");
hash.update("icon.svg");
hash.update("\0");
hash.update(readFileSync(iconSvg));
const stamp = hash.digest("hex").slice(0, 12);

const swTemplate = readFileSync(resolve(staticDir, "sw.js"), "utf8");
if (!swTemplate.includes("__KM_SHELL_HASH__")) {
  console.error("client/static/sw.js is missing the __KM_SHELL_HASH__ placeholder");
  process.exit(1);
}
const sw = swTemplate.replaceAll("__KM_SHELL_HASH__", stamp);
if (sw.includes("__KM_SHELL_HASH__") || !sw.includes(`km-client-shell-${stamp}`)) {
  console.error("failed to stamp the service worker cache name");
  process.exit(1);
}
writeFileSync(resolve(dist, "sw.js"), sw);

if (syncAfter) {
  const sync = resolve(root, "../site/scripts/sync-client.js");
  const child = spawnSync(process.execPath, [sync], { stdio: "inherit" });
  if (child.status !== 0) process.exit(child.status ?? 1);
}
console.log(`client build ok (${stamp})`);
