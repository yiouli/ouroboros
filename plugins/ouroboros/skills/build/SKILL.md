---
name: build
description: Build what the owner asks for, from requirements to merged PRs whose behavior is proven, by completing small tasks against clear completion criteria. Use whenever the owner asks to build, implement, add or change a feature, or hands over a ticket, spec or design to build, even when they don't say "build".
argument-hint: <what to build, with any ticket, doc or design link>
---

# /ob:build

Follow this process. Steps 1 to 5 and 7 run in order, but Adapt (step 6) is not a stage after them: it can happen at any step. Whenever you learn something new, or the owner gives feedback, that changes a decision made in another step, adapt right then and resume where you were.

You are always either working or blocked on the owner, and your work record says which. Keep working, without ending your turn, as long as any work left moves the build closer to its completion criteria: a block on one task doesn't stop the tasks that don't depend on it, and a run in the background doesn't stop the next step that doesn't need its result. Never end a turn on a note about what you will do next, or on asking whether to go ahead: do it. A question never stops the build:

- **A blocker** is something the work can't go on without: something only the owner can do, such as an access or a credential; something the owner must approve because a mistake would be costly; or a question only the owner can answer. Call `work_block` with the actions the owner takes to clear it, as steps they can follow, and why it is worth doing: what stays blocked without it, and what you already tried. For a question, add `question` with the options to pick from, your recommended one first. Then say the blocker in your last message, with the question and its options, and end your turn. Once the owner answers or unblocks you, call `work_unblock` and resume where you were. When the owner tells you to pause, record the pause as a blocker the same way.
- **Any other question** is yours to decide: take the best option, say in a sentence which you took and why, and carry on.

Anything else that goes wrong is a reason to adapt and keep working.

Call `work_start` before step 1, with the ticket if there is one. Call `work_stage` at every stage change: `understanding` at step 1, `setting_criteria` at step 2, `designing` at step 3, `planning_tasks` at step 4, `building` at step 5, `delivering` at step 7, and `delivered` once every criterion passed or was skipped by the owner.

1. **Understand the requirements**
   - Read the requirements and their sources, and find gaps and conflicts.
   - Look up what the project already knows about it with `ob context context "<what the request is about>"`: the requirements, design parts, decisions and the owner's words it prints are what earlier work settled. A conflict with them is a gap to raise.
   - State your understanding: problem, users, goals, what is out of scope. Call `work_requirements` with it.
2. **Set completion criteria**. The criteria do two jobs. The owner reads them to check, before anything is built, that you aim at what they want. And you check the work against them to know, by yourself, when it is done: a build runs to its end with nobody watching, and the criteria are what tells you to stop. Both jobs ask the same two things of every criterion:
   - The owner and you, each judging alone, would very likely call its pass or fail the same way. It says what will be seen when the work is done, plainly enough for that: what is run or opened, on what, and what shows. A word that takes taste to apply, such as "relevant", "unrelated" or "clean", reads differently to each of you, while "`search sneakers` prints p4 first" reads the same. A criterion the two of you could read differently lets you finish work the owner would call unfinished.
   - You can check it yourself, with what you have. A criterion that waits on something from outside the build, such as a call nobody has made yet, tells the owner nothing about what they will get and leaves you unable to tell whether you are done. So make each call a criterion needs now, on your best judgment: the owner reads the criteria and corrects a call they disagree with, and a call that proves wrong later is a reason to adapt.

   You can check a criterion only with the skills and access to run its verification, so make sure of those first:
   1. Find the units the work touches: match its paths against `units.<unit>.paths` in `.ouroboros/profile.yaml`.
   2. For each unit, check that `.claude/skills/check-<unit>/SKILL.md` and `.claude/skills/run-<unit>/SKILL.md` exist.
   3. Run each access check the profile gives the unit: run every `check` entry's `call` and match its output against `expect`.
   4. If anything is missing or fails, fill each gap yourself with `/ob:hello gap <unit>: <what is missing>` (the Skill tool), then check again. It asks the owner only what only they can do, such as making a test account or signing it in. A step the owner skips there leaves its verification out: mark each criterion it would have proven as skipped by the owner, in the PR's Proof section and at delivery.
   5. Set the criteria the whole work must meet to be complete, each with how it will be verified: what you will do on the real interface and what you expect to see. Call `work_criteria` with them.
3. **Design**, covering the aspects the job needs:
   - System design: architecture, components, contracts, data.
   - UX design: flows, screens, states.
   - Other aspects: security, performance, migration, operations.
   - Make the hard design calls.
   - Write each design to a file, so the owner can open it outside this session. When `ob records path` prints a folder, the project keeps its records on its `ob-records` branch: write the file in the area's folder under that folder's `docs` folder, run `ob records save <the file>`, and call `work_design` with the URL it prints. Otherwise write it on the build's branch, commit it and push the branch, then call `work_design` with the file's URL on GitHub at that branch.
