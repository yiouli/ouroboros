// build:executor (design §13.5, §15 increment 21, ACX-2): the release's self-contained executor tarball and its
// stack template, the script the release workflow runs.
//
//   node scripts/build-executor.mjs [--version V] [--out DIR] [--node-tarball FILE] [--ref COMMIT]
//
// writes DIR/latest (naming V) and DIR/V/: pixie-executor-V-linux-x64.tar.gz, with its own Node runtime, the
// production install of @pixie/envd at COMMIT (HEAD by default), the service unit and install-release.sh; and
// account-stack-V.yaml, rendered with the installer and the sweeper inline. Signing is the workflow's (Sigstore)
// or staging.sh sign's (KMS), next to the tarball.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { inlineSweeper, renderStack } from "./render-stack.mjs";

/** The Node runtime the executor ships with: the release line envd is tested on. */
export const NODE_VERSION = "22.23.4";

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const pkg = join(import.meta.dirname, "..");
const repo = join(pkg, "../..");
const version = arg("version", JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version);
const out = arg("out", join(pkg, "dist/release"));
const ref = arg("ref", "HEAD");
if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) throw new Error(`not a release version: ${version}`);
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...o });

/**
 * The official linux-x64 Node tarball, checked against nodejs.org's SHASUMS256.txt, from a cache of checked
 * downloads when it holds one (~/.cache/pixie-env, or PIXIE_EXECUTOR_NODE_CACHE). A download that fails or doesn't
 * match is tried again: large downloads are sometimes cut or corrupted.
 */
function nodeTarball() {
  const given = arg("node-tarball");
  if (given) return given;
  const name = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const cache = process.env.PIXIE_EXECUTOR_NODE_CACHE ?? join(homedir(), ".cache", "pixie-env");
  mkdirSync(cache, { recursive: true });
  const file = join(cache, name);
  const sha = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  let want;
  for (let attempt = 1; ; attempt++) {
    try {
      want ??= run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", `${base}/SHASUMS256.txt`]).split("\n").find((l) => l.endsWith(`  ${name}`))?.split(" ")[0];
      if (!want) throw new Error(`nodejs.org's SHASUMS256.txt names no ${name}`);
      if (existsSync(file) && sha() === want) return file;
      run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", "-o", file, `${base}/${name}`]);
      if (sha() === want) return file;
      throw new Error(`${name}: sha256 ${sha()} doesn't match nodejs.org's ${want}`);
    } catch (e) {
      rmSync(file, { force: true });
      if (attempt >= 4) throw e;
      console.error(`build:executor: the Node runtime's download failed (${e.message.split("\n")[0]}); again`);
    }
  }
}

const work = mkdtempSync(join(tmpdir(), "pixie-executor-build-"));
try {
  // From a copy of the commit: pnpm deploy --prod leaves the workspace it runs in marked as a production install.
  const src = join(work, "src");
  mkdirSync(src);
  execFileSync("sh", ["-c", `git -C "${repo}" archive "${ref}" | tar -x -C "${src}"`], { stdio: "inherit" });
  const env = { ...process.env, CI: "true" };
  run("pnpm", ["--dir", src, "install", "--frozen-lockfile", "--offline", "--filter", "@pixie/envd..."], { env, stdio: "inherit" });
  run("pnpm", ["--dir", src, "--filter", "@pixie/envd...", "build"], { env, stdio: "inherit" });
  run("pnpm", ["--dir", src, "--filter", "@pixie/envd", "build:sweeper"], { env, stdio: "inherit" });

  const stage = join(work, "pixie-executor");
  mkdirSync(join(stage, "node"), { recursive: true });
  run("pnpm", ["--dir", src, "--filter", "@pixie/envd", "deploy", "--prod", "--legacy", join(stage, "app")], { env, stdio: "inherit" });
  // Only the runtime: bin/node and its license.
  const nodeDir = join(work, "node");
  mkdirSync(nodeDir);
  run("tar", ["-xJf", nodeTarball(), "-C", nodeDir, "--strip-components=1"]);
  mkdirSync(join(stage, "node/bin"));
  copyFileSync(join(nodeDir, "bin/node"), join(stage, "node/bin/node"));
  copyFileSync(join(nodeDir, "LICENSE"), join(stage, "node/LICENSE"));
  mkdirSync(join(stage, "bin"));
  writeFileSync(join(stage, "bin/envd"), `#!/bin/sh\n# The account executor, on the Node runtime it ships with.\nhere=$(dirname "$(readlink -f "$0")")\nexec "$here/../node/bin/node" "$here/../app/dist/bin/envd.js" "$@"\n`, { mode: 0o755 });
  cpSync(join(src, "packages/envd/service"), join(stage, "service"), { recursive: true });
  for (const f of ["VERSION", "app/VERSION"]) writeFileSync(join(stage, f), `${version}\n`);

  const dir = join(out, version);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tarball = join(dir, `pixie-executor-${version}-linux-x64.tar.gz`);
  run("tar", ["-czf", tarball, "-C", work, "pixie-executor"]);

  const onboarding = join(src, "packages/envd/onboarding");
  const stack = renderStack({
    template: readFileSync(join(onboarding, "account-stack.yaml"), "utf8"),
    regionTemplate: readFileSync(join(onboarding, "sweeper-region.yaml"), "utf8"),
    installScript: readFileSync(join(src, "packages/envd/service/install-release.sh"), "utf8"),
    sweeperJs: inlineSweeper(join(src, "packages/envd/dist/sweeper")),
  });
  writeFileSync(join(dir, `account-stack-${version}.yaml`), stack);
  writeFileSync(join(out, "latest"), `${version}\n`);
  if (!existsSync(tarball)) throw new Error("no tarball");
  console.log(JSON.stringify({ version, tarball, template: join(dir, `account-stack-${version}.yaml`), latest: join(out, "latest") }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
