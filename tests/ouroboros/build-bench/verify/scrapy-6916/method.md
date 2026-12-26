# scrapy-6916: starting and stopping the engine

## How people judged the real change

The change is eight PRs, all by the maintainer who filed the issue.

- **Small fixes found on the way.** [#8167](https://github.com/scrapy/scrapy/pull/8167) closes the downloader when no spider was
  opened. [#8169](https://github.com/scrapy/scrapy/pull/8169) keeps the error of a scheduler that cannot be built, which
  "Engine slot not assigned" used to replace.
- **The shell.** [#8179](https://github.com/scrapy/scrapy/pull/8179) stops starting the engine in `scrapy shell`, and with it the
  private argument the shell passed.
- **The state machine.** [#8181](https://github.com/scrapy/scrapy/pull/8181) adds the states and keeps the behaviour.
  [#8217](https://github.com/scrapy/scrapy/pull/8217) "solves most of it": closing the spider stops the engine, and a close asked for
  too early waits for the start. [#8272](https://github.com/scrapy/scrapy/pull/8272) does the same when opening fails, and closes the issue.
- **Follow-ups.** [#8319](https://github.com/scrapy/scrapy/pull/8319) refuses requests once the spider's close has let the last
  request finish. [#8377](https://github.com/scrapy/scrapy/pull/8377) closes the download handlers when the engine never started.

How they were judged:

- **Review.** Two maintainers approved them. Every comment was about docstrings, such as
  [where `versionchanged` goes](https://github.com/scrapy/scrapy/pull/8217#discussion_r4098521192); nobody asked for other behaviour.
- **Tests.** `tests/test_engine_lifecycle.py` closes and stops the engine from handlers of each signal and compares the order of
  signals, the state and the close reason. It waits for events, not for time.
- **CI.** Tests on three systems, with and without a Twisted reactor. mypy, pylint and pre-commit run first, and the tests are skipped when
  they fail. Two PyPy jobs failed on #8217 and it was merged.
- **Proof.** The tests; no manual run was shown.
- **Later fixes.** Two more hangs turned up, each titled as a follow-up to this work: a fast stop with a download in flight
  ([#8296](https://github.com/scrapy/scrapy/pull/8296)) and one just before a download starts
  ([#8312](https://github.com/scrapy/scrapy/pull/8312)). Both were merged before #8377, so the real change is taken with them.

## How the case is verified

`files/scenario.py` runs one crawl in a process of its own and interrupts its start or its stop, through signals, a pipeline, a
scheduler or an extension. It uses only documented names. `files/checks.py` runs each scenario with `AsyncCrawlerProcess`, the
same without a reactor, and `CrawlerProcess`, and gives each 25 seconds; a crawl still going then counts as a hang.

On the base, `crawler.stop_async()` from a `spider_opened` or `engine_started` handler hangs the process, and so does stopping again from
an `engine_stopped` handler. An early close makes the engine start after its spider is closed, or never send `engine_stopped`.
A change passes when signals come in a sensible order, each start has its stop, the reason is the one asked for and no error is
logged. An early close may leave out both engine signals or send both.

The project's own tests run as they were at the base, with packages of September 2026: later ones break them. These are left out:

- Tests that pin what the issue changes: the words "Engine not running" and "Engine already running", and the memory limit in a shell that
  starts the engine.
- Tests that set private fields or put a stand-in in place of the engine: the re-entrant stops, `test_no_slot`, four
  `stop_async` tests in `test_crawler.py`, `TestCrawlerProcessBaseSignalHandlers`, `TestDownloaderStop`, one shell test, and the
  whole files `test_engine_download.py`, `test_downloadermiddleware.py` and `test_scheduler.py`.

The real change runs its own versions of the same files, since its branch holds other work too.

Holding the engine's stage in one state counts as expected and not as asked: the issue only says a state machine "can help".

## Left out

- `EngineState`, `engine.state` and the names of the states: the maintainers' choice.
- What `engine.stop_async()` does while the spider opens. Refusing with an error, as before, can be defended.
- Refusing `engine.crawl()` and `download_async()` during the close (#8319). The base does not hang there, and nobody asked for it.
- Awaiting `engine.close_spider_async()` in a spider callback. It hangs on the base and still hangs with the real change.
- Whether the shell starts the engine, and the order of its signals (#1523, later settled in the documentation).
- Release notes: `AGENTS.md` tells contributors not to edit them. pylint, which is slow, is not run.
