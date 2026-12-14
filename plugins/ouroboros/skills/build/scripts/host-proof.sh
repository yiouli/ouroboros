#!/usr/bin/env bash
# Posts proof pictures where a pull request shows them, and prints one Markdown line per file.
#
# Usage: host-proof.sh <file>...
#
# Commits the files to the `ob-proof` branch of this repository and pushes it to origin, touching neither the
# working tree nor the current branch. Each line links a file by commit, so later uploads never change it, and
# GitHub shows it inline to anyone who can read the repository. Needs only git with push access and gh signed in.
set -euo pipefail

die() { echo "host-proof.sh: $*" >&2; exit 1; }

case "${1:-}" in -h|--help|"") sed -n '2,8p' "$0"; exit 0 ;; esac
for f in "$@"; do [ -f "$f" ] || die "not a file: $f"; done

REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)" || die "gh can't name this repository; run it inside the repository's checkout"
BRANCH=ob-proof
DIR="$(date -u +%Y%m%d-%H%M%S)-$RANDOM"

# The upload's own folder, each file written straight into the object store.
entries=""
for f in "$@"; do
  entries+="100644 blob $(git hash-object -w -- "$f")"$'\t'"$(basename "$f")"$'\n'
done
files="$(printf '%s' "$entries" | git mktree)"

for attempt in 1 2 3 4 5; do
  parent=""
  if git fetch -q origin "refs/heads/$BRANCH" 2>/dev/null; then parent="$(git rev-parse FETCH_HEAD)"; fi
  # The branch's tree with this upload's folder added beside the earlier ones.
  tree="$( { [ -z "$parent" ] || git ls-tree "$parent"; printf '040000 tree %s\t%s\n' "$files" "$DIR"; } | git mktree)"
  commit="$(git -c user.name=ob -c user.email=ob@localhost commit-tree "$tree" ${parent:+-p "$parent"} -m "proof $DIR")"
  if git push -q origin "$commit:refs/heads/$BRANCH" 2>/dev/null; then
    for f in "$@"; do
      name="$(basename "$f")"
      echo "![$name](https://github.com/$REPO/blob/$commit/$DIR/${name// /%20}?raw=true)"
    done
    exit 0
  fi
  echo "host-proof.sh: the push to $BRANCH failed; trying again ($attempt of 5)" >&2
  sleep "$attempt"
done
die "could not push to $BRANCH on origin; check that git push to origin works from this checkout"
