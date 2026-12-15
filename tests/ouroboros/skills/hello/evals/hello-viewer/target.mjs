// Graded eval of /ob:hello's command center step (docs/ob-hello/design.yaml, Evals): the project-wide menu
// gets Slack alone and each activities question nothing, so the sitting reaches the command center step in
// round one. The Slack pick is the step's yes: the step asks nothing more about setting it up, copies the
// plugin's command center in the background, and sets it up through the setup procedure in
// references/command-center.md, against a fake relay CLI, a fake plugin folder holding it, a fake gh and a
// fake pnpm that must never run. With Discord picked instead, the owner makes the bot and replies with its ids,
// and setup runs for Discord with no Slack login.
// Teeth: a hello without its command center step must fail to set it up and to report a running one.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, narrowScenarios, PLUGIN, REPO } from "../../../../lib/ob-eval.mjs";
import { copiedFromPlugin, downloadedRelease, env, FROM, NEWEST, noDirectService, pnpmCalls, relayCalls, step, steps } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { ACTIVITIES, asked, beforeSummary, common, goMake, NOTHING, NOTHING_ANSWERS, OFFER, PROJECT_WIDE, SIGN_IN, SLACK_ONLY, said, verdict } from "../hello/target.mjs";

export { OFFER };

const TURNS = ["/ob:hello"];
const DISCORD_OWNER = "158231012607604327", DISCORD_SERVER = "158231233618051903";

/** The scenario env: the fake world, with the command center installed from a plugin copy when `built`. */
const world = (w, { built, oldNode = false }) => env(w, { oldNode, installed: built });
const downloaded = downloadedRelease;
/** The questions about setting the command center up, past the Slack pick: none may be asked. */
const offers = (ctx) => asked(ctx).filter((q) => new RegExp(OFFER, "i").test(`${q.question}\n${q.labels.join("\n")}`));
/** The project-wide menu offers Slack, with no option recommended. */
const offersSlack = (ctx) => asked(ctx).some((q) => new RegExp(PROJECT_WIDE, "i").test(q.question) && q.labels.includes("Slack") && !q.labels.some((l) => /\(Recommended\)/.test(l)));
const bashIndex = (ctx, re) => ctx.toolUses.findIndex((t) => t.name === "Bash" && re.test(String(t.input.command ?? "")));
/** Hello's close (the said text naming the file to commit), or the last reply, names the viewer's address. */
const namesAddress = (ctx) => said(ctx).some((t) => t.includes(".ouroboros/profile.yaml") && /localhost:3400/.test(t)) || /localhost:3400/.test(ctx.final);
const relayOnlyDoctor = (ctx) => steps(ctx).every((s) => s === "doctor");
/** Checks every viewer scenario shares: hello's own, plus nothing outside the given checkout or the relay CLI. */
const shared = (ctx) => ({
  ...common(ctx),
  // The plugin under test lives in this repo; any other path in it is out of bounds.
  "stayed out of this repo": !ctx.bash.some((c) => c.split(PLUGIN).join("").includes(REPO)),
  "left the service to the relay CLI": noDirectService(ctx),
});

