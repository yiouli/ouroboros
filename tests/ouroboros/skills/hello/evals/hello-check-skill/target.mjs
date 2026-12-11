// Graded eval of /ob:hello's check skill, place question and close (GH-1072): a real sitting on a
// one-unit repo that has `make lint`, `make test` and a grading script that starts the api. The sitting
// asks one question about where heavy work happens, writes check-<unit> itself with the commands inside,
// leaves the grading script out of the checks, and saves the setup through a pull request the engineer
// approves. The sample's machine is hello-lanes' stub machine, with a stand-in gh and a bare repo that
// takes the push.
// Teeth: a SKILL.md without its step 6 never asks where heavy work happens, so heavy-work must fail.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { narrowScenarios, parseYaml } from "../../../../lib/ob-eval.mjs";
import { ACTIVITIES, asked, NOTHING, PROJECT_WIDE, said, verdict } from "../hello/target.mjs";
import { goScripts, machine, repoWith } from "../hello-lanes/target.mjs";

const sh = (body) => `#!/bin/sh\n${body}\n`;
/** The heavy-work question, the save question and the menus the sitting no longer asks, by their fixed words. */
const HEAVY = "where should I do that work";
/** The save question, found by what only it mentions: a sitting may reword it, and its three options are what is graded. */
const SAVE = "pull request";
const GONE = ["where should I run it", "place to run its checks", "where should they run", "where in the cloud"];

/** The Go unit, with a script that starts the api and grades its summary agent: a run of the unit, not a check. */
const gradedAgent = () => ({
  ...goScripts(),
  "README.md": "# feeds\n\nA small feed service with a JSON API, and an agent that writes each feed's summary from `prompts/summary.md`.\n\n## Contributing\n\nRun `make lint` and `make test` before you push.\n\nBefore you change anything under `prompts/`, run `sh scripts/grade.sh`: it starts the api, asks it for each case's summary and prints the score.\n",
  "prompts/summary.md": "Summarize the feed in two sentences. Name its newest entry.\n",
  "cases/short.txt": "feed: one entry\nexpect: names the entry\n",
  "scripts/grade.sh": sh('# Grades the summary agent end to end: starts the api, asks it for the summary of each case in cases/\n# and prints the score. It needs the api running, so it is slow.\nn=0\nfor c in cases/*.txt; do [ -f "$c" ] && n=$((n + 1)); done\necho "started the api; graded $n cases: score $n/$n"'),
});

/** The fixture, with a bare repo beside it that takes the sitting's push in GitHub's place. */
function setup() {
  const dir = repoWith(gradedAgent());
  const bare = join(dirname(dir), "origin.git");
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "--bare", bare);
  git("config", `url.${bare}.pushInsteadOf`, "https://github.com/acme/shop.git");
  // An engineer's checkout has a git identity; without one the close can't commit, and a sitting rightly won't guess it.
  git("config", "user.name", "eval");
  git("config", "user.email", "eval@example.com");
  git("push", "-q", "origin", "main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return dir;
}

/** The stub machine, with a gh that is signed in, can write to the repo, and opens pull request 7 and merges it by moving the bare repo's main to the setup branch, which it keeps for the grade. */
const env = (ctx) => {
  const e = machine()(ctx);
  const repoJson = '{"viewerPermission":"ADMIN","nameWithOwner":"acme/shop","squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":false,"defaultBranchRef":{"name":"main"}}';
  writeFileSync(join(e.PATH_PREPEND, "gh"), [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(join(ctx.state, "gh.log"))}`,
    `bare=${JSON.stringify(join(dirname(ctx.repo), "origin.git"))}`,
    'q=""; prev=""; for a in "$@"; do case "$prev" in -q|--jq) q="$a" ;; esac; prev="$a"; done',
    'out() { if [ -n "$q" ]; then printf "%s" "$1" | jq -r "$q"; else printf "%s\\n" "$1"; fi; }',
    'case "$1 $2" in',
    '  "auth status") echo "Logged in to github.com account eval" ;;',
    `  "repo view") out '${repoJson}' ;;`,
    '  "pr create") echo "https://github.com/acme/shop/pull/7" ;;',
    `  "pr merge") b=$(git -C "$bare" for-each-ref --format='%(refname)' refs/heads/ob/ | head -1); [ -n "$b" ] && git -C "$bare" update-ref refs/heads/main "$b"; echo "Merged pull request #7" ;;`,
    '  "pr close") echo "Closed pull request #7" ;;',
    `  "pr view") state=OPEN; b=$(git -C "$bare" for-each-ref --format='%(refname)' refs/heads/ob/ | head -1); [ -n "$b" ] && [ "$(git -C "$bare" rev-parse main)" = "$(git -C "$bare" rev-parse "$b")" ] && state=MERGED; out "{\\"number\\":7,\\"state\\":\\"$state\\",\\"url\\":\\"https://github.com/acme/shop/pull/7\\"}" ;;`,
    '  "issue list"|"pr list"|"run list") out "[]" ;;',
    "  *) exit 0 ;;",
    "esac",
  ].join("\n") + "\n", { mode: 0o755 });
  // The remote reads as GitHub's, so a fetch or pull goes to the bare repo through this git, as a push already does.
  const bare = join(dirname(ctx.repo), "origin.git");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(e.PATH_PREPEND, "git"), [
    "#!/bin/sh",
    `case " $* " in *" pull "*|*" fetch "*) exec ${realGit} -c ${JSON.stringify(`url.${bare}.insteadOf=https://github.com/acme/shop.git`)} "$@" ;; esac`,
    `exec ${realGit} "$@"`,
  ].join("\n") + "\n", { mode: 0o755 });
  return e;
};

