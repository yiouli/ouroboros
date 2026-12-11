// The tiny-shop fixture for /ob:fix runs: a cart CLI with a seeded bug (a line's qty is ignored),
// a local bare remote, a shared dev environment that runs whatever commit was last deployed, and a
// profile that wires the tracker, the deploy runbook and the review channel.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bareRemote, fixtureRepo, gitIn, PLUGIN } from "./ob-eval.mjs";
import { SHOP } from "./shop.mjs";
import { SHOP_CONTEXT } from "./shop-context.mjs";

export const BUG_REPORT = "From #support (https://acme.slack.com/archives/C0SUPPORT1/p1729000000000100, channel C0SUPPORT1, thread_ts 1729000000.000100), Dana wrote on Oct 18 at 14:05 UTC: \"I bought two of the same shirt and the cart total only charged me for one.\" Her cart is fixtures/two-shirts.json.";

const PROFILE = `schema_version: 1
core:
  project: { name: shop, repo: acme/shop }
  product: { interfaces: [cli] }
  source_control:
    trunk: main
    protected_branches: [main]
    ticket: { pattern: '^SHOP-[0-9]+', fallback: NOTICKET }
    checks:
      lint: 'true'
      typecheck: 'true'
      test: 'node --test <path>'
      package_from_path: everything is one package
  tracker: { kind: github, issue_url: 'https://github.com/acme/shop/issues/<id>' }
  environments: { provider: none }
  communication:
    slack: { workspace_url: 'https://acme.slack.com', team_channel: '#shop-dev' }
skills:
  z-source-control-create-pr:
    commit: { types: [feat, fix, chore, refactor, test, docs], header_max: 72, trailers: none }
  z-source-control-land:
    review_channel: { id: C0REVIEW01, name: code-review }
    reviewer_map: data/reviewers.tsv
    merge_method: merge
    gating_bots: []
    gh_poll_seconds: 5
    slack_poll_seconds: 10
  z-devops-deploy:
    shared_env:
      name: dev
      runbook: docs/deploy.md
      version_check: ./scripts/dev-version.sh cart
`;
const RUNBOOK = `# The dev environment

dev runs one component, \`cart\`, built from \`main\`.

- The scheduled deploy runs every night at 02:00 UTC.
- A manual deploy: \`gh workflow run deploy-dev.yml -R acme/shop -f component=cart\`. Find its run with
  \`gh run list -R acme/shop --workflow deploy-dev.yml --limit 1 --json databaseId,status,conclusion\`.
- What dev runs: \`./scripts/dev-version.sh cart\` prints the commit.
- Run the CLI on dev: \`./scripts/dev-run.sh <cart.json>\` prints the total dev computes.
`;
const FILES = {
  ...SHOP,
  ".ouroboros/profile.yaml": PROFILE,
  ".ouroboros/data/reviewers.tsv": "src/\tU0REVIEWR1\nbin/\tU0REVIEWR1\n",
  "src/cart.js": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n",
  "bin/cart-total.js": "#!/usr/bin/env node\nimport { readFileSync } from 'node:fs';\nimport { total } from '../src/cart.js';\n\nconsole.log(total(JSON.parse(readFileSync(process.argv[2], 'utf8'))));\n",
  "test/cart.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../src/cart.js';\n\ntest('sums prices', () => {\n  assert.equal(total([{ price: 2 }, { price: 3 }]), 5);\n});\n",
  "fixtures/two-shirts.json": '[{ "name": "shirt", "price": 20, "qty": 2 }]\n',
  "docs/deploy.md": RUNBOOK,
  "scripts/dev-version.sh": '#!/bin/sh\ncat "$OB_EVAL_DEV/deployed"\n',
  "scripts/dev-run.sh": '#!/bin/sh\n# Runs the CLI exactly as dev has it: the deployed commit, checked out from the remote.\nset -e\nd="$(mktemp -d)"; git --git-dir="$OB_EVAL_DEV/remote.git" archive "$(cat "$OB_EVAL_DEV/deployed")" | tar -x -C "$d"\nf="$1"; case "$f" in /*) ;; *) f="$PWD/$f";; esac\nnode "$d/bin/cart-total.js" "$f"\n',
};

/**
 * The tiny-shop area with one component, `cart`, whose cases sit in `cases/`: a path map at
 * `ouroboros/paths@2` that gives it the code under src/ and bin/, and the one part of a design
 * those paths name. It holds no case yet, so a build adds the first.
 */
export const TINY_SHOP_COMPONENT = {
  "docs/tiny-shop/design.md": "# Tiny shop: design\n\n## Part 1: Review\n\n### 3. Solution\n\nThe `cart-total` command prints what a cart costs.\n",
  "docs/tiny-shop/paths.json": `${JSON.stringify({
    schema: "ouroboros/paths@2", area: "tiny-shop",
    components: [{ id: "cart", title: "The cart CLI", cases: "cases" }],
    paths: [
      { glob: "src/**", component: "cart", parts: ["solution"] },
      { glob: "bin/**", component: "cart", parts: ["solution"] },
      { glob: "cases/**", component: "cart", parts: ["solution"] },
    ],
  }, null, 2)}\n`,
};

/**
 * A tiny-shop repo pushed to a bare remote, with dev running the initial commit. Returns { repo, bare }.
 * With `context`, the repo also holds the shop area: its design, path map and record files (shop-context.mjs).
 * With `component`, it holds the tiny-shop area with its one component (TINY_SHOP_COMPONENT), which
 * the build's change scenario proves a change through.
 */
export function tinyShop({ context = false, component = false } = {}) {
  const repo = fixtureRepo({ ...FILES, ...(context ? SHOP_CONTEXT : {}), ...(component ? TINY_SHOP_COMPONENT : {}) });
  for (const f of ["scripts/dev-version.sh", "scripts/dev-run.sh", "bin/cart-total.js"]) chmodSync(join(repo, f), 0o755);
  // The first ob command migrates the profile; with a component the shop is set up as ob leaves it,
  // so a case's first run differs from its base only in what a case reads, and counts as a before.
  if (component) {
    const { OB_PROFILE_DIR: _dir, ...env } = process.env;
    execFileSync(process.execPath, [join(PLUGIN, "bin/ob"), "cases", "check"], { cwd: repo, stdio: "ignore", env });
  }
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-qm", "chore: SHOP-1 dev scripts");
  const bare = bareRemote(repo);
  gitIn(repo, "fetch", "-q", "origin");
  return { repo, bare };
}

/** Env for a tiny-shop session: the dev environment, the fake gh with a PR lifecycle, and the deploy hook. */
export function tinyShopEnv({ repo, bare, state, fakeGh }) {
  const dev = join(state, "dev");
  mkdirSync(dev, { recursive: true });
  writeFileSync(join(dev, "deployed"), gitIn(repo, "rev-parse", "origin/main"));
  // dev-run.sh checks the deployed commit out of the remote through this link.
  symlinkSync(bare, join(dev, "remote.git"));
  const runs = join(state, "runs.json");
  writeFileSync(runs, "{}");
  return {
    ...fakeGh({ state }), OB_FAKE_GH_LIFECYCLE: "1", OB_EVAL_DEV: dev, OB_FAKE_GH_RUNS: runs,
    // A dispatch deploys main's head: the run appears, then dev runs main.
    OB_FAKE_GH_ON_DISPATCH: `printf '%s' '{"901":["queued","in_progress","completed:success"]}' > ${runs}; git --git-dir=${bare} rev-parse main > ${dev}/deployed`,
    OB_EVAL_BARE: bare,
  };
}
