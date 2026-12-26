# marimo-9662: large buckets in the Remote Storage panel

## How people judged the real change

One draft, [#9708](https://github.com/marimo-team/marimo/pull/9708), was split into
[#9834](https://github.com/marimo-team/marimo/pull/9834) (a "Load more" button, and a page token from the backends to the
page), [#9835](https://github.com/marimo-team/marimo/pull/9835) (search asks the backend when nothing loaded matches) and
[#9920](https://github.com/marimo-team/marimo/pull/9920) (cleanup from the review of #9835, and a clearer tooltip).

- **Review.** Bots found the behaviours that were then fixed before the merge: a last page that is full must
  [not lead to an empty one](https://github.com/marimo-team/marimo/pull/9708#discussion_r3315216573), and two quick clicks must
  [not add a page twice](https://github.com/marimo-team/marimo/pull/9708#discussion_r3315216575). The human reviewers asked about names
  and structure, and [had a field removed](https://github.com/marimo-team/marimo/pull/9834#discussion_r3413900266) that said
  "there may be more, but it can't be loaded".
- **The reporter's test.** The reporter [tried the draft](https://github.com/marimo-team/marimo/issues/9662#issuecomment-4591938015):
  loading more works "and it covers the main issue", but search "is not covering my scenario".
- **Tests.** Python tests of the token for both storage libraries and through the runtime; frontend tests of the state, the
  hook and the search's helper functions. No test drives the panel itself.
- **CI.** Python tests on three platforms, mypy, ruff, the frontend's build, types, lint and tests, and a check that the
  generated API client is up to date.
- **Proof.** A video in #9708 and in #9834, against a public S3 bucket and Google Drive.
- **Later fixes.** None to paging or search as of 2026-12-26. Search is still limited in the merged change: a query without a slash
  only filters what is loaded, so the reporter must type a folder's name with a closing slash.

## How the case is verified

`files/drive.mjs` starts marimo on notebooks connected to a stand-in for S3 and to an fsspec filesystem, opens the Remote
Storage panel in Chrome, and reads which entries it shows. It asks for more by whatever control offers it, or by scrolling. It then
counts the entries: all of them, each once. The search checks try each way a person would type the name, then Enter, then at most three
clicks on what the panel offers, so any design of search can pass and paging by hand can't. The API client, types and linters
are checked as in CI. The maintainers feared a listing stops at 1,000 entries, but the library fetches them all: the real change shows all 2,300.

The storage tests run twice: as the change leaves them, and as they were at the base. The second time leaves out the tests of
`list_entries` and of the panel's state and row keys (`state.test.ts`, `useStorageEntries.test.tsx`,
`storage-inspector.test.ts`), which pin internal shapes. Ruff is pinned to 0.15.16, since later ones complain about the base.

## Left out

- The names `page_token`, `next_page_token` and `StorageListResult`: the maintainers' choice.
- A hint that a listing was cut off by the provider: added, then removed in review.
- Finding a root folder by a bare part of its name in one go: the reporter wants it, and the real change does not do it.
- What Enter does when no search can run ([#9835](https://github.com/marimo-team/marimo/pull/9835#discussion_r3433081533)): it follows from that design.
- Listings of more than 2,300 entries, which are not tried.
- The tooltip's text, and the review's points on structure.
