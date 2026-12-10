#!/usr/bin/env node
/** Copy client/dist into site/public/client, or fail if the mirror has drifted. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(site, "../client/dist");
const mirror = resolve(site, "public/client");
const check = process.argv.includes("--check");

function files(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...files(abs, base));
    else out.push(relative(base, abs));
  }
  return out.sort();
}

function sha(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

if (!existsSync(dist)) {
  console.error("client/dist is missing. Run: npm run build --prefix client");
  process.exit(1);
}

const distFiles = files(dist);
if (check) {
  const mirrorFiles = files(mirror);
  const drift = [];
  if (distFiles.join("\n") !== mirrorFiles.join("\n")) drift.push("file list");
  for (const rel of distFiles) {
    const a = join(dist, rel);
    const b = join(mirror, rel);
    if (!existsSync(b) || sha(a) !== sha(b)) drift.push(rel);
  }
  if (drift.length) {
    console.error(`client mirror drift: ${drift.join(", ")} (run: npm run build --prefix client)`);
    process.exit(1);
  }
  console.log("client mirror: no drift");
} else {
  rmSync(mirror, { recursive: true, force: true });
  mkdirSync(mirror, { recursive: true });
  for (const rel of distFiles) {
    const dest = join(mirror, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(dist, rel)));
  }
  console.log(`synced ${distFiles.length} client files`);
}
