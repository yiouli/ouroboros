# Testing a library like a real user

The user is a developer who installs the package and imports it. Test the package they would get, from
outside the source tree.

- Build the package the way it is published, as `run-<unit>` says, and install that build into a fresh
  project in a temporary folder.
- Write a small program that imports it by its public name and does what the docs promise for the change.
  Never import an internal path a user could not reach.
- Check the things only an install shows: the entry points resolve, the types load, a file the build
  should ship is there.
- Call it once the wrong way, as a user might, and check the error names the mistake.
- The evidence is the program and its output, such as "a fresh project imported `parse` from the built
  package and printed the three rows".
- In the Proof section, show the small program and its output in code blocks.
