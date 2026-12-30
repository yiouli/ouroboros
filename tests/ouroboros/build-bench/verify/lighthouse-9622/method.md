# lighthouse-9622: choosing only SEO runs the whole accessibility check

Two SEO audits, for image alternatives and the document title, read the results of the accessibility library axe. To get them,
Lighthouse ran every axe rule, which cost the reporter of the [issue](https://github.com/GoogleChrome/lighthouse/issues/9622) 60 seconds.

## How people judged the real change

The change is one PR, [#17610](https://github.com/GoogleChrome/lighthouse/pull/17610). It tells the accessibility gatherer which audits need
its results, and axe runs only the rules those audits are named after.

- **Before it.** One maintainer [thought of splitting the axe run](https://github.com/GoogleChrome/lighthouse/issues/9622#issuecomment-534751609)
  into chunks. Another later named [the image audit](https://github.com/GoogleChrome/lighthouse/issues/9622#issuecomment-2936505360) as the cause.
  Neither the maintainer nor the PR's text mentions that the title audit needs axe as well.
- **Review.** The maintainer [requested changes](https://github.com/GoogleChrome/lighthouse/pull/17610#pullrequestreview-6232376603) on three points.
  A config that always gathers the results [must get every rule](https://github.com/GoogleChrome/lighthouse/pull/17610#discussion_r4834389760). The new field
  [must be marked internal](https://github.com/GoogleChrome/lighthouse/pull/17610#discussion_r4834389770), so that nothing is promised to
  custom gatherers. A test had to wait for its page.
- **Tests.** The rules that ran in a real Chrome page, and what each gatherer is told.
- **CI.** Unit tests, type check, lint, builds, and smoke tests in several Chromes.
- **Proof.** Times for four pages, about a fifth to a half less, and equal results on the accessibility test page.
- **Later fixes.** None to this behavior as of 2026-12-29. [#17732](https://github.com/GoogleChrome/lighthouse/pull/17732) changed the same file for another reason.

## How the case is verified

`files/probe.mjs` runs Lighthouse through its public Node API in Google Chrome on small local pages, once with the base's code and
once with the change's. While it runs, `files/axe-count.js` is added to the installed axe, so that axe itself notes each rule it runs and
how long it took. This counts what really ran, not what the results list. `files/judge.mjs` compares the two.

- **The saving.** SEO alone, and SEO with performance and best practices, must run at most a quarter of the rules of an accessibility run.
  That leaves room for a change that splits axe into groups. The expected `seo-only-needed-rules` is strict.
- **Time.** Axe's time on a page with 2,500 paragraphs, the middle one of three runs, is compared between the SEO and accessibility runs of the same
  change. It must be under half, and the item also needs the rule count, so it never rests on time alone.
- **The findings.** Every audit of the SEO and accessibility runs, and the accessibility audits of a default run, must say the same as at the base. A change that
  forgets the title audit fails here.
- **Custom setups.** A custom audit that reads the results, and a config that always gathers them, must get every rule.
- **The project's own checks.** The tests of gathering, configs, accessibility and the runner, the type check, lint, and three smoke tests.
  The base's screenshot tests asked for one audit and looked for an image only another one flags, so they get that audit
  added, as in the real change.

## Left out

- Running a single accessibility audit. The real change makes that lean too, but the issue is about SEO.
- Results saved for a later audit. The real change keeps them complete. Lighthouse refuses a later audit with other categories, so it only
  matters when the config file itself changes in between, and no reviewer raised it.
- A custom gatherer built on the accessibility results. The real change keeps those complete, but Lighthouse gives a gatherer no
  handle on this artifact, so only a config that replaces the project's own gatherer could do it.
- A faster default run. An audit in it reads many rules, and the real change still runs them all.
- The builds for DevTools, the extension and PageSpeed Insights, and their smoke tests.
- How the gatherer learns what to run.
