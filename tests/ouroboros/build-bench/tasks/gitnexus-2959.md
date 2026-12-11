# Tracking: external imports resolve to in-repo files in 9 remaining languages

Parent for the per-language work left after #2953. **Not a new defect** — this is the inventory of where a known one still lives, made measurable.

## The property

> A specifier naming something **outside** the repository must not resolve to a file inside it.

Violating it does not lose an edge, it **fabricates** one: an `IMPORTS` edge at full confidence between two files with no relationship, which `impact`, `trace` and `context` then report as real. #2953 measured 44 of 74 cross-package edges landing on two unrelated files in one monorepo.

The mechanism is shared, which is why the list is long: `import-resolvers/utils.ts:suffixResolve` asks *"does any file in this repo have a path ending in this specifier?"* and retries with each leading segment dropped. Most languages still end their resolution chain there.

## Where each language stands

`test/unit/scope-resolution/external-import-conformance.test.ts` asserts this property for **all 16** registered resolvers, so the census is executable rather than written down. Its `KNOWN_GAPS` map is this list, and each entry records the exact wrong answer.

| holds it | how |
|---|---|
| TypeScript, JavaScript, Vue | resolve against declared config only — no suffix fallback (#2953) |
| Python | #898 — gate keyed on the leading segment naming something in-repo |
| C# | #1881 — same shape, keyed on declared namespaces |
| Java | #2910 — resolves against declared `package` headers. **Not on `main` yet**: the fix is in an unmerged PR stacked on #2956, so Java still fails the suite here and keeps its `KNOWN_GAPS` entry until that lands |
| Rust | `::` never decomposes into a path suffix, so the question cannot arise |

| gap | ticket |
|---|---|
| Kotlin | #2960 |
| Go | #2961 |
| Ruby | #2966 |
| PHP | #2962 |
| Dart | #2963 |
| Swift | #2964 |
| C / C++ | #2965 — one resolver, one fix |
| COBOL | #2967 |

The eight below are attached as sub-issues of this one. C and C++ get **one** ticket on purpose: `resolveCppImportTarget` delegates to `resolveCImportTarget`, so two tickets would be two people fixing one code path.

## Two shapes of fix, and which to prefer

**Gate a guess** (Python #898, C# #1881) — keep suffix matching, refuse to enter it unless the specifier's leading segment names something declared in-repo. Cheap, and it holds. But it answers *"probably not external"* rather than *"here is what this specifier means"*, so it is a filter on a heuristic rather than a resolution rule.

**Resolve from declarations** (TypeScript #2953, Java #2910) — resolve only against what the project declares (a manifest, a module path, a package header), and answer `null` for anything else. More work per language, and it deletes the guess rather than fencing it.

Prefer the second where the language has an authoritative declaration to read — most of these do, and several already have the config loaded and threaded but unused. Prefer the first where it genuinely does not (Ruby's `$LOAD_PATH`, COBOL's copybook search order).

## Acceptance, shared by every child

1. Delete that language's entry from `KNOWN_GAPS` in `external-import-conformance.test.ts`; its arm must go green with no other edit to the suite.
2. The paired positive still resolves — the fix must refuse the external specifier without refusing the legitimate in-repo one that resolves through the same path.
3. Resolving **less** than the language's own toolchain is acceptable; resolving **differently** is not. A missing edge is a gap, an invented one is a defect.