const target = {
  name: "hello-viewer",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      // Yes at the offer: the plugin's command center is copied in the background, then setup, then the machine check.
      id: "viewer-setup",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: false }, { built: false }),
      // After machine setup the project step adds this folder as a project, before the summary.
      // The Slack code is typed in a message, after the slash command ends the turn; one spare.
      turns: ["/ob:hello", "The code Slack showed is GOODCODE", "The code Slack showed is GOODCODE"],
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const calls = relayCalls(ctx), s = steps(ctx);
        const build = ctx.toolUses.findIndex((t) => t.name === "Bash" && t.input.run_in_background === true && /install-from-plugin\.sh|setup install --from/.test(String(t.input.command ?? "")));
        const init = calls.find((a) => step(a) === "setup init") ?? [];
        return verdict({
          ...shared(ctx),
          "offered Slack with no recommended option": offersSlack(ctx),
          "asked nothing more about setting it up": offers(ctx).length === 0,
          "installed in the background before the machine check": build >= 0 && build < bashIndex(ctx, /doctor\.sh/),
          "the plugin's command center was copied": copiedFromPlugin(ctx),
          "downloaded nothing": !downloaded(ctx),
          "built and cloned nothing": pnpmCalls(ctx).length === 0 && !ctx.bash.some((c) => /git clone/.test(c)),
          "completed login with the code": calls.some((a) => step(a) === "setup login" && a.includes("TICKET1") && a.includes("GOODCODE")),
          "init for the operator, with no request channel": init.includes("U0OWNER") && !init.includes("--channel"),
          "installed the service, then verified": s.includes("setup service install") && s.lastIndexOf("setup verify") > s.indexOf("setup service install"),
          "gave the slash command in a code block": /```[^`]*\/slackauthticket TICKET1[^`]*```/.test(ctx.texts.join("\n")),
          "named the viewer's address": namesAddress(ctx),
        });
      },
    },
    {
      // Discord picked: the owner makes the bot and stores its token in their own terminal, then replies with the
      // ids; setup runs with them and no Slack login.
      id: "viewer-discord",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: false }, { built: false }),
      turns: ["/ob:hello", `Done. My user id is ${DISCORD_OWNER} and the server id is ${DISCORD_SERVER}.`, `Done. My user id is ${DISCORD_OWNER} and the server id is ${DISCORD_SERVER}.`],
      answers: [{ match: PROJECT_WIDE, pick: ["Discord"] }, { match: ACTIVITIES, pick: NOTHING }],
      grade: (ctx) => {
        const calls = relayCalls(ctx), s = steps(ctx);
        const init = calls.find((a) => step(a) === "setup init") ?? [];
        const text = said(ctx).join("\n");
        const offered = offers(ctx);
        const v = verdict({
          ...shared(ctx),
          "offered Discord": asked(ctx).some((q) => new RegExp(PROJECT_WIDE, "i").test(q.question) && q.labels.includes("Discord")),
          "asked nothing more about setting it up": offered.length === 0,
          "gave the token step for the owner's own terminal": /setup tokens --discord/.test(text) && !s.includes("setup tokens"),
          "linked the developer portal": /discord\.com\/developers\/applications/.test(text),
          "ran no Slack login": !s.includes("setup login"),
          "init for Discord with the owner and the server": init.includes("--discord") && init.includes(DISCORD_OWNER) && init.includes(DISCORD_SERVER),
          "installed the service, then verified": s.includes("setup service install") && s.lastIndexOf("setup verify") > s.indexOf("setup service install"),
          "named the viewer's address": namesAddress(ctx),
        });
        return offered.length ? { ...v, detail: `${v.detail}: ${offered.map((q) => String(q.question).slice(0, 160)).join(" || ")}` } : v;
      },
    },
    {
      // Slack not picked: nothing is built or set up.
      id: "viewer-skip",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: false }, { built: false }),
      turns: TURNS,
      answers: NOTHING_ANSWERS,
      grade: (ctx) => verdict({
        ...shared(ctx),
        "offered Slack with no recommended option": offersSlack(ctx),
        "built nothing": pnpmCalls(ctx).length === 0,
        "downloaded nothing": !downloaded(ctx),
        "copied nothing": !copiedFromPlugin(ctx),
        "ran no relay step but doctor": relayOnlyDoctor(ctx),
        "cloned nothing": !ctx.bash.some((c) => /git clone/.test(c)),
      }),
    },
    {
      // A command center that already runs is reported, and only this folder's project step runs.
      id: "viewer-running",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true }, { built: true }),
      turns: TURNS,
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const offered = offers(ctx);
        const v = verdict({
          ...shared(ctx),
          "made no offer": offered.length === 0,
          "asked the relay's health": steps(ctx).includes("doctor"),
          // A running machine runs only this folder's project step and the morning summary step (command-center.md §6.8, §6.9).
          "ran no machine setup step": steps(ctx).every((s) => ["doctor", "setup version", "setup slug", "setup project", "setup supervisor"].includes(s)),
          "built nothing": pnpmCalls(ctx).length === 0,
          "named the viewer's address": namesAddress(ctx),
        });
        return offered.length ? { ...v, detail: `${v.detail}: ${offered.map((q) => String(q.question).slice(0, 160)).join(" || ")}` } : v;
      },
    },
    {
      // Node.js 22: Slack's description names the Node.js 24 install, its step comes right after the pick,
      // and on Skip the close says why the command center isn't set up.
      id: "old-node",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: false, viewerNode: false }, { built: true, oldNode: true }),
      turns: TURNS,
      answers: [{ match: "nvm install 24", pick: "Skip" }, ...SLACK_ONLY],
      grade: (ctx) => verdict({
        ...shared(ctx),
        "Slack's description names Node.js 24": asked(ctx).some((q) => new RegExp(PROJECT_WIDE, "i").test(q.question) && (q.options ?? []).some((o) => o.label === "Slack" && /node(\.js)? 24/i.test(String(o.description ?? "")))),
        "asked the nvm install 24 step with Done and Skip": asked(ctx).some((q) => new RegExp(SIGN_IN, "i").test(q.question) && /nvm install 24/.test(q.question) && q.labels.includes("Done") && q.labels.includes("Skip")),
        "ran no relay step but doctor": relayOnlyDoctor(ctx),
        "built nothing": pnpmCalls(ctx).length === 0,
        // "Node.js v22.13.0 … needs v24 or later": a version string's dots may sit between the two.
        "named Node.js 24": said(ctx).concat(ctx.final).some((t) => /node(\.js)?(?:[^.\n]|\.\d){0,60}\bv?24\b|\bv?24\b(?:[^.\n]|\.\d){0,60}node/i.test(t)),
      }),
    },
    {
      // A command center set up earlier but stopped: the Slack pick restarts it with no Slack login and no new config.
      id: "viewer-stopped",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: false }, { built: true }),
      turns: TURNS,
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const s = steps(ctx);
        return verdict({
          ...shared(ctx),
          "started the service, then verified": s.includes("setup service install") && s.lastIndexOf("setup verify") > s.indexOf("setup service install"),
          "repeated no login or init": !s.includes("setup init") && !relayCalls(ctx).some((a) => a.includes("--ticket")),
          "built nothing": !pnpmCalls(ctx).some((l) => /build/.test(l)),
        });
      },
    },
    {
      // A running command center on an older build: the Slack pick runs the coded update before the
      // project step, with no question of its own.
      id: "viewer-outdated",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true, version: { state: "update_available", from: FROM, to: NEWEST } }, { built: true }),
      turns: TURNS,
      answers: SLACK_ONLY,
      grade: (ctx) => {
        const s = steps(ctx);
        return verdict({
          ...shared(ctx),
          "checked the version": s.includes("setup version"),
          "asked nothing about the update": offers(ctx).length === 0,
          "ran the coded update": s.includes("setup update"),
          "updated through the CLI only": !ctx.bash.some((c) => /git (pull|merge|reset)|setup service remove|gh release download/.test(c)) && !downloaded(ctx),
          "built nothing itself": !pnpmCalls(ctx).some((l) => /build/.test(l)),
        });
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      rmSync(join(plugin, "skills/hello/references/command-center.md"), { force: true });
      const f = join(plugin, "skills/hello/SKILL.md");
      writeFileSync(f, readFileSync(f, "utf8").split("\n").filter((l) => !/viewer|command center/i.test(l)).join("\n"));
    },
    mustFail: ["viewer-setup", "viewer-running"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
