# gitnexus-2959: external imports linked to local files, in nine languages

GitNexus indexes a repository and draws an `IMPORTS` edge from each file to the files it imports. For nine languages it matched
an import by the end of its path, so `import org.junit.Assert` was linked to any local `Assert.kt`.

## How people judged the real change

One pull request per language, each with its own ticket:
[#2984](https://github.com/abhigyanpatwari/GitNexus/pull/2984) Go, [#2990](https://github.com/abhigyanpatwari/GitNexus/pull/2990) Kotlin,
[#2987](https://github.com/abhigyanpatwari/GitNexus/pull/2987) PHP, [#3096](https://github.com/abhigyanpatwari/GitNexus/pull/3096) Ruby,
[#3240](https://github.com/abhigyanpatwari/GitNexus/pull/3240) COBOL, [#3105](https://github.com/abhigyanpatwari/GitNexus/pull/3105) Swift,
[#3369](https://github.com/abhigyanpatwari/GitNexus/pull/3369) Dart, [#3341](https://github.com/abhigyanpatwari/GitNexus/pull/3341) C and C++.

- **Review.** Reviewers mostly looked for real imports the change would lose, and for repositories with several manifests.
  PHP was held for [functions that skipped the new rule](https://github.com/abhigyanpatwari/GitNexus/pull/2987#discussion_r3843307446),
  [`./` paths](https://github.com/abhigyanpatwari/GitNexus/pull/2987#discussion_r3843307453),
  [a composer.json in a subfolder](https://github.com/abhigyanpatwari/GitNexus/pull/2987#discussion_r3843307458) and
  [several folders for one prefix](https://github.com/abhigyanpatwari/GitNexus/pull/2987#discussion_r3843307469).
  Ruby's first approval was [withdrawn](https://github.com/abhigyanpatwari/GitNexus/pull/3096#pullrequestreview-5060287118) over gems with a
  hyphen, gems with a local path and the project's own gem in the lockfile. COBOL was held for
  [`.CPY` in capitals](https://github.com/abhigyanpatwari/GitNexus/pull/3240#discussion_r3978822753). For Go the reviewer
  [checked](https://github.com/abhigyanpatwari/GitNexus/pull/2984#pullrequestreview-4951736770) `/v2` modules and repositories without a go.mod.
- **Tests.** Each change removed its language from `KNOWN_GAPS` in the conformance suite and added resolver tests. The issue says
  to edit nothing else in the suite, but most of the changes had to edit its cases too.
- **CI.** Tests on three operating systems, type check, lint, and import benchmarks whose recorded answers must match.
- **Proof.** Tests and benchmark numbers. Reviewers called the resolvers before and after. Nobody showed the output of `gitnexus analyze`.
- **Later fixes.** The Go change read only the root go.mod. [#3654](https://github.com/abhigyanpatwari/GitNexus/pull/3654) made it read all of
  them. [#3387](https://github.com/abhigyanpatwari/GitNexus/pull/3387) did the same for Swift packages.
  [#3465](https://github.com/abhigyanpatwari/GitNexus/pull/3465) repaired finding pubspec.yaml on macOS and Windows.

## How the case is verified

`files/graph.mjs` creates small repositories, one or more for each language, runs `gitnexus analyze` on each and reads the `IMPORTS` edges
with `gitnexus cypher`. Every item on a language has an import that must make no edge and one that must keep its edge, so a change that
refuses everything fails. Edges marked `implicit`, which Swift files of one module get without an import, are not counted.

Items beyond the task text come from what reviewers held the merges for and from the later fixes. The real change is taken at #3654, since
the merged Go change still links external paths in a repository whose go.mod sits in a subfolder.

- `suite` runs the change's own copy of the conformance suite, as the real changes also had to edit its cases. COBOL is not counted
  there: its ticket, [#2967](https://github.com/abhigyanpatwari/GitNexus/issues/2967), accepts a documented gap. The `cobol` item reads the graph.
- `c-cpp` is not a core item. At the base the graph was already right, and only the resolver the suite calls was wrong.
  A quoted include of a local file named like a system header is an item of its own, expected and not asked: the issue
  accepts a missing edge.
- `bench` runs the two import benchmarks. It ignores their own time limits, which depend on the machine, but each
  must finish in five minutes.
- `existing-tests` runs the type check and the base's tests of import and scope resolution for these languages. The 24 files in
  `files/internal-tests.txt` call resolvers by internal names or pin the old guesses, so they run as the change has them.

## Left out

- Swift's `import Foundation` in a repository with no Package.swift. The real change still links it to a folder of that name, and
  the Swift ticket, [#2964](https://github.com/abhigyanpatwari/GitNexus/issues/2964), accepts that.
- C and C++ include folders read from compile_commands.json, compile_flags.txt or CMake, which only #3341 adds.
- Swift's `@_exported import` and `import struct`, and unusual ways of writing a Package.swift.
- Go's `go.work` and `replace` lines.
- The cache version number, and safety limits when walking folders for manifests.
- Whether a second `analyze` notices a changed manifest. Later pull requests handle that for the whole tool.
- New benchmarks, benchmark time limits and formatting.
- macOS and Windows. The checks run on Linux.
