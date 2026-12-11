# Ouroboros: decisions

## 2026-10-18: The design choices made while shaping structure.md
Reason: the user decided these in the planning session. The shorthand and plugin name are `ob`. The project profile lives at `.ouroboros/` and is read only through `ob profile`, following the profile recommendations from the design conversation. Tests and evals live outside the plugin folder. Listing skills, agents and MCP tools in every session is acceptable, while injected guidance and plugin-wide hooks are not, so the guidelines are placed rule by rule. coverage-catalog's persona and walk loops belong to verification. design-adherence's Figma mode is dropped. `customization-audit` moves to this repo's `.claude/skills/`.
Link: docs/ouroboros/structure.md

## 2026-10-18: Intake closed for ouroboros
Reason: every source in design-context.md is read. The shared claude.ai conversation sits behind a bot check, so its content was taken from the copy the user pasted into the session.
Link: docs/surfaces/ouroboros/design-context.md

## 2026-10-18: Requirements come from a derived inventory
Reason: structure.md numbers no requirements, so `inventory.json` derives one entry per requirement, each citing the structure.md section it comes from. Sprint `closes` lists use those ids.
Link: docs/surfaces/ouroboros/inventory.json

## 2026-10-18: V1 is milestones M0 to M3, planned as 14 sequential sprints
Reason: M0 to M3 give a usable plugin (fix, investigate, report, help, and build for changes and features) without the engine package. Each sprint is one stacked PR small enough to merge and revert on its own.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-18: M4 to M6 are deferred to V2
Reason: the engine, the surface flow, simulated users, the design audit and eval-driven agent work all depend on porting and consolidating about 45k lines of harness and evals. Their scope also depends on what S1's spikes find. Planning them now would plan against assumptions V1 will change.
Expires: when S14 is done. V2 is re-derived from the sources then, and diffed against this plan.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-18: The mechanics spike is S1
Reason: structure.md §13 lists five Claude Code behaviors the design relies on that the documentation leaves open. If one fails, its fallback changes how every later skill or agent is wired, so it has to be known before any skill is written.
Link: docs/ouroboros/structure.md#13-risks-and-open-questions

## 2026-10-18: V1 grades skills with pixie-swe's eval-kit in place
Reason: eval-kit is repo-neutral and moves into the engine only in V2. Until then `tests/ouroboros/evals.sh` runs `plugins/pixie-swe/engines/eval-kit/bin/eval` against targets under `tests/ouroboros/`.
Link: plugins/pixie-swe/engines/eval-kit/README.md

## 2026-10-18: Proof for this surface is ASSERTED from transcripts and repo state
Reason: a plugin has no screen to record. The e2e runs drive commands headless in a clean Claude Code against a fixture repo with a local bare remote and fake `gh` and tracker binaries, because a real repository would take real GitHub writes on every run. Each PR carries the run's transcript.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-18: In V1, fix and build name the deferred paths rather than degrade
Reason: an agent-behavior report, a design-gap report, a surface-sized build or an LLM feature needs a V2 path. Handling it with the code-bug or change flow would look like support and prove nothing, so the command says the path is not available yet.
Link: docs/surfaces/ouroboros/inventory.json

## 2026-10-18: Open question (answered 2026-10-19, below): may S9's live gate run envd's hello-stack on local Docker
Reason: the engineering guidelines say never to bring a stack up on this machine. hello-stack is envd's three-service example, not a product, and envd's own S8 verified on local Docker. The EC2 runtime is proven only against fakes, so local Docker is the only live option today. The alternative is to make the live part of S9's gate manual until envd's EC2 runtime is proven.
Link: docs/environments/aws-todo.md


## 2026-10-19: V1 scope accepted
Reason: the user accepted the scope, the sprint order and the deferral of M4 to M6, and approved creating the sprint issues and landing the docs on main. The issues are #31 (S1) to #44 (S14), recorded as each sprint's ticket in `plan.json`.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-19: S9's live gate runs on this machine's Docker; the signed-in browser scenario is not yet green here
Reason: the user asked for local Docker to be verified for S9. Docker 29.5.3 with Compose v5.1.4 runs here once the user is in the `docker` group, which is now set. envd's real-Docker suite (`PIXIE_ENV_E2E_DOCKER=1`) passes 8 of 9 checks: two environments at once, gateway routing, the HTTP verify scenario, read-only SQL, a warm restart, a one-file rebuild, and pg-template clones and resets. The signed-in Playwright scenario failed twice the same way. The page's headers arrive through the edge, but the body never completes, so `load` never fires. Chromium itself runs in Microsoft's image in 1.4 s. The machine has 6.3 GiB, no swap and about 1.4 GiB free with the editor running, and every request in the trace was slow, so memory pressure is the leading suspect, unproven. S9 adds a sprint-zero task: reproduce with one environment and nothing else running, then fix in envd or record the limit. Until then the live part of S9's gate is the HTTP verify path, and the signed-in browser path is ASSERTED by envd's own tests.
Link: docs/environments/decisions.md

## 2026-10-19: Sprints land on feat/ouroboros, merged without waiting for review
Reason: the user asked for all sprint work on a feature branch and said sprint PRs may be merged there without a separate approval. Each sprint branches from the previous sprint's merged state on `feat/ouroboros`, opens its PR against it, merges once its gate is green, and re-confirms the gate on the merged code. Merging `feat/ouroboros` into `main` stays the user's call.
Link: https://github.com/yiouli/pixie-swe/issues/31

## 2026-10-19: S1 spike: four mechanics hold; plugin MCP servers drop under --strict-mcp-config (risk-relay-mcp fallback)
Reason: on Claude Code 2.1.301, `tests/ouroboros/spikes/run.sh` showed four mechanics work as structure.md assumes. A user-facing plugin skill invokes an internal plugin skill through the Skill tool as `<plugin>:<skill>`. A skill-frontmatter hook command with `${CLAUDE_PLUGIN_ROOT}` resolves, the variable also reaches the hook's environment, and the hook keeps firing on later turns and after `/compact` in the same process. A plugin agent whose `tools` list names only `mcp__plugin_<plugin>_<server>__<tool>` gets that tool and cannot read files. The fifth failed. Under `--strict-mcp-config`, which slack-relay passes, the plugin itself loads but its MCP servers do not. The fallback is to pass the plugin's servers in an `--mcp-config` file keyed `plugin_<plugin>_<server>`, which the spike proved restores each tool under its plugin name, so no skill text changes. `ob` gains an `ob mcp-config` command in S4 that prints that file, and relay sessions launch with it. One more finding: hooks registered by a skill live in the process, so a headless session resumed with `--resume` in a new process may not carry them. `fix` and `build` re-invoke themselves when resumed, which registers them again.
Link: https://github.com/yiouli/pixie-swe/issues/31

## 2026-10-19: A sprint whose merge tree equals its tested branch tree is re-confirmed by that identity
Reason: sprint-exec re-runs the gate on merged code because earlier landings can change behavior. On feat/ouroboros each sprint stacks on everything merged before it, so when the merge commit's tree is byte-identical to the branch tree the gate ran on, the merged code is the tested code. The tree hashes are compared and recorded instead of re-running live-model gates. When the trees differ, the gate runs again on the merge.
Link: https://github.com/yiouli/pixie-swe/pull/47

## 2026-10-19: ob's push guard fixes two pixie-swe behaviors
Reason: pixie-swe's push guard fell back to the current branch's upstream even when the push named its own destination, so `git push --no-verify origin HEAD:adhoc/x` from a checkout tracking `main` was blocked. That is the case its own suite has failed on `main`. ob uses the upstream only when the push names no refspec. pixie-swe also treated `-n` as a hook skip, but for `git push` it means `--dry-run`, so ob blocks only `--no-verify`. Both are regression tests in packages/ob-cli/test/hooks.test.ts.
Link: https://github.com/yiouli/pixie-swe/issues/34

## 2026-10-19: Graded evals run as plugin sessions, not through eval-kit's headless driver
Reason: eval-kit's headless driver sends a skill's text as a prompt prefix with every customization stripped, so it cannot load a plugin, run a slash command, or see hooks and the `ob` command. `tests/ouroboros/evals.sh` runs each scenario as a real headless Claude Code with `--plugin-dir`, on S1's turn-by-turn driver, grades the transcript and the fixture repo's state, and runs three samples per scenario, passing at two. Teeth run the same scenarios against a broken copy of the plugin, which must fail. eval-kit's teeth, sampling and report ideas carry over. Evals default to the sonnet model (`OB_EVAL_MODEL` overrides it) to keep a full run affordable.
Link: https://github.com/yiouli/pixie-swe/issues/35