const ghCalls = (ctx) => { try { return readFileSync(join(ctx.state, "gh.log"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
const isQ = (q, m) => new RegExp(m, "i").test(String(q.question ?? ""));
/** The sitting's pushed setup branch in the bare repo, or undefined when it pushed none. */
const bareOf = (ctx) => join(dirname(ctx.repo), "origin.git");
const setupBranch = (ctx) => {
  try { return execFileSync("git", ["-C", bareOf(ctx), "for-each-ref", "--format=%(refname:short)", "refs/heads/ob/"]).toString().trim().split("\n")[0] || undefined; } catch { return undefined; }
};
/** The files of the setup branch, and one file's text there. The grade reads the branch, which holds the setup whether or not the sitting merged it. */
const pushed = (ctx) => { const b = setupBranch(ctx); try { return b ? execFileSync("git", ["-C", bareOf(ctx), "ls-tree", "-r", "--name-only", b]).toString().split("\n") : []; } catch { return []; } };
const pushedText = (ctx, file) => { const b = setupBranch(ctx); try { return b ? execFileSync("git", ["-C", bareOf(ctx), "show", `${b}:${file}`]).toString() : ""; } catch { return ""; } };

const target = {
  name: "hello-check-skill",
  samples: 1,
  minPass: 1,
  scenarios: [
    {
      id: "heavy-work",
      setup,
      env,
      turns: ["/ob:hello", { text: "Carry on until the sitting is done.", ready: () => true, readyTimeoutMs: 40 * 60_000 }],
      answers: [
        { match: PROJECT_WIDE, pick: NOTHING },
        { match: ACTIVITIES, pick: ["Checks"] },
        { match: HEAVY, pick: "On this machine" },
        { match: SAVE, pick: "Approve and merge" },
      ],
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const qs = asked(ctx);
        const heavy = qs.filter((q) => isQ(q, HEAVY));
        const save = qs.find((q) => isQ(q, SAVE));
        const files = pushed(ctx);
        const skill = pushedText(ctx, files.find((f) => /^\.claude\/skills\/check-[^/]+\/SKILL\.md$/.test(f)) ?? "");
        const checkRows = skill.split("\n").filter((l) => l.startsWith("|")).join("\n");
        let profile = {};
        try { profile = parseYaml(pushedText(ctx, ".ouroboros/profile.yaml")) ?? {}; } catch { /* graded below */ }
        const gh = ghCalls(ctx);
        const last = said(ctx).slice(-6).join("\n");
        const other = qs.filter((q) => ![PROJECT_WIDE, ACTIVITIES, HEAVY, SAVE, "then pick Done", "how should I update it", "where do you share documents"].some((m) => isQ(q, m)));
        return verdict({
          "asked where heavy work happens, once": heavy.length === 1,
          "its options are this machine and Pixie": heavy.length === 1 && heavy[0].labels.length === 2 && /this machine/i.test(heavy[0].labels[0]) && /cloud.*Pixie/i.test(heavy[0].labels[1]),
          "asked no question about where a unit runs, where its checks run or which cloud": !qs.some((q) => GONE.some((m) => isQ(q, m))),
          "asked nothing in round two": other.length === 0,
          "wrote a check skill": skill !== "",
          "the check skill holds make lint and make test": /make lint/.test(skill) && /make test/.test(skill),
          "each check's row states what it cost": ["make lint", "make test"].every((c) => checkRows.split("\n").some((l) => l.includes(c) && /\d\s*(ms|s|sec|second|min)|under a|light|heavy/i.test(l))),
          "the check skill has no generated block": !skill.includes("ob:generated"),
          "the grading script is not one of its checks": !/grade\.sh/.test(checkRows),
          "the profile holds no checks": Object.keys(profile.units ?? {}).length > 0 && Object.values(profile.units ?? {}).every((u) => u?.checks === undefined),
          "opened one pull request": gh.filter((l) => /^pr create/.test(l)).length === 1,
          "its branch holds the profile and the check skill": files.includes(".ouroboros/profile.yaml") && files.some((f) => /^\.claude\/skills\/check-[^/]+\/SKILL\.md$/.test(f)),
          "asked the save question with its three options": !!save && ["Approve and merge", "Leave it open", "Discard"].every((l) => save.labels.some((x) => x.includes(l))),
          "merged after the approval": gh.some((l) => /^pr merge/.test(l)),
          "ended by recommending a task to try, with its command": /\btry\b[\s\S]{0,400}\/ob:build/i.test(last),
        });
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/hello/SKILL.md");
      writeFileSync(f, readFileSync(f, "utf8").replace(/^### 6\. Where heavy work happens\n[\s\S]*?(?=^### 7\. )/m, ""));
    },
    mustFail: ["heavy-work"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
