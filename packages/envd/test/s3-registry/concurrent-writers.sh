#!/usr/bin/env bash
# Several registries writing one organization's S3 folder at once (docs/hosted-envd-service/s3-registry.md, GH-1160).
# Each round starts four registries on one folder of a real bucket, pushes eight images from all four at once, all
# sharing a new 30 MB layer and each with a 5 MB layer of its own, then pulls every image by digest through a fifth
# registry and checks every blob's bytes. Needs Docker, Node and the AWS CLI.
#   BUCKET=<a test bucket> AWS_PROFILE=<a profile that may write it> [ROUNDS=10] bash concurrent-writers.sh
set -euo pipefail
ROUNDS=${ROUNDS:-10}
B=${BUCKET:?BUCKET names a test bucket in us-east-2}
ROOT=/concurrent-writers/$(date +%s)
IMAGE=public.ecr.aws/docker/library/registry:3@sha256:66d78699d82f4e3d727920a71d4eea2fca96629a9179a92e3e5374c93283fdf5
DIR=$(cd "$(dirname "$0")" && pwd)
start_reg() { # name port
  docker rm -f "$1" >/dev/null 2>&1 || true
  docker run -d --name "$1" -p "127.0.0.1:$2:5000" \
    -e REGISTRY_STORAGE=s3 -e REGISTRY_STORAGE_S3_REGION=us-east-2 -e REGISTRY_STORAGE_S3_BUCKET=$B \
    -e REGISTRY_STORAGE_S3_ROOTDIRECTORY=$ROOT -e REGISTRY_STORAGE_REDIRECT_DISABLE=true \
    -e REGISTRY_STORAGE_DELETE_ENABLED=true -e REGISTRY_LOG_LEVEL=warn \
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN "$IMAGE" >/dev/null
}
# Session credentials can be short: wait for ones with at least 10 minutes left, so none expire mid-round.
fresh_creds() {
  while :; do
    eval "$(aws configure export-credentials --format env)"
    [ -z "${AWS_CREDENTIAL_EXPIRATION:-}" ] && return
    left=$(( $(date -d "$AWS_CREDENTIAL_EXPIRATION" +%s) - $(date +%s) ))
    [ "$left" -ge 600 ] && return
    sleep 20
  done
}
# A shared 30 MB layer, built once per round so it is new to S3 each round.
fail=0
for r in $(seq 1 "$ROUNDS"); do
  work=$(mktemp -d); head -c 30000000 /dev/urandom > "$work/shared.bin"
  printf 'FROM alpine:3.20\nCOPY shared.bin /shared.bin\nARG N\nRUN head -c 5000000 /dev/urandom > /own-$N.bin\n' > "$work/Dockerfile"
  for n in 1 2 3 4 5 6 7 8; do for t in 1 2 3; do docker build -q --build-arg N="$r-$n" -t "cw/img$n:r$r" "$work" >/dev/null && break; sleep 5; done; done
  fresh_creds
  for i in 1 2 3 4; do start_reg cw-reg$i 500$i; done; sleep 3
  pids=()
  for n in 1 2 3 4 5 6 7 8; do
    port=500$(( (n - 1) % 4 + 1 ))
    docker tag "cw/img$n:r$r" "127.0.0.1:$port/cw/img$n:r$r"
    docker push "127.0.0.1:$port/cw/img$n:r$r" > "$work/push$n.out" 2>&1 & pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" || fail=1; done
  start_reg cw-check 5009; sleep 2
  for n in 1 2 3 4 5 6 7 8; do
    digest=$(sed -n 's/.*\(sha256:[0-9a-f]\{64\}\).*/\1/p' "$work/push$n.out" | tail -1)
    if ! node "$DIR/verify.mjs" "http://127.0.0.1:5009" "cw/img$n" "$digest"; then echo "round $r img$n: FAIL"; fail=1; fi
  done
  docker rm -f cw-check >/dev/null
  echo "round $r: done (fail=$fail)"
  docker image rm -f $(docker images -q "cw/*" | sort -u) >/dev/null 2>&1 || true
  docker images --format '{{.Repository}}:{{.Tag}}' | grep '^127.0.0.1:500' | xargs -r docker image rm >/dev/null 2>&1 || true
  rm -rf "$work"
done
for i in 1 2 3 4; do docker rm -f cw-reg$i >/dev/null; done
echo "RESULT fail=$fail rounds=$ROUNDS"
exit "$fail"