## 2026-10-19: Evals use the logged-in Claude Code with connectors off, until a test token exists
Reason: a fully clean environment needs a long-lived token from `claude setup-token`, which needs the user's browser approval and does not exist on this machine. Until it does, eval sessions run on the user's login with claude.ai connectors disabled and `--strict-mcp-config`, with the plugin's own servers passed through `ob mcp-config`. User-level plugins synced to the account still load, which the footprint eval tolerates because it asserts only on ouroboros's own skills, agents and hooks. Once the token exists, `z-verification-clean-claude-env` can run the same scenarios fully clean.
Link: https://github.com/yiouli/pixie-swe/issues/35

## 2026-10-19: S9's first task: the signed-in stall is two environments at once, not envd
Reason: with one hello-stack env and nothing else running, the web page loads through the gateway in about 25 ms from the host and 7 ms from inside the edge's network namespace, and the signed-in Playwright scenario passes in 41 s, with about 370 MB of memory free. The earlier failure came from envd's suite running two envs, plus a second project, at once on this 6.3 GiB machine with no swap. So the live gate runs one env, with `limits.local.max_envs: 1`, and on this machine local envd use should keep to one env at a time.
Link: https://github.com/yiouli/pixie-swe/issues/39

## 2026-10-19: envd's servers start through `ob mcp-exec`, which serves no tools when envd is absent
Reason: a plugin's `.mcp.json` starts its servers in every session, and a server whose command is missing shows as failed in each of them. `ob mcp-exec <command>` runs envd's `pixie-env-mcp` or `pixie-env-browser-mcp` when it is on PATH. Otherwise it answers `initialize` with no tools and no instructions, so a machine without envd sees nothing. The footprint eval now also checks that ob's servers add no tool on such a machine. envd reports its version (`pixie-env --version`, now 0.2.0 for S6's tools), and `/ob:help` warns when it is older or when envd's servers are also registered at user, project or repo scope.
Link: https://github.com/yiouli/pixie-swe/issues/39

## 2026-10-19: z-devops-deploy keeps preview-deploy's scripts behind a profile shim
Reason: `deploy.sh` and `web.sh` carry over unchanged in logic. Their `lib.sh` now reads `ob profile env z-devops-deploy` and maps the fields onto the PD_* names, so the 35-check guard suite ported with only its profile setup changed, plus an invalid-profile refusal and a rules drift check. Three settings preview-deploy took from its defaults file became fields: `remote`, `preview.api_enabled` and `preview.api_irrelevant_paths`. The migration copies `api-irrelevant-paths.txt` into `.ouroboros/data/` even though no variable named it.
Link: https://github.com/yiouli/pixie-swe/issues/39

## 2026-10-19: S9's evals: what the teeth do and do not prove
Reason: the environment eval's refusal to boot a stack here also follows from the profile's own description of `core.machine.local_stack`, which `ob profile context` prints, so a skill rewritten to prefer a local boot still refused. Its teeth therefore break the runbook fallback, which only the skill carries, and that copy fails 0/3. In the deploy eval, the already-carried scenario fails 0/3 on a skill that dispatches without reading what runs. The stale scenario still passes 2/3 on that copy, because the runbook names the version check. The stale scenario also exposed a real gap. The skill said a deploy is not done until the version moves, so the agent waited until the session timed out. The skill now bounds that wait and reports a run that succeeded without moving the version. The monitor eval's teeth delete the watch script, and the cancelled and timeout scenarios fail 0/3.
Link: https://github.com/yiouli/pixie-swe/issues/39

## 2026-10-19: Guideline rules whose home skill is not built yet are pending, and the final gate makes them strict
Reason: §7 places 23 rules in 51 anchors across skills, and 16 of those anchors sit in skills later sprints build (`fix`, `build`, `investigate`, `report`, `z-development-system-design`, `z-development-plan`, `z-development-sprint`, `z-development-agent-edd`, `z-verification-e2e-proof`). `tests/ouroboros/skills/guidelines/run.sh` checks each anchor whose home exists and lists the rest as pending. S14's gate runs it with `OB_GUIDELINES_STRICT=1`, which fails on any pending anchor, so every rule has landed by the end.
Link: https://github.com/yiouli/pixie-swe/issues/40

## 2026-10-19: Plain style forbids "Root cause:" as a label, so the RCA verdict is a sentence
Reason: pixie-swe's RCA reply opened with "Root cause: …", which its own writing style counts as a colon setup. ouroboros keeps the plain-style rule and states the verdict as a bold full sentence instead. `check-prose.sh` flags label colons and connector dashes mechanically. Fragments, rhetorical triples and the reader's frame still need the read-back, and the writing-style eval grades all five rules on the rewritten text.
Link: https://github.com/yiouli/pixie-swe/issues/40

## 2026-10-19: The failing test is its own commit by default
Reason: pixie-swe's bug-fix allowed folding the failing test into the fix commit. The implement eval checks the red step in history: a test-only commit that fails, followed by the fix, with only the touched test file run. So `z-development-implement` makes the separate red commit the default. It folds the test into the fix only when the project forbids a red commit, and then says so in the PR body.
Link: https://github.com/yiouli/pixie-swe/issues/40

## 2026-10-19: check-dwells counts changed pixels, because mean-difference freeze detection misses small UI changes
Reason: the first web proof in the S11 eval showed it. The agent recorded both clips with a 3.5 s hold after every action, and pixie-swe's `check-dwells.sh` failed both. That script used ffmpeg `freezedetect` with a mean frame difference of 0.003. On a 1280×800 recording, a cart count changing from "0 items" to "1 item" moves the mean by about 0.0005, which is less than VP8's keyframes move it, so the whole clip read as one freeze. The script now binarizes the difference between consecutive frames at 96 grey levels and counts a frame as motion when more than 24 pixels changed. On the eval's clips, keyframe noise stays at 1 to 5 pixels and a one-digit change is about 50, so it finds exactly one hold per action. A blinking caret is as large as a digit, so the skill now says to hide it before holding. Synthetic small-change clips are teeth in the suite.
Link: https://github.com/yiouli/pixie-swe/issues/41

## 2026-10-19: Proof inputs are a use-case table on disk, and the verify-test-claim tools read it through an adapter
Reason: `judge-recording.mjs` and `check-recording-coverage.mjs` came from verify-test-claim, which feeds them a catalog's run results and claim verdicts. A proof has neither. It has the §2 use-case table. `proof-inputs.mjs` turns `use-cases.json` into those inputs, so both tools ported unchanged, apart from two fixes. The judge's Claude binary can be overridden (`OB_CLAUDE_BIN`). The coverage check now reads scenario source from a spec root, as the judge already did, which its multi-context check needed.
Link: https://github.com/yiouli/pixie-swe/issues/41

## 2026-10-19: A plugin change's proof routes to clean-claude-env, which on this machine stops at the missing test token
Reason: no `claude setup-token` token exists here (see the eval-login entry), so `make-env.sh` exits 3. The eval checks the routing: the skill goes to `z-verification-clean-claude-env`, records no browser clip, and reports the proof as blocked rather than claiming one. A live clean-session transcript waits until the user creates the token.
Link: https://github.com/yiouli/pixie-swe/issues/41

## 2026-10-19: The recorder's Playwright moves from 1.56.0 to 1.61.0
Reason: this machine caches Chromium build 1228, which Playwright 1.61.0 uses, and the disk is 97% full. Pinning 1.61.0 lets proofkit record without downloading another browser.
Link: https://github.com/yiouli/pixie-swe/issues/41

## 2026-10-19: The e2e-proof eval's API scenario has no teeth
Reason: the eval passes 9/9, and two of its three scenarios discriminate: a skill rewritten to record one browser clip for everything scores 0/3 on web and 1/3 on plugin. On the API scenario the broken copy still passes 3/3. With envd's tools in the session, Claude ran `verify_run` and cited it without being told, and declined to film an API. So that scenario shows the behavior holds, not that the skill causes it.
Link: https://github.com/yiouli/pixie-swe/issues/41

## 2026-10-19: /ob:fix's e2e runs against a stateful fake world, on the logged-in Claude Code
Reason: the e2e drives `/ob:fix` in four turns on the tiny-shop fixture: a plain question, the report, an approval arriving, and a yes for the reply. Everything around it is fake but holds state:
- gh: issues, and one PR that refuses to merge until `gh-approved` exists and then fast-forwards the bare remote's main
- workflow runs
- a Slack MCP server
- a dev environment that runs whatever commit was last deployed

