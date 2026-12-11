# Shared by skill suites: check that a skill file keeps its rules, with teeth.
#   keeps_rules <file> <phrase>...   prints each lost phrase; returns how many were lost
keeps_rules() {
  local f="$1" flat n=0 r; shift
  flat="$(tr '\n' ' ' < "$f" | tr -s ' ')"
  for r in "$@"; do grep -qF -- "$r" <<<"$flat" || { echo "  lost: $r"; n=$((n + 1)); }; done
  return $n
}
# rules_suite <name> <file> <phrase>...   runs keeps_rules and a teeth case that drops the first phrase
rules_suite() {
  local name="$1" f="$2"; shift 2
  if keeps_rules "$f" "$@"; then echo "ok    $name keeps its rules"; else echo "FAIL  $name lost rules"; return 1; fi
  local m; m="$(mktemp)"; grep -vF -- "$1" "$f" > "$m"
  if keeps_rules "$m" "$@" >/dev/null; then echo "FAIL  teeth: $name without \"$1\" survived"; rm -f "$m"; return 1; fi
  echo "ok    teeth: $name without \"$1\" is caught"; rm -f "$m"
}
