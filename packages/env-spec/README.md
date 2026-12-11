# @pixie/env-spec

Parses, validates and compiles Pixie environment specs: a Docker Compose file plus the `x-env` overlay. It is a pure library with no Docker and no network access; file reads and git tree reads are injected.

- Design: [docs/environments/implementation.md §7](../../docs/environments/implementation.md#7-environment-spec-and-operator-profile)
- Field reference: [docs/environments/spec-reference.md](../../docs/environments/spec-reference.md)

## Use

```ts
import { check, compile, computeDigests, envKey, envSlug, hasErrors, loadSpec, planBuilds } from "@pixie/env-spec";

const spec = await loadSpec({ repoRoot, externalSpec }, fs);          // fs: SpecFs
const findings = check(spec, { allow: project.allow });             // schema, references, policy lint
if (hasErrors(findings)) throw new Error(findings.map((f) => f.message).join("\n"));

const key = envKey(spec.xenv.project, repoRoot, name);
const tokens = { slug: envSlug(name ?? branch, key), gateway: { port: 7480, domain: "localhost" }, dataOutputs: {} };
const digests = await computeDigests(planBuilds(spec, tokens), treeReader, treeId);
const compiled = compile(spec, { ...tokens, envId, generation, runtime: "local-compose",
  paths: { root: repoRoot, compiledDir }, secretNames, digests });
// Write compiled.files under compiledDir, then: docker compose ...compiled.composeArgs up -d
```

| Module | What it does |
| --- | --- |
| `load.ts` | Finds the spec (external, `compose.env.yaml`, or a compose file with `x-env`), reads its includes, merges services |
| `normalize.ts` | Applies the defaults from spec-reference.md and records schema problems as findings |
| `check.ts` | Cross-reference checks, the secret-in-build-arg rule and the policy lint (design §14.3): risky Compose features are errors on every runtime unless the operator's `projects.<p>.allow` names them |
| `identity.ts` | `envKey`, `envSlug` (design §7.1) |
| `tokens.ts` | `ENV_*` tokens and compose-style interpolation (design §6.3) |
| `digest.ts` | Build inputs and per-service digests from git tree entries (design §5.7) |
| `compile.ts` | The overlay compose file, edge Caddyfile, `env.vars` and compose args (design §6.1, §9.2) |

Tests: `pnpm --filter @pixie/env-spec test`. Golden snapshots for `test/fixtures/{generic,large}` live in `test/__snapshots__/`.