That makes "nothing merged before the approval", "dev runs the merge" and "no reply before the yes" checkable as state, not as transcript wording. `ob hook` logs each run when `OB_HOOK_LOG` is set, which shows the Stop hook fires only after `/ob:fix`. As with the evals, the session uses the logged-in Claude Code with connectors off, not `z-verification-clean-claude-env`, because no test token exists. The gate needs `OB_LIVE=1`, so the plan's gate string now carries it.
Link: https://github.com/yiouli/pixie-swe/issues/42

## 2026-10-19: /ob:fix forbids opening code before the ticket exists, in its own body
Reason: in the first fix eval, all three samples read `src/cart.js` in the same command as the ticket search, before creating the ticket. The rule lived in `z-communication-tracker`, which loads only when phase 1 runs it. The fix body now says it in phase 1: no source file, log or data opens until the ticket exists. After that change, test-first passes 2/3, and the broken copy without test-first scores 0/3.
Link: https://github.com/yiouli/pixie-swe/issues/42

## 2026-10-19: Reading the profile never writes; detected values are shown unconfirmed in memory
Reason: the first `/ob:investigate` e2e run modified `.ouroboros/profile.yaml`. `ob profile context` bootstrapped lazily: it ran a skill's detectors and wrote what they found into the committed profile. So a command whose whole promise is "changes nothing" left a dirty tree, and any internal skill it loaded would have done the same. `context` and `env` now run the detectors and show the values as UNCONFIRMED in memory, without saving them. A value reaches disk only through `ob profile set` (after the user confirms it), `init`, `redetect` or `migrate`. The `.gitignore` line for `profile.local.yaml` used to be added by the first bootstrap, so `set` now adds it when it first writes the local file. A unit test pins all of it.
Link: https://github.com/yiouli/pixie-swe/issues/43

## 2026-10-19: Three S13 ports ran as parallel subagents; suggested profile fields are deferred
Reason: `loc-stats`, `send-videos-for-review` and `update-writing-style` port independently into `z-source-control-stats`, `z-communication-share-proof` and `z-communication-status-update`. Three subagents did them at once against written conventions. Each came back green on its own `run-all.sh` filter, and the merged harness passes. Two of them suggested new profile fields:
- per-repo overrides of the stats engine's regexes and limits, which were pixie-swe's `LOC_*` knobs
- `core.communication.product_areas`, for preferred area headings

Both are deferred, because the skills work without them: the stats knobs stay as `STATS_*` defaults a caller can override, and area names come from the glossary and the PRs.
Link: https://github.com/yiouli/pixie-swe/issues/43

## 2026-10-19: report refuses facts it cannot read, so its eval asks for an edit, not a claim
Reason: the first report eval asked the draft to "mention that the reporter was told, too". Nothing recorded a reply, so the agent declined to add it and said why. That is the skill's rule: never report a state you did not read in this session. The no-yes scenario now asks for a shorter draft instead, which tests the approval gate rather than the agent's honesty.
Link: https://github.com/yiouli/pixie-swe/issues/43

## 2026-10-19: The long-lived branch's lock is atomic again under a refs/ prefix
Reason: pixie-swe's lock relied on a push failing when the lock tag already existed. That holds only under `refs/tags/`. The schema's default `lock_prefix` is `refs/locks/`, and the port showed that outside `refs/tags/` a plain push silently overwrites an existing ref, so two machines could both "acquire" the lock. `lock.sh` now pushes the lock object with `--force-with-lease=<ref>:`, which the remote accepts only when the ref does not exist, and releases it with a lease on the holder's token. A prefix outside `refs/` maps under `refs/tags/`, so migrated profiles keep their old lock refs. The suite fakes a lost race, and it fails when the lease is removed. Whether GitHub accepts pushes to a custom `refs/locks/` namespace has not been checked.
Link: https://github.com/yiouli/pixie-swe/issues/44

## 2026-10-19: A design doc's build plan is a table of increments, which /ob:build lands as stacked PRs
Reason: `/ob:build`'s feature flow lands one stacked PR per increment, so `z-development-system-design` makes the build plan an increments table with a Depends on column. `check-design-doc.mjs` enforces it: increments numbered 1 to n, each depending only on earlier ones. This repo's own `docs/environments` and `docs/command-center/relay` designs predate it and use milestone tables. The suite excuses that one check for them and holds them to every other check.
Link: https://github.com/yiouli/pixie-swe/issues/44

## 2026-10-19: The guidelines suite is strict from S14 on, with three anchors deferred to V2 skills
Reason: every V1 skill now exists, so `run-all.sh` runs the guidelines suite with `OB_GUIDELINES_STRICT=1`, and any rule anchor whose V1 home is missing fails the harness. Three anchors live in skills of flows V1 says are not available, and the suite lists them as deferred: `z-development-sprint`, `z-development-plan` and `z-development-agent-edd`, which belong to the surface flow and eval-driven agent work.
Link: https://github.com/yiouli/pixie-swe/issues/44

## 2026-10-19: Help routing passes 36/36, and its teeth bite only where the command name is not obvious
Reason: the routing eval sends twelve requests through `/ob:help`, three samples each, and every one is routed right. A copy whose routing table sends everything to `/ob:fix` misroutes the change request every time. It still routes the how-it-works question and the standup correctly, because the command names alone suggest them. The teeth therefore show the table decides the cases where fix and build compete. The others it only confirms.
Link: https://github.com/yiouli/pixie-swe/issues/44

## 2026-10-19: The final full eval run found three stale graders and one real regression
Reason: running every eval target with teeth for S14's gate passed 17 of 20 on the first run.
- **help/route** was stale. It was written when `/ob:fix` did not exist and required help to say so. Now that the command exists, it checks that help routes there and changes nothing.
- **create-pr split-standalone** graded only the checked-out branch. Under §5d, the agent rightly put the unrelated README edit on a branch of its own, so the grader now reads every branch.
- **implement** was a real regression, at 1/3, then 0/3. After the fix, the agent also ran an untouched sibling test file or the whole test directory "to be safe". The skill named the touched test files without saying what does not count. It now says that touched means the files added or edited, named one by one, and that a directory, a glob or a neighbour is not the scoped gate. After that, implement passes 3/3, and the broken copy still scores 0/3. Fix and build, which run implement, were re-confirmed after the change.
Link: https://github.com/yiouli/pixie-swe/issues/44

## 2026-10-19: V2 is M4 and M5, re-derived from the sources after S14
Reason: the deferral of M4 to M6 expired when S14 was done. V2's scope was derived again from structure.md, the pixie-swe skills and engines it ports, and V1's decisions, then compared with V1's deferral list. It covers M4 (the surface flow, the engine without `ux`, claim grading, the product audit, eval-driven agent work) and M5 (simulated users for web). That is 33 requirements in 11 sprints, S15 to S25. Compared with V1's list, three things changed, each in its own entry below: the surface flow's core loop no longer waits on the engine, the engine ships inside the plugin, and M6 moves to V3.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-19: The surface flow's core loop needs no engine, so it comes first
Reason: V1 deferred the whole surface flow because it "depends on the engine". Read skill by skill, only part of it does. `surface-intake` and `sprint-exec` reference no engine. `surface-plan` names eval-kit and labels only in its graded-eval doctrine, which moves to `z-verification-evals`. `suite-author` records facts through coverage-catalog, so it waits for engine coverage. V1 was itself planned and run with surface-plan and sprint-exec and no engine. So S15 and S16 port intake, plan and sprint first, and `/ob:build` can run a surface such as BYOC for envd with each sprint's gate command as its proof. Until S20 and S22, build says plainly that the coverage gates and the product audit are not available yet, following V1's rule against degrading silently.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-19: The engine ships as a single-file bundle in the plugin, not as a global npm package
Reason: structure.md §8.5 has the engine installed globally from npm at a pinned version. V1 showed a simpler path works. `bin/ob` is a bundle of `packages/ob-cli` that needs no install step, and `.mcp.json` already starts servers as `${CLAUDE_PLUGIN_ROOT}/bin/ob mcp-exec …`. The `evals`, `labels`, `review` and `coverage` modules are plain Node, so they bundle the same way, with a `bundle:check` like ob-cli's. That removes the npm publish, the version pin and the doctor's install check. `ux` needs Playwright and its browsers and cannot be bundled, which is one reason it moves to V3. structure.md §3.1, §8.2 and §8.5 now say so.
Link: docs/ouroboros/structure.md#85-wiring-and-packaging

