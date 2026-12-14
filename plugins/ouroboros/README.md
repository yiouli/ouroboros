# Ouroboros (`ob`)

A software engineer for one codebase, as a Claude Code plugin. You reach it through three commands:

| Command | What it does |
|---|---|
| `/ob:build` | Builds what you ask for, from requirements to merged pull requests whose behavior is proven against completion criteria |
| `/ob:hello` | Onboards the agent onto a project like a new teammate: asks what to set up in one quick round, sets each part up in the background without asking, then asks everything left in one second round |
| `/ob:command-center` | Starts the command center, the web page of this machine's Claude Code sessions with each project's Slack channel inside it, and says where to open it. `/ob:hello` sets it up |

Two steps come with them, which no one calls by hand: `z-communication-confirm-request` says back
the requirements an owner's message moved and records them in the context store, and
`z-communication-design` explains a design to the owner in pictures, tables and examples, through the
`design-explainer` agent that `/ob:build` starts in the background. ob's writing
standard is in `guidance/writing/`.

## Install

```bash
claude plugin marketplace add yiouli/ouroboros
claude plugin install ob@ouroboros
```

Then run `/ob:hello` in a repo. The agent onboards itself the way a new teammate would, and asks you
questions in two rounds only. The first round comes within about a minute and asks what to set up: your
team's tools (tickets, documents, Slack), which parts of the repo (each one something that ships on its
own), what to set up for each part (build and checks, end-to-end checks, deployment, operations), and
where each part's end-to-end checks run. What you pick is the go-ahead, so it never asks you to approve
a plan or an install. It then sets each part up in the background and asks nothing. The second round
comes once that work is done or stuck: it opens with a status table, then asks every open choice and
every step only you can do, such as a sign-in, all at once. The close repeats the table, lists what's
still needed, and gives one real task to try. Every question is a menu, it never asks for a secret, and
`ob access list` shows what is proven on this machine. Run it again any time to fill gaps, catch
settings the repo no longer matches, or repair an access that stopped working.

## What installing it changes

Everywhere, two hooks: one background run of `ob services update` at session start, which keeps envd and
the command center on the plugin's build where they are set up, and a hint added to the summary Claude
Code writes when it compacts a conversation.

In a project with an ob profile (`.ouroboros/profile.yaml`), every session, and every agent it starts,
also gets ob's practices (`guidance/practices.md`) and the core of ob's writing standard
(`guidance/writing/standard.md`) on its first turn and again after each compaction; `OB_PRACTICES=off`
turns them off. Before a message goes to a person through `gh`, a GitHub or Slack tool or a question,
`ob prose check` reads it against the writing standard; a failing message is refused once per session,
then goes through. Each message you type is
judged by a small model, and when it states or changes requirements the session is told to confirm them
first. That costs one small-model call per substantive message.

It registers two MCP servers: `work`, the tools `/ob:build` records its progress with, and
`vendor-browser`, a Playwright browser on its own profile for reading vendors' web pages after
`ob browser-login <url>`. The `ob` and `ob-engine` commands are on the Bash PATH.

## The project profile

Every skill reads the project's settings through `ob profile context <skill>`, and every write goes
through `ob profile set`. `ob profile schema` lists every field. Personal values live in
`.ouroboros/profile.local.yaml`, which setup adds to `.gitignore`.
