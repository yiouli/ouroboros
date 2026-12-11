# `pixie-env up --services`: start only the services a task needs

Reported in yiouli/pixie-swe#1149. On 2026-12-10 a website task in pixie-swe waited 16 minutes and more for an
environment. The wait was mostly for images the task never used, because `pixie-env up` starts every service in
`compose.env.yaml` and waits on all of them.

## What changes for the person running it

```
pixie-env up --services site            # site and what it depends on
pixie-env up --services api             # api, which pulls in cloud and postgres through depends_on
pixie-env up                            # every service, as today
```

The MCP tool `env_up` takes the same list as `services: ["site"]`.

- A named service brings along every service it reaches through `depends_on`, the way `docker compose up <name>`
  does. Only those services are built or pulled, started, and waited on by the ready gate.
- A name the spec doesn't define is refused before anything is pushed or queued, with the spec's service names in
  the message.
- An `up` whose list differs from the environment's last one starts a new generation of the same environment. The
  environment keeps its name and address. Services started by an earlier, wider `up` keep running; the gate no
  longer waits on them.
- With no list, an environment gets every service, as today. An environment started with a list goes back to all
  services on a plain `pixie-env up`.

## How it flows

```mermaid
flowchart LR
  CLI["pixie-env up --services site"] --> API["local API: prepareUp<br/>checks names against the spec"]
  API --> C["Controller.up<br/>stores desired.services,<br/>new generation if it changed"]
  C --> J["every job payload<br/>carries services"]
  J --> X["executor compile:<br/>selectServices narrows the spec"]
  X --> B["build: only the narrowed builds"]
  X --> S["start: compose up the narrowed services + pixie-edge"]
  X --> R["ready gate: narrowed healthy, completed, probes, hooks, data"]
```

- **env-spec** gets `selectServices(spec, names)`. It returns a copy of the loaded spec narrowed to the
  `depends_on` closure of the names among the active services. The copy keeps only those services, the `expose`
  routes that point at them (so the gate's probes for dropped routes go too), their `build` rules, `ready.healthy`
  and `ready.completed` entries, `after_up` hooks, `cloud` entries, and `data` entries whose services are all kept.
  It records the closure as `selected`, which `compile` copies onto the compiled environment.
  Everything downstream (build planning, the overlay, routes, the gate, the summary's service list) already reads
  the loaded spec, so narrowing it in one place covers them all.
- **envd** carries `services` on `UpRequest`, on the stored `Desired`, and on `EnvPayload`, so every job of the
  generation sees it, wake included. The executor's compiler calls `selectServices` when the payload has a list. The
  start step names `selected` plus the edge proxy (`pixie-edge`) to `docker compose up` when the compile has one.
  Without the edge proxy no route would answer, since no service depends on it.
- **Hosted control plane** (pixie-swe `packages/env-cloud`) passes `UpRequest` through unchanged and stores
  `Desired` as JSON. It needs no code, only the subtree pull and a redeploy to run the new `Controller`. The account
  executor needs an envd release.

## Calls made

- **Select by `depends_on` only.** Compose also pulls in services through `network_mode: service:x` and
  `volumes_from`. Neither repo's spec uses them, so the closure follows `depends_on` alone.
- **Narrow the spec, not the compile output.** One function changes the input that every later step already
  reads. Filtering each consumer (build plan, gate, probes, hooks) separately would spread the rule over five files.
- **Ignore unknown flags in old clients.** Today's `pixie-env` ignores `--services`, and an old control plane
  ignores the field, so skills can pass the flag before every machine and the hosted service have the new envd. They
  then start every service, as today.
- **Secrets stay whole.** A secret targeting a dropped service only adds a mount to a container that never starts.

## Out of scope

Faster image builds or pulls, VM sizing by the selection (claims stay whole-spec), and splitting `compose.env.yaml`.