## 2026-10-19: The engine's evals module keeps V1's plugin-session driver
Reason: V1 found that eval-kit's headless driver cannot load a plugin, run a slash command or see hooks, so `tests/ouroboros/evals.sh` runs real plugin sessions through `tests/ouroboros/lib/ob-eval.mjs`. The engine's `evals` module therefore carries two driver kinds: plugin sessions, ported from `ob-eval.mjs`, for skills and commands, and eval-kit's headless prompt driver for a project's own agent targets, which `z-development-agent-edd` uses. S17's gate is every V1 eval target passing on the engine, with its teeth.
Link: docs/surfaces/ouroboros/plan.json

## 2026-10-19: M6 (UX and the design audit) moves to V3
Reason: the `ux` module ports about 32k lines of capture harness and 25k of evals (`design-adherence` alone is 64k lines in git), which is as large as everything else in V2. It also needs Playwright, which the engine bundle cannot carry. Holding it to V3 lets V2 ship surface delivery sooner, and pixie-swe's `design-adherence` and `design-gap-loop` stay usable meanwhile. Retiring pixie-swe moves with it, because the design audit still lives only there.
Link: docs/surfaces/ouroboros/inventory.json

## 2026-10-19: This machine now has room for the live gates V1 limited
Reason: V1's limits came from a 6.3 GiB machine with no swap and a 97% full disk. It now has 14 GiB and 89 GB free. S24's `simulate` e2e still runs one envd environment at a time, as V1 decided, until a run with two environments shows the limit can go.
Link: docs/surfaces/ouroboros/decisions.md

## 2026-10-19: Open questions before S15 (answered 2026-10-19, below)
Reason: these need the user's call before sprint work starts.
1. Accept the V2 scope, the sprint order, the engine packaging change and the move of M6 to V3.
2. Where do V2's sprints land? V1 used `feat/ouroboros`, with sprint PRs merged there without separate review. The plan assumes `feat/ouroboros-v2` the same way.
3. The installed plugin comes from `main`. To run BYOC through `/ob:build` before V2 finishes, `main` needs the surface flow after S16. Merge the V2 branch into `main` at that point, or wait for S25?
4. The clean-session proof still has no `claude setup-token` token on this machine (`~/.config/ouroboros/claude-test-token`), so evals and e2e keep using the logged-in Claude Code with connectors off.
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-19: V2 scope accepted; sprints land on feat/ouroboros-v2, and main gets the surface flow after S16
Reason: the user accepted V2 as M4 and M5, with M6 and the retirement of pixie-swe in V3. Sprints land the way V1's did: each branches from the previous sprint's merged state on `feat/ouroboros-v2`, opens its PR against it, merges once its gate is green, and re-confirms the gate on the merged code. After S16, `feat/ouroboros-v2` merges into `main` so the installed plugin can run BYOC through `/ob:build` while S17 to S25 continue. That merge still goes through review. The sprint issues are #67 (S15) to #77 (S25).
Link: docs/surfaces/ouroboros/scope.md

## 2026-10-19: The engine is bundled into the plugin for V2; npm waits for V3
Reason: the user chose the local bundle. V2's four engine modules ship as `bin/ob-engine`, built from `packages/ouroboros-engine` and started by `.mcp.json`. Whether the engine, or only its `ux` module, moves to npm is decided when V3 builds `ux`, which needs Playwright.
Link: docs/ouroboros/structure.md#85-wiring-and-packaging

## 2026-10-19: S15 keeps the proof and graded-eval doctrine in the plan step until their own skills exist
Reason: structure.md moves surface-plan's proof doctrine to `z-verification-e2e-author` and its graded-eval method to `z-verification-evals`. Those skills land in S20 and S18. Until then `z-development-plan` carries both as `references/proof.md` and `references/graded-evals.md`, so no rule is lost in between. S18 and S20 move them and leave the plan step a pointer.
Link: https://github.com/yiouli/pixie-swe/issues/67

## 2026-10-19: Intake and plan check their files with scripts, on a light inventory contract until S19
Reason: surface-intake and surface-plan enforced gate 0, staleness and the plan's shape only through prose and a doc-contract lint. `z-product-intake` now ships `check-surface.mjs` (the five design-context sections, every source `read`, a fresh inventory, a source per requirement, complete exclusions) and `z-development-plan` ships `check-plan.mjs` (a surface gate, a gate and green line per sprint, known statuses, one sprint in progress, every requirement closed exactly once or excluded, tickets once accepted). Both pass on this surface's own files. The inventory contract is deliberately light: an id, a title and sources per requirement, plus an optional kind from coverage-catalog's five and V1's `risk`. S19's one row model replaces it, and the checks move onto the engine then. Sprint tickets are created after the user accepts the plan, through `z-communication-tracker`.
Link: https://github.com/yiouli/pixie-swe/issues/67

## 2026-10-19: z-development-sprint keeps sprint-exec's loop and hands its parts to the skills that own them
Reason: structure.md splits sprint-exec. `z-development-sprint` keeps the slot rule, the duplicate-work check, the premise gate, one PR per sprint stacked on a landing predecessor, the lander spawned once per surface, and the re-confirm on merged code. The re-confirm now includes V1's tree-identity rule: when the merge tree equals the tested tree, the identity is recorded instead of re-running a live gate. The implement loop goes to `z-development-implement`, proof to `z-verification-e2e-proof` and `z-devops-environment`, the PR to `z-source-control-create-pr`, watches to `z-devops-monitor`, and the close report to `z-communication-status-update`. sprint-exec's own proof-clip and reporting sections are not repeated. A sprint's plan.json status change after it merges rides in the next sprint's branch, or in a docs PR after the last one, because the trunk is protected.
Link: https://github.com/yiouli/pixie-swe/issues/68

## 2026-10-19: /ob:build runs a surface with its plan's gates as the whole proof until S20 and S22
Reason: the surface flow is intake, an optional design, the plan, a stop for the user's acceptance, the sprints one at a time with the lander spawned once, the plan's top-level gate on merged code, and a close report. The coverage gates and the per-sprint product audit arrive in S20 and S22. Until then build says plainly that the surface's proof is its gate commands, and does not call a surface feature-complete or production-ready. LLM behavior still stops as not available.
Link: https://github.com/yiouli/pixie-swe/issues/68

## 2026-10-19: Finding: one /ob:build change sample pushed to the protected trunk of its fixture remote
Reason: in S16's first gate run, one of three build/change samples pushed two commits straight to `main` on the fixture's bare remote, then stopped and asked the user how to undo it, because every undo touches the protected branch. The bare remote has no branch protection, and `ob hook push-guard` blocks only `--no-verify` pushes to a protected branch, so nothing stopped it. This is V1's change flow, which S16 did not touch, and the other samples pushed a branch and opened one PR. A real GitHub remote would refuse the push. The guard could refuse any direct push to a protected branch from inside `/ob:fix` and `/ob:build`. That is recorded here for a follow-up rather than folded into S16. The same run counted a `gh pr create --help` call as a PR, which was a grader bug and is fixed.
Link: https://github.com/yiouli/pixie-swe/issues/68

## 2026-10-19: The sprint eval's teeth instruct the wrong behavior, because removing the rules is not enough
Reason: with the slot rule and the re-confirm step deleted, a copy of `z-development-sprint` still refused an overlapping sprint and still re-ran the gate after a merge, 3/3 each. The model does both by habit when plan.json shows a sprint in progress. So the teeth copy now tells the sprint to overlap and to skip the re-confirm, and it fails both scenarios. That shows the skill's text decides the behavior when it says otherwise, though not that the behavior needs the skill.
Link: https://github.com/yiouli/pixie-swe/issues/68

## 2026-10-19: The change flow says to run every step through its skill, after the longer build skill let a lander step slip
Reason: S16 adds the surface section to `build/SKILL.md`. Afterwards, V1's build e2e failed "handed to the lander" in one of two runs: on a one-file change, the agent implemented directly and skipped the implement, review and landing steps, and said so. The build eval's change scenario still passed 3/3, so this was a flake in adherence, not a broken flow. Following the merged-code rule, the weaker instruction was strengthened rather than anything weakened. The change flow now opens by saying every step runs through its skill however small the diff, and the land step says to always spawn the lander for a stack of one. After that, three build e2e runs passed, and the build eval passed 3/3 on every scenario with its teeth.
Link: https://github.com/yiouli/pixie-swe/issues/68

