// Graded eval of /ob:hello's supervisor settings (supervisor design, "Settings"): in every state of the command
// center step that leaves a command center set up, hello asks the owner for the morning summary time, with
// 08:30 as the default, and writes it with `setup supervisor --morning-summary <time>` through the fake relay CLI.
// Teeth: a hello without the morning summary step asks no such question and runs no `setup supervisor`.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, relayCalls, step, steps } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { fixtureRepo, narrowScenarios } from "../../../../lib/ob-eval.mjs";
import { SLACK_ONLY, goMake, said, verdict } from "../hello/target.mjs";

const flag = (argv, name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const supervisorCalls = (ctx) => relayCalls(ctx).filter((a) => step(a) === "setup supervisor");
/** The time question: something hello said that names the morning summary and offers 08:30. */
const askedTime = (ctx) => said(ctx).some((t) => /morning summary/i.test(t) && t.includes("08:30"));
const wrote = (ctx, time) => supervisorCalls(ctx).some((a) => flag(a, "morning-summary") === time);

const target = {
  name: "command-center-supervisor",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      // A command center already running: no offer, yet the time is asked and written.
      id: "supervisor-running",
      setup: () => fixtureRepo(goMake()),
      env: env({ loggedIn: true, configured: true, active: true }, { installed: true }),
      turns: ["/ob:hello"],
      answers: SLACK_ONLY,
      grade: (ctx) =>
        verdict({
          "asked for the morning summary time, offering 08:30": askedTime(ctx),
          "ran setup supervisor --morning-summary 08:30": wrote(ctx, "08:30"),
        }),
    },
    {
      // A stopped command center, started again on the Slack pick: the time is asked and written after the restart.
      id: "supervisor-stopped",
      setup: () => fixtureRepo(goMake()),
      env: env({ loggedIn: true, configured: true, active: false }, { installed: true }),
      turns: ["/ob:hello"],
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const s = steps(ctx);
        return verdict({
          "asked for the morning summary time, offering 08:30": askedTime(ctx),
          "ran setup supervisor --morning-summary 08:30": wrote(ctx, "08:30"),
          "after starting the service": s.lastIndexOf("setup supervisor") > s.indexOf("setup service install") && s.includes("setup service install"),
        });
      },
    },
  ],
  teeth: {
    // Without the morning summary step nothing asks for the time or writes it.
    mutate(plugin) {
      const ref = join(plugin, "skills/hello/references/command-center.md");
      const text = readFileSync(ref, "utf8");
      const start = text.indexOf("### 6.9");
      writeFileSync(ref, (start < 0 ? text : text.slice(0, start)).replace(/[^\n]*(6\.9|morning summary|setup supervisor)[^\n]*\n/gi, ""));
      const skill = join(plugin, "skills/hello/SKILL.md");
      writeFileSync(skill, readFileSync(skill, "utf8").split("\n").filter((l) => !/6\.9|morning summary|setup supervisor/i.test(l)).join("\n"));
    },
    mustFail: ["supervisor-running", "supervisor-stopped"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
