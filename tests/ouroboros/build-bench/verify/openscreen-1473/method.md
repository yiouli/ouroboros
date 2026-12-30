# openscreen-1473: pause and resume a voiceover recording

In OpenScreen's editor a person records a voiceover while the video plays. The recording bar has only Stop and Cancel. The issue
asks for pause and resume in one line and two screenshots, and leaves open what happens to the video, the clock and the length.

## How people judged the real change

The change is [#1495](https://github.com/getopenscreen/openscreen/pull/1495), which landed as seven commits.

- **Scope.** The author [proposed one on the issue](https://github.com/getopenscreen/openscreen/issues/1473#issuecomment-6680168739) before building: pause voice and video
  together, one continuous take, paused time left out, the start unchanged, and Stop and Cancel while paused. Nobody objected.
- **Review.** A review bot found five edge cases. Two were scrubs of the timeline that still moved the playhead in a pause
  ([first](https://github.com/getopenscreen/openscreen/pull/1495#discussion_r4493227586)), one was a busy state left behind when Stop
  overtakes a resume ([comment](https://github.com/getopenscreen/openscreen/pull/1495#discussion_r4493227596)), and two were playback that started again late. The
  maintainer asked for a rebase, wanted the bot's threads settled, and fixed the last one himself.
- **Tests.** Component tests of the recording bar, the editor and the timeline: repeated pauses, a paused take that is stopped, cancelled or closed, a failed resume,
  and Stop during a resume.
- **CI.** Lint, two type checks, the documentation check, the whole test suite and the build.
- **Proof.** Manual runs of the app on a Mac with Chromium's fake microphone, written into the project's checklist.
- **Later fixes.** `main` turned red at the merge, because the Polish texts were missing. [#1558](https://github.com/getopenscreen/openscreen/pull/1558) added them half an hour
  later, and the case takes that commit as the real change. [#1596](https://github.com/getopenscreen/openscreen/pull/1596) handles a microphone that gives no sound,
  which is older than this change. No other fix followed as of 2026-12-29.

## How the case is verified

`files/pauseVoiceover.test.tsx` renders the whole editor with its real recording bar, timeline and English texts. It starts a recording with the
keyboard and the buttons, and reads the voiceover that lands on the timeline. It needs no adapter.

- **Buttons** are found by their names. One button that changes its name and two buttons both pass, and so does the player's own button if it pauses the recording.
  The untouched editor's player button stops only the video, so every check first makes sure that the microphone stopped.
- **Stand-ins.** The microphone, the recorder, the clock and the video element are fakes that follow Chrome's rules, so that no check depends on real time. The recorder
  writes the moment of each sound into the file, so a check sees what was recorded and how long the file is. A muted microphone counts as silence.
- **The same picture.** A design may block the timeline during a pause, or let the person look around and go back on resume. The check only compares the
  picture at the pause with the picture at the resume.
- **A refused or slow play.** The fake video refuses to play once, or holds its start until after Stop.
- **The project's checks.** The whole test suite runs as it is in the change, and a test file that fails runs once more on its own. The project's check of
  languages is an item of its own, because it was what broke `main`.

## Left out

- Where the buttons stand and what they are called beyond pause and resume or continue, icons, hints, and a paused label.
- A resume when the video has already reached its end. The real change saves the take, but only the bot raised it.
- A reload of the video after a media error during a pause, and a drag that is under way when the pause begins. Both need the inside of the preview.
- Closing the project during a pause. The editor already threw the take away before this change.
- Whether the translations read well, and the line in the project's manual checklist.
- The real app in Electron. Its recording bar runs the same code, and its native parts can't be built in the box.
- The native builds, the package metadata check and the Nix build, which this change doesn't touch.
