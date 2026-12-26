# lightrag-4125: the WebUI signs in with accounts only

LightRAG's two web pages, `/webui` for admins and `/workspace` for people who ask questions, could sign in with an API key kept
in the browser. The issue takes the key out of both. A server with only a key must then ask for accounts to be configured.

## How people judged the real change

The change is one PR, [#4121](https://github.com/HKUDS/LightRAG/pull/4121).

- **Review.** The first version of the PR let a request with an expired token fall back to its key. The maintainer
  [refused that](https://github.com/HKUDS/LightRAG/pull/4121#issuecomment-5888742327), wrote the issue instead, and later
  narrowed it: no backend authentication decision may change. The contributor redid the PR. There are no inline comments. The
  maintainer [took the branch over](https://github.com/HKUDS/LightRAG/pull/4121#issuecomment-7018826596) and fixed what they found before merging: two
  of the four READMEs had no migration paragraph, eleven languages showed the new message in English, and the API guides had
  lost the exact rule for a request with both credentials.
- **Tests.** Unit tests of the request headers, of token refresh and renewal, and of the removal of the stored key; rendered
  tests of both pages for each kind of server; and a backend test of the new `/auth-status` field. The backend's own
  authentication tests stayed as they were.
- **CI.** Backend tests on two Python versions, the setup wizard's tests, the WebUI's type check, lint, tests and build, and
  pre-commit.
- **Proof.** The author drove both pages in Chromium with an old key stored in the browser and counted the requests that sent a
  key: 0 of 24 on a server with only a key, 0 of 44 on an open one.
- **Later fixes.** None to this behaviour as of 2026-12-25. One later commit,
  [da15e7e](https://github.com/HKUDS/LightRAG/commit/da15e7e29), only rewrote tests.

## How the case is verified

`files/drive.mjs` repeats the author's proof on every point of the issue. It starts the server five ways: open, accounts, accounts
and key, key from the environment, key from `--key`. A small stand-in answers for the language model. It then opens both built
pages in Google Chrome, in browser profiles that hold an old key, and signs in, enters as a guest and asks questions. It reads
what the page shows, what the browser stores and every header the page sends. To test a refused token, a refused key and a
renewed token, it changes the server's answer on its way to the page.

- The name of the new `/auth-status` field is open, so the check only compares the answers of an open server and one with a key.
- `backend-auth-unchanged` sends 22 combinations of path, token and key to each server and compares the status codes with those
  of the version before the change.
- The message for a server with only a key may have any wording that tells the reader to configure accounts.
- `existing-tests` runs `tests/api` and `tests/setup` as they were before the change, none left out, and pre-commit on the changed files.
- The WebUI's unit tests name its internals, so they run as the change left them.

## Left out

- What a new page shows when an older server does not send the new field. The real change refuses to guess. The issue does not
  mention it, and the pages ship inside the server, so the two versions match.
- A login form left open while the server restarts without accounts. Only the real change's author thought of it.
- Leaving the old token out of the `/login` and `/auth-status` requests.
- A full or broken browser storage during the removal of the key. The issue asks only for the storage-version rules.
- The reworded comments in `utils_api.py`, `docs/UserDefinedUI.md`, and the move of the backend test to another folder.
