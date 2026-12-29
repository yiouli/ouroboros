# Filling one verification gap

`/ob:hello gap <unit>: <what is missing>` fills one gap in a unit's verification setup and leaves the fix in a
pull request of its own, so it outlasts whatever found it. `/ob:build` runs it itself when a gap blocks a
criterion. An engineer can run it too. No rounds, no lanes and no scope question: only the gap.

A gap is anything that stops `run-<unit>` from showing, end to end and without the engineer, what a criterion
needs. It may be a missing driver step, a test account or a sign-in, a credential or a setting the test copy
lacks, a scratch place to write to, a driver that fails on the setup rather than on the code, or two runs
that clash on one resource that can't be copied per run, such as one chat app's test workspace. A bug in the
product is not a gap: the build fixes that in its own work.

1. **Work in a worktree of your own**:
   `git worktree add ../<repo>-verify-<unit>-<slug> -b verify-setup/<unit>-<slug> origin/<trunk>`, `<slug>`
   being a few words of the gap. A build that is on an earlier gap branch for the same unit adds to that
   branch instead.
2. **Read the setup as it stands**: the unit's `units.<unit>` in `.ouroboros/profile.yaml`, `run-<unit>`'s
   skill, its template `.ouroboros/skills/run-<unit>/SKILL.md` and its driver, and the environment spec it launches.
3. **Fix it the way the lane guide sets a unit up** (`lanes.md`): The driver, Credentials and Outside apps
   say what each part holds, and `skills.md` says what the skill's text holds. Edit the skill's template, never the
   rendered skill, and name a profile value as `{{profile:<path>}}`. A gap in the test copy itself,
   such as its image, its fixture or its spec, is fixed there. For a clash on a shared resource, the driver
   takes the resource's lock for its whole run, as Runs at the same time says, and the resource goes in
   `shared.resources` with `ob profile set shared.resources.<name> '<what it is>'`. Change no product code.
4. **Ask the engineer only what only they can do**, in one `AskUserQuestion` for all of it. That covers
   making an account, a sign-in (`! ob browser-login --profile test <url>`), storing a secret or a token, or
   making a scratch place. Each question names the step and offers Done and Skip. Inside a build, call
   `work_block` before the question and `work_unblock` after the answer. After Done, check the step
   took: the store lists the secret's name, or the check passes. A Skip leaves that step out, and the return
   names it.
5. **Prove the fix**: launch the unit the way `run-<unit>` says, and run its driver until it exits 0,
   including the step the gap needed. Then run it once more from a fresh shell, following the skill line by
   line. Re-prove each changed check: `ob access prove environment --part <unit>`, and
   `ob access prove test_browser --part <unit>` when the test browser changed. Each obstacle you hit becomes
   a Gotcha or a Troubleshooting entry.
6. **Record and open the pull request**: `ob profile set` for each changed setting, then `ob skills sync`,
   then commit the templates and the skills it rendered, and push. Open the pull request against the trunk, titled `verification setup: <unit>: <gap>`.
   Its body says what was missing, what changed and what the proving run printed, and lists any step the
   engineer skipped.
7. **Return** the branch, the pull request's link and any step that was skipped. The build merges the branch
   into the branch it verifies on and goes on. The pull request is reviewed and merged on its own.
