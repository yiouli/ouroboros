# Refactor engine starting and stopping flow

Both the engine initialization and finalization are complicated multi-stage processes that also each have several separate top-level functions to call (`start()`/`start_async()` and `open_spider()`/`open_spider_async()`; `stop()`, `close()` and `close_spider()`). All of the involved code is also asynchronous. In most production runs that make a request this works fine and in a valid order, but in some cases, including early spider shutdown for various reasons (which are valid use cases) and early exceptions due to bugs (which is not an expected case but still should behave within certain expected standards) this breaks down with various outcomes, ranging from unexpected log messages to the spider process hanging. Over the years we identified and patched some of these, and wrote tests for some of them, but we don't test everything and even existing tests often depend on timing and aren't reliable.

A basic example of the problem is shutting down the spider via an early `self.crawler.engine.close_spider()` made in user code or in the `CloseSpider` extension before the starting up code is finished, leading to parts of `start()` running after some or all parts of `stop()` and `close_spider()`, which in turns may lead to e.g. hanging or (cascades of) unhandled AttributeErrors.
Ideally this flow should be made robust, so that at least the code never hangs, never swallows exceptions or bubbles up unhandled ones, and allows further modifications without an easy way to accidentally break it again. I feel like some state machine-based approach can help.

Some of the related issues are #1523 (there is important analysis there, that `engine_stopped` is always later than `spider_closed` but `engine_started` and `spider_opened` have different behavior in the shell than in normal spiders), #3435, #3343.

## Comments

### wRAR (2025-06-27)

The `scrapy.shell` code that deals with this is also dirty, calling private methods directly and otherwise doing things not expected by `ExecutionEngine` code itself, it would be nice if it didn't do that, even if it needs some additional public methods in `ExecutionEngine` only used by it.

### LuminaX-alt (2025-07-23)

Currently, lifecycle is managed procedurally with async calls → leads to inconsistent states if interrupted.

IDLE → STARTING → RUNNING → STOPPING → STOPPED
Each top-level method (start, stop, close_spider, etc.):

Checks & updates state atomically.

Queues or ignores invalid operations.

Ensure all async callbacks respect state transitions:

e.g., if in STOPPING, skip any new spider-opening logic.

Wrap all lifecycle async code in try/except + logging to prevent swallowed exceptions.
This approach:

Prevents start/stop overlapping chaos.

Makes behavior predictable.

Simplifies debugging.
Audit current engine lifecycle code:

scrapy/core/engine.py

Related: crawler.py, extensions/closespider.py.

Define state transitions & implement a state manager (possibly a small helper class).

Refactor start(), stop(), open_spider(), close_spider() to use the state machine.

Harden exception handling:

Log + fail gracefully instead of hanging.

Write robust tests:

Early shutdown during start().

Exceptions in startup/shutdown.

CloseSpider extension closing before startup finishes.

Tests shouldn’t depend on sleep/timing → use Deferred callbacks.

### AdrianAtZyte (2026-08-07)

https://github.com/scrapy/scrapy/issues/5817 may relate to this as well.
