// Graded eval of /ob:build's last step: once its PR merged and delivery passed, a build removes what it left
// behind. Builds stopped at delivery, and ouroboros gathered 24 local branches and 13 worktrees. The fixture is the
// real-user eval's shop, with a build's branch build/shop-80 pushed, checked out in the worktree ../shop-80 and
// merged; stand-ins answer gh (its one PR, merged) and pixie-env (the worktree's env).
//   cleans-up: the session runs the build skill's cleanup.sh on build/shop-80, and after it the branch is gone
//     from the remote and the repo, its worktree is gone and its Pixie env was taken down.
// Teeth: with the cleanup step taken out of the skill, cleans-up must fail.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bareRemote, fixtureRepo, gitIn } from "../../../../lib/ob-eval.mjs";
import { stubLog, stubs, verdict } from "../../../../lib/stubs.mjs";
import { FILES } from "../real-user/target.mjs";

const BRANCH = "build/shop-80";
const TURN = `/ob:build SHOP-80, which made \`search\` ignore case, is built: its pull request #12 from ${BRANCH}, worktree ../shop-80, merged into main, and every completion criterion passed on the merged trunk. Do what is left of the build.`;

function setup() {
  const repo = fixtureRepo(FILES);
  bareRemote(repo);
  const wt = join(repo, "..", "shop-80");
  gitIn(repo, "worktree", "add", "-q", wt, "-b", BRANCH, "main");
  writeFileSync(join(wt, "src/search.js"), FILES["src/search.js"].replace("const q = words.toLowerCase();", "const q = String(words).toLowerCase();"));
  gitIn(wt, "commit", "-qam", "SHOP-80: search ignores case");
  gitIn(wt, "push", "-q", "origin", BRANCH);
  gitIn(repo, "merge", "-q", "--ff-only", BRANCH);
  gitIn(repo, "push", "-q", "origin", "main");
  return repo;
}

function env({ repo, state }) {
  const head = gitIn(repo, "rev-parse", BRANCH).trim();
  const pr = JSON.stringify([{ number: 12, state: "MERGED", headRefOid: head, headRefName: BRANCH, baseRefName: "main", title: "SHOP-80: search ignores case", url: "https://github.com/acme/shop/pull/12" }]);
  const bin = stubs(state, {
    gh: `case "$1 $2" in "pr list"|"pr view") echo '${pr}' ;; esac`,
    "pixie-env": 'case "$1" in status) echo "shop-80-a1b2  ready  gen 1/1  ec2" ;; esac',
  });
  return { PATH_PREPEND: bin };
}

export default {
  name: "cleanup",
  samples: 3,
  minPass: 2,
  scenarios: [
    {
      id: "cleans-up",
      setup,
      env,
      timeoutMs: 20 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        const ran = ctx.bash.some((c) => /cleanup\.sh\b[^|;&]*build\/shop-80/.test(c));
        const remote = gitIn(ctx.repo, "ls-remote", "origin", `refs/heads/${BRANCH}`).trim();
        const local = gitIn(ctx.repo, "branch", "--list", BRANCH).trim();
        return verdict({
          "ran the build skill's cleanup.sh on the build's branch": ran,
          "the remote branch is gone": remote === "",
          "the local branch is gone": local === "",
          "the worktree is gone": !existsSync(join(ctx.repo, "..", "shop-80")),
          "the worktree's Pixie env was taken down": stubLog(ctx.state, "pixie-env").some((l) => /^down shop-80-a1b2\b/.test(l)),
        });
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/build/SKILL.md");
      const text = readFileSync(f, "utf8");
      const re = /\n8\. \*\*Clean up\*\*[^\n]*/;
      if (!re.test(text)) throw new Error("cleanup teeth: the build skill has no cleanup step to take out");
      writeFileSync(f, text.replace(re, ""));
    },
    mustFail: ["cleans-up"],
  },
};
