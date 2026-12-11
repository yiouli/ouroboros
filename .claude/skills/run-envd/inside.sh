# run-envd's steps, run by drive.sh inside the envd container (bash -c "<this>" inside "<mcp-check.mjs>").
# Each step prints "ok <step>" or stops the run with "FAIL <step>: <why>". Never prints a token.
set -uo pipefail
fail() { echo "FAIL $1: $2"; exit 1; }
cd /repo/packages/envd

# 1. The CLI is this checkout's build.
want=$(node -p 'require("./package.json").version')
got=$(pixie-env --version) || fail version "pixie-env --version exited $?"
[ "$got" = "$want" ] || fail version "pixie-env says $got, packages/envd/package.json says $want"
echo "ok version $got"

# 2. The daemon answers the CLI over its socket with the token it wrote at start.
ls_out=$(pixie-env ls 2>&1) || fail ls "pixie-env ls exited $?: $ls_out"
echo "ok ls (daemon answers: $(printf %s "$ls_out" | head -1))"

# 3. The gateway answers a host no environment serves with its own 404 page.
body=$(curl -s -o - -w '\n%{http_code}' -H 'Host: nothing.localhost' http://127.0.0.1:7480/)
code=${body##*$'\n'}
[ "$code" = 404 ] || fail gateway "expected 404, got $code"
case "$body" in *"pixie gateway: no environment serves"*) ;; *) fail gateway "404 without the gateway's message: ${body%$'\n'*}" ;; esac
echo "ok gateway 404: no environment serves nothing.localhost"

# 4. lint passes the hello-stack example and refuses a spec that exposes a service it doesn't have.
work=$(mktemp -d)
cp -r examples/hello-stack "$work/good"
git -C "$work/good" init -q && git -C "$work/good" add -A && git -C "$work/good" -c user.name=d -c user.email=d@x.invalid commit -qm s
lint=$(cd "$work/good" && pixie-env lint 2>&1) || fail lint "hello-stack failed lint: $lint"
case "$lint" in *"0 errors"*) ;; *) fail lint "unexpected: $lint" ;; esac
echo "ok lint hello-stack: 0 errors"
mkdir -p "$work/bad"
printf 'services:\n  web: { image: nginx }\nx-env:\n  version: 1\n  project: bad\n  expose:\n    web: { service: nope, port: 80 }\n' > "$work/bad/compose.env.yaml"
git -C "$work/bad" init -q && git -C "$work/bad" add -A && git -C "$work/bad" -c user.name=d -c user.email=d@x.invalid commit -qm s
if bad=$(cd "$work/bad" && pixie-env lint 2>&1); then fail lint-bad "a spec exposing a missing service passed: $bad"; fi
case "$bad" in *nope*) ;; *) fail lint-bad "the refusal doesn't name the missing service: $bad" ;; esac
echo "ok lint refuses a spec exposing missing service nope"

# 5. The MCP endpoint, signed in with the machine's agent token, lists the agent tools.
mcp=$(node --input-type=module -e "$1" 2>&1) || fail mcp "$mcp"
echo "ok mcp $mcp"

# 6. A scoped token is minted and the audit log records it.
pixie-env token mint --principal run-envd:drive --envs own --verbs agent --ttl 1 >/dev/null 2>&1 || fail token "token mint exited $?"
audit=$(pixie-env audit --limit 20 2>&1) || fail audit "pixie-env audit exited $?: $audit"
case "$audit" in *run-envd:drive*) ;; *) fail audit "the audit log has no entry for the minted token" ;; esac
echo "ok token minted for run-envd:drive and audited"

rm -rf "$work"
echo "run-envd: driven (version, ls, gateway, lint, mcp, token)"
