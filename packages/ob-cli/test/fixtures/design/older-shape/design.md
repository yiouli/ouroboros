# Stacked pull requests: design

How ouroboros links the stacked pull requests it opens into GitHub stacks, and lands them with
GitHub's stack merge.

## Contents

- [Part 1: Review](#part-1-review)
  - [1. Problem](#1-problem)
  - [2. Goals and non-goals](#2-goals-and-non-goals)
  - [3. Solution](#3-solution)
- [Part 2: Implementation](#part-2-implementation)
- [Part 3: Appendix](#part-3-appendix)

## Part 1: Review

### 1. Problem

**The job.** Ouroboros is a set of instructions and helper scripts that Claude Code, a coding
agent, follows to build software changes. When a feature is too big for one pull request (PR), the
build command splits it into increments, and its review step opens one PR per increment. The fix
command, which repairs a reported bug end to end, opens PRs through the same review step. Each
increment's branch starts from the branch below it, and its PR targets that branch, so a reviewer
sees only that increment's change. A chain of PRs built this way is a **stack**, each PR in it is a
**layer**, and the lowest layer targets the **trunk**, the branch everything merges into. An agent
called the **lander** then asks reviewers for each layer, by a message in a Slack channel, and
merges a layer only once someone other than its author has approved it, either with a GitHub
review or with an agreed emoji reaction on that Slack message. The lander works in **passes**: each
pass reads the state of every layer from GitHub, decides one next step per layer, does the steps
that need work, and waits for something to change.

GitHub has its own notion of a stack. PRs linked into a GitHub stack show a map of the whole stack
on each PR, can be merged together in one atomic step, and are retargeted and rebased by GitHub
when a layer below them merges. To **retarget** a PR is to change the branch it targets; here, from
the merged layer's branch to the trunk. Merging a layer of a stack also merges every unmerged layer
below it.

**The desired outcome.** The owner, the person who reviews and merges the repository's PRs, sees every stack as one unit on GitHub from the moment its PRs
open, and a stack lands in as few merges and test runs as its approvals allow, with no layer
landing unreviewed.

**The owner's needs.**

| # | Need |
| --- | --- |
| N1 | **See a stack as one unit without linking it by hand.** The stack map and its order are on each PR when review starts. |
| N2 | **Merge a stack, whole or up to a layer, in one action.** No layer that nobody approved lands with it. |
| N3 | **The layers above a merged one stay clean and mergeable.** Each keeps showing only its own change, and the agent and GitHub never both move the same branch. |
| N4 | **Stacked work keeps landing where GitHub's stacks are missing.** That is the case on GitHub Enterprise Server, for PRs from forks, and whenever GitHub refuses to link a chain. |
| N5 | **A stack shaped by hand is the stack that lands.** PRs the owner added to or removed from the stack on GitHub are in or out of the landing. |

**What gets in the way.** GitHub treats PRs as a stack only once they are linked through its
interface or its Stacks API, and it merges stacked PRs only through its asynchronous merge API. In this
repository, every stack was linked from the owner's account, outside ouroboros, often minutes
before merging it ([evidence A](#a-evidence)).

### 2. Goals and non-goals

| # | Goal | Needs |
| --- | --- | --- |
| G1 | **Every stacked PR joins its GitHub stack as soon as it opens.** Its stack lists it in the same order as the branches. | N1 |
| G2 | **The lander lands every ready layer in one stack merge.** All approved, green layers from the bottom up merge in one atomic request. | N2 |
| G3 | **No layer merges without a current approval.** Every layer a stack merge lands has an approval from someone other than its author, and the approval saw that layer's content. | N2 |
| G4 | **GitHub moves the layers above a merge, and every move is verified.** The lander moves a branch only when GitHub could not, and checks every move, whoever made it. | N3 |
| G5 | **Without GitHub's stacks, a chain still lands.** The lander merges it one layer at a time and moves each layer above onto the trunk itself. | N4 |
| G6 | **The lander follows GitHub's stack.** When a stack exists, its members and order come from GitHub, and ouroboros never adds back a PR the owner removed. | N5 |

Non-goals:

- **Reshaping a stack.** Reordering, folding or inserting layers is the owner's to do on GitHub,
  and the lander follows the result.
- **The gh-stack extension.** It is GitHub's command line tool for stacks, and it keeps its own
  local record of each stack, which would compete with the branches ouroboros already tracks
  ([alternatives B.1](#b1-how-ouroboros-reaches-stacks)).
- **Review requests and approvals.** Who is asked, where, and what counts as an approval are the
  lander's existing rules, used unchanged.
- **Merge queues.** A repository that merges through a queue keeps doing so, and GitHub decides
  how the stack enters it.

### 3. Solution

Ouroboros reaches stacks through GitHub's REST API, called with `gh api`, the GitHub command
line's generic request command, so a machine needs nothing installed beyond `gh` itself
([alternatives B.1](#b1-how-ouroboros-reaches-stacks)).

```mermaid
flowchart TB
  owner["Owner<br/>reviews and approves"]
  subgraph ob["Ouroboros"]
    direction LR
    review["Review step<br/>opens each PR"]
    lander["Lander agent<br/>lands the stack"]
    script["Stack script<br/>links, reads, plans"]
  end
  subgraph gh["GitHub"]
    direction LR
    prs["Pull requests"]
    stacks["Stacks API"]
    amerge["Asynchronous merge API"]
  end
  review -- "Link" --> script
  lander -- "Link, read, plan" --> script
  script -- "Group and read stacks" --> stacks
  script -- "Read PRs" --> prs
  lander -- "Merge" --> amerge
  lander -- "Push moved branches" --> prs
  owner --> prs
```

**The stack script's linker groups PRs into a stack (G1, G6).** One script owns the agent's view of
a stack. Its **linker** takes a PR and walks down the open PRs whose branches are the bases below
it, until it reaches the trunk. When none of that chain is in a GitHub stack, it creates one from
the whole chain. When the chain is already in a stack, it only appends the new PR, and only when
the PR's base is the branch of the stack's top layer, so it never undoes an order the owner set.

**The linker leaves alone what the owner took apart (G6).** It never links a PR whose history on GitHub shows it was once removed from a stack, so a PR or a whole
stack the owner took apart stays apart.

**The linker writes nothing but the grouping (G1).** A chain that forks, with two open PRs on one
base, is reported and left unlinked. The linker is the script's only write to GitHub: it groups PRs that already
exist and never pushes, merges or edits a PR ([alternatives B.2](#b2-where-the-linker-lives)).

**The reader and the planner (G5, G6).** The script's **reader** returns a stack's layers bottom
first, from GitHub's stack when one exists, and from the chain of base branches otherwise. It asks
GitHub on every pass, because the owner can link or reshape a stack between passes. Only GitHub's
answer that stacks are missing or refused sends the pass down the chain path; a timeout or a server
error is retried on the next pass ([alternatives B.4](#b4-how-the-lander-knows-stacks-are-available)).
The **planner** decides one step per layer on each pass, from what the reader saw and from the
lander's own record of review requests and Slack approvals.

**The review step links at open, the lander at landing (G1).** The review step links a stacked PR
right after opening it, so the owner sees the stack map while reviewing. The lander runs the linker
on the stack it is handed by the build or fix command before its first pass, so a chain opened by
an older run is linked too ([alternatives B.3](#b3-when-a-stack-is-linked)). At landing the linker
follows the same rules as at open, so a PR whose link failed when it opened joins its stack then.

**The lander lands the stack (G2, G3, G4, G5).** Its design is
[Part 1.1](#part-11-landing-a-stack).

#### Use case: open a stacked PR

When GitHub refuses to link the chain, as it does for PRs from forks, the review step tells the
build or fix command that called it, and the stack lands as a plain chain.

## Part 1.1: Landing a stack

The lander turns a linked stack of approved layers into merged commits on the trunk, with as few
merges as the approvals allow.

### Role

The build or fix command hands the lander the stack's PRs, bottom first, and the lander owns them
until each has merged or a person stops it. The stack script's reader and planner tell it, on each
pass, what GitHub shows and what step each layer needs; the lander does the steps, posts in Slack,
pushes moved branches and sends merges.

| Goal | What it means for landing |
| --- | --- |
| G2 | One merge request lands every layer from the bottom up to the highest ready one. |
| G3 | Every layer in that request has a current approval the lander checked itself, and its head is the one the lander judged. |
| G4 | After a merge, the lander moves no layer that GitHub is still moving, and verifies every layer that moved. |
| G5 | Without a GitHub stack, one layer merges per pass, and the lander moves the next one onto the trunk. |

### Solution

```mermaid
flowchart TB
  subgraph lander["Lander agent"]
    direction LR
    pass["Pass loop"]
    guard["Merge guard"]
    mover["Branch mover"]
  end
  planner["Stack script<br/>reader and planner"]
  slack["Slack review channel"]
  subgraph gh["GitHub"]
    direction LR
    prs["Pull requests"]
    amerge["Asynchronous merge API"]
  end
  pass -- "Read and plan" --> planner
  planner -- "Read stack and layers" --> prs
  pass -- "Requests and approvals" --> slack
  pass --> guard
  guard -- "Merge" --> amerge
  pass --> mover
  mover -- "Push moved branches" --> prs
```

**The pass loop merges at the highest ready layer (G2).** Each pass gets one step per layer
from the planner and does every step that needs work, lowest layer first, then waits for GitHub or
Slack to change. With a stack, the planner names one **merge point**: the highest open layer for
which that layer and every open layer below it are approved, passing their checks and mergeable.
GitHub lands all of those layers in one atomic merge, and the layers above stay open, so they do
not each wait for a rebase and a fresh test run between merges
([alternatives B.5](#b5-how-much-one-merge-lands)).

**Every layer is open for review at once (G2).** With a stack, every layer is asked for review
as soon as its checks pass, since each shows only its own change, so approvals for several layers
can arrive together and one merge can land them.

**The merge guard checks approval on every layer itself (G3).** GitHub enforces its own branch
rules at merge time, but a Slack approval counts for the lander and not for GitHub, so the lander
never relies on GitHub to refuse an unapproved layer. An approval covers the commits it saw: it
survives a move that keeps a layer's content, and a new commit voids it. Right before a merge, the
guard re-reads every layer the merge lands and sends it only when every head matches the plan.

**The guard never resends a merge GitHub refused (G3).** When GitHub refuses a merge whose layers the
lander judged ready, for example because its rules want a GitHub review where only Slack approved,
the lander reports that layer to the owner in its review thread and does not send the same merge again until something
on it changes.

**The branch mover moves what GitHub cannot (G4, G5).** It moves a layer onto a new base when GitHub cannot, and verifies
every moved layer, whoever moved it.

#### Use case: land an approved stack

```mermaid
sequenceDiagram
  autonumber
  actor O as Owner
  participant L as Lander
  participant S as Stack script
  participant G as GitHub
  L->>S: Link the handed stack
  S->>G: Create the stack, or append to it
  O->>G: Approve the layers
  L->>S: Read and plan
  S->>G: Read the stack and each layer
  S-->>L: Merge at the highest ready layer
  L->>G: Read every layer the merge lands again
  L->>G: Merge asynchronously, at the top layer's head
  loop until GitHub reports a result
    L->>G: Ask for the merge result
  end
  G->>G: Retarget and rebase the layers above
  L->>S: Read and plan on the next pass
  L->>L: Verify each moved layer
```

- **Plan after the approvals (steps 3 to 6).** A layer approved after the plan moves the merge
  point up on a later pass.
- **Guard the merge (steps 7 and 8).** A **head** is the newest commit of a PR's branch. The
  asynchronous merge names the top layer's head and is refused if that branch has moved, but it
  names no head for the layers below, which is why the guard re-reads them first. A push to a lower layer in
  the moment between that read and the merge is a risk the design accepts, since the lander is the
  only writer of those branches while it lands them ([alternatives B.6](#b6-guarding-the-lower-layers)).
- **Wait for the result (step 9).** The merge runs in the background on GitHub. Once it reports,
  the lander compares the head each layer merged at with the head the guard judged, and reports any
  difference to the owner, which closes the accepted risk after the fact.
- **Let GitHub move the rest (steps 10 to 12, G4).** GitHub retargets the layers above at the
  trunk and rebases them, and the lander does not move them itself, so two movers never race on one
  branch. On its next pass the branch mover checks each moved layer, and a layer whose changes differ
  goes back through review.

#### Use case: a layer GitHub cannot rebase

GitHub cannot rebase a layer whose change conflicts with the new trunk. After a stack merge, the
lander checks the layers above on every pass, and moves a layer itself as soon as GitHub reports a
conflict on it, or once ten minutes have passed with the layer still on its old base
([alternatives B.7](#b7-the-grace-window)). Every push the lander makes names the head it last saw
and fails when the branch has moved since, so a push that races a late rebase by GitHub fails
instead of overwriting it.

#### Use case: a repository without stacks

On GitHub Enterprise Server, or when GitHub refuses to link a chain, the planner allows one merge
per pass, through GitHub's ordinary merge at the reviewed head. After each merge the lander itself
retargets the layer above and **restacks** it: it rebuilds that layer's branch on the new trunk
from the layer's own commits only. Without a stack, the lander keeps its rule of asking for review
on a layer only once nothing below it is open, since it lands one layer per pass and an earlier
approval would not land that layer any sooner.

## Part 2: Implementation

### 1. Files (G1 to G6)

| File | Change | Goals |
| --- | --- | --- |
| `plugins/ouroboros/skills/z-source-control-merge/scripts/stack.py` | New commands `link`, `guard` and `merge-result`; `discover` and `snapshot` read GitHub's stack; `plan` gains the stack rules in section 4 | G1 to G6 |
| `plugins/ouroboros/skills/z-source-control-merge/SKILL.md` | §4b runs `link` after `discover`; the step table gains `verify-move`, `refused` and `merging`; §4k merges through the asynchronous merge when the snapshot has a stack; §7 documents the new state fields | G2 to G6 |
| `plugins/ouroboros/skills/z-source-control-review/SKILL.md` | §7 runs `stack.py link` right after `gh pr create` when the base is not the trunk, and reports its result | G1 |
| `plugins/ouroboros/agents/lander.md` | A PR handed later is linked with `stack.py link` before the next pass | G1 |
| `plugins/ouroboros/skills/build/SKILL.md`, `plugins/ouroboros/skills/z-development-sprint/SKILL.md`, `plugins/ouroboros/skills/fix/SKILL.md` | The stacking bullets say the review step links each PR into its GitHub stack, and that a refused link is reported and lands as a plain chain | G1, G5 |
| `tests/ouroboros/skills/z-source-control-merge/test_stack.py`, `run.sh` | Scenarios and mutants for every rule in section 4 and for `link`'s decisions | G1 to G6 |
| `tests/ouroboros/skills/z-source-control-merge/evals/merge/target.mjs` | Scenarios `stack-merge` and `stack-link` | G1, G2, G3 |
| `tests/ouroboros/lib/fake-gh.mjs` | Answers `gh api` for the Stacks API and the asynchronous merge from fixture files | G1, G2 |

### 2. GitHub calls (G1, G2, G5, G6)

These are the only GitHub requests the design adds, and they serve linking (G1), the stack merge
(G2), the fallback (G5) and membership (G6). Every call goes through `gh api` with the header
`X-GitHub-Api-Version: 2026-03-10`, the REST version that carries stacks. `stack.py` makes them
through one helper, `stacks_api(repo, method, path, body=None) -> (status, parsed body)`, which
runs `gh api -i` so it can read the status, and raises `StacksError(status, message)` for any
status it is not told to expect.

| Call | Use | Answers |
| --- | --- | --- |
| `GET /repos/{r}/stacks?pull_request={n}` | The stack a PR is in | 200 with a list of zero or one stack; 404 means stacks are unavailable on this host |
| `GET /repos/{r}/stacks?per_page=1` | Whether stacks are available at all | 200 available; 404 unavailable; anything else raises |
| `POST /repos/{r}/stacks`, body `{"pull_requests": [bottom, …, top]}` | Create a stack | 201 with the stack; 422 refused |
| `POST /repos/{r}/stacks/{number}/add`, body `{"pull_requests": [next, …, top]}` | Append above the top | 200 with the stack; 409 retried once after four seconds; 422 refused |
| `GET /repos/{r}/issues/{n}/timeline` (paginated) | Whether a PR was ever removed from a stack | any item with `event == "removed_from_stack"` |
| `PUT /repos/{r}/pulls/{n}/merge-async`, fields `sha`, and `merge_method` or `merge_action=merge_queue` | The stack merge | see section 5 |
| `GET /repos/{r}/pulls/{n}/merge-async/{uuid}` | The merge's result | 200 with `status` and `details` |

A stack, as the list, create, add and get calls return it, has this shape; `pull_requests` is
bottom first and keeps merged and closed members:

```json
{ "id": 2881242, "number": 310, "base": { "ref": "main" }, "open": true,
  "pull_requests": [ { "number": 304, "state": "open", "draft": false, "merged_at": null,
                       "head": { "ref": "gh-296/ob-mcp-exec", "sha": "a2c9…" } } ] }
```

The stack's `number` is the `{number}` in the add and unstack paths. Its **top** is the last
member of `pull_requests` whose `state` is `open`, and the top's branch is that member's
`head.ref`. The synchronous merge endpoint and `gh pr merge` cannot merge a stacked PR, so a PR in
a stack is only ever merged through `merge-async`; a PR outside a stack keeps `gh pr merge
--match-head-commit`.

### 3. The stack script's interface (G1, G3, G5, G6)

The script's commands are the contract between the skills and GitHub for linking (G1), guarding a
merge (G3), the fallback (G5) and membership (G6). The new commands print one JSON value on one
line to standard output (`json.dumps(value)`, no indent); the existing commands keep their output
as it is. Problems go to standard error.

```text
stack.py link         --repo R --trunk T --pr N [--mode open|landing]
stack.py discover     --repo R --trunk T (--top N | --prs a,b,c)
stack.py snapshot     --repo R --trunk T --prs a,b,c
stack.py plan         --snapshot F [--state F] [--grace-minutes 10] [existing options]
stack.py guard        --repo R --heads 101=<sha>,102=<sha>
stack.py merge-result --repo R --pr N --uuid U [--every 10] [--at-most 900]
```

**`link`** reads the chain, the stacks and the timelines, then decides through a pure function so
the scenarios pin each rule without GitHub:

```python
def link_action(pr, chain, stack, removed, trunk):
    """pr: the PR number to link. chain: the open PRs from the trunk up to pr, bottom first, each
    {"number", "head", "base"}, or None when two open PRs share a base on the way down. stack: the
    stack (section 2's shape) that any PR of the chain is in, or None. removed: the set of PR
    numbers whose timeline has removed_from_stack. Returns (action, numbers, reason), where
    action is "create", "append" or "none", and numbers is the PR list to send, bottom first."""
```

Its rows are checked in this order, and the first that matches wins:

| Row | Situation | Returns |
| --- | --- | --- |
| 1 | `chain` is None | `("none", [], "forked")` |
| 2 | `chain` has one PR and no stack | `("none", [], "single")` |
| 3 | any PR of the chain is in `removed` | `("none", [], "removed")` |
| 4 | `pr` is a member of `stack` | `("none", [], "already")` |
| 5 | `stack` is None | `("create", [all chain numbers], "")` |
| 6 | `pr`'s chain passes through `stack`'s top, and every chain PR above the top is not in `stack` | `("append", [chain PRs above the top], "")` |
| 7 | otherwise | `("none", [], "not-on-top")` |

Around it, `link` turns GitHub's answers into the same outcome: a 404 from the Stacks API gives
`reason: "unavailable"`, a 422 gives `reason: "refused"` with GitHub's message, and a 409 is
retried once. It prints `{"pr", "action", "reason", "message", "stack", "members", "mode"}`, where
`action` is `created`, `appended` or `none`, `stack` is the stack number or null, and `members` is
the stack's PR numbers after the call. It exits 0 for every outcome above, and 1 only when
`StacksError` is raised for another status. `--mode` is recorded in the output and changes no
decision.

**`discover`** prints a list of PR numbers, bottom first. When any given PR is in a stack, the list
is that stack's `pull_requests`. Otherwise it walks base branches as it does without stacks, and
stops below the first PR whose timeline has `removed_from_stack`, printing the PRs it left out to
standard error. So a stack the owner took apart is not landed as a chain either.

**`snapshot`** adds a top-level `"stack": {"available": bool, "number": int|null, "members":
[int]}`, and to each PR `"mergedAt"` (ISO time or null) and `"inStack"` (bool). A snapshot without
these fields plans exactly as before, so a lander from before this design and one after it read
each other's snapshots safely.

**`guard`** reads each PR named in `--heads` (`<number>=<sha>`, comma separated) and exits 0 when
every head matches, printing `{"moved": []}`; otherwise it exits 1 and prints `{"moved": [numbers
whose head changed]}`. The plan row's `heads` object is written in this form by joining
`f"{n}={sha}"` with commas; the row also carries it ready-made as `headsArg`.

**`merge-result`** polls `GET …/merge-async/{uuid}` every `--every` seconds. When `status` is
`merged`, `enqueued` or `failed` it prints the response and exits 0. When it is still `pending`
after `--at-most` seconds, it prints `{"status": "pending"}` and exits 2.

### 4. Plan rules with a stack (G2, G3, G4, G5)

The planner applies these rules to a PR whose `inStack` is true when the snapshot's `stack.available`
is true. Every other PR keeps today's rules, which is G5. `plan --state` reads the new state fields
of section 6 as well as the existing ones.

1. **Review on every layer.** The `blocked-below` step does not apply to an open layer in a stack:
   a layer whose base is an open layer's branch goes through the same checks as one on the trunk,
   so `request-review` comes as soon as it is green.
2. **One merge point.** Each layer's step is first computed as if it held the merge slot. Walking
   the stack's open layers bottom first, the merge point is the highest layer such that it and
   every open layer below it would be `merge` (or `enqueue`). Its row is `merge` or `enqueue`, with
   `through` listing every layer it lands, bottom first, `heads` mapping each to its head sha, and
   `headsArg` holding the same for `guard`. A ready layer below the merge point is `held`, reason
   `lands with #M`; a ready layer above a layer that is not ready is `held`, reason `waits for #X
   below`.
3. **A refused merge stays refused.** When the merge point's record has `refused.heads` equal to
   the current `heads` of its `through`, its row is `refused`, an idle step, with
   `refused.message` as the reason. It clears when any head of `through` changes, or when any
   layer of `through` gets a GitHub review or a Slack approval later than `refused.at`, since the
   usual cause of a refusal is a rule that wants a review GitHub can see.
4. **A merge in flight is not sent again.** When the merge point's record has a `merge_request`
   whose `heads` equal the current ones and whose `at` is less than an hour old, its row is
   `merging`, an idle step. When the record has a `uuid`, the lander runs `merge-result` with it;
   when `uuid` is null (the answer was 200 or 409, or the lander stopped before reading it), the
   lander does nothing and later snapshots show the PRs merged or queued.
5. **GitHub moves the layers above.** For an open layer whose base is a merged layer's branch, or
   which still carries a merged layer's head commit, the step is `awaiting-github` while that merged
   layer's `mergedAt` is less than `--grace-minutes` old. After that, the step is today's
   `retarget`, then `restack`. A layer reported `CONFLICTING` skips the wait: it is `retarget`
   when its base still names the merged branch, and `rebase` once it targets the trunk.
6. **Verify every move.** A layer whose record has `moved_from` and whose `headSha` differs from
   `moved_from.head` is `verify-move`. The lander runs `ob-engine commits verify --old
   <moved_from.base>..<moved_from.head> --new <trunk>..<headSha>` (the engine command §3 of the
   merge skill already uses) and `git range-diff` over the same ranges, then deletes `moved_from`.
   When verify says NOT ACCOUNTED, the layer's content changed, so the lander also sets
   `content_changed_head` to its `headSha`; the planner treats every approval on that layer as
   older than its newest commit while `content_changed_head` equals its head, so it goes back
   through review with today's `ask-reapproval`.

For a layer whose base is still an open layer's branch, rule 2 does not read GitHub's
`mergeStateStatus`, because GitHub may report such a layer blocked only because its base is not the
trunk; readiness there is approval, passing checks and `mergeable` not `CONFLICTING`. GitHub still
applies its own rules to every layer when the merge runs, and a layer it refuses comes back as
section 5's `refused` ([risks C](#c-risks-the-design-accepts)). A Stacks API call that fails with
anything but 404 raises in `snapshot`, so the pass is retried by the wait loop instead of falling
back to chain rules. A `merge_request` older than an hour no longer makes the row `merging`; the
next `merge` row sends the request again, and GitHub's 409 says when the first is still queued.
The new steps `verify-move` (work), `refused` and
`merging` (idle) each get a row in the skill's step table, which `run.sh` already enforces.

### 5. Merge with a stack (G2, G3)

This replaces `gh pr merge` for a layer in a stack, so one request lands every ready layer (G2) and
only the heads the guard judged (G3). For a `merge` or `enqueue` row whose PR is in a stack, the
lander first runs §4k's `ob proof check` on every PR in the row's `through`, and stops at the first
that fails, as it does for a single PR. Then it runs:

```bash
python3 "$STACK" guard --repo "$OB_PROJECT_REPO" --heads "<the row's headsArg>" || continue   # a head moved: next pass
gh api -i -H "X-GitHub-Api-Version: 2026-03-10" -X PUT "repos/$OB_PROJECT_REPO/pulls/<N>/merge-async" \
  -f sha=<the row's headSha> -f merge_method="$OB_SOURCE_CONTROL_MERGE_METHOD"   # enqueue: -f merge_action=merge_queue instead
```

Before the request it writes `moved_from: {head, base}` on every open layer above the merge point,
where `head` is that layer's head and `base` is the head of the layer below it, and `merge_request:
{uuid: null, at, through, heads}` on the merge point. `merge_request` stays until the pass that
compares the merged heads with it. Then, by the answer:

| Answer | The lander records and does |
| --- | --- |
| 202 with `details.uuid` | sets `merge_request.uuid`, then runs `merge-result` |
| 200 | nothing new; the next pass finds the PRs merged or queued and compares them as below |
| 409 | nothing new; a merge is already queued, and the next pass reads it |
| 400 or 422 | deletes `merge_request`, records `refused: {heads, at, message}` on the merge point, and posts the message in its review thread |
| `merge-result` `merged` or `enqueued` | nothing yet; on the first pass where every PR of `merge_request.through` is merged, records `merged: {at, sha}` for each from the snapshot, compares each one's final head with `merge_request.heads`, reports any difference to the user and in that PR's review thread, and then deletes `merge_request` |
| `merge-result` `failed` | deletes `merge_request`, records `refused` as for 422 |
| `merge-result` exit 2 | keeps `merge_request`; the next pass's `merging` row asks again |

Every push the lander makes during landing already moves a branch only with `git push
--force-with-lease=<branch>:<the head it last saw>`, by the merge skill's hard rules, and this
design keeps that rule unchanged.

### 6. State file fields (G2, G3, G4)

The state file records the merge request (G2), a refused merge (G3) and the heads of the layers
GitHub will move (G4). It stays `ob-merge/1`; these fields are optional, and an older lander
reading a newer file ignores them:

```json
{
  "prs": {
    "103": {
      "merge_request": { "uuid": "0d5e…", "at": "<iso>", "through": [101, 102, 103], "heads": { "101": "<sha>", "102": "<sha>", "103": "<sha>" } },
      "refused": { "heads": { "101": "<sha>", "102": "<sha>", "103": "<sha>" }, "at": "<iso>", "message": "<GitHub's message>" }
    },
    "104": {
      "moved_from": { "head": "<sha before the merge>", "base": "<sha of #103's head>" },
      "content_changed_head": "<sha>"
    }
  }
}
```

The lander writes all four fields, at the moments section 5 and rule 6 name; `plan` only reads
them.

### 7. Skill text (G1, G2, G5)

These edits put the commands above into the steps that run them, for linking (G1), merging (G2)
and the fallback (G5).

- **Review §7**, after `gh pr create`: when the base is not the trunk, run `python3
  "${CLAUDE_PLUGIN_ROOT}/skills/z-source-control-merge/scripts/stack.py" link --repo
  "$OB_PROJECT_REPO" --trunk "$OB_SOURCE_CONTROL_TRUNK" --pr <n> --mode open`, and put its
  `action`, `reason` and `message` in the hand-over to the build or fix command.
- **Merge §4b**: after `discover`, run `link --mode landing --pr <top>`, then `discover` again, so
  the list it records is GitHub's stack.
- **Merge §4k**: section 5's commands and answer table for a PR in a stack; `gh pr merge` stays for
  one outside. Its "restack the PR directly above" paragraph applies only outside a stack.
- **Lander**: a PR the parent hands later is linked with `link --mode landing` before the next
  pass.
- **Fake gh** (`tests/ouroboros/lib/fake-gh.mjs`), in lifecycle mode: `pr list` honours `--head`
  and `--base`; `api -i` prints `HTTP/2.0 <status> <reason>`, a blank line, then the body; the
  Stacks API calls read and update `<state>/gh-stacks.json`, a JSON list of section 2's stack
  objects; `issues/<n>/timeline` answers from `<state>/gh-timeline-<n>.json`, or `[]`; and
  `merge-async` answers 202 with a fixed `uuid`, whose result is `merged`. The two new scenarios
  join the target's `teeth.mustFail` list.
- **Build §3, sprint §4 and fix**: one sentence each, where they hand PRs to the lander, that the
  review step links each stacked PR into its GitHub stack, and that a refused link is reported to
  the user and the stack lands as a plain chain.

### 8. Build plan

The scenario runner is `bash tests/ouroboros/skills/z-source-control-merge/run.sh`, whose fixtures
are the in-file snapshots of `test_stack.py`. The eval runner is `bash tests/ouroboros/evals.sh
<target> --samples 3`, which prints `PASS  <target> (TEETH)` when every scenario passes on every
sample and the teeth fail. Mutants are listed in `run.sh` as `mutant <name> …` lines and print
`ok    teeth caught: <name>`.

| Increment | Scope | Depends on | Done when |
| --- | --- | --- | --- |
| 1. Design | This doc (all goals) | none | `bash ~/.claude/plugins/cache/pixie-swe/ob/*/skills/z-development-system-design/scripts/check-design-doc.sh pr-stacks` exits 0 |
| 2. Read and link | `stack.py`: `stacks_api`, `link` and `link_action`, `discover` and `snapshot` with stacks, `guard`, `merge-result`; scenarios for each `link_action` row and for a snapshot without stack fields (G1, G5, G6) | 1 | `run.sh` exits 0 and prints `ok    teeth caught: link-row-<k>` for rows 1 to 7 and `ok    teeth caught: discover-keeps-removed` |
| 3. Land with a stack | Section 4's rules, section 5, the step table, section 6's fields; eval scenario `stack-merge`: three approved green layers #7, #8, #9 in stack 30, where the fake gh log must show one `PUT repos/acme/shop/pulls/9/merge-async` with `sha` equal to #9's head and no `pr merge` call (G2, G3, G4) | 2 | `run.sh` exits 0 and prints `ok    teeth caught: <name>` for `merges-past-unready`, `resends-refused`, `moves-during-grace`, `skips-verify-move` and `keeps-changed-approval`, and `bash tests/ouroboros/evals.sh merge --samples 3` prints `PASS  merge (TEETH)` |
| 4. Link on open and at landing | Section 7's review, merge §4b, lander, build, sprint and fix text; fake gh answers the Stacks API from `<state>/gh-stacks.json` and logs every call; eval scenario `stack-link` in the merge target: a two-PR chain with no stack, where the session must send one `POST /repos/acme/shop/stacks` with `[7, 8]` (G1) | 3 | `run.sh` of the merge and review skills (`tests/ouroboros/skills/z-source-control-review/run.sh`) exit 0, and `bash tests/ouroboros/evals.sh merge --samples 3` prints `PASS  merge (TEETH)` |

Increment 2 adds commands nothing calls yet. Increment 3 lets the lander land a stack, including
one the owner linked by hand, and changes nothing for a chain with no stack. Increment 4 makes
ouroboros link stacks itself, so it comes after the lander can land them. Reverting increment 4
alone leaves stacks unlinked by ouroboros; reverting increment 3 needs increment 4 reverted first,
because a lander without section 5 would merge a stacked PR with `gh pr merge`, which GitHub
refuses.

### 9. Acceptance

Each check runs in the scenario runner or the eval, against the fixtures named in section 8.

1. A two-PR chain with no stack: `link` returns `created` with `members` `[7, 8]` (G1).
2. A stack ending at #7, with #8 on #7's branch: `link --pr 8` at landing returns `appended`
   (G1).
3. Three approved, green layers: the plan's merge point is the top layer with `through` `[7, 8,
   9]`, and the eval's fake gh log has one `merge-async` request, on #9 (G2).
4. The same stack with #8's approval older than its newest commit: the merge point is #7, and #9
   is `held` (G3).
5. A merged layer with `mergedAt` five minutes old: the layer above is `awaiting-github`; at
   eleven minutes it is `retarget`; when `CONFLICTING` at five minutes it is `retarget` (G4).
6. A snapshot without stack fields, or with `stack.available` false: every scenario that passed
   before this design passes unchanged (G5).
7. A chain where #8's timeline has `removed_from_stack`: `link` returns `none` with `removed`, and
   `discover --top 9` leaves #8 and #9 out (G6).

## Part 3: Appendix

### A. Evidence

Measured on the `yiouli/pixie-swe` repository with `gh api`, on the day this design was written, in UTC:

| Stack | PRs | Linked | Merged |
| --- | --- | --- | --- |
| 310 | #304 to #309 | 18:20:46 by the owner's account | 18:21:59 to 18:22:04 |
| 278 | #265 to #272 | 08:27:51 | 08:28:05 to 08:28:08 |
| 254 | #245 to #252 | 04:22:22 | 04:22:35 to 04:22:39 |
| 242 | #227 to #238 | 23:20:34 the evening before | 01:31:54 to 01:32:05 |
| 189 | #128 to #131 | 04:16:02, five days earlier | 05:20:58 to 05:21:01 |

No ouroboros code called the Stacks API at the time, so every link was made outside it. The open
chains #314, #316 and #318, and #258 to #283, all had `stack: null`. A probe on throwaway draft PRs
#323 and #324 showed that `POST /stacks` linked them as stack 325, that `GET
/stacks?pull_request=324` found it, that the upper PR reported `mergeStateStatus` of `UNSTABLE`
(its checks, not its base) while its base was still the lower branch, and that `POST
/stacks/325/unstack` left a `removed_from_stack` event on both timelines. The local `gh` was 2.46,
which has no stack commands of its own.

GitHub's documentation, read the same day: [About stacked PRs](https://docs.github.com/pull-requests/get-started/about-stacked-prs),
[REST endpoints for stacked pull requests](https://docs.github.com/en/rest/pulls/stacks),
[Stacked pull requests REST and GraphQL APIs](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests-rest-and-graphql-apis),
and the [merge-async endpoints](https://docs.github.com/en/rest/pulls/pulls).
The feature is generally available on github.com, and GitHub Enterprise Server does not have it.

### B. Alternatives and trade-offs

#### B.1 How ouroboros reaches stacks

The `gh-stack` extension does linking (`gh stack link`), merging (`gh stack merge`) and syncing in
one command each. It has to be installed on every machine, and its local tracking of stacks would
be a second record beside the branches and commit plans ouroboros keeps; its `submit` also opens
PRs itself, which the review step owns. GraphQL is read-only for stacks. The REST API needs only
`gh`, at the cost of ouroboros following API changes itself.

#### B.2 Where the linker lives

A separate script would duplicate the chain walk that `discover` already does. Keeping `link` in
`stack.py` gives one view of a stack; the script's rule that it never pushes or merges still holds.

#### B.3 When a stack is linked

Linking only at landing would leave the owner reviewing unlinked PRs. Linking only at open would
leave chains opened by older runs unlinked, and a link that failed at open unrecovered. Linking at
both, with the same rules, covers both; the removal rule keeps either run from undoing the owner's
choices. The owner chose this over a landing link that only creates.

#### B.4 How the lander knows stacks are available

A profile setting would be one more value to keep right per host. One read per pass costs a request
and stays current. Retrying only non-definite errors keeps a GitHub outage from switching a stacked
landing to chain mode.

#### B.5 How much one merge lands

Merging one layer per pass gives the smallest decision each time, but each merge makes GitHub rebase
every layer above and rerun its checks before the next can land. Merging at the highest ready layer
lands them together; the owner chose it.

#### B.6 Guarding the lower layers

`merge-async` pins only the requested PR's head. Merging one layer at a time would pin every head,
at B.5's cost. The guard's re-read narrows the window to the seconds before the request, and the
after-merge comparison reports anything that slipped through.

#### B.7 The grace window

Moving a layer at once races GitHub's own rebase; never moving it leaves a conflicted layer stuck.
GitHub usually finishes in seconds and reports a conflict as soon as it finds one, so ten minutes
bounds only the case where GitHub reports nothing. The lease on every push makes a late race fail
safely.

### C. Risks the design accepts

- **The planner judges an upper layer ready without GitHub's merge state.** The probe saw
  `UNSTABLE` from checks only, so GitHub's state for such a layer is not a reliable signal. When
  GitHub's own rules then refuse the stack merge, the merge is reported and not resent, which costs
  the owner a look but never lands an unready layer.
- **The Stacks API is new.** A change in its shape fails the `stacks_api` helper, and the pass
  falls back only on a 404; any other error stops progress and is reported, rather than landing
  wrongly.
- **A repository that dismisses stale reviews on push** loses GitHub approvals when GitHub rebases
  the layers above. The planner then sees no approval and asks for a re-look, which is safe.
