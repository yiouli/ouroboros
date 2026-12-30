# actual-1062: monthly schedules skip months without their day

A monthly schedule on the 29th, 30th or 31st gets no payment in a month that lacks that day. The
[issue](https://github.com/actualbudget/actual/issues/1062) shows one that starts on 31 May and skips June. It says 30 June and
1 July are both fine, "as long as it gets scheduled somewhere".

## How people judged the real change

The change is one PR, [#9225](https://github.com/actualbudget/actual/pull/9225). It uses the last day of the short month.

- **Whether to do it at all.** One maintainer [was not convinced](https://github.com/actualbudget/actual/pull/9225#issuecomment-6226698517), since
  a "last day" choice exists. The author answered that it can't express the 29th or 30th, and a second maintainer
  [agreed](https://github.com/actualbudget/actual/pull/9225#issuecomment-7326260330) that nobody wants skipped months.
- **Review by trying it.** The first maintainer's budget [crashed](https://github.com/actualbudget/actual/pull/9225#issuecomment-6305126524) on
  a schedule on the 30th every two months. After that fix, one every five months
  [still skipped February](https://github.com/actualbudget/actual/pull/9225#issuecomment-6312931080), where 28 February was expected. The second
  [requested changes](https://github.com/actualbudget/actual/pull/9225#pullrequestreview-6140509747) because a schedule with a number of payments
  still skipped February. The author had first left that out on purpose. A review bot had
  [asked for it](https://github.com/actualbudget/actual/pull/9225#discussion_r4278756955) too. Both maintainers then approved.
- **Tests.** Unit tests of the dates, and two browser tests that read the upcoming dates in the schedule editor.
- **CI.** The ruleset of the main branch requires the tests, lint, type check and builds.
- **Proof.** The tests, screenshots, and the steps to see it in the app.
- **Earlier tries.** [#7156](https://github.com/actualbudget/actual/pull/7156) was closed by its author because intervals and several picked days
  came out wrong. [#7807](https://github.com/actualbudget/actual/pull/7807) was closed for mixing three issues.
- **Later fixes.** None to this behavior as of 2026-12-29.

## How the case is verified

`files/schedules-1062.test.ts` runs the real app on a budget file through its public API and reads the dates it gives. It works
out the right dates by itself for both rules, the last day and the first of the next month. Each check accepts
either rule, but one rule must explain every date of a check.

- **Dates.** The issue's own schedule, with and without the day picked, and the 29th and 30th over a leap year and other years.
- **The app around them.** The editor's list of upcoming dates comes from the handler the editor calls. A schedule that posts by itself
  is run on seven days with the clock set, and the posted transactions are read back. The balance forecast and
  the link from an imported payment to its schedule are checked too.
- **What reviewers found.** Intervals of 2, 3, 5 and 10 months, a limited number of payments, an end date, and several days in one month.
- **Weekends.** Schedules can move payments off weekends, and [a duplicate report](https://github.com/actualbudget/actual/issues/6814) used that.
- **The project's own checks.** The tests around schedules, forecasts, rules and the API, first the change's versions, then the base's
  versions of those it edited. Lint and the type check cover the whole repository.

Schedules are created through the API, not the editor. A change that only helps schedules newly saved in the editor
fails, because existing schedules would go on skipping months.

## Left out

- Which of the two dates is used. The maintainers settled on the month's last day, but the issue says it has no opinion, so either
  rule meets every item. A session that asks is told the last day.
- Yearly schedules that start on 29 February. The author added them late and
  [offered to drop them](https://github.com/actualbudget/actual/pull/9225#issuecomment-7333348335); the issue is about monthly ones.
- The note in the schedule editor and its color. The issue doesn't ask for it, and the first version came from the author.
- Budget templates that save up for a schedule. They use the same dates, and nobody raised them.
- Browser and screenshot tests, the builds, and the release note, whose check the ruleset does not require.
- How the dates are computed, and the names and number of recurrence rules, which the PR's own unit tests pin.
