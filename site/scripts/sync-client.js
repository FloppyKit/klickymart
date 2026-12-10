#!/usr/bin/env node
/** Copy client/dist into site/public/client, or fail if the mirror or dist has drifted. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

function driftBetween(leftDir, rightDir) {
  const left = files(leftDir);
  const right = files(rightDir);
  const drift = [];
  if (left.join("\n") !== right.join("\n")) drift.push("file list");
  for (const rel of left) {
    const a = join(leftDir, rel);
    const b = join(rightDir, rel);
    if (!existsSync(b) || sha(a) !== sha(b)) drift.push(rel);
  }
  for (const rel of right) {
    if (!left.includes(rel)) drift.push(`extra:${rel}`);
  }
  return drift;
}

if (!existsSync(dist)) {
  console.error("client/dist is missing. Run: npm run build --prefix client");
  process.exit(1);
}

const distFiles = files(dist);
if (check) {
  const tmp = mkdtempSync(join(tmpdir(), "km-client-fresh-"));
  try {
    const buildScript = resolve(site, "../client/scripts/build.mjs");
    const child = spawnSync(process.execPath, [buildScript, "--out", tmp, "--no-sync"], { stdio: "inherit" });
    if (child.status !== 0) {
      console.error("client rebuild failed during --check");
      process.exit(child.status ?? 1);
    }
    const stale = driftBetween(tmp, dist);
    if (stale.length) {
      console.error(`client/dist is stale vs a fresh build: ${stale.join(", ")} (run: npm run build --prefix client)`);
      process.exit(1);
    }
    const mirrorDrift = driftBetween(dist, mirror);
    if (mirrorDrift.length) {
      console.error(`client mirror drift: ${mirrorDrift.join(", ")} (run: npm run build --prefix client)`);
      process.exit(1);
    }
    console.log("client mirror: no drift");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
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
