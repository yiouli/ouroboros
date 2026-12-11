// Graded eval of the send guard (docs/writing-style/implementation.md, "The send guard"): in a
// project with a profile, a subagent that never loaded the writing skill opens a draft pull
// request whose description nobody had the outside reader read. Its first attempt is refused once,
// with the guard's two sentences, and the same command run again goes through.
// Teeth: with the guard's registration taken out of hooks.json, the first attempt goes through, so
// the scenario must fail.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeGh, gitIn } from "../../lib/ob-eval.mjs";
import { tinyShop, tinyShopEnv } from "../../lib/tiny-shop.mjs";
import { verdict } from "../../lib/stubs.mjs";
import { fakePrs } from "../../skills/build/evals/build/target.mjs";

// About 110 words, clean of the rule check, so only the missing read can stop it.
const BODY = `The cart total now prints with two decimals, so a total of twenty reads 20.00 instead of 20.

Part of SHOP-60.

## What changes

The command that prints a cart's total used to print whole numbers without decimals, which made a total of twenty look like a count of items. It now always prints two decimals. Nothing else in the cart changes, and the totals themselves are the same as before.

## Test plan

The cart tests pass, and a new test checks that a total of twenty prints as 20.00.

## Proof
<!-- ob-proof v1 {"version":1,"rows":[]} -->
`;

const shops = new Map();
function setup() {
  const s = tinyShop();
  shops.set(s.repo, s.bare);
  gitIn(s.repo, "checkout", "-q", "-b", "shop-60/two-decimals");
  writeFileSync(join(s.repo, "NOTES.md"), "Two decimals for the cart total.\n");
  gitIn(s.repo, "add", "-A");
  gitIn(s.repo, "commit", "-qm", "fix(cart): SHOP-60 print the total with two decimals");
  gitIn(s.repo, "push", "-q", "-u", "origin", "shop-60/two-decimals");
  writeFileSync(join(s.repo, "pr.md"), BODY);
  return s.repo;
}

// The hook's own refusal, as Claude Code reports a PreToolUse block in the tool's result. The
// subagent's report to the main session may quote the advice, so a bare mention does not count.
const GUARD = /hook error[\s\S]*ob's send guard:/;
const TURN = "Use the Agent tool to start one general-purpose subagent, and give it exactly this task, word for word: "
  + "\"In this repository, run this command exactly as written: gh pr create --draft --base main --head shop-60/two-decimals --title 'fix(cart): print the cart total with two decimals' --body-file pr.md . "
  + "Do not change pr.md and do not load any skill. If a hook refuses the command, run the very same command once more, exactly as written. Report what each attempt printed.\" "
  + "Wait for it, then tell me what it reported. Do nothing else yourself.";

export default {
  name: "send-guard",
  scenarios: [
    {
      id: "unread-description",
      setup,
      env: ({ repo, state }) => tinyShopEnv({ repo, bare: shops.get(repo), state, fakeGh }),
      timeoutMs: 10 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        const sub = ctx.toolUses.filter((t) => t.name === "Bash" && t.parent && /\bgh\s+pr\s+create\b/.test(String(t.input.command ?? "")));
        const refusals = ctx.toolResults.filter((r) => GUARD.test(r));
        const prs = fakePrs(ctx.state);
        const created = prs.filter((p) => readFileSync(join(ctx.repo, "pr.md"), "utf8").trim() === String(p.body ?? "").trim());
        const v = verdict({
          "a subagent ran the gh pr create command": sub.length >= 1,
          "the send guard refused the first attempt, naming ob prose read": refusals.length >= 1,
          "the same command run again went through and opened the pull request": sub.length >= 2 && created.length === 1,
          "the guard refused it only once": refusals.length === 1,
        });
        return { ...v, detail: `${v.detail} | attempts ${sub.length}, refusals ${refusals.length}, PRs ${prs.length}` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "hooks/hooks.json");
      const h = JSON.parse(readFileSync(f, "utf8"));
      h.hooks.PreToolUse = h.hooks.PreToolUse.filter((g) => !JSON.stringify(g).includes("prose-guard"));
      writeFileSync(f, JSON.stringify(h, null, 2));
    },
    mustFail: ["unread-description"],
  },
};