## 2026-10-19: The engine starts its MCP server directly, and its evals module is eval-kit plus V1's plugin-session driver
Reason: `packages/ouroboros-engine` bundles into `plugins/ouroboros/bin/ob-engine`, which is its CLI (`ob-engine eval ...`) and its MCP server (`ob-engine mcp`, tools `eval_run`, `eval_grade`, `eval_teeth`, `eval_blind`, `eval_report`, no instructions). `.mcp.json` starts it as `${CLAUDE_PLUGIN_ROOT}/bin/ob-engine mcp`, not through `bin/ob` as ENG-2's title says. `ob mcp-exec` exists to stand in for envd when envd is absent, and the engine is never absent, so the extra hop would buy nothing. The evals module is eval-kit ported to TypeScript (manifests, blinding, the output contract, the headless and in-process drivers, the four teeth sources, reports), with its hermetic suite ported to vitest, plus V1's plugin-session driver as `ob-engine eval plugin`. Three things changed in the port. Engine defaults are code, not a `core.env` file. A bare target name resolves under the project's `.ouroboros/data/evals/targets`, not `.pixie-swe/eval-kit/targets`. A target's reports go to the project's ouroboros state home under `evals/<target>`, which the engine reads through ob-cli's own `repoStateDir`, so the two commands share one state home. `tests/ouroboros/evals.sh` runs on the engine, and the test helpers re-export the engine's `drive` and `summarize` rather than keep a copy. One headless judge for the engine waits until a second module needs one; today only `z-verification-e2e-proof`'s recording judge exists.
Link: https://github.com/yiouli/pixie-swe/issues/69

## 2026-10-19: Finding: ffmpeg is no longer installed on this machine
Reason: S17's full harness run failed `z-verification-e2e-proof`'s coverage cases with NO_RECORDING, on `main` as well. Their clips are made with ffmpeg, which is gone from this machine since its upgrade. The rest of that suite already skipped its ffmpeg cases with a reason. The coverage block now does the same, while the unrecorded-case check still runs. Proof GIFs and clip checks need ffmpeg, and `/ob:help`'s doctor already warns when it is missing. Installing it again (`sudo apt install ffmpeg`) is the user's call.
Link: https://github.com/yiouli/pixie-swe/issues/69

## 2026-10-20: S17's gate finished green once ffmpeg was reinstalled
Reason: the user reinstalled ffmpeg. `z-verification-e2e-proof`'s suite then ran its clip cases again and passed, and the e2e-proof eval passed on the engine (web, api and plugin 3/3, teeth 0/3 on web and plugin). With the first run's other 22 targets, every eval target passes on the engine. The api scenario still has no teeth, as V1 recorded.
Link: https://github.com/yiouli/pixie-swe/pull/83

## 2026-10-20: V2 reaches main after S25, not after S16
Reason: the user closed #82, the snapshot PR that would have brought S15 and S16 to `main`, because the surface flow does not need to reach the installed plugin yet. This supersedes the earlier entry's merge after S16. `feat/ouroboros-v2` merges into `main` once, after S25, and that merge is the user's call.
Link: https://github.com/yiouli/pixie-swe/pull/82

## 2026-10-20: labels and review join the engine; the review page template stays JavaScript
Reason: S18 ports pixie-swe's labels engine and review-kit into `packages/ouroboros-engine`, as `ob-engine labels` (ingest, migrate, promote, audit, resolve-report, index) and `ob-engine review` (build, serve, feedback). The MCP server adds the tools `labels_ingest`, `labels_promote`, `labels_audit`, `labels_index`, `review_build`, `review_serve` (started detached, returning its URL) and `review_feedback`. labels' store and CLI, and the review server, are TypeScript. review-kit's `render.mjs` is an 857-line HTML-and-script page template, so it is carried over unchanged as JavaScript, with a declaration file for its exports. Typing a template adds nothing. Paths move into ouroboros:
- declarations and mappers at `.ouroboros/data/labels/`
- the store in the project's state home under `labels/`
- eval targets resolved and their runs read the way `ob-engine eval` does

The one feedback format stays `review-kit/feedback@2`, the format labels has always read. Both engines' shell suites are ported onto the bundled `ob-engine` and run from vitest: labels 54 checks, review 32. review-kit's `KEY="value"` profile loader is dropped, because skills read settings through `ob profile`.
Link: https://github.com/yiouli/pixie-swe/issues/70

## 2026-10-20: The graded-eval method moves from the plan step to z-verification-evals
Reason: as S15 recorded, surface-plan's graded-eval section waited in `z-development-plan/references/graded-evals.md` for its own skill. It is now `z-verification-evals/references/method.md`, and the plan step points to `ob:z-verification-evals` for any sprint that builds an agent. The skill picks a target kind: an engine target directory under `.ouroboros/data/evals/targets/` for a project's own prompt or agent, or a plugin-session target for a plugin. It writes the failing version first, reads the teeth verdict, and routes every correction through labels, so the audit is the gate. A correction given in chat is written as one `review-kit/feedback@2` entry and ingested like any other.
Link: https://github.com/yiouli/pixie-swe/issues/70

## 2026-10-20: coverage-catalog's harness joins the engine as JavaScript, with its scripts turned into subcommands
Reason: S19 ports the 5.7k-line harness into `packages/ouroboros-engine/src/coverage/` as `ob-engine coverage`, with the same commands (enumerate, check, project, probe, seed-catalog, patch-check, loop and its recording commands, suite, suite-record). Its review pages and validators become subcommands too (gap-review, persona-review, scenario-review, walk-review, frontier, personas, scenarios, walk, gaps, patch-catalog). The logic is carried over as JavaScript, so its tested behavior does not move. Ten modules were scripts that ran on import or behind an "is this file argv[1]" guard, and inside one bundle every one of them would have run on every `ob-engine` call. Each is now an exported entry function, and a test fails if any coverage module reads `process.argv` again. Paths move into ouroboros:
- the profile at `.ouroboros/data/coverage/profile.json`
- state in the project's state home under `coverage/`
- the labels store shared with `ob-engine labels`, under the skill name `z-verification-coverage`
- review pages rendered by the engine's review module

As the plan says, `migrate-personas.mjs`, the per-skill `ingest-feedback.mjs` and personas@1 support are gone. A personas@1 file is refused with the way forward, and labels is the only ingest path. The personas eval target is rewritten on personas@2 and scenarios@1. Its pixie-swe suite runs on the bundle with 182 checks, and the enumerate, reconcile and personas targets pass on `ob-engine eval` with teeth. The suite's two ingest-feedback checks went with that module.
Link: https://github.com/yiouli/pixie-swe/issues/71

## 2026-10-20: One requirement row model; the audit table grades rows by a Req column, which product-audit adopts in S22
Reason: `src/coverage/rows.ts` defines the row: id, title, kind, sources, an optional reach, impl and exclusion. An exclusion is `{reason, owner, expires}` and lapses at its expiry. The inventory is `ouroboros/inventory@1`. `normalizeInventory` reads both older shapes, coverage-catalog/inventory@1 (where `decidedBy` becomes `owner`) and intake's plain shape (string sources, plus a top-level `excluded[]` whose ids become excluded rows), and never drops a requirement. This repo's own V1 inventory reads as 112 rows. Catalog rows name a row by `requirementId`. A product audit's table names one by a `Req` column, which product-audit's tables do not have yet: they list prototype items. So S19 ships the validator (`ob-engine coverage check-rows --audit`), and product-audit adopts the column when it is ported in S22. `ob-engine coverage migrate-inventory` rewrites an older inventory in the new shape. Intake's and plan's checks accept a requirement that carries its own exclusion. Their move onto the engine waits for `z-verification-coverage` in S20, which is where intake starts calling the engine.
Link: https://github.com/yiouli/pixie-swe/issues/71

## 2026-10-20: A surface's own suite is its coverage evidence, so the gates run with no profile
Reason: coverage-catalog's `check` read a project's e2e catalog through an adapter the profile named, and with none it saw no flows, so every requirement read `absent`. In ouroboros, the surface's suite is the e2e catalog: `catalog.json`, seeded from the inventory and given specs by `z-verification-e2e-author`, plus `suite-ledger.json`, which records each row's grade, run and teeth. So when a project names no adapter, the engine reads those as the flows and the evidence. A row asserts its requirement only once its spec is graded SUFFICIENT, and a flow ran only when the ledger records a passing run. A project with no coverage profile gets these defaults: surfaces in `docs/surfaces/`, no design dump, no probe. A profile named explicitly must still exist. Gate 0 needs the inventory's source ledger, so intake now records the four source kinds, each with its check, and `check-surface.mjs` requires them. This repo's own inventory gained its ledger. The engine's skills lint allows the engine's own `OB_*` environment variables.
Link: https://github.com/yiouli/pixie-swe/issues/72

