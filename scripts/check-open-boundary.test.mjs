// The open boundary (docs/hosted-envd-service): envd, env-spec and verify are published as open source, so nothing
// in them may reach the private packages or name the paid service's vendors. Run with `node --test`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-open-boundary.mjs");
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A throwaway repo root holding `files`, a map of path to text. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "open-boundary-"));
  for (const [path, text] of Object.entries({ "packages/envd/package.json": "{}", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const check = (root) => {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};

test("this repository's open packages reach nothing private", () => {
  const r = check(REPO);
  assert.equal(r.code, 0, r.out);
});

test("an import of the private control plane fails, naming the file and line", () => {
  const r = check(tree({ "packages/envd/src/x.ts": 'const a = 1;\nimport { startCloud } from "@pixie/env-cloud";\n' }));
  assert.equal(r.code, 1);
  assert.match(r.out, /packages\/envd\/src\/x\.ts:2/);
});

test("a dynamic import and a require fail too", () => {
  assert.equal(check(tree({ "packages/verify/src/x.ts": 'const m = await import("@pixie/site/lib");\n' })).code, 1);
  assert.equal(check(tree({ "packages/env-spec/scripts/x.cjs": 'const m = require("@pixie/env-cloud");\n' })).code, 1);
});

test("a dependency on a private package fails", () => {
  const r = check(tree({ "packages/envd/package.json": JSON.stringify({ devDependencies: { "@pixie/env-cloud": "workspace:*" } }) }));
  assert.equal(r.code, 1);
  assert.match(r.out, /packages\/envd\/package\.json/);
});

test("a dependency on a vendor only the paid service uses fails", () => {
  const r = check(tree({ "packages/envd/package.json": JSON.stringify({ dependencies: { "@supabase/supabase-js": "^2.0.0" } }) }));
  assert.equal(r.code, 1);
  assert.match(r.out, /@supabase\/supabase-js/);
});

test("--root with no directory is a usage error", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--root"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});

test("a path string into a private package fails, in a unit test as well", () => {
  assert.equal(check(tree({ "packages/envd/test/x.test.ts": 'const dir = join(here, "../../env-cloud/onboarding");\n' })).code, 1);
  assert.equal(check(tree({ "packages/envd/scripts/x.mjs": "const dir = join(src, 'packages/site/app');\n" })).code, 1);
});

test("the suites that drive the staging deployment are outside the check", () => {
  const files = {
    "packages/envd/test/e2e/x.e2e.test.ts": 'const sh = join(REPO, "packages/env-cloud/deploy/staging.sh");\n',
    "packages/envd/test/acceptance/hosted.ts": 'const sh = join(REPO, "packages/env-cloud/deploy/staging.sh");\n',
  };
  assert.equal(check(tree(files)).code, 0);
});

test("a comment that names a private package doesn't count", () => {
  const files = {
    "packages/envd/test/store-contract.ts": "/**\n * Every Store, SQLite here and Postgres in @pixie/env-cloud.\n */\nexport const a = 1; // see packages/env-cloud\n",
  };
  assert.equal(check(tree(files)).code, 0);
});

test("the vendors' names fail in src and scripts, in any letter case", () => {
  assert.equal(check(tree({ "packages/envd/src/x.ts": 'const provider = "Stripe";\n' })).code, 1);
  assert.equal(check(tree({ "packages/envd/scripts/x.mjs": "const supabaseUrl = process.env.URL;\n" })).code, 1);
});

test("a unit test fixture that names a secret after a vendor doesn't count", () => {
  assert.equal(check(tree({ "packages/envd/test/fakes.ts": 'export const secrets = { STRIPE_KEY: "env:STRIPE_KEY" };\n' })).code, 0);
});

test("a URL inside a string isn't taken for a comment", () => {
  const r = check(tree({ "packages/envd/src/x.ts": 'const u = "https://example.test"; import x from "@pixie/env-cloud";\n' }));
  assert.equal(r.code, 1);
});
