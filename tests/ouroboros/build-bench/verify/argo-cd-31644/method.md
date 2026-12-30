# argo-cd-31644: the App Health message is cut off beside empty space

The status panel on top of an application's page shows the health status and, under it, the reason. The reason was limited to
two lines and could not break inside a long name, so `Caused by apiextensions.k8s.io/CustomResourceDefinition:...` lost its
end. It was also centered in the box, which left blank space above it.

## How people judged the real change

The change is one PR, [#31675](https://github.com/argoproj/argo-cd/pull/31675).

- **Review.** One member of the project reviewed it twice before approving. The first round asked for a tooltip
  [only when the message is really cut](https://github.com/argoproj/argo-cd/pull/31675#discussion_r4895197233), for
  [no focus and Escape handling](https://github.com/argoproj/argo-cd/pull/31675#discussion_r4895223129), since the other tooltips
  there work on hover only, and for a line limit that
  [leaves the revision's author and comment lines alone](https://github.com/argoproj/argo-cd/pull/31675#discussion_r4895231491).
  In the second round the reviewer ran it and found that
  [a two line message still got a tooltip](https://github.com/argoproj/argo-cd/pull/31675#discussion_r4901021770) and that
  [the tooltip opened above long messages](https://github.com/argoproj/argo-cd/pull/31675#discussion_r4901030100). A review bot had
  asked for the keyboard handling, and for a browser test, which the author said the project has no way to run.
- **Tests.** Unit tests of the panel in jsdom, which has no layout, so they set the heights by hand.
- **CI.** The UI's unit tests, the production build, type check, ESLint, and a check for unused files and dependencies.
- **Proof.** The author named the test runs, and said they checked short and long messages in a browser. There are no screenshots.
- **Later fixes.** None to these files for this behaviour, and no revert, as of 2026-12-29.

## How the case is verified

`files/server.mjs` serves the production build and answers the UI's API for one application whose health is Unknown.
`files/checks.mjs` opens its page in Chromium in windows 1100, 1280, 1440 and 1920 pixels wide. For every letter it works out
whether it is painted, inside the window, not clipped by a box around it, and not under a neighbor. A message counts as readable when
all its letters are. For the long message the check then rests the pointer on it, clicks it, and clicks what else can be clicked in
the App Health box. It accepts a native tooltip too. So a change may wrap, move, unfold or pop up the text as it likes.

The issue's own message must show without pointing: it asks to use the space better, and the space holds it. The blank space is
the distance from the status to the first line: 21 to 28 pixels before the change, 9 after it, and the limit is 15.

The unit tests of the application components run as they were at the base; the real change runs its own versions.

## Left out

- A break after each colon, as the issue draws it. The issue calls it better, not required, and a wrapped name reads whole anyway.
- The limit of four lines, and a scroll bar in a tooltip taller than half the window. No reviewer asked for either.
- The same treatment of the messages of the last sync, the source hydrator and progressive sync, which the issue does not name.
- Measuring again when the window is resized while the page is open: the author added it unasked.
- The issue's last remark, that the message says too little. The project left the text alone.
- Accessibility labels, on which the review bot and the reviewer disagreed.