4. **Break the work into small tasks**
   - Give each task clear completion criteria of its own, each with how it will be verified.
   - Call out the sequence: which task comes first, and which depend on which. Call `work_tasks` with the tasks in that order.
5. **Complete each task, in order**, calling `work_task` as each one starts building, starts verifying and is done. Branch from `source_control.trunk` in `.ouroboros/profile.yaml`, and open each PR against it.
   1. Before the task's first edit, run `ob context impact --file <path>` for each file you will change. Read the requirements, decisions and owner's words it prints: the change keeps them true, and a change that would break one is a reason to adapt. When the graph can't be reached, say so in one line and carry on.
   2. Confirm in the code, with file and line, each premise the task rests on. A wrong one is a reason to adapt.
   3. Write the tests for the task's criteria first, and see each fail for the reason you expect, running them with the command `check-<unit>` gives for them: a test that passes before the change proves nothing. For a change to what an LLM agent says or decides, the test is an eval that runs the agent and checks what it says or decides.
   4. Build, then follow `check-<unit>` for each unit the task touches. It is a catalog of the unit's checks that don't run the unit, such as lint, type checks and unit tests, each with what it costs: pick the ones that suit your change, the cheap ones as you edit and, before the PR, every one the change can break. Run each check, here and while writing the tests, with the command the skill gives, even when a shorter local command looks the same: the project chose where its checks run, often a hosted environment, because installs and test runs on this machine compete for its disk and CPU with every other session on it.
   5. Run the unit with `run-<unit>` and test the change like a real user, end to end: use the product through the interface its users use (its pages, its API, its command, a session with its agent), do what each criterion describes, and capture what you see. Then call `work_verified` with each whole-build criterion's result. Don't rely on local tests alone: passing tests show the code matches the tests, not that the product works for the person using it. What such a test looks like depends on the kind of application. These pages in `${CLAUDE_SKILL_DIR}/references/` each show one kind, to read and follow when one fits the unit:
      - `e2e-web-app.md`: an app people use in a browser;
      - `e2e-service.md`: a service or an API other programs call;
      - `e2e-cli.md`: a command-line tool;
      - `e2e-agent.md`: an LLM agent, or a plugin or skill an agent loads, which an eval tests;
      - `e2e-library.md`: a library other code imports.

      What users see or do in an outside web app, such as a chat app's messages and buttons, is verified there as the test user `run-<unit>` names: through its driver's steps, or in the `test-browser` tools, which start signed in as that user. Never ask the owner to click or type for a check, and never point a test copy at the owner's own account.

      When a gap in the verification setup blocks a criterion, fill it with `/ob:hello gap <unit>: <what is missing>` at once, merge the branch it returns into the branch you verify on, and verify again. Never work around a gap for this build only.
   6. Read your whole diff for bugs and fix what you find. Open the PR with a Proof section, and call `work_pr` with it. Mark it ready only then. The owner reads the Proof section to decide whether the work is done, without opening the code or running anything, and paragraphs of prose make them read closely and take your word for it. So give each completion criterion an entry that shows its evidence, or says the owner skipped it: what the owner would have seen had they checked it themselves, such as a screenshot, a short clip, the command and what it printed, a table of what went in and what came out, or a before-and-after. Keep prose for what the evidence can't show, such as what was not proven and why, and leave out what no criterion needs. A picture or a clip reaches the owner only once it is uploaded and its Markdown line sits in the section: a file left on this machine, a sentence saying one was taken, or the text a screenshot tool printed shows them nothing. So for a criterion about what a user sees, post its screenshots or clip with `bash ${CLAUDE_SKILL_DIR}/scripts/host-proof.sh <file>...`, which uploads each file and prints the Markdown line to put in the section. `${CLAUDE_SKILL_DIR}/references/proof.md` shows two PRs before and after, and how to record a walk in a browser.
   7. After the merge, run the same checks from `check-<unit>` again on the trunk: another merge can break what passed on the branch.
6. **Adapt, at any step**: as soon as something learned (by you or the owner) changes a decision made in another step (the requirements, the completion criteria, a design, the task breakdown), revise that decision and everything that depends on it, update the agreed record (on `ob-records` with `ob records save` when the project keeps one, otherwise in the same PR as the code), then go back to the step you were in. Call the tool for each revised decision again (`work_requirements`, `work_criteria`, `work_design`, `work_tasks`). A replaced list of criteria or tasks starts again at pending with new ids, so record each one's progress again. Examples: a design call shows a requirement is wrong; a completion criterion turns out impossible to meet as designed; investigating a task breaks a premise of the design; the owner's feedback changes the scope.
7. **Deliver**: verify the whole work against the completion criteria from step 2, with `run-<unit>` on the merged trunk, the way a real user would use it (step 5). Call `work_verified` with each criterion's result, `skipped_by_owner` for one the owner chose to skip. When a criterion fails, adapt and keep working until it passes. Report each criterion with its evidence.
