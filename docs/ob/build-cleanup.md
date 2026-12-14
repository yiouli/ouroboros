# /ob:build cleans up after its merge

## Problem

A build ends at delivery and leaves behind, for each branch it made, the remote branch on GitHub, the local branch,
its worktree and the worktree's Pixie environment. The merge skill and lander agent that once followed a merge were
cut on 2 Dec (pixie-swe GH-980), and nothing took their place. The ouroboros checkout now holds 24 local branches and
13 worktrees, and Pixie keeps a sleeping environment for many of them.

## Design

Cleanup becomes step 8 of /ob:build, after delivery is verified on the merged trunk. The build runs one script,
`skills/build/scripts/cleanup.sh <branch>...`, with every branch it pushed. A script, not prose, because each
removal rests on safety checks an agent should not re-derive, and a hermetic suite can prove a script.

For each branch the script decides from GitHub and git alone:

| Check | When it fails |
| --- | --- |
| The branch is not the trunk (the profile's `source_control.trunk`, and the remote's default branch) or `ob-records` | refuses the branch |
| `gh pr list --head <branch> --state all` shows a merged PR and no open one | keeps everything |
| The remote branch's tip is the merged PR's head or behind it | keeps the remote branch |
| The local branch's tip is the merged PR's head or behind it | keeps the local branch, its worktree and env |
| The worktree has no uncommitted or untracked changes | keeps the worktree, its branch and env |
| The branch is not checked out in the main checkout | keeps the local branch |
| `pixie-env down` succeeds | keeps the worktree, so the env can still be found from it |

The merged head is the newest merged PR's `headRefOid`. "Behind it" means an ancestor, so a branch whose newest
commits all merged counts, and one with a commit after the merge does not.

Removal order for one branch: the worktree's env (found by `pixie-env status` run inside the worktree, which keys
the env by the worktree), then the worktree (`git worktree remove`, never `--force`), then the local branch
(`git branch -D`, safe after the ancestry check, needed because squash merges leave the branch unmerged in git's
eyes), then the remote branch (`git push --delete` with a lease on the tip it checked, so a push that lands in
between is never lost).

The script runs from the main checkout, wherever it is called from, so removing the worktree the session sits in
works. It prints one line per thing: `removed <what>` or `kept <what> because <reason>`. It exits 0 when every
branch was looked at, kept or removed, since keeping is a correct outcome; it exits non-zero only on bad usage.

## Out of scope

Earlier builds' leftovers stay: other sessions may still work in them. The owner can run the script on any of them.
The work tools and their stages do not change: cleanup runs after `delivered`.
