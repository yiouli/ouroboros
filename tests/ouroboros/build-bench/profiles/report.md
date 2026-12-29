# The cases' ob setups

11 of 20 proven. Written by `setup-profiles.mjs` from each case's `setup.json`, which holds the commands and what they printed.
Proven means that, on a clean checkout of the base with only the saved files added, each unit launched with its profile's own command and its run driver exited 0.
A unit has nothing to run when /ob:hello itself offered no launch for it, as for a library; its checks are set up, and it doesn't count.

| Case | Setup | Units | What failed |
| --- | --- | --- | --- |
| gemini-cli-30007 | not proven | cli ✗, core (nothing to run), a2a-server ✗, vscode-companion ✗ | cli: the setup recorded no launch and driver for it; a2a-server: the setup recorded no launch and driver for it; vscode-companion: the setup recorded no launch and driver for it |
| ai-23760 | not proven | devtools ✓, codemod ✓, sdk (nothing to run), docs ✗ | docs: the setup recorded no launch and driver for it |
| promptfoo-8440 | not proven | web ✓, site ✓, code-scan-action ✗, promptfoo ✓ | code-scan-action: the setup recorded no launch and driver for it |
| openai-agents-python-5341 | proven | docs ✓, openai-agents (nothing to run) |  |
| lightrag-4125 | not proven | lightrag ✗ | lightrag: run.driver.command failed (3). `run-lightrag: the pages work, but no document was tried; screenshots in /tmp/run-lightrag-shots/drive-1798269618-19740` |
| fastmcp-4626 | proven | fastmcp-remote ✓, fastmcp-tasks ✓, fastmcp-slim ✓, fastmcp (nothing to run) |  |
| jupyterlab-19816 | proven | jupyterlab ✓ |  |
| vitest-11915 | proven | docs ✓, vitest ✓ |  |
| marimo-9662 | proven | marimo ✓, frontend ✓, docs ✓ |  |
| pydantic-ai-11824 | not proven | pydantic-clai2 ✗, pydantic-ai-harness (nothing to run), clai ✗, pydantic-evals ✗, pydantic-graph ✗, pydantic-ai (nothing to run) | pydantic-clai2: the setup recorded no launch and driver for it; clai: the setup recorded no launch and driver for it; pydantic-evals: the setup recorded no launch and driver for it; pydantic-graph: the setup recorded no launch and driver for it |
| pytest-14675 | proven | pytest ✓ |  |
| payload-18333 | not proven | create-payload-app ✓, claude-plugin ✗, payload ✓ | claude-plugin: the setup recorded no launch and driver for it |
| pytest-13893 | proven | pytest ✓ |  |
| scrapy-6916 | proven | scrapy ✓ |  |
| gitnexus-2959 | not proven | gitnexus ✓, gitnexus-web ✓, gitnexus-claude-plugin ✗ | gitnexus-claude-plugin: the setup recorded no launch and driver for it |
| expensify-97971 | not proven | victory-chart-renderer ✗, help ✓, mobile ✗, web ✗ | the session was stopped at its limit of 360 minutes, before it had recorded every unit; victory-chart-renderer: the setup recorded no launch and driver for it; mobile: the setup recorded no launch and driver for it; web: the setup recorded no launch and driver for it |
| expensify-82193 | not proven | docs ✓, help ✓, app ✗ | app: the setup recorded no launch and driver for it |
| streamlit-5827 | proven | component-v2-lib (nothing to run), streamlit ✓ |  |
| ha-frontend-54788 | proven | demo ✓, gallery ✓, frontend ✓ |  |
| assistant-ui-9217 | proven | docs ✓, registry (nothing to run), checkout-worker ✓, cli ✓, mcp-docs-server ✓, python-stream (nothing to run), packages (nothing to run) |  |
