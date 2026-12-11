#!/usr/bin/env bash
# Fills a prompt template: {{NAME}} becomes NAME from <run>/e2e/run.env, or from a NAME=value argument.
#
#   render.sh <template> <run folder> [NAME=value]...
set -euo pipefail
TEMPLATE="$1" T="$2"; shift 2
declare -A V
while IFS='=' read -r k v; do [ -n "$k" ] && V[$k]="${v%\"}" && V[$k]="${V[$k]#\"}"; done < "$T/e2e/run.env"
for kv in "$@"; do V[${kv%%=*}]="${kv#*=}"; done
text="$(cat "$TEMPLATE")"
for k in "${!V[@]}"; do text="${text//\{\{$k\}\}/${V[$k]}}"; done
if grep -o '{{[A-Z_]*}}' <<<"$text" | sort -u | grep -q .; then
  echo "render: unfilled: $(grep -o '{{[A-Z_]*}}' <<<"$text" | sort -u | tr '\n' ' ')" >&2
  exit 1
fi
printf '%s\n' "$text"
