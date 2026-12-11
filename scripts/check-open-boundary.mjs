#!/usr/bin/env node
// The open boundary: envd, env-spec and verify are published as open source, and running envd on local Docker or
// your own EC2 must need nothing of the private, paid parts (docs/hosted-envd-service). This check fails when one of
// the open packages reaches a private package, or names a vendor only the paid service uses.
//
//   node scripts/check-open-boundary.mjs [--root <repo root>]
//
// In each open package it reads src/, scripts/ and the unit tests, and fails on
//   - an import specifier, a package.json dependency or a path string that reaches a private package;
//   - a vendor's name, in any letter case, in src/, scripts/ and the package.json dependencies.
// Comments don't count: they may say where a counterpart lives. Neither do test/e2e and test/acceptance, which drive
// Pixie's own staging deployment and are never part of the open build. Exit 0 when clean, 1 with one line per finding.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const OPEN = ["packages/envd", "packages/env-spec", "packages/verify"];
/** A private package by its directory and its package name. */
const PRIVATE = [
  { dir: "env-cloud", name: "@pixie/env-cloud" },
  { dir: "site", name: "@pixie/site" },
];
const VENDORS = ["stripe", "supabase"];
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const STAGING_SUITES = ["test/e2e", "test/acceptance"];
const SKIP_DIRS = new Set(["node_modules", "dist"]);

const arg = process.argv.indexOf("--root");
if (arg > 0 && !process.argv[arg + 1]) {
  console.error("usage: node scripts/check-open-boundary.mjs [--root <repo root>]");
  process.exit(2);
}
const root = arg > 0 ? process.argv[arg + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every code file under `dir`, as paths relative to the repository root. */
function files(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...files(path));
    } else if (CODE.test(e.name)) out.push(path);
  }
  return out;
}

/**
 * A file's text with every comment blanked and each string literal's text kept, line for line. A slash opens a regular
 * expression only where an expression may start, so a quote inside one doesn't open a string.
 */
function withoutComments(text) {
  let out = "";
  let i = 0;
  /** The last code character that isn't a space, which tells a division from a regular expression. */
  let last = "";
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < text.length) {
    const c = text[i];
    const two = text.slice(i, i + 2);
    if (two === "//") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (two === "/*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      last = c;
    } else if (c === "/" && (last === "" || "(,=:[!&|?{};+-*%<>~^".includes(last) || /\b(return|typeof|case|of|in)\s*$/.test(out.slice(-8)))) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
        if (text[j] === "\\") j += 1;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j += 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      last = "/";
    } else {
      out += c;
      if (!/\s/.test(c)) last = c;
      i += 1;
    }
  }
  return out;
}

/** What a line of code reaches of a private package, or null: its package name in a string, or its directory in a path. */
function reaches(line) {
  for (const p of PRIVATE) {
    const name = p.name.replace(/[/@]/g, "\\$&");
    if (new RegExp(`["'\`]${name}(["'\`/])`).test(line)) return `imports ${p.name}`;
    if (new RegExp(`(packages/|\\.\\./)${p.dir}(/|["'\`])`).test(line)) return `reaches packages/${p.dir} by path`;
  }
  return null;
}

const findings = [];
for (const pkg of OPEN) {
  const dir = join(root, pkg);
  if (!existsSync(dir)) continue;
  const manifest = join(dir, "package.json");
  if (existsSync(manifest)) {
    const json = JSON.parse(readFileSync(manifest, "utf8"));
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const dep of Object.keys(json[section] ?? {})) {
        if (PRIVATE.some((p) => p.name === dep)) findings.push(`${relative(root, manifest)}: ${section} names ${dep}`);
        const vendor = VENDORS.find((v) => dep.toLowerCase().includes(v));
        if (vendor) findings.push(`${relative(root, manifest)}: ${section} names ${dep}, which only the paid service uses`);
      }
    }
  }
  for (const part of ["src", "scripts", "test"]) {
    for (const file of files(join(dir, part))) {
      const rel = relative(root, file);
      const inPackage = relative(dir, file).split("\\").join("/");
      if (STAGING_SUITES.some((s) => inPackage.startsWith(`${s}/`))) continue;
      const lines = withoutComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, n) => {
        const reach = reaches(line);
        if (reach) findings.push(`${rel}:${n + 1}: ${reach}`);
        if (part === "test") return;
        const vendor = VENDORS.find((v) => line.toLowerCase().includes(v));
        if (vendor) findings.push(`${rel}:${n + 1}: names ${vendor}, which only the paid service uses`);
      });
    }
  }
}

if (findings.length) {
  console.error(findings.join("\n"));
  console.error(`\n${findings.length} place(s) where an open package reaches a private part. Open envd must build and run without them.`);
  process.exit(1);
}
console.log(`ok: ${OPEN.join(", ")} reach nothing private`);
