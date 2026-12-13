#!/usr/bin/env bash
# Merges origin/<release> into <trunk> and pushes <trunk>, so the trunk holds everything the release branch has.
# Runs in a checkout of the trunk with the identity to commit as. On a conflict it aborts, pushes nothing and fails.
set -euo pipefail
release=$1 trunk=$2
for _ in 1 2 3; do
  git fetch -q origin "$release" "$trunk"
  git checkout -q -B "$trunk" "origin/$trunk"
  if git merge-base --is-ancestor "origin/$release" HEAD; then echo "$trunk already holds $release"; exit 0; fi
  if ! git merge -q --no-edit -m "Merge $release into $trunk after a release" "origin/$release"; then
    git merge --abort
    echo "merging $release into $trunk conflicts; merge it by hand" >&2
    exit 1
  fi
  # The trunk may have moved since the fetch; merge again from the new one.
  git push -q origin "HEAD:$trunk" && { echo "merged $release into $trunk"; exit 0; }
done
exit 1
