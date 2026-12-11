import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../src/index.js";

export function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ob-repo-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

/** A fake git and gh: answers by "cmd arg0 arg1", records every call. */
export function fakeRun(answers: Record<string, string>): Run & { calls: string[] } {
  const calls: string[] = [];
  const run = ((cmd: string, args: string[]) => {
    const key = [cmd, ...args].join(" ");
    calls.push(key);
    for (const [k, v] of Object.entries(answers)) if (key.startsWith(k)) return v;
    return undefined;
  }) as unknown as Run & { calls: string[] };
  run.calls = calls;
  return run;
}

export const pnpmMonorepo = () => repo({
  "package.json": JSON.stringify({ name: "@acme/shop", private: true, devDependencies: { prettier: "^3" } }),
  "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "apps/web/package.json": JSON.stringify({ name: "@acme/web", scripts: { lint: "eslint .", typecheck: "tsc", test: "vitest" }, dependencies: { react: "^19" } }),
  "packages/api/package.json": JSON.stringify({ name: "@acme/api", scripts: { test: "vitest" }, dependencies: { express: "^5" } }),
  ".husky/pre-commit": "pnpm lint-staged\n",
  ".husky/_/husky.sh": "",
  "commitlint.config.js": "export default { rules: { 'header-max-length': [2, 'always', 72], 'type-enum': [2, 'always', ['feat', 'fix', 'chore']], 'references-pattern': '^SHOP-[0-9]+' } };\n",
  "compose.env.yaml": "x-env: { version: 1 }\n",
});

export const pythonRepo = () => repo({
  "pyproject.toml": '[project]\nname = "ledger"\n\n[project.scripts]\nledger = "ledger:main"\n\n[tool.ruff]\nline-length = 100\n\n[tool.pytest.ini_options]\naddopts = "-q"\n\ndependencies = ["fastapi"]\n',
});

export const gitAnswers = {
  "git remote get-url origin": "git@github.com:acme/shop.git",
  "git symbolic-ref --short refs/remotes/origin/HEAD": "origin/main",
  "gh api user": "octo",
  "gh api repos/acme/shop": "false,true,false",
};
