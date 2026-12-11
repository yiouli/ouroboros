/** A stand-in `docker` on PATH for the builder's unit tests: deterministic, and never touches Docker. */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A docker that logs its argv; `buildx build` sleeps FAKE_SLEEP seconds, writes meta.json and exits FAKE_EXIT;
// `push` prints FAKE_PUSH_OUT and exits FAKE_PUSH_EXIT; `image inspect` of RepoDigests prints FAKE_REPO_DIGEST.
export const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$1 $2" in
  "version --format") echo 29.0.0 ;;
  "buildx version") echo "github.com/docker/buildx 0.30.1 x" ;;
  "buildx build")
    meta=""; prev=""
    for a in "$@"; do [ "$prev" = --metadata-file ] && meta=$a; [ "$prev" = --secret ] && { src=\${a##*src=}; [ -s "$src" ] && echo "secret $src present" >> "$FAKE_LOG" || echo "secret $src missing" >> "$FAKE_LOG"; }; prev=$a; done
    trap 'echo "buildx got SIGINT"; exit 130' INT
    sleep "\${FAKE_SLEEP:-0}" & wait $!
    [ "\${FAKE_EXIT:-0}" = 0 ] && echo '{"containerimage.digest":"sha256:m1","containerimage.config.digest":"sha256:c1","image.name":"rbb/x:1"}' > "$meta"
    echo "#5 [2/2] RUN make"; [ "\${FAKE_EXIT:-0}" != 0 ] && echo "#5 ERROR: process \\"/bin/sh -c make\\" did not complete successfully: exit code: 2"
    exit "\${FAKE_EXIT:-0}" ;;
  "image inspect") case "$*" in *RepoDigests*) echo "\${FAKE_REPO_DIGEST:-}" ;; *) echo sha256:img1 ;; esac ;;
  "push "*) echo "\${FAKE_PUSH_OUT:-pushed}"; exit "\${FAKE_PUSH_EXIT:-0}" ;;
  "create "*) echo ctr1 ;;
  "cp -L") [ "$3" = "ctr1:/etc/os-release" ] && { d=$(mktemp -d); echo 'ID=distroless' > "$d/os-release"; tar -C "$d" -cf - os-release; } || exit 1 ;;
  *) ;;
esac
`;


/** Puts the stand-in first on PATH; returns a function that restores PATH. */
export function installFakeDocker(): () => void {
  const bin = mkdtempSync(join(tmpdir(), "fake-docker-"));
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  process.env.FAKE_LOG = join(bin, "calls.log");
  return () => {
    process.env.PATH = old;
    for (const k of ["FAKE_SLEEP", "FAKE_EXIT", "FAKE_PUSH_OUT", "FAKE_PUSH_EXIT", "FAKE_REPO_DIGEST"]) delete process.env[k];
  };
}
