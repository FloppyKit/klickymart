#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");

const pub = path.join(__dirname, "..", "public");
const tokens = fs.readFileSync(path.join(pub, "tokens.css"), "utf8");
const css = fs.readFileSync(path.join(pub, "km.css"), "utf8");
const fails = [];

function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripBalanced(s, startRe) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const m = rest.match(startRe);
    if (!m) {
      out += rest;
      break;
    }
    out += rest.slice(0, m.index);
    let j = i + m.index + m[0].length;
    if (s[j] !== "{") {
      out += m[0];
      i = j;
      continue;
    }
    let depth = 0;
    for (; j < s.length; j++) {
      if (s[j] === "{") depth++;
      else if (s[j] === "}") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    i = j;
  }
  return out;
}

if (!tokens.includes("dark theme contains NO light surfaces")) {
  fails.push("tokens.css is missing the written dark-surface rule");
}

const darkStart = tokens.indexOf(':root, [data-theme="dark"]');
const lightStart = tokens.indexOf('[data-theme="light"]');
if (darkStart < 0 || lightStart < 0 || lightStart < darkStart) {
  fails.push("tokens.css is missing the dark and light token blocks");
} else {
  const dark = stripComments(tokens.slice(darkStart, lightStart));
  if (/#fff\b|#ffffff\b|\bwhite\b/i.test(dark)) {
    fails.push("dark token block names a white surface");
  }
}

let rest = stripComments(css);
rest = stripBalanced(rest, /\[data-theme="light"\][^{]*/g);
rest = stripBalanced(rest, /@media\s*\(\s*prefers-color-scheme:\s*light\s*\)/g);
if (/background(?:-color)?\s*:\s*(?:#fff\b|#ffffff\b|white\b)/i.test(rest)) {
  fails.push("km.css sets a white background outside the light theme");
}

if (fails.length) {
  for (const f of fails) console.error("lint-css-dark: " + f);
  process.exit(1);
}
console.log("lint-css-dark: ok");
