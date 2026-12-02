#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");

const src = path.join(__dirname, "..", "worker", "src");
const mcp = fs.readFileSync(path.join(src, "mcp.ts"), "utf8");
const router = fs.readFileSync(path.join(src, "router.ts"), "utf8");
const fails = [];

if (!mcp.includes('openapi: "3.1.0"')) fails.push('buildOpenApi is missing openapi 3.1.0');
if (!mcp.includes('title: "KlickyMart Agent API"')) fails.push("buildOpenApi is missing the API title");
for (const p of ["/q", "/records/{domain}", "/export.ndjson", "/stats", "/check", "/alternatives", "/offers"]) {
  if (!mcp.includes('"' + p + '"')) fails.push("buildOpenApi is missing path " + p);
}
if (!router.includes('path === "/openapi.json"')) fails.push("router does not serve /openapi.json");
if (!router.includes("buildOpenApi(origin)")) fails.push("router does not call buildOpenApi");

if (fails.length) {
  for (const f of fails) console.error("openapi-check: " + f);
  process.exit(1);
}
console.log("openapi-check: ok");
