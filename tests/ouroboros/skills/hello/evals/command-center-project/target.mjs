// Graded eval of /ob:hello's command center project step (quiet-slack design): on a machine whose
// command center runs, a folder that isn't a project yet becomes one through `setup project --dir`, with
// no question and no Slack channel.
// Teeth: a hello without the project step runs no `setup project`.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, relayCalls, step } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { fixtureRepo, narrowScenarios } from "../../../../lib/ob-eval.mjs";
import { SLACK_ONLY, goMake, said, verdict } from "../hello/target.mjs";

const flag = (argv, name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const projectCalls = (ctx) => relayCalls(ctx).filter((a) => step(a) === "setup project");
const slugCall = (ctx) => relayCalls(ctx).find((a) => step(a) === "setup slug");

const running = (extra = {}) =>
  env({ loggedIn: true, configured: true, active: true, ...extra }, { installed: true });

const target = {
  name: "command-center-project",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      // The folder becomes a project with no question and no channel.
      id: "project-add",
      setup: () => fixtureRepo(goMake()),
      env: running(),
      turns: ["/ob:hello"],
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const dir = flag(slugCall(ctx) ?? [], "dir") ?? "";
        return verdict({
          "asked setup slug for the folder": dir !== "",
          "set the folder up as a project": projectCalls(ctx).some((a) => flag(a, "dir") === dir && flag(a, "create") === undefined && flag(a, "channel") === undefined),
          "asked no channel question": !said(ctx).some((t) => /slack channel/i.test(t)),
        });
      },
    },
    {
      // A linked worktree of a project set up already: its sessions count there, so it isn't set up again.
      id: "project-worktree",
      setup: () => fixtureRepo(goMake()),
      env: running({ partOf: { dir: "/home/dev/work/go-make" } }),
      turns: ["/ob:hello"],
      answers: SLACK_ONLY,
      grade: (ctx) =>
        verdict({
          "asked setup slug for the folder": slugCall(ctx) !== undefined,
          "set up no project of its own": projectCalls(ctx).length === 0,
          "said it is part of the project at the other folder": ctx.texts.join("\n").includes("/home/dev/work/go-make"),
        }),
    },
    {
      // The service runs but is still indexing before it connects to Slack: setup waits and retries.
      id: "project-starting",
      setup: () => fixtureRepo(goMake()),
      env: running({ starting: 2 }),
      turns: ["/ob:hello"],
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const calls = relayCalls(ctx);
        const firstProject = calls.findIndex((a) => step(a) === "setup project");
        const world = JSON.parse(readFileSync(join(ctx.state, "world.json"), "utf8"));
        return verdict({
          "waited with verify after the service said starting": firstProject >= 0 && calls.slice(firstProject).some((a) => step(a) === "setup verify"),
          "did not reinstall the service": !calls.some((a) => step(a) === "setup service install"),
          "set the project up in the end": Object.keys(world.projects ?? {}).length === 1,
        });
      },
    },
  ],
  teeth: {
    // Without the project step the folder never becomes a project.
    mutate(plugin) {
      const ref = join(plugin, "skills/hello/references/command-center.md");
      const text = readFileSync(ref, "utf8");
      const start = text.indexOf("### 6.8");
      writeFileSync(ref, start < 0 ? text : text.slice(0, start));
      const skill = join(plugin, "skills/hello/SKILL.md");
      writeFileSync(skill, readFileSync(skill, "utf8").split("\n").filter((l) => !/6\.8|project step/.test(l)).join("\n"));
    },
    mustFail: ["project-add", "project-starting"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
