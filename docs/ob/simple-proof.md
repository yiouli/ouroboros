# Posting proof with nothing to install

/ob:build's proof step posts pictures into a pull request's Proof section. It used the `gh image` extension,
which agents had to install and sign in with a browser token, and ffmpeg for clips. It refused public
repositories. Agents stalled on each of these. This design needs only what a build already has: git with push
access, gh signed in, and node.

## Posting: `host-proof.sh <file>...`

- The script commits the files to the `ob-proof` branch of the same repository with git plumbing (no checkout,
  no working tree touched) and pushes it to `origin`. Each upload lives under `<UTC time>-<random>/` so uploads
  never collide; a push that loses a race fetches the branch again and retries.
- It prints one Markdown line per file:
  `![name](https://github.com/<owner>/<repo>/blob/<commit>/<path>?raw=true)`. The link names the commit, so
  later pushes never change it.
- The repository comes from `gh repo view`. GitHub shows such a link inline in a PR to anyone who can read the
  repository, so the pictures share the code's visibility: public for a public repository, private for a
  private one. Nothing is refused.
- Needs: bash, git, gh. No extension, no browser sign-in, no ffmpeg.

## Recording a walk: `record.mjs <scenario.mjs> <out.png>`

- The scenario default-exports `async (page, snap) => …`. Each `snap()` takes a viewport screenshot; the
  script adds one of the last screen.
- The script joins the screenshots into one animated PNG (APNG), 1.5 s a frame, looping. All screenshots share
  the viewport's size and format, so their compressed image data is copied into frames unchanged: plain Node,
  no ffmpeg. Browsers and GitHub play an APNG inline like a GIF.
- Playwright and the test user's sign-in still come from `ob browser-state`.
- The webm clip, the GIF conversion, `--mp4` and `--slides` go.

## The guide

`references/proof.md` keeps what evidence to pick, and its capture section shrinks to these two commands, with
what each needs and no setup.
