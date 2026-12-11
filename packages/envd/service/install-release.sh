#!/bin/bash
# install-release.sh: installs a release of the account executor (design §13.5, ACX-7). The stack's user-data runs
# it at first boot, and the executor runs it to update itself.
#
#   install-release.sh <ReleaseUrl> <version|latest> <ReleaseIdentity> [--no-restart]
#
# It reads <ReleaseUrl>/latest for `latest`, downloads <version>/pixie-executor-<version>-linux-x64.tar.gz, checks it
# with cosign verify-blob against ReleaseIdentity (sigstore:<oidc issuer>#<identity> with its .sigstore.json bundle,
# kms:<key arn> with its .sig, or key:<base64 PEM public key> with its .sig), and only then unpacks it to /opt/pixie-executor/releases/<version>, points
# /opt/pixie-executor/current at it and restarts pixie-executor.service. A tarball that fails the check is never
# unpacked, and the running release stays.
set -euo pipefail

URL=${1:?ReleaseUrl}
VERSION=${2:?version or latest}
IDENTITY=${3:?ReleaseIdentity}
RESTART=1
[ "${4:-}" = "--no-restart" ] && RESTART=0
ROOT=${PIXIE_EXECUTOR_ROOT:-/opt/pixie-executor}
COSIGN=${PIXIE_COSIGN:-$ROOT/bin/cosign}
SYSTEMD_DIR=${PIXIE_SYSTEMD_DIR:-/etc/systemd/system}
SYSTEMCTL=${PIXIE_SYSTEMCTL:-systemctl}
URL=${URL%/}

log() { echo "install-release: $*" >&2; logger -t pixie-executor-install "$*" 2>/dev/null || true; }
# An S3 URL is read with the instance role, through the VPC's S3 endpoint: a release bucket need not be public.
fetch() {
  if [[ "$1" =~ ^https://([a-z0-9.-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com/(.+)$ ]]; then
    aws s3 cp --only-show-errors --region "${BASH_REMATCH[2]}" "s3://${BASH_REMATCH[1]}/${BASH_REMATCH[3]}" "$2"
  else
    curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "$2" "$1"
  fi
}

install -d -m 0755 "$ROOT"
if [ "$VERSION" = latest ]; then
  fetch "$URL/latest" "$ROOT/.latest" && VERSION=$(tr -d '[:space:]' < "$ROOT/.latest") && rm -f "$ROOT/.latest"
fi
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$ ]] || { log "not a version: $VERSION"; exit 1; }
if [ "$(readlink -f "$ROOT/current" 2>/dev/null || true)" = "$ROOT/releases/$VERSION" ]; then
  log "$VERSION is already installed"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar="pixie-executor-$VERSION-linux-x64.tar.gz"
fetch "$URL/$VERSION/$tar" "$work/$tar"
case "$IDENTITY" in
  sigstore:*)
    rest=${IDENTITY#sigstore:}
    issuer=${rest%%#*}
    who=${rest#*#}
    fetch "$URL/$VERSION/$tar.sigstore.json" "$work/$tar.sigstore.json"
    "$COSIGN" verify-blob --bundle "$work/$tar.sigstore.json" --certificate-oidc-issuer "$issuer" --certificate-identity "$who" "$work/$tar" >&2
    ;;
  kms:*)
    # A KMS-signed release (the hosted suites' staging key) has no transparency log entry: the key is the trust.
    fetch "$URL/$VERSION/$tar.sig" "$work/$tar.sig"
    AWS_REGION="$(echo "${IDENTITY#kms:}" | cut -d: -f4)" "$COSIGN" verify-blob --key "awskms:///${IDENTITY#kms:}" --signature "$work/$tar.sig" --insecure-ignore-tlog=true "$work/$tar" >&2
    ;;
  key:*)
    # A release signed with a key the stack pins itself, for accounts that can't reach a signing key elsewhere.
    echo "${IDENTITY#key:}" | base64 -d > "$work/release.pub"
    fetch "$URL/$VERSION/$tar.sig" "$work/$tar.sig"
    "$COSIGN" verify-blob --key "$work/release.pub" --signature "$work/$tar.sig" --insecure-ignore-tlog=true "$work/$tar" >&2
    ;;
  *) log "ReleaseIdentity must be sigstore:<issuer>#<identity>, kms:<key arn> or key:<base64 PEM public key>"; exit 1 ;;
esac
log "verified $tar against $IDENTITY"

install -d -m 0755 "$ROOT/releases"
rm -rf "$ROOT/releases/$VERSION.new"
install -d -m 0755 "$ROOT/releases/$VERSION.new"
tar -xzf "$work/$tar" -C "$ROOT/releases/$VERSION.new" --strip-components=1
rm -rf "$ROOT/releases/$VERSION"
mv "$ROOT/releases/$VERSION.new" "$ROOT/releases/$VERSION"
prev=$(readlink -f "$ROOT/current" 2>/dev/null || true)
ln -sfn "$ROOT/releases/$VERSION" "$ROOT/current.new"
mv -T "$ROOT/current.new" "$ROOT/current"
[ -n "$prev" ] && [ -d "$prev" ] && ln -sfn "$prev" "$ROOT/previous"
install -m 0644 "$ROOT/current/service/pixie-executor.service" "$SYSTEMD_DIR/pixie-executor.service"
install -m 0755 "$ROOT/current/service/install-release.sh" "$ROOT/install-release.sh"
$SYSTEMCTL daemon-reload
# Keep the release before this one, for a hand rollback; remove the rest.
for d in "$ROOT"/releases/*; do
  [ -d "$d" ] || continue
  case "$d" in "$ROOT/releases/$VERSION" | "${prev:-none}") ;; *) rm -rf "$d" ;; esac
done
log "installed $VERSION"
if [ "$RESTART" = 1 ]; then $SYSTEMCTL restart pixie-executor.service; fi
