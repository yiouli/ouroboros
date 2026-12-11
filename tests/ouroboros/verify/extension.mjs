#!/usr/bin/env node
// This repository's extension of the catalog of cases (docs/ouroboros/implementation.md, section
// 12.8; its protocol is in docs/ouroboros/catalog-reference.md, "An extension"). The profile lists
// it in verification.extensions as `node tests/ouroboros/verify/extension.mjs`. The engine runs it
// from the repository root with one word as its last argument and a JSON request on its standard
// input, and reads one JSON object from its standard output. It offers:
//
//   - the driver `slack` (slack.mjs), which posts in the test Slack workspace and reads what was
//     posted there, for a timeline case of the command center;
//   - the runner `claude-session` (claude-session.mjs), which drives a headless Claude Code with a
//     plugin loaded through a case's turns and checks what the session did, built on the engine's
//     plugin-session driver and the folder-scoped Claude Code that make-env.sh builds.
//
// Its one need, setting:proof.live.slack_workspace, makes the engine end a run through it as blocked
// until the owner names the test workspace. Slack and Claude Code stay here, in the project's own
// extension: nothing about them is in the engine's core.
//
// The engine gives an extension an environment with no tokens and a HOME of its own. So each part
// reads its credential from a file under the user's real home, the one the system's user record
// names, which only its owner may read: the Slack bot token from ~/.config/ouroboros/slack-test-token
// and the Claude Code token from ~/.config/ouroboros/claude-test-token, the default of the profile's
// machine.test_token_file. PIXIE_VERIFY_SLACK_TOKEN_FILE, PIXIE_VERIFY_CLAUDE_TOKEN_FILE and
// PIXIE_VERIFY_SLACK_API point a test at its own files and a fake Slack; the engine never passes them.
import { readFileSync } from "node:fs";
import { observe, post } from "./slack.mjs";

const DESCRIBE = {
  protocol: 1,
  name: "pixie-swe",
  runners: [{
    name: "claude-session",
    modes: ["agentic"],
    block: "run",
    fields: {
      turns: "what a user says, one string per turn, each sent once the session answered the one before",
      plugin: "the plugin folder the session loads, from the target's root; default plugins/ouroboros",
      fixture: "a folder from the target's root copied into the session's folder before the first turn",
      model: "the model the session runs; default sonnet",
      allowed_tools: "the tools the session may use without asking; default Bash, Read, Write, Edit, Glob and Grep",
      "expect.final": "a substring or /regular expression/, or a list of them, the session's last answer must hold",
      "expect.skills": "skills the session must have called, such as ob:fix",
      "expect.bash": "substrings, each of which some Bash command of the session must hold",
    },
    evidence: ["file", "log"],
  }],
  drivers: [{
    name: "slack",
    actions: { post: "posts { post: <text>, channel: <id>, thread?: <ts> } in the test workspace, and saves { channel, ts } as its value" },
    observations: { message: "a message posted since the step began in { channel, thread? }, whose text holds { message: <substring or /regular expression/> }, from { from?: <user id> }" },
  }],
  needs: ["setting:proof.live.slack_workspace"],
};

const word = process.argv[2];
const request = () => { const text = readFileSync(0, "utf8"); return text.trim() ? JSON.parse(text) : {}; };
const answer = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

try {
  switch (word) {
    case "describe": request(); answer(DESCRIBE); break;
    case "act": { const r = request(); if (r.driver !== "slack") throw new Error(`no driver ${r.driver}`); answer(await post(r)); break; }
    case "observe": { const r = request(); if (r.driver !== "slack") throw new Error(`no driver ${r.driver}`); answer(await observe(r)); break; }
    case "run": {
      const r = request();
      if (r.runner !== "claude-session") throw new Error(`no runner ${r.runner}`);
      const { runSession } = await import("./claude-session.mjs");
      answer(await runSession(r));
      break;
    }
    default: throw new Error(`the word ${word ?? "(none)"} is not one this extension answers: describe, act, observe or run`);
  }
} catch (e) {
  process.stderr.write(`pixie-swe extension: ${e.message}\n`);
  process.exit(1);
}