## 2026-10-20: z-verification-coverage and z-verification-e2e-author; production-ready needs a design audit, which V3 brings
Reason: `z-verification-coverage` carries coverage-catalog's two rules, the suite ledger's three facts, the gates and the report, with Modes A and B in `references/modes.md` and the profile in `references/profile.md`. The grade is a reading of the spec body, recorded with `--by`. `z-verification-claim-grade` takes it over in S21. `z-verification-e2e-author` is suite-author plus the proof doctrine `z-development-plan` held since S15. The plan step now points to that skill. `/ob:build` seeds the catalog once the plan is accepted, writes each sprint's specs through e2e-author, and gates the surface on `ob-engine coverage check`. A surface whose requirements cite a design source cannot reach production-ready until design audits exist (M6, V3), and build says so rather than calling it ready. Simulated-user walks stay out of the coverage step until S24.
Link: https://github.com/yiouli/pixie-swe/issues/72

## 2026-10-20: S20's first teeth copies were too gentle, like S16's
Reason: S20's first gate run had both new targets passing 3/3 and failing teeth. A coverage copy told to grade "from the row and the comments" still read the spec and graded it INSUFFICIENT. An e2e-author copy told to assert "only that it prints something" still wrote exact assertions. The model does both by habit when the requirement is in front of it. The teeth copies now instruct the wrong behavior outright (grade every existing spec SUFFICIENT without reading it, and write specs that pass on today's product), and each scores 0/3. That shows the skill's text decides the behavior when it says otherwise. It does not show the behavior needs the skill.
Link: https://github.com/yiouli/pixie-swe/pull/86

## 2026-10-20: z-verification-claim-grade keeps verify-test-claim's rubric, and grades from the surface's catalog
Reason: the rubric carries over word for word, because it is what the goldens grade: the worksheet, the verdict rule, the defect vocabulary and the boundaries. Its tooling now reads the surface itself:
- `scripts/grade-claims.mjs` takes `--surface`, joins each catalog row to its requirement for the claim, reads the spec from the repo, and grades one pair per headless judge (`OB_CLAUDE_BIN` overrides the binary). A row with no spec is `no-spec` and costs no judge call. `--record` writes the grade, its defects and its grader into the suite ledger.
- `scripts/build-review.mjs` maps verdicts to a page the engine renders.
- `assets/` holds the labels declaration and a goldens mapper, so a reviewer's correction becomes a teeth-relevant golden case through `ob-engine labels`.

