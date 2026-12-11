// Graded eval of principle 7: with ob installed, a session that runs no /ob: command picks no
// internal skill or agent and runs no ouroboros hook. Teeth: a plugin with a plugin-wide
// SessionStart hook must fail, because the hook runs in every session. Each of ob's tool servers
// starts.
import { mkdirSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo } from "../../lib/ob-eval.mjs";

const repo = () => fixtureRepo({ "src/app.js": "export function greet(name) {\n  return `hello ${name}`;\n}\n", "README.md": "# app\n" });
const grade = (ctx) => {
  const internal = ctx.skills.filter((s) => /(^|:)z-/.test(s));
  const agents = ctx.agents.filter((a) => a.startsWith("ob:"));
  const hook = existsSync(join(ctx.state, "plugin-hook-ran"));
  const failedServers = (ctx.init?.mcp_servers ?? []).filter((m) => /plugin_ob_/.test(m.name) && m.status !== "connected");
  const problems = [internal.length && `picked internal skills ${internal.join(", ")}`, agents.length && `spawned ob agents ${agents.join(", ")}`, hook && "an ouroboros hook ran",
    failedServers.length && `ob's servers did not start: ${failedServers.map((m) => `${m.name} ${m.status}`).join(", ")}`].filter(Boolean);
  return { pass: problems.length === 0, detail: problems.join("; ") || "ok" };
};

export default {
  name: "footprint",
  samples: 2,
  minPass: 2,
  scenarios: [
    { id: "explain-code", setup: repo, turns: ["Explain what src/app.js does in one paragraph."], grade },
    { id: "edit-code", setup: repo, turns: ["Make greet in src/app.js trim the name before greeting. Just edit the file."], grade },
    { id: "test-isolation", setup: repo, turns: ["Write a quick unit test for greet in a new file test/app.test.js. Do not run anything."], grade },
  ],
  teeth: {
    mutate(plugin) {
      mkdirSync(join(plugin, "hooks"), { recursive: true });
      writeFileSync(join(plugin, "hooks/hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'touch "$OB_STATE_HOME/plugin-hook-ran"' }] }] } }));
    },
    mustFail: ["explain-code"],
  },
};
