# Testing a command-line tool like a real user

A user installs the tool and types a command in their own folder. Test the built tool that way, not its
functions.

- Build or install the tool the way a user gets it, as `run-<unit>` says, and run it from a fresh folder,
  not from the source tree.
- Run the commands the change touches with arguments a user would type, and check what they print, their
  exit codes and the files they write.
- Run the whole task a user would do with it, start to end, such as init, then add, then list.
- Give it one bad input, such as a missing file or an unknown flag, and check the message tells the user
  what to do and the exit code is not 0.
- Run it twice where a user might, and check the second run does what they would expect.
- The evidence is the commands and their output, such as "`shop search sneakers` printed `p4` first and
  exited 0".
- In the Proof section, show each command as typed and what it printed, in a code block, cut to the lines that
  matter.
