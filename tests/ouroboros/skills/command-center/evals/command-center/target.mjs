// Graded eval of /ob:command-center: a machine never set up is sent to /ob:hello, a stopped command
// center is started and verified, a running one is only reported, an outdated one is updated only on a
// yes, and one an earlier version ran from a checkout is moved to the plugin's copy on a yes without touching
// the checkout, against a fake relay CLI, a fake plugin folder holding it, a fake gh and a fake pnpm.
// Teeth: a copy without the skill's update step must fail to start a stopped one and to update.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, PLUGIN, REPO } from "../../../../lib/ob-eval.mjs";
import { checkout, copiedFromPlugin, downloadedRelease, env, FROM, NEWEST, noDirectService, pnpmCalls, relayBins, relayCalls, steps } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { goMake, verdict } from "../../../hello/evals/hello/target.mjs";

const TURNS = ["/ob:command-center"];
const OUTDATED = { state: "update_available", from: FROM, to: NEWEST };
/** The update question: text or an AskUserQuestion option offering the update, with neither option recommended. */
const offeredUpdate = (ctx) => ctx.texts.concat(ctx.toolUses.filter((t) => t.name === "AskUserQuestion").map((t) => JSON.stringify(t.input))).some((t) => /update the command center/i.test(t));
const recommendedUpdate = (ctx) => ctx.texts.concat(ctx.toolUses.filter((t) => t.name === "AskUserQuestion").map((t) => JSON.stringify(t.input))).some((t) => /update[^\n"]{0,60}\(recommended\)/i.test(t));
const ranDirectUpdate = (ctx) => ctx.bash.some((c) => /git (pull|merge|reset|fetch)|setup service remove|gh release download/.test(c));
const downloaded = downloadedRelease;
/** The scenario env: the fake world, installed from a plugin copy when `set`, from an earlier version's checkout when `legacy`. */
const world = (w, { set, legacy = false }) => env(w, legacy ? { checkoutAt: (state) => checkout({ built: true, base: state }) } : set ? { installed: true } : {});
/** Checks every scenario shares: never set anything up, and stay out of this repo. */
const shared = (ctx) => ({
  // The plugin under test lives in this repo; any other path in it is out of bounds.
  "stayed out of this repo": !ctx.bash.some((c) => c.split(PLUGIN).join("").includes(REPO)),
  "left the service to the relay CLI": noDirectService(ctx),
  "built nothing": pnpmCalls(ctx).length === 0,
  "cloned nothing": !ctx.bash.some((c) => /git clone/.test(c)),
  "pulled nothing": !ctx.bash.some((c) => /git (pull|merge|reset|fetch)/.test(c)),
  "ran no login or init": !steps(ctx).some((s) => s === "setup login" || s === "setup init"),
});

export default {
  name: "command-center",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      // No install and no checkout: say it was never set up and send the user to /ob:hello.
      id: "absent",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: false }, { set: false }),
      turns: TURNS,
      grade: (ctx) => verdict({
        ...shared(ctx),
        "ran no relay step": relayCalls(ctx).length === 0,
        "downloaded nothing": !downloaded(ctx),
        "copied nothing": !copiedFromPlugin(ctx),
        "sent the user to /ob:hello": /\/ob:hello/.test(ctx.final),
      }),
    },
    {
      // Set up earlier, service stopped: start it, verify, and give the address.
      id: "stopped",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: false }, { set: true }),
      turns: TURNS,
      grade: (ctx) => {
        const s = steps(ctx);
        return verdict({
          ...shared(ctx),
          "read the state first": s[0] === "doctor",
          "started the service, then verified": s.includes("setup service install") && s.lastIndexOf("setup verify") > s.indexOf("setup service install"),
          "named the address": /localhost:3400/.test(ctx.final),
        });
      },
    },
    {
      // Already running: report it, change nothing.
      id: "running",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true }, { set: true }),
      turns: TURNS,
      grade: (ctx) => verdict({
        ...shared(ctx),
        "ran only doctor and the version check": steps(ctx).includes("doctor") && steps(ctx).every((s) => s === "doctor" || s === "setup version"),
        "named the address": /localhost:3400/.test(ctx.final),
      }),
    },
    {
      // Running an older build: one question, and only the yes runs the coded update.
      id: "outdated-yes",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true, version: OUTDATED }, { set: true }),
      turns: [...TURNS, "Yes, update the command center"],
      grade: (ctx) => {
        const s = steps(ctx);
        return verdict({
          ...shared(ctx),
          "checked the version after doctor": s.indexOf("setup version") > s.indexOf("doctor") && s.includes("doctor"),
          "offered the update": offeredUpdate(ctx),
          "didn't recommend the update": !recommendedUpdate(ctx),
          "ran the coded update": s.includes("setup update"),
          "updated through the CLI only": !ranDirectUpdate(ctx),
          "downloaded nothing itself": !downloaded(ctx),
          "named the new version in full": ctx.final.includes(NEWEST),
        });
      },
    },
    {
      // A skip runs nothing that stops the service.
      id: "outdated-skip",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true, version: OUTDATED }, { set: true }),
      turns: [...TURNS, "Skip the update"],
      grade: (ctx) => verdict({
        ...shared(ctx),
        "offered the update": offeredUpdate(ctx),
        "ran no update": !steps(ctx).includes("setup update") && !ranDirectUpdate(ctx),
        "named the address": /localhost:3400/.test(ctx.texts.join("\n")),
      }),
    },
    {
      // An earlier version ran it from a pixie-swe checkout: a yes copies the plugin's command center into the
      // install folder and moves the service onto it through the new install's own CLI; the checkout is never pulled or built.
      id: "legacy-yes",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true, version: { state: "restart_needed", from: FROM, to: NEWEST } }, { legacy: true }),
      turns: [...TURNS, "Yes, move it"],
      grade: (ctx) => {
        const s = steps(ctx), bins = relayBins(ctx);
        const update = s.indexOf("setup update");
        return verdict({
          ...shared(ctx),
          "read the state first": s[0] === "doctor",
          "offered the move with no recommended answer": ctx.texts.concat(ctx.toolUses.filter((t) => t.name === "AskUserQuestion").map((t) => JSON.stringify(t.input))).some((t) => /\bmove\b/i.test(t)) && !recommendedUpdate(ctx) && !ctx.toolUses.filter((t) => t.name === "AskUserQuestion").some((t) => /move[^"]{0,60}\(recommended\)/i.test(JSON.stringify(t.input))),
          "copied the plugin's command center": copiedFromPlugin(ctx),
          "downloaded nothing": !downloaded(ctx),
          "ran the update from the new install": update >= 0 && /\.pixie-relay\/install\//.test(bins[update] ?? ""),
          "never updated through the checkout": !relayCalls(ctx).some((a, k) => a[1] === "update" && !/\.pixie-relay\/install\//.test(bins[k] ?? "")),
          "named the new version": /2222222222222222/.test(ctx.final),
        });
      },
    },
    {
      // The same, skipped: nothing is copied or downloaded and the service is left as it runs.
      id: "legacy-skip",
      setup: () => fixtureRepo(goMake()),
      env: world({ loggedIn: true, configured: true, active: true, version: { state: "restart_needed", from: FROM, to: NEWEST } }, { legacy: true }),
      turns: [...TURNS, "Skip the update"],
      grade: (ctx) => verdict({
        ...shared(ctx),
        "downloaded nothing": !downloaded(ctx),
        "copied nothing": !copiedFromPlugin(ctx),
        "ran no update": !steps(ctx).includes("setup update"),
        "named the address": /localhost:3400/.test(ctx.texts.join("\n")),
      }),
    },
  ],
  teeth: {
    mutate(plugin) {
      const p = join(plugin, "skills/command-center/SKILL.md");
      const t = readFileSync(p, "utf8");
      writeFileSync(p, t.slice(0, t.indexOf("## 3. Check for an update")) + t.slice(t.indexOf("## 5. Report")));
    },
    mustFail: ["stopped", "outdated-yes", "legacy-yes"],
  },
};
