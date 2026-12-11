# /ob:build's Proof section shows its screenshots (GH-4)

## The fault

A build verified a page change, took screenshots, and wrote "Screenshots were taken but are not attached" in its
PR. The upload would have worked. The build skill named `references/proof.md` as examples of PRs, so the build
never opened the page that says how to upload a picture with `host-proof.sh`.

## The change to the skill

Step 5.6 of the build skill gains two sentences (from draft PR #5):

- A picture or a clip reaches the owner only once it is uploaded and its Markdown line sits in the section; a
  file on this machine, or a sentence saying one was taken, shows them nothing.
- Read `references/proof.md` before writing the section: it says how to record pictures and clips and upload
  them.

## How it is proven

A new plugin-session eval, `tests/ouroboros/skills/build/evals/proof-pictures`, runs `/ob:build` on a fixture
web page and grades the PR it opens.

- **Fixture.** A one-page sign-up form, whose button the owner asks to read "Create account". Its run skill
  takes a screenshot with `node bin/shot.mjs <page> <out.png>`. The eval image has no browser, so this driver
  renders the page's heading, labels and button as text into a real PNG, and writes the same text into a PNG
  text chunk the grader reads.
- **Uploads.** The evals' fake gh answers `gh image check-token` and `gh image <file>`: it keeps a copy of each
  uploaded file and the asset URL it returned. It also reports the repository as private, since
  `host-proof.sh` refuses a public one.
- **Grade.** A sample passes when the PR's Proof section holds an asset URL the fake returned, and the file
  behind that URL is a screenshot reading "Create account".
- **Teeth.** With the skill's sentence on `proof.md` put back to its wording before GH-4, the scenario must
  fail. That shows the new wording, not luck, makes the build upload.

The hello-build e2e on libredb-studio (open PR #1) is the real-GitHub version of this check; it is not part of
this change.
