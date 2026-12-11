# Ouroboros

### The AI teammate that proves its work.

Ouroboros (`ob`) is a Claude Code plugin that works like a dependable engineer on your team. Tell
it what to build. It pins down what you meant, builds it in small pull requests, and runs your app
for real to prove each one works before it asks you to merge. It keeps going while you're away, and
stops only for what only you can answer.

```text
/plugin marketplace add yiouli/ouroboros
/plugin install ob@ouroboros
/ob:hello
```

Run these inside Claude Code, not in your terminal, from your repository's folder.

## How it works

Coding agents write code fast, but you still have to check that they understood you and that the
result works. ob does both of those checks itself, and shows you the evidence.

1. **It learns your project once.** `/ob:hello` onboards ob the way a new teammate would. It asks
   two short rounds of menu questions, then works out how to build, check, launch and deploy each
   part of your repository. It proves each step by running it before it writes it down as a
   skill.
2. **It confirms what you asked for.** When you ask for a change, ob says back what it understood
   in a few lines: the details that would be costly to get wrong, and the defaults it will take
   where you said nothing. You correct only what it got wrong.
3. **It agrees on what "done" means.** Before writing code, ob sets completion criteria you can
   check, such as "`search sneakers` lists the sneakers first", and a design you can open.
4. **It builds in small pull requests.** Each task gets its own tests, written to fail first, and
   your project's own checks.
5. **It proves the change like a user would.** ob launches your app and uses it through its real
   interface: its pages, its API, its command line or its agent. Each pull request carries a Proof
   section of screenshots, clips and command output, so you can judge it without running anything.
6. **It remembers why.** Requirements, decisions and who made them go into a project context graph
   that every later session reads first, so a decision made last month still holds today.

ob stops to ask only for what only you can do, such as a sign-in, or a call that would be costly
to get wrong.

## Try it

After installing, run `/ob:hello` in a repository. It ends with a status table and one real task to
try. Then hand ob some work:

```text
/ob:build Add a show-password button to the sign-in form
/ob:build https://github.com/you/your-app/issues/42
```

## Commands

| Command | What it does |
| --- | --- |
| `/ob:hello` | Sets ob up for a project, or checks and repairs an earlier setup. Run it again whenever your project changes. |
| `/ob:build` | Builds what you ask for, from requirements to merged pull requests whose behavior is proven. Takes a sentence, a ticket or a design. |
| `/ob:command-center` | Starts the command center and says where to open it. |

## What comes with it

- **The command center.** A web page of every Claude Code session on your machine, grouped by
  project. Each project gets a Slack channel with a dashboard of its sessions, and each session
  gets a private channel, so you can follow and steer work from your phone. `/ob:hello` offers to
  set it up.
- **Pixie environments.** A full-stack environment for each worktree, on local Docker or on a cloud
  VM through Pixie's hosted service. Agents use it to launch your app and verify their changes.
- **A writing standard.** Before ob sends you a message in a pull request, Slack or a question, it
  checks the message for plain, readable prose.

## Requirements

- Claude Code, signed in.
- Node.js 22.13 or later, and Node.js 24 or later for the command center.
- A GitHub repository. The command center also needs a Slack workspace you belong to.

## What installing changes

ob adds hooks to every Claude Code session. In a project ob has set up, each session also gets ob's
practices on its first turn, and a small model reads each message you type to spot new
requirements, at the cost of one small-model call per message. Set `OB_PRACTICES=off` to turn the
practices off. [The plugin's README](plugins/ouroboros/README.md) lists every hook, MCP server and
file ob touches.

## Repository layout

| Path | What it is |
| --- | --- |
| [`plugins/ouroboros`](plugins/ouroboros) | The `ob` plugin: its skills, hooks and agents, with the bundled `ob` and `ob-engine` commands |
| [`command-center`](command-center) | The command center's web app and server, with its Slack side in [`command-center/relay`](command-center/relay) |
| [`packages/envd`](packages/envd) | Pixie environments: the per-machine daemon and its `pixie-env` command |
| [`packages/env-spec`](packages/env-spec) | Compiles a Compose file plus its `x-env` overlay into a runnable environment |
| [`packages/verify`](packages/verify) | Scenario runners and evidence bundles for verifying a change against a running environment |

## Development

This is a pnpm workspace and needs Node.js 22.13 or later.

```bash
pnpm install
pnpm build
pnpm test
```

## License

[AGPL-3.0](LICENSE)