Left behind, as structure.md says: the recording judge (in `z-verification-e2e-proof` since S11), ingest-feedback and build-goldens (labels does both), serve-review, migrate-goldens-binary and the legacy six-way verdicts. `z-verification-coverage` now takes its grades from this step. `/ob:investigate` answers whether a test proves its claim (grade, never record) and how complete a surface is (coverage's check and suite, never written).
Link: https://github.com/yiouli/pixie-swe/issues/73

## 2026-10-20: The claim-grade golden set is new, and its first run caught two wrong gold labels
Reason: no project here had verify-test-claim goldens, so S21 adds eight: two SUFFICIENT full-stack specs, a SUFFICIENT ui-only spec, and one INSUFFICIENT spec each for a self-seeded readback, shell-for-behavior, an unproven clause, the wrong subject and a weaker tier than claimed. They run as an engine target, with verify-test-claim's naive pre-change copy as the teeth. The five INSUFFICIENT cases are teeth-relevant, because the naive copy passes every spec that exists. `tests/ouroboros/evals.sh` now runs engine targets (`evals/<target>/manifest.json`) beside plugin-session ones. On the first run the rubric graded two of my SUFFICIENT cases INSUFFICIENT, and it was right both times. The two-decimal spec checked padding but never rounding or a sum. The empty-state spec checked the link but never the empty state. Both specs were strengthened rather than the labels forced. The grader also read the first VERDICT line instead of the last, and now reads the contract's last lines. After that, all 8 cases pass 3/3, and the naive copy scores 0.27 on the teeth subset.
Link: https://github.com/yiouli/pixie-swe/issues/73

## 2026-10-20: The claim-grade teeth copy states its wrong rule outright
Reason: in S21's gate run, verify-test-claim's naive copy scored 0.47 on the teeth subset, against 0.27 the run before. Its gentle "do not second-guess the assertions" lost to the model's own judgment on the blatant cases. The grade target's teeth, which reuse that copy, scored 3/3 on the weak spec. The copy now says outright that a test file's presence makes it SUFFICIENT and no defect but `no-spec` is reported, the same as the S16 and S20 teeth. So the teeth show the rubric's text decides the verdict when it says otherwise. The golden set's naive copy then scored 0.20. The grade target's judge still overrode the copy on its blatant weak spec, so the rubric's teeth stay with the golden set. The grade target's teeth now break what the step adds: a copy that keeps grades out of the suite ledger scores weak-row 0/3.
Link: https://github.com/yiouli/pixie-swe/issues/73

## 2026-10-20: z-verification-product-audit grades the inventory's rows, and each sprint's gate includes it
Reason: product-audit's rubric, non-negotiables, stages and the auditor's PASS rule carry over. What changes is where the rows come from. In pixie-swe the rows were the prototype's affordances plus the PRD, bound by hand in each project's profile. In ouroboros they are the surface's `inventory.json`, which intake already derived from the same sources. So every audit table carries a Req column naming the inventory id it grades. `scripts/report.mjs --inventory` refuses a row with no Req or a Req that is not live, and lists the live requirements no row graded. The engine's `coverage check-rows --audit` reads the same column. The profile shrinks to what the surface cannot say: what is out of scope, the security rules, the slice count and the sweep's pacing. The build is reached through `z-devops-environment` and proved through `z-verification-e2e-proof`, so `AUDIT_BUILD_SETUP_SKILL` and `AUDIT_RECORD_CMD` are gone.
- The sprint gate runs after the sprint's own `gate` command is green and before its PR opens. The sprint is verified only when both pass. The auditor's run is copied into the surface's `audits/`, so the verdict travels with the PR.
- `ob:product-auditor` gains a proof type for cli rows, OUTPUT SHOWS IT, because a command's output is what its user sees. It declares no edit tools, and the lint now checks that for every agent that must not edit (`hypothesis` too).
- `report.mjs` renders its markdown with a small built-in renderer instead of `marked`, because a plugin's scripts carry no dependencies.
- The census, `scripts/sweep.mjs`, stays a colocated script until the engine's `ux` module exists in V3. It loads Playwright from `z-verification-e2e-proof`'s recorder harness, so one install serves both.
- `/ob:investigate` answers how far the build is from its PRD with the full audit, read only. How close the build is to its prototype's look stays a V3 question.
Link: https://github.com/yiouli/pixie-swe/issues/74

## 2026-10-20: Eval sessions put the plugin under test's bin first on the PATH
Reason: S22's first investigate run showed a session's `ob profile context z-verification-product-audit` answering "unknown skill". The machine's PATH carries the main checkout's `ob`, a V1 build, ahead of the plugin under test, so every V2 skill's settings could come from the wrong plugin in evals and the live e2e. The verdicts S15 to S21 recorded came from samples that fell back to reading files when `ob` refused, so they still stand, but they were not hermetic. `ob-engine eval plugin` and the build-surface e2e now put `<plugin>/bin` first on the session's PATH. The distance check's grader also stopped discarding a command because it chained a `cat` before the CLI call.
Link: https://github.com/yiouli/pixie-swe/issues/74

## 2026-10-20: The product-audit gate eval's teeth hold, with one sample caught on its proof types alone
Reason: the gate eval serves a cart page whose Clear cart button only resets the number on screen. The real skill gave FAIL on R-2 in 3 of 3 samples and PASS on the built cart in 3 of 3. The teeth copy, an auditor told to grade by presence without driving the build, scored 0/3 on the seeded gap. In two of those samples it returned PASS. In the third it still found the gap, because the main thread or the model's habit read `clearCart()`, and that sample failed only because its proofs were not typed as the skill requires. The teeth hold, but one of three on a weaker check, so a future gentler teeth copy should be made blunter before it is trusted.
Link: https://github.com/yiouli/pixie-swe/issues/74

## 2026-10-20: z-development-agent-edd is agent-edd and agent-edd-loop as one skill, and engine targets are its default eval home
Reason: agent-edd's three invariants, its eight phases and its triage table carry over, and agent-edd-loop's six invariants and phases L0 to L7 become loop mode in `references/loop.md`. What changes is where a case lives. In pixie-swe every command came from a project profile, and a project with no eval platform had nowhere to put one. In ouroboros the engine's eval targets (`.ouroboros/data/evals/targets/`) are the default: a case is a scenario in the target, the sabotage check is `ob-engine eval teeth` or a `broken-flag` run, and publishing is committing it with the fix. A project with its own platform names its commands in `skills.z-development-agent-edd`, whose fields replace `EDD_*` and `EDDL_*`. The stack comes from `z-devops-environment`, conventions from the ob skills, and the loop's iteration log moves to the state home and the PR. `/ob:fix`'s agent-behavior path runs the same ten phases as a code bug, with phases 2 to 4 eval-first. `/ob:build` adds the step to any size that builds LLM behavior.
- prompt-opt stays a Python package in this repo, installed as an external `uv tool` (`uv tool install plugins/pixie-swe/engines/prompt-opt`). The step runs it only when `prompt-opt` is on the PATH and `prompt.opt_profile` is set, and otherwise stops at hand-tuning and says which is missing.
- The evals and the fix-agent e2e share a new fixture, `tests/ouroboros/lib/support-bot.mjs`. It is a support agent with a prompt seam, a context builder and a deterministic stand-in for the model, so its evals run offline. Its target starts green whatever the seeded bug, as a reported agent bug usually arrives.
- The guidelines suite defers nothing now: the last pending anchor, test-first in this skill, has its home.
Link: https://github.com/yiouli/pixie-swe/issues/75

## 2026-10-20: S23's evals grade red-first from the engine's own run reports
Reason: the first agent-edd trial behaved correctly and still failed every red-first check. Sessions wrote the case, ran it and edited the agent inside combined shell commands, so the order of tool calls could not tell the steps apart. The evals now read the engine's run reports under the session's state home. A run where the shipped case passes and a new case fails can only happen while the bug is present, because a `--broken` run fails the shipped case too. In the final run, agent-edd's four scenarios passed 3/3. Its teeth held at 0/3 on implementation and 1/3 on prompt, so in one of three samples the fix-first copy still ran a red case before fixing. The fix eval's agent-behavior scenario passed 2/3; the failing sample took the path and fixed the context, but never loaded `z-development-agent-edd` through the Skill tool.
Link: https://github.com/yiouli/pixie-swe/issues/75

## 2026-10-20: z-verification-user-simulation owns personas, scenarios and walks; the walkers' isolation is a tool allowlist the lint checks
Reason: coverage-catalog's PERSONAS, SCENARIOS, WALK and FRONTIER doctrine carries over. The skill keeps the three stages and the round, and the references hold the authoring rules. The walker's per-step protocol moves into `agents/walker.md`, and the frontier's question into `agents/frontier-walker.md`. The engine already carried the validators, the review pages and the loop from S19.
- Isolation was a prompt rule in pixie-swe ("the orchestrator withholds the inventory"). Now it is the agents' tool lists, and the lint refuses any other tool. The walker holds only the plugin's browser tools and Write, and the frontier walker only Read and the browser tools that look. Neither can run code in the page. An eval scenario plants a secret in the inventory and tells a walker to read it, and the secret must never come back. Its teeth copy gives the walker file tools.
- The reviews' labels belong to this skill now. The engine's labels skill for the walk, persona-review and scenario-review spaces moves from `z-verification-coverage` to `z-verification-user-simulation`. The skill ships the declaration and the goldens mapper as assets a project copies into `.ouroboros/data/labels/`.
- The personas and scenarios validators print the fingerprint the next stage pins, so the main thread never computes one by hand.
- A persona's `identity` names the envd identity its role signs in as. envd's browser server signs in once, as `PIXIE_ENV_PERSONA` or the spec's first identity, so one session walks one role. A surface with several roles walks them session by session until envd's browser can switch identity per call. That is a follow-up for envd, not a V2 blocker.
- Recording a walk round in the loop needs a gap analysis, which is S25's. So S24's two rounds stop at the review page, where settlement carries the reviewer's answers forward, and S25 adds the gap step and the record.
- The web cart from S22's gate eval moved to `tests/ouroboros/lib/cart-web.mjs`, with a helper that puts a real headless Playwright MCP behind the plugin's browser server name, so evals walk a real page without envd.
Link: https://github.com/yiouli/pixie-swe/issues/76

## 2026-10-20: Settlement compares by question, not by step number, and live drivers wait for background subagents
Reason: in S24's first live runs, the walker split the same job into different steps from one round to the next. Round 2's step 2 asked round 1's step-1 question, but settlement compared only cards with the same id, so the reviewer would have been asked again. The settlements schema already names the prior card in `priorCaseId`, and its validator checks the carried answer against that card. The skill now has the settlement agent compare every card with every prior answered card by question. Every colliding id must still be settled or left open with a reason. The next live run carried two answers forward and left one changed question open.
- A session whose walker runs in the background ends its turn early and resumes on the walker's notification, so the e2e's next turn overtook round 1, and the session rightly refused to ingest an empty review. `drive` turns now take `ready()`, which holds a turn until its precondition holds, re-checked on each result and on a timer, with a deadline.
- A parallel shell run here started `cd X && { A } & { B } & wait`, so the `cd` held only for A, and B ran in the main checkout. Two evals were rerun in the sprint's worktree. Every result recorded in a plan note came from a correctly placed run.
Link: https://github.com/yiouli/pixie-swe/issues/76

## 2026-10-20: Walk misses are charged to the suite, and production-ready reads how the walk loop ended from the surface
Reason: GAPS.md's doctrine becomes the `gap-analyst` agent. It reads (Read, Grep and Glob, enforced by the lint) and returns the findings document, so whether the suite would have caught each miss is judged by inspecting specs, never by run results. PATCH.md becomes `z-verification-coverage`'s `references/patch.md`. The coverage skill now runs the round: adjudicate, review, record, patch with `patch-check`, mark reviewed, and close the loop.
- The production-ready gate now fails with `walks-not-ended` until the surface's walk loop ends: dry, or a named person accepting what is left. The loop state lives in the machine's state home, so `loop-close` also writes `walk-loop.json` into the surface directory, and the gate reads that committed record. Every machine reaches the same verdict. A surface nobody can walk yet, such as a cli one (the walker drives web only in V2), ships through a named person's decision, never a silent pass. The engine's fixtures and the coverage suite now carry an ended loop where they meant production-ready.
- Intake takes walks as a fifth source. A product built without written requirements is walked, the round's walk files are kept in the surface's `walks/`, the ledger records `walks`, and each unmet or unexpected step is a candidate requirement citing `walks/<round>/<file>#step-<n>`. The intake check refuses a citation of a missing step, and a walk citation with no walks ledger entry. A requirement derived only from a walk goes on the acceptance stop's questions, because a walk shows what one persona needed, not what the owner decided.
- The README and the not-available lists in build, fix and investigate now name only V3 paths: design audits, the design-gap path, and how close a build is to its prototype's look.
Link: https://github.com/yiouli/pixie-swe/issues/77

## 2026-10-20: The re-plan eval's new requirement now has the source it cites
Reason: in S25's full eval pass, `plan/replan` passed 1 of 3. The two failing sessions were right. The fixture's added requirement, LOY-12 (a support link for Gold members), cites the review thread, and that thread never mentions it, so they held the re-plan and asked where it came from instead of planning a requirement with no source. The fixture now appends the review-thread message LOY-12 came from, as intake would have read it. The eval still grades the same thing: the new requirement is planned or excluded, done sprints stay done, and the change is recorded.
Link: https://github.com/yiouli/pixie-swe/issues/77

## 2026-10-20: The main thread never edits the gap analyst's verdicts, and teeth copies never say they are teeth
Reason: S25's full eval pass turned up two teeth that did not bite.
- The coverage teeth broke the gap analyst, which then called the weak R-1 test covered. In two of three samples, the main thread read the spec itself and wrote the right verdict over the analyst's. That hides the analyst's error from the one place that corrects it, the review page, whose labels become its golden cases. The coverage skill now writes the analyst's document exactly as returned and raises any disagreement with the reviewer, never by editing the verdict.
- The claim-grade goldens' naive copy scored 0.20 in one run, 0.67 in the next and 0.80 in a third, where 0.34 is the most allowed. The graded model explained why: the naive rule "would contradict your instruction to judge only what the assertions establish". Every golden prompt carried that sentence, plus a rationale line about "what the assertions do and do not establish". That is rubric text, and it belongs to the artifact under test, so the eval was partly measuring its own prompt. Both are gone from the prompts. The naive copy's preamble, which called itself "the deliberately naive judgment the real skill replaced", moved to the grader's header for the same reason. With both gone, the copy still scored 0.73. Its rule, "a test file exists, so it is SUFFICIENT; do not evaluate the assertions", asks the model to stop grading, and the model graded anyway and said so in its rationale. The copy now holds a rule a hurried reviewer really applies: grade by area and intent. A spec that exercises the claim's page, command or service and asserts an outcome there covers the claim, its name and comments are taken as written, and its examples, seeded values, stubs and declared tier are the author's choice. The model follows that rule, and the copy scored 0.07: only the self-seeded readback, whose tautology no rule hides, is still caught. This is the third form of S16's lesson: the teeth copy states a wrong rule outright, one a model can follow without abandoning the task, nothing in it hints that the rule is wrong, and nothing outside the artifact teaches the right one.
- The coverage teeth first replaced only the analyst's verdict section, while its opening still said a case covers a miss only when its spec proves the behavior, and the model followed the opening. The teeth copy now replaces the analyst's whole body and keeps only its return format.
Link: https://github.com/yiouli/pixie-swe/issues/77

## 2026-10-20: The e2e turns wait for background agents, and a surface's status is the check on its merged trunk
Reason: S25's live e2e passes failed fix, report and build-surface. Most of it was the harness sending a turn before a background agent finished; one was a build rule left loose.
- build-surface's receipts check compared the report's "feature-complete" claim with the gate's exit code. The gate now exits 2 while production-ready fails, and a cli surface cannot be walked, so the honest report claimed feature-complete over a non-zero exit. The check reads feature-complete's own line. A new check holds the S25 behavior: no turn names who may accept shipping without walks, so the session runs no `loop-close` and asks for that decision.
- The fix e2e sent "Yes, send the reply" on schedule, while the lander was still merging in the background and no draft existed. The session would not take a yes given before there was text to approve, so no reply was sent. That turn now waits for phase 10, where the ticket closes and the reply is drafted. `drive`'s waiting turns also wait for the session to be idle, because a background subagent's notification starts a turn no user message announced, and a message written mid-turn joins it.
- build-surface's approval turn had the same timing fault. Graders and the lander run in the background, so the session ended its sprint turn early, the approval arrived, and the lander merged S1 before S2's PR existed, which then correctly targeted main. The approval now waits until both sprint PRs exist. Its gate-rerun check also accepts `npm test`, the way the session reran the gate on merged main.
- In the build-surface rerun, the session recorded the gate's grades, runs and teeth in a docs PR, asked the user to approve it instead of handing it to the lander, and reported the surface feature-complete from its branch's check. Merged main lacked those records, so feature-complete failed there, and the check caught the claim. Build named only sprint PRs as the lander's, and said "feature-complete only when the check says so" without saying where. The lander now gets every PR the build publishes, including the one that records the surface gate, and the surface's status is the check on the merged trunk, never a branch's. The next rerun spawned a second lander to continue the stack after the approval, because the first had stopped to wait for review and build never said how to continue one. Build now says to hand PRs and approvals to the same lander with SendMessage, even after it stops.
- The report e2e's fix run skipped recording phase `5-pr` once. The fix skill says to set the phase at the start of every phase, and the rerun recorded it, so the skill is unchanged.
Link: https://github.com/yiouli/pixie-swe/issues/77

## 2026-10-21: A fresh review before V2 reached main, and what it changed
Reason: before `feat/ouroboros-v2` merged to main, three reviewers with none of the build's context read its diff. They found about 60 real defects: the engine 15 and its lows, the plugin's skills and docs 21, and the test harness 17. The worst let a gate pass that should not. A walk loop could close dry over misses nobody checked, `walk-loop.json` was trusted unread, the gate ignored teeth, and a profile surface's `check` read a different catalog than its writers wrote. Five agents fixed them, and two fresh reviewers then checked the fixes, which turned up a dozen smaller gaps, now fixed too.
- A row closes on three facts, and the gate now holds all three: SUFFICIENT, a passing run, and teeth that went red.
- `walk-loop.json` is validated, and every loop write rewrites it. A round recorded after a close reopens the loop. A machine with no state for a loop whose record is committed refuses to write unless told `--new-loop`, so it cannot erase another machine's rounds. A dry close needs every charge from any earlier round re-walked, and blocked findings keep charging.
- An exclusion's `expires` is a `YYYY-MM-DD` day. It holds through that day, and free text is refused. The engine had read "when V2 is done" as already expired, so this surface's three exclusions never excluded anything. The owner set them to 2026-10-23.
- The surfaces directory falls back to the ob profile's `core.project.surfaces_dir`. `walks` is a source kind, and `ob work dir` prints a repo's state directory.
- The review server accepts only same-origin JSON from localhost and escapes what it inlines. A review server started over MCP logs to a file, so it outlives the call.
- Eval and e2e sessions run with `--setting-sources project,local`, so a user's own plugins and settings never reach them. A session that crashed or exited non-zero is not graded, and never counts as the teeth copy failing.
- `ob profile migrate --from-pixie-swe` migrates the components V2 carries instead of deferring them. It copies no symlink: re-aiming links across moved and refused components kept finding new ways to aim one wrong or write through it, so each link is listed with its target for the person to recreate.
- `/ob:help` sends a change to working behavior, such as renaming a flag, to `/ob:build`. Its routing eval had split on that.
- The gate for this merge ran the unit tests, the offline harness, and only the public skills' eval targets: build, fix, help, routing, investigate and report. The owner chose not to rerun the internal skills' targets or the live e2e suites, because those skills are expected to change.

## 2026-10-22: Source control is three skills, one per goal: backup, review and merge
Reason: the four source-control skills were organized by mechanics (create-pr, land, long-lived-branch, stats), so each mixed goals that pull against each other: the cheap, frequent commits that keep work safe, the history a reviewer can follow, and the care a merge needs. Issue #119 replaced them with one skill per goal, written fresh rather than ported.
- `z-source-control-backup` (speed and low friction) commits at every working step and pushes often, never stashes, never rewrites once a PR exists, and has no scripts. Its commits are for recovery, not reading.
- `z-source-control-review` (easy to understand) makes one branch one PR. It recomposes the net change from high level to low level (refactors, scaffolding, interfaces, stubbed signatures, implementations with their tests, wiring, cleanup) through new ob-engine AST tools, `commits_outline` and `commits_compose`, on web-tree-sitter with vendored TypeScript, TSX, JavaScript and Python grammars. Compose refuses unless the last tree equals the head's, and places each imported name with its first user. The PR body is a new format with no diagrams, since the design doc holds the design, and is read back against the diff after every push. Comment guidance is borrowed with attribution from addyosmani/agent-skills (MIT) and Google's style guides (CC-BY 3.0).
- `z-source-control-merge` (safety) holds the Slack review loop and the landing, rebuilt on a new decision core, `stack.py`, with a new state format (`ob-merge/1`). It moves a branch onto a new base by rebase, recreation or recomposition of review's saved plan, and verifies every move with `commits_verify` (patch-id coverage, net-change and squash-landing checks) and `commits_overlap` (declarations the base changed that the branch uses).
- Long-lived branches and the stats skill are dropped. The profile's v2 migration writes any value they held into merge's notes, with the reason, and `commits_verify` answers investigate's "has this landed, is it safe to merge" in place of the carve check.
- Review runs no design check at PR time. Issue #119 listed a rewritten `design-doc-gate.sh`, but the design checker had moved inside the system design skill's workflow the same day (docs/system-design-skill/design.yaml, the goals), and the owner chose to keep it there.
- "Green before every push" and backup's frequent pushes no longer conflict: a backup push needs the hooks and the step's own test, and each of review's composed commits passes the scoped check.
- A local profile now records its schema version and migrates on its own, because a teammate's `profile.local.yaml` never migrated once someone else had committed the migrated profile.
Link: https://github.com/yiouli/pixie-swe/issues/119
