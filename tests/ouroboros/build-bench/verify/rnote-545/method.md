# rnote-545: autosave skips a drawing that was never saved

Rnote saves on a timer, but only a document that already has a file. Whoever draws in a new document and loses power
loses the drawing, though Autosave is on.

## How people judged the real change

The change is [#1890](https://github.com/flxzt/rnote/pull/1890), written by the maintainer. It saves drafts to the
user's cache folder and shows a dialog at the next start to recover or discard them.

- **Review.** A second maintainer tested it on Windows. No draft could be saved there, because
  [the file name held colons](https://github.com/flxzt/rnote/pull/1890#issuecomment-6770109867). They also found
  [one draft that outlived its saved file](https://github.com/flxzt/rnote/pull/1890#issuecomment-6772931610): drafts went only when
  the window closed, so closing the saved tab first left one behind. Both were corrected before the merge. The other
  comments were about a docstring and a wrong test for the file type.
- **Tests.** The change adds none, and the project has none that run the app.
- **CI.** One required job: formatting, build, the tests, and opening old sample files. Its lint steps may fail.
- **Proof.** A screenshot of the dialog.
- **Another attempt.** [#1802](https://github.com/flxzt/rnote/pull/1802) had the same idea with other buttons (load, delete, ignore). The
  maintainer preferred to write their own.
- **Before that.** In the issue [the maintainer thought of a dialog at startup](https://github.com/flxzt/rnote/issues/545#issuecomment-1468288453), and
  [a user warned that /tmp gets wiped](https://github.com/flxzt/rnote/issues/545#issuecomment-1571511757).
- **Later fixes.** None to this behaviour as of 2026-12-29.

## How the case is verified

`setup.sh` unpacks an Ubuntu 26.04 system into a folder, because Rnote needs GTK 4.22 and libadwaita 1.9, which Debian bookworm
does not have. `run.sh` copies the change there and builds it as CI does.

`files/checks.py` uses the real app on a virtual display. It draws strokes with the mouse, presses the app's shortcuts, and finds
buttons by their accessible names. Each check has a home folder of its own. A power cut kills the app and empties /tmp and
the user's runtime folder. The check then opens every file in the home folder with the project's own command line tool and
counts the strokes, so the place, the name and the number of drafts are free.

After a restart, the check takes what the app offers: it presses new buttons with names such as Recover, Restore, Open or Load,
or the default button of a dialog, or an entry of the app menu. Then it saves each open tab and counts its strokes. An app that
reopens drawings without asking passes too. So does one that keeps them as ordinary files in a folder the user sees.

The request allows an option for drafts. A switch the change adds to the settings is therefore turned on before the checks, and an
interval is made short. Only the check with autosave off leaves them at their defaults.

## Left out

- A dialog, its wording and its buttons, and where drafts are kept. The task leaves them open.
- What happens when the user cancels the question, which nobody discussed.
- A second window. The real change offers the first window's live drafts there, which looks like a bug that nobody has reported.
- Tests in the change: neither CI nor the reviewers asked for any, and the project has no way to test its window.
- The lint steps and the translation template, which CI does not require.
- Running on Windows. Only the names are checked.
