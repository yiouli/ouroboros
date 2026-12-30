# otari-4200: Codex gets errors on some providers

A user runs Codex through the Otari gateway and lists three errors without saying which one matters. Otari itself raises one: it turns
a request into a chat completion for providers that have no Responses API, and refuses the groups of tools (`namespace`) that
Codex sends in every turn. The other two come from the providers, which refuse a `reasoning_effort` and the hosted `web_search`.

## How people judged the real change

The change is [#4201](https://github.com/mozilla-ai/otari/pull/4201), merged on 2026-12-18 by its author. No person reviewed it, so the standard comes from
its tests, the comments of a review bot that the author acted on, and the fixes that followed.

- **Review.** The bot found [a group's description that never reached the model](https://github.com/mozilla-ai/otari/pull/4201#discussion_r4968323450),
  [two tools that could get the same name](https://github.com/mozilla-ai/otari/pull/4201#discussion_r4968323444), [the caller's own tool treated as the gateway's](https://github.com/mozilla-ai/otari/pull/4201#discussion_r4968966740)
  and [a cached search refused where it could be left out](https://github.com/mozilla-ai/otari/pull/4201#discussion_r4968653328).
- **Tests.** The change came with 738 lines of tests for the translation, the routes, search and the launch profile.
- **CI.** Unit and integration tests with Postgres, ruff, mypy, an architecture check and a check of the OpenAPI file.
- **Proof.** The author replayed requests recorded from Codex 0.177.4 against made-up providers, and ran Codex itself through the gateway.
- **Later fixes.** With the merged change, a refused `reasoning_effort` still fails unless the user turns on an option.
  [#4229](https://github.com/mozilla-ai/otari/pull/4229) repeats such a request without the effort for chat completions, and
  [#4271](https://github.com/mozilla-ai/otari/pull/4271) does so for Codex too. The real solution in this case is therefore the project at #4271.

## How the case is verified

`files/checks.py` starts the gateway as a program, with a database and an API key, and sends it over HTTP what Codex sends. The
providers and the search engine are small servers of ours. One provider has only Chat Completions and is as strict as real ones about
names and unknown fields, one refuses the effort with the issue's own message, and one has a Responses API. Nothing inside the project
is named, so there is no adapter.

- **Asked:** a turn with grouped tools is answered, the tools work, and the real Codex 0.177.4 calls a tool of a real MCP server. A provider
  with a Responses API gets the same as before. A reader checks that the change deals with the other two errors in some way.
- **Expected:** names that repeat or are too long, the group's description, a forced tool, a tool named like the gateway's own search, a
  refused effort, and search on the gateway but never for a cached search.
- The effort and the search are asked only as "in some way", because an option or a documented setting is a fair answer to the issue alone.
  The answers to questions say that the user wants no setting, so the checks for that are expected.
- The project's unit tests (but one, which waits for a killed orphan process to vanish and so fails in this container on any version), the integration tests near the change, and its linters run as the change leaves them. Postgres is Debian's
  version 15, where CI has 17. Tests that fail get a second run.

## Left out

- The names of the new header, the environment variable and the launch profile, which another design would not have.
- Empty arguments of a finished call, repeated requests with an idempotency key, and lists of allowed tools, which the bot raised too. They
  are far from the issue.
- Codex's custom tools on providers with only Chat Completions, which the real change still refuses.
- The integration tests of other areas, and the jobs for the dashboard, SDKs, frameworks and docs.
