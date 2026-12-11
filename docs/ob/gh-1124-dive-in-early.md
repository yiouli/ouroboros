# Dive in on a session that just started (pixie-swe GH-1124)

## What goes wrong

The owner clicks Dive in on a session a moment after it starts, and nothing opens. A second click a few seconds
later works.

Dive in asks the command center for the session's project. The command center reads the session's transcript
and files the session under the configured project whose folder holds the session's working folder. A session
it can't file is in no project, and its row is dropped.

Claude Code opens a new transcript with lines that carry no working folder (`session-owner`,
`api-request-route`, `queue-operation`). The first line with `cwd` comes with the first prompt, a moment later.
A read in between finds no working folder, so the session is filed in no project, and Dive in finds nothing.

## The change

While a session's transcript holds no working folder yet, the command center files the session by the folder
Claude Code launched it in, which names its transcript folder. It takes that launch folder from what it read
in the folder's other transcripts. When it has read none yet, as right after the command center starts, it
takes the configured project whose folder gives the transcript folder's name.

```mermaid
flowchart LR
  read[Read the transcript] --> has{Transcript has a working folder?}
  has -- yes --> own[The session's working folder]
  has -- no --> known{Launch folder read from the folder's other transcripts?}
  known -- yes --> launch[That launch folder]
  known -- no --> named[The configured project folder whose name the transcript folder carries]
  own --> match[Configured project whose folder holds it]
  launch --> match
  named --> match
```

A session's own working folder always wins once its transcript has one, so the change only affects the moment
before the first prompt line. A session in a folder no configured project accounts for still stays in no project.

## Where

`workingFolderOf` in `command-center/src/server/core/sync/services/SyncService.ts`, used where one session is
filed after its transcript is read (`assignProject`) and where every session is filed again after a settings
change (`syncConfiguredProjects`).
