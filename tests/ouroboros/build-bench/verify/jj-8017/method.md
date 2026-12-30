# jj-8017: the "Did you mean" hint lists every similar branch

Whoever types the name of a branch without `@origin` gets one line with dozens of similar names. The user would accept
either of two outcomes: only the branch that matches, or a few names and a count of the rest.

## How people judged the real change

The change is [#9811](https://github.com/jj-vcs/jj/pull/9811). It names at most five, the best match first, and counts the rest.

- **Built-in templates.** `jj log -T builtin` leans on the same hint to list every built-in template. The first version cut that
  list too. A reviewer [asked to keep it](https://github.com/jj-vcs/jj/pull/9811#discussion_r3603769665), and explained that
  [the full output is a feature](https://github.com/jj-vcs/jj/pull/9811#discussion_r3640387452).
- **Order.** The names first came in alphabetical order. A maintainer asked whether
  [the best match should come first](https://github.com/jj-vcs/jj/pull/9811#discussion_r4128439647), and the author changed it.
- **Wording.** A reviewer found ["or 1 others" fine](https://github.com/jj-vcs/jj/pull/9811#discussion_r3584382596), because the project does not bother
  with the singular. The number five was never discussed.
- **Another user.** One [mistyped a revision and got a giant line of release tags](https://github.com/jj-vcs/jj/issues/8017#issuecomment-4409671235),
  so the hint must stay short without an exact match too.
- **Another attempt.** [#10064](https://github.com/jj-vcs/jj/pull/10064) showed the first five in the alphabet, which can leave out the branch that was
  typed. It was closed as a duplicate before anyone reviewed it.
- **Tests and CI.** The change adds tests of the hint. CI requires the tests on six systems, and format, lint, spelling and docs checks.
- **Later.** After [another report](https://github.com/jj-vcs/jj/issues/10904), [#10907](https://github.com/jj-vcs/jj/pull/10907) made the hint name only the
  exact match when a remote has one. This is the first of the two outcomes in the request. The merged version gives the second, so the case
  keeps it as the real change.

## How the case is verified

`setup.sh` builds `jj`. `files/checks.py` runs it in new repositories. One has a remote with 150 branches named
`backport-57-<sha>`, as in the request. It types three of them without `@origin`: the first, the middle and the last in the alphabet. Another has 120
local bookmarks, and the script mistypes two names. The script finds the known names in what `jj` prints, so the wording, the layout and the number
of names are free. More than 20 names count as too many; the untouched hint has 41 or more in each case.

For the built-in templates, the script asks `jj` for its list and looks for each in the hint.

`run.sh` then runs the project's tests and the checks that CI requires. Three tests are left out, because they fail on the base in this environment as well: two sign with gpgsm, and one needs a file that root could not remove.

## Left out

- The number of names. It is a matter of taste.
- The singular of "others", which reviewers left to the author.
- Hints for mistyped functions. The real change shortens them too, but nobody asked for it and the other attempt left them alone.
- Names that need quotes. The author handled them, but no reviewer raised them.
- An entry in the changelog. The project's guide says that a reworded message does not need one.
- CI checks that this change can't affect, such as licences and other systems.
