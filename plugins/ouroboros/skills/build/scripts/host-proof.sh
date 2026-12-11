#!/usr/bin/env bash
# Posts proof pictures and clips where a pull request shows them, and prints one Markdown line per file.
#
# Usage:
#   host-proof.sh [--mp4] <file>...            pictures go up as they are; each clip (.webm, .mp4) goes up as a
#                                              GIF the PR plays inline, and with --mp4 also as a linked MP4
#   host-proof.sh --slides <out.gif> <png>...  turns screenshots into one slideshow GIF, two seconds a picture,
#                                              and posts it
#
# Uploads with `gh image` against the current repository, whose visibility the links follow: a private
# repository's links open only for people with access to it. Refuses a public repository unless
# ALLOW_PUBLIC_UPLOAD=1, since an asset can't be deleted once uploaded. Progress and errors go to stderr.
set -euo pipefail

die() { echo "host-proof.sh: $*" >&2; exit 1; }

MP4=0 SLIDES=""
case "${1:-}" in
  --mp4) MP4=1; shift ;;
  --slides) SLIDES="${2:-}"; shift 2 || die "--slides needs <out.gif> and the screenshots" ;;
  -h|--help|"") sed -n '2,12p' "$0"; exit 0 ;;
esac
[ $# -gt 0 ] || die "no files given"

gh extension list 2>/dev/null | grep -q 'gh-image' || die "the gh image extension is missing: gh extension install drogers0/gh-image"
gh image check-token >/dev/null 2>&1 || die "gh image has no valid session token; run 'gh image check-token' and sign in to github.com in a browser"
command -v ffmpeg >/dev/null || [ -z "$SLIDES" ] || die "--slides needs ffmpeg on PATH"

read -r REPO VISIBILITY < <(gh repo view --json nameWithOwner,visibility --jq '.nameWithOwner + " " + .visibility')
[ "$VISIBILITY" = PRIVATE ] || [ "${ALLOW_PUBLIC_UPLOAD:-0}" = 1 ] ||
  die "$REPO is $VISIBILITY: proof is internal product footage, so post it against a private repository, or set ALLOW_PUBLIC_UPLOAD=1 if publishing is meant"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 960 pixels wide at 10 frames a second keeps a GIF of a minute's walk small enough for a PR to load quickly.
gif() { ffmpeg -hide_banner -loglevel error -y -i "$1" -vf "fps=10,scale=960:-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse" -loop 0 "$2"; }

upload() {
  local out url
  echo "uploading $(basename "$1")" >&2
  out="$(gh image "$1" --repo "$REPO" 2>&1)" || die "the upload of $1 failed: $out"
  url="$(grep -o 'https://github.com/user-attachments/assets/[0-9a-zA-Z-]*' <<<"$out" | head -1)"
  [ -n "$url" ] || die "gh image printed no asset URL for $1: $out"
  case "$1" in *.mp4) echo "[$(basename "$1")]($url)" ;; *) echo "![$(basename "$1")]($url)" ;; esac
}

if [ -n "$SLIDES" ]; then
  for f in "$@"; do printf "file '%s'\nduration 2\n" "$(realpath "$f")"; done > "$WORK/slides.txt"
  # The concat demuxer holds the last picture only when it is listed once more.
  printf "file '%s'\n" "$(realpath "${*: -1}")" >> "$WORK/slides.txt"
  ffmpeg -hide_banner -loglevel error -y -f concat -safe 0 -i "$WORK/slides.txt" \
    -vf "scale=960:600:force_original_aspect_ratio=decrease,pad=960:600:(ow-iw)/2:(oh-ih)/2:white,split[a][b];[a]palettegen[p];[b][p]paletteuse" \
    -r 1 -loop 0 "$SLIDES"
  upload "$SLIDES"
  exit 0
fi

for f in "$@"; do
  [ -f "$f" ] || die "not a file: $f"
  case "$f" in
    *.webm|*.mp4|*.mov)
      command -v ffmpeg >/dev/null || die "a clip needs ffmpeg on PATH to become a GIF"
      base="$(basename "${f%.*}")"
      gif "$f" "$WORK/$base.gif"
      upload "$WORK/$base.gif"
      if [ "$MP4" = 1 ]; then
        # H.264 plays in every browser, where Safari doesn't reliably play .webm.
        ffmpeg -hide_banner -loglevel error -y -i "$f" -c:v libx264 -pix_fmt yuv420p -movflags +faststart -crf 23 "$WORK/$base.mp4"
        upload "$WORK/$base.mp4"
      fi
      ;;
    *) upload "$f" ;;
  esac
done
