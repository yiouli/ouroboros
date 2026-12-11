# hello-stack

The smallest stack that exercises the local runtime end to end: a Node SSR web app on Alpine (musl), a Node API on Debian (glibc), Postgres, and a one-shot `migrate` service. It is the fixture for the Docker E2E suite (`PIXIE_ENV_E2E_DOCKER=1 pnpm --filter @pixie/envd test`).

What it checks:

- **One URL for browser and server** (design §9.2): the web page fetches `ENV_URL_api` server-side, and the API calls `ENV_URL_web` server-side. Both go through the env's edge, from musl and glibc resolvers (design §14, risk 2).
- **Cookies across subdomains** (risk 1): `/api/login` sets a cookie for `Domain=${ENV_DOMAIN}`; `web.<slug>.localhost/whoami` reads it back.
- **Readiness from completion**: `migrate` must exit 0 in this boot before the env is ready.
- **Terminal state**: `POST /api/greet` writes a row the `greet` scenario checks with SQL.
- **A signed-in browser scenario**: the `signed-in` scenario runs `e2e/greet.pw.mjs` in a Playwright container. It signs in through the API's own test endpoint, `POST /api/test-users`, which creates a user and sets its session cookie; clicking Greet then writes a row named after that user, which the scenario checks with SQL. It needs `npm install` in the repo first, for `@playwright/test`.

To try it by hand, copy this directory into a git repo, add a `hello` project to `~/.pixie-env/config.yaml`, then run `pixie-env up --wait 600`.
