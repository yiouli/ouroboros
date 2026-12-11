#!/usr/bin/env bash
# Neutral stand-in for a project's build-version command.
#
# A real profile derives this from whatever actually serves the build, so that a
# capture's version names the tree it was taken against and a later proof can be
# refused when it does not. This one has no build to ask, so it prints a fixed
# string and refuses the same way a real one does when given nothing to look up.
set -euo pipefail

TARGET="${1:-}"
if [ -z "$TARGET" ]; then
  echo "usage: build-version.sh <target>" >&2
  exit 1
fi

echo "build-0000000dummy"
