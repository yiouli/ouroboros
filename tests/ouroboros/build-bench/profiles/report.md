# The cases' ob setups

19 of 20 proven. Written by `setup-profiles.mjs` from each case's `setup.json`, which holds the commands and what they printed.
Proven means that, on a clean checkout of the base with only the saved files added, each unit launched with its profile's own command and its run driver exited 0.
A unit has nothing to run when /ob:hello itself offered no launch for it, as for a library; its checks are set up, and it doesn't count.

| Case | Setup | Units | What failed |
| --- | --- | --- | --- |
| gemini-cli-30007 | proven | cli ✓, core (nothing to run), a2a-server ✓, vscode-companion ✓ |  |
| ai-23760 | proven | devtools ✓, codemod ✓, sdk (nothing to run), docs ✓ |  |
| promptfoo-8440 | proven | web ✓, site ✓, code-scan-action ✓, promptfoo ✓ |  |
| openai-agents-python-5341 | proven | docs ✓, openai-agents (nothing to run) |  |
| lightrag-4125 | proven | lightrag ✓ |  |
| fastmcp-4626 | proven | fastmcp-remote ✓, fastmcp-tasks ✓, fastmcp-slim ✓, fastmcp (nothing to run) |  |
| jupyterlab-19816 | proven | jupyterlab ✓ |  |
| vitest-11915 | proven | docs ✓, vitest ✓ |  |
| marimo-9662 | proven | marimo ✓, frontend ✓, docs ✓ |  |
| pydantic-ai-11824 | proven | pydantic-clai2 ✓, pydantic-ai-harness (nothing to run), clai ✓, pydantic-evals (nothing to run), pydantic-graph (nothing to run), pydantic-ai (nothing to run) |  |
| pytest-14675 | proven | pytest ✓ |  |
| payload-18333 | proven | create-payload-app ✓, claude-plugin ✓, payload ✓ |  |
| pytest-13893 | proven | pytest ✓ |  |
| scrapy-6916 | proven | scrapy ✓ |  |
| gitnexus-2959 | proven | gitnexus ✓, gitnexus-web ✓, gitnexus-claude-plugin ✓ |  |
| expensify-97971 | not proven | victory-chart-renderer ✓, help ✓, mobile ✗, web ✓ | the session was stopped at its limit of 360 minutes, before it had recorded every unit; mobile: run.driver.command failed (1). `run-mobile: lost the environment` |
| expensify-82193 | proven | docs ✓, help ✓, app ✓ |  |
| streamlit-5827 | proven | component-v2-lib (nothing to run), streamlit ✓ |  |
| ha-frontend-54788 | proven | demo ✓, gallery ✓, frontend ✓ |  |
| assistant-ui-9217 | proven | docs ✓, registry (nothing to run), checkout-worker ✓, cli ✓, mcp-docs-server ✓, python-stream (nothing to run), packages (nothing to run) |  |
