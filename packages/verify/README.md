# @pixie/verify

Scenario runners (Playwright, HTTP, command), terminal-state checks, database diffs, flake policy, evidence bundles and GitHub commit statuses. It verifies a change against a running environment, either through envd or standalone in CI.

- Design: [docs/environments/implementation.md, I11 Verifier](../../docs/environments/implementation.md#511-i11-verifier)

```ts
import { defaultRunners, urlTarget, verify } from "@pixie/verify";

const manifest = await verify({
  runId, env, scenarios, dbDiff, specSha256, approvedSha256, evidenceDir,
}, target, defaultRunners());
// manifest.verdict: pass | fail | flaky | error; the bundle is in <evidenceDir>/<runId>/
```

| Module | What it does |
| --- | --- |
| `runner.ts` | `verify()`: reset, snapshot, runner, `expect` polling, DB diff, logs, bundle, retry |
| `runners/` | `playwright` (via the target's isolated runner, or locally in CI), `http`, `command` |
| `expect.ts` | Terminal-state checks (SQL or HTTP with a JSON path), polled until `within` |
| `dbdiff.ts` | Before/after snapshots of declared tables by primary key; rows added, removed, changed |
| `flake.ts` | A pass on a retry is `flaky`, never `pass` |
| `bundle.ts` | `manifest.json` schema 1 and the bundle layout |
| `report-github.ts` | One `pixie-env/<scenario>` commit status per scenario; none for a dirty tree |

A `VerifyTarget` is everything a runner needs from an environment. envd implements it on top of its runtimes; `urlTarget()` covers CI with URLs only.

Tests: `pnpm --filter @pixie/verify test`. `test/playwright.real.test.ts` and `test/browser.real.test.ts`, the case runner of the same name, run Chromium for real when `PIXIE_VERIFY_PLAYWRIGHT_MODULES` points at a `node_modules` with `playwright` and its browsers. `test/media-checks.test.ts` makes its clips with ffmpeg and runs where one with the `tblend`, `signalstats` and `metadata` filters is installed.
