# ouroboros

TypeScript monorepo (pnpm workspaces, Node ≥ 22.13).

| Package | What it is |
| --- | --- |
| [`command-center`](command-center) | The command center: a web page of this machine's Claude Code sessions in the folders set up as projects, with a Slack channel per project where a dashboard lists them, and a private Slack channel per session. Its settings, setup commands and Slack messenger are in [`command-center/relay`](command-center/relay). Design in [`docs/command-center`](docs/command-center/review.md). |
| [`packages/envd`](packages/envd) | Pixie Environments: a full-stack environment per worktree (local Docker, or an EC2 VM through Pixie's hosted service), with MCP tools so coding agents can run and verify their changes. Design in [`docs/environments`](docs/environments/review.md). Phase 1 is built and verified end to end on local Docker; the hosted acceptance checks cover EC2. |
| [`packages/env-spec`](packages/env-spec) | Compiles a Compose file plus the `x-env` overlay into a runnable environment. Used by envd. |
| [`packages/verify`](packages/verify) | Scenario runners and evidence bundles for verifying a change against a running environment. |

## Setting up the command center

Run `/ob:hello` in Claude Code in a project's folder and say yes to the command center, or follow
**[command-center/relay/README.md → Setup](command-center/relay/README.md#setup)**, which also covers
a manual setup.

## Development

```bash
pnpm install
pnpm build
pnpm test
```
