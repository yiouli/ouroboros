#!/usr/bin/env bash
# Removes what a merged build leaves behind, for each branch given: the worktree's Pixie env, the worktree, the
# local branch and the remote branch. Removes only what a merged PR already carries, and prints one line per thing:
# `removed <what>`, or `kept <what> because <reason>`.
#
# Usage: cleanup.sh <branch>...    from anywhere in the repository; it works from the main checkout
#
# Keeps everything of a branch that is the trunk, ob-records, or has an open PR or no merged one. Keeps the local
# branch, its worktree and env when the branch has commits after the merged PR's head, or the worktree has
# uncommitted changes. Keeps a remote branch that moved past the merged head.
set -uo pipefail

[ $# -gt 0 ] && [ "${1:-}" != -h ] && [ "${1:-}" != --help ] || { sed -n '2,10p' "$0"; exit 2; }
common="$(git rev-parse --path-format=absolute --git-common-dir)" || exit 2
cd "$(dirname "$common")" || exit 2

trunk="$(awk '/^source_control:/{s=1; next} s && /^[^ ]/{s=0} s && $1 == "trunk:" {print $2}' .ouroboros/profile.yaml 2>/dev/null)"
default="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)"; default="${default#origin/}"

# The worktree that has refs/heads/<branch> checked out, if any.
worktree_of() {
  git worktree list --porcelain | awk -v ref="refs/heads/$1" '/^worktree /{p=substr($0, 10)} $0 == "branch " ref {print p}'
}
ancestor() { git cat-file -e "$1^{commit}" 2>/dev/null && git merge-base --is-ancestor "$1" "$2"; }

clean_local() { # branch, merged head
  local b="$1" head="$2" wt out env
  git show-ref -q --verify "refs/heads/$b" || return 0
  ancestor "$(git rev-parse "refs/heads/$b")" "$head" ||
    { echo "kept local branch $b, its worktree and Pixie env because it has commits the merged PR does not"; return 0; }
  wt="$(worktree_of "$b")"
  [ "$wt" != "$PWD" ] || { echo "kept local branch $b because the main checkout has it checked out"; return 0; }
  if [ -n "$wt" ]; then
    [ -z "$(git -C "$wt" status --porcelain)" ] ||
      { echo "kept worktree $wt, local branch $b and its Pixie env because the worktree has uncommitted changes"; return 0; }
    if command -v pixie-env >/dev/null; then
      if out="$(cd "$wt" && pixie-env status 2>&1)"; then
        env="$(awk 'NR==1{print $1}' <<<"$out")"
        pixie-env down "$env" --wait 600 >/dev/null 2>&1 ||
          { echo "kept worktree $wt and local branch $b because pixie-env down $env failed; run it again from the worktree"; return 0; }
        echo "removed Pixie env $env"
      elif ! grep -q not_found <<<"$out"; then
        echo "kept worktree $wt and local branch $b because pixie-env status failed: $(head -1 <<<"$out")"; return 0
      fi
    fi
    git worktree remove "$wt" || { echo "kept worktree $wt and local branch $b because git worktree remove failed"; return 0; }
    echo "removed worktree $wt"
  fi
  git branch -q -D "$b" && echo "removed local branch $b"
}

clean_remote() { # branch, merged head
  local b="$1" head="$2" tip
  tip="$(git ls-remote origin "refs/heads/$b" | awk '{print $1}')"
  [ -n "$tip" ] || return 0
  ancestor "$tip" "$head" || { echo "kept remote branch $b because it has commits after the merged PR's head"; return 0; }
  git push -q --force-with-lease="refs/heads/$b:$tip" origin ":refs/heads/$b" &&
    echo "removed remote branch $b" || echo "kept remote branch $b because the push that deletes it failed"
}

for b in "$@"; do
  case "$b" in
    "$trunk" | "$default" | ob-records) echo "kept branch $b because it is the trunk or ob-records, never a build's"; continue ;;
  esac
  read -r open n head < <(gh pr list --head "$b" --state all --json number,state,headRefOid | node -e '
    const prs = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const merged = prs.find((p) => p.state === "MERGED");
    console.log(prs.filter((p) => p.state === "OPEN").length, merged?.number ?? "-", merged?.headRefOid ?? "-");')
  [ "${open:-1}" = 0 ] || { echo "kept branch $b because it has an open PR, or gh could not list its PRs"; continue; }
  [ "$head" != - ] || { echo "kept branch $b because none of its PRs merged"; continue; }
  git cat-file -e "$head^{commit}" 2>/dev/null || { git fetch -q origin "pull/$n/head" 2>/dev/null && git cat-file -e "$head^{commit}"; } ||
    { echo "kept branch $b because the merged PR's head $head is not in this repository"; continue; }
  clean_local "$b" "$head"
  clean_remote "$b" "$head"
done
exit 0
