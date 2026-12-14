#!/usr/bin/env bash
# /ob:build's cleanup.sh removes a merged build's remote branch, Pixie env, worktree and local branch, and keeps
# whatever holds work no merged PR carries. Hermetic: a local bare origin, and stand-ins for gh and pixie-env on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLEANUP="$HERE/../../../../../plugins/ouroboros/skills/build/scripts/cleanup.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fails=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; fails=1; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; } # name, condition

# Stand-ins. gh answers `pr list --head <b>` from $T/prs/<b>.json; pixie-env names the env of a worktree from
# $T/envs/<worktree folder name> and logs every call.
mkdir -p "$T/bin" "$T/prs" "$T/envs"
cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
b=""; while [ \$# -gt 0 ]; do [ "\$1" = --head ] && b="\$2"; shift; done
f="$T/prs/\${b//\//_}.json"; [ -f "\$f" ] && cat "\$f" || echo '[]'
EOF
cat > "$T/bin/pixie-env" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$T/pixie-env.log"
case "\$1" in
  status) f="$T/envs/\$(basename "\$PWD")"; [ -f "\$f" ] || { echo "not_found: no env for this worktree; run env_up"; exit 1; }
          echo "\$(cat "\$f")  ready  gen 1/1  ec2" ;;
  down) exit 0 ;;
esac
EOF
chmod +x "$T/bin/gh" "$T/bin/pixie-env"
export PATH="$T/bin:$PATH" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

git init -q --bare -b main "$T/origin.git"
git clone -q "$T/origin.git" "$T/repo" 2>/dev/null
R="$T/repo"
mkdir -p "$R/.ouroboros"; printf 'source_control:\n  trunk: main\n' > "$R/.ouroboros/profile.yaml"
git -C "$R" add -A && git -C "$R" commit -qm init && git -C "$R" push -q origin main
git -C "$R" branch -q ob-records && git -C "$R" push -q origin ob-records

# branch <name> [state]: a worktree $T/wt-<name> on a new branch with one pushed commit, and a PR whose head is
# that commit (state MERGED unless given). Prints nothing; the worktree's env is env-<name>.
branch() {
  local b="$1" state="${2:-MERGED}" wt="$T/wt-$1"
  git -C "$R" worktree add -q "$wt" -b "$b" origin/main
  echo "$b" > "$wt/$b.txt"; git -C "$wt" add -A; git -C "$wt" commit -qm "$b"; git -C "$wt" push -q origin "$b" 2>/dev/null
  echo "env-$b" > "$T/envs/wt-$b"
  printf '[{"number":1,"state":"%s","headRefOid":"%s"}]\n' "$state" "$(git -C "$wt" rev-parse HEAD)" > "$T/prs/$b.json"
}
remote_has() { git -C "$R" ls-remote --exit-code origin "refs/heads/$1" >/dev/null; }
local_has() { git -C "$R" show-ref -q --verify "refs/heads/$1"; }
downed() { grep -qx "down env-$1 --wait 600" "$T/pixie-env.log" 2>/dev/null; }

# A merged branch with a clean worktree: everything goes (C1). Called from inside its own worktree.
branch done
out="$(cd "$T/wt-done" && bash "$CLEANUP" done 2>&1)"; echo "$out" | sed 's/^/      /'
check "merged: the remote branch is gone" "! remote_has done"
check "merged: the local branch is gone" "! local_has done"
check "merged: the worktree is gone" "[ ! -d '$T/wt-done' ] && ! git -C '$R' worktree list | grep -q wt-done"
check "merged: its Pixie env was taken down" "downed done"
check "merged: one removed line for each" "[ \"\$(grep -c '^removed' <<<\"\$out\")\" -eq 4 ]"

# An open PR: everything stays (C2).
branch open OPEN
out="$(cd "$R" && bash "$CLEANUP" open 2>&1)"; echo "$out" | sed 's/^/      /'
check "open PR: everything stays" "remote_has open && local_has open && [ -d '$T/wt-open' ] && ! downed open"
check "open PR: says why" "grep -q '^kept .*because' <<<\"\$out\""

# Uncommitted changes: the worktree, local branch and env stay; the merged remote branch still goes.
branch dirty; echo wip > "$T/wt-dirty/wip.txt"
out="$(cd "$R" && bash "$CLEANUP" dirty 2>&1)"; echo "$out" | sed 's/^/      /'
check "dirty worktree: worktree, local branch and env stay" "local_has dirty && [ -f '$T/wt-dirty/wip.txt' ] && ! downed dirty"
check "dirty worktree: the merged remote branch goes" "! remote_has dirty"
check "dirty worktree: says why" "grep -q '^kept .*because.*uncommitted' <<<\"\$out\""

# A local commit after the merged head: the local side stays.
branch ahead; echo more > "$T/wt-ahead/more.txt"; git -C "$T/wt-ahead" add -A; git -C "$T/wt-ahead" commit -qm more
out="$(cd "$R" && bash "$CLEANUP" ahead 2>&1)"; echo "$out" | sed 's/^/      /'
check "local commits past the merge: local branch, worktree and env stay" "local_has ahead && [ -d '$T/wt-ahead' ] && ! downed ahead"
check "local commits past the merge: says why" "grep -q '^kept .*because' <<<\"\$out\""

# The remote branch moved past the merged head: it stays.
branch moved
git -C "$T/wt-moved" commit -q --allow-empty -m late && git -C "$T/wt-moved" push -q origin moved 2>/dev/null
git -C "$T/wt-moved" reset -q --hard HEAD~1
out="$(cd "$R" && bash "$CLEANUP" moved 2>&1)"; echo "$out" | sed 's/^/      /'
check "remote past the merge: the remote branch stays" "remote_has moved"
check "remote past the merge: says why" "grep -q '^kept remote.*because' <<<\"\$out\""

# The trunk and ob-records are refused, even with a merged PR on them.
printf '[{"number":9,"state":"MERGED","headRefOid":"%s"}]\n' "$(git -C "$R" rev-parse main)" > "$T/prs/main.json"
out="$(cd "$R" && bash "$CLEANUP" main ob-records 2>&1)"; echo "$out" | sed 's/^/      /'
check "trunk and ob-records: both stay" "remote_has main && remote_has ob-records && local_has ob-records"
check "trunk and ob-records: says why for each" "[ \"\$(grep -c '^kept .*because' <<<\"\$out\")\" -eq 2 ]"

exit $fails
