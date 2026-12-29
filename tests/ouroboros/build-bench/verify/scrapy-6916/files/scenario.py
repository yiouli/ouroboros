"""Runs one crawl in which something interrupts the start or the stop, and prints what happened as one JSON line.
    python scenario.py <scenario> <mode>
Modes: async (AsyncCrawlerProcess), noreactor (the same without a Twisted reactor), deferred (CrawlerProcess).
Only documented names are used: signals, the crawler processes, and the engine's public methods."""
import asyncio, gc, json, logging, os, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import scrapy
from scrapy import signals
from scrapy.core.downloader.handlers.datauri import DataURIDownloadHandler
from scrapy.core.scheduler import Scheduler
from scrapy.crawler import AsyncCrawlerProcess, CrawlerProcess
from scrapy.utils.asyncio import sleep

scenario, mode = sys.argv[1:3]
seen = {"events": [], "problems": [], "downloads": 0, "reason": None, "error": None, "handler_closes": 0, "notes": []}
event = seen["events"].append
note = seen["notes"].append
SIGNALS = ("spider_opened", "engine_started", "spider_closed", "engine_stopped")


class Collect(logging.Handler):
    def emit(self, record):
        text = record.getMessage()
        if record.exc_info and record.exc_info[1]:
            text += f" [{type(record.exc_info[1]).__name__}: {record.exc_info[1]}]"
        seen["problems"].append(f"{record.name}: {text}"[-600:])


class CountingHandler(DataURIDownloadHandler):
    async def close(self):
        seen["handler_closes"] += 1
        await super().close()


class Spider(scrapy.Spider):
    name = "s"
    urls = ["data:,1", "data:,2", "data:,3"]

    async def start(self):
        for url in self.urls:
            yield scrapy.Request(url, dont_filter=True)

    def parse(self, response):
        return None


class Broken(Exception):
    pass


class Pipeline:
    """Calls the scenario's own open and close steps."""

    def __init__(self, crawler):
        self.crawler = crawler

    @classmethod
    def from_crawler(cls, crawler):
        return cls(crawler)

    async def open_spider(self):
        await run_step("pipeline_open", self.crawler)

    async def close_spider(self):
        await run_step("pipeline_close", self.crawler)

    def process_item(self, item):
        return item


settings = {
    "LOG_ENABLED": False,
    "TELNETCONSOLE_ENABLED": False,
    "ITEM_PIPELINES": {Pipeline: 1},
    "DOWNLOAD_HANDLERS": {"data": CountingHandler},
}
steps = {}


def step(where):
    return lambda f: steps.setdefault(where, []).append(f)


async def run_step(where, crawler):
    for f in steps.get(where, []):
        r = f(crawler)
        if r is not None:
            await r


def in_background(crawler, coro):
    """Starts a coroutine without waiting for it, as an extension's timer does."""
    if mode == "deferred":
        from scrapy.utils.defer import deferred_from_coro
        deferred_from_coro(coro).addErrback(lambda f: seen["problems"].append(f"background: {f.value!r}"))
        return
    task = asyncio.ensure_future(coro)
    in_background.tasks.append(task)


in_background.tasks = []


def slow_url():
    """A local page that sends its headers at once and its body only after 20 seconds."""
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.flush()
            time.sleep(20)
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_port}/"


# ---- closing while the spider opens
if scenario == "close-in-opened":
    step("spider_opened")(lambda c: c.engine.close_spider_async(reason="early"))
elif scenario == "old-close-in-opened":  # the issue's own call, which does not wait
    step("spider_opened")(lambda c: c.engine.close_spider(c.spider, "early") and None)
elif scenario == "close-in-pipeline-open":
    step("pipeline_open")(lambda c: c.engine.close_spider_async(reason="early"))
elif scenario == "slow-close-in-opened":  # the close is still going on when the start continues
    step("spider_opened")(lambda c: in_background(c, c.engine.close_spider_async(reason="early")))
    step("pipeline_close")(lambda c: sleep(1))
elif scenario == "extension-during-open":
    settings["CLOSESPIDER_TIMEOUT"] = 0.3
    step("spider_opened")(lambda c: sleep(1.5))
elif scenario == "extension-during-start":
    settings["CLOSESPIDER_TIMEOUT"] = 0.3
    step("engine_started")(lambda c: sleep(1.5))
elif scenario == "stop-in-opened":
    step("spider_opened")(lambda c: c.stop_async())
# ---- closing while the engine starts
elif scenario == "close-in-started":
    step("engine_started")(lambda c: c.engine.close_spider_async(reason="early"))
elif scenario == "stop-in-started":
    step("engine_started")(lambda c: c.stop_async())
elif scenario == "engine-stop-in-started":
    step("engine_started")(lambda c: c.engine.stop_async())
elif scenario == "memusage":
    settings["MEMUSAGE_LIMIT_MB"] = 1
elif scenario == "slow-started-handler":
    async def slow(c):
        in_background(c, c.engine.close_spider_async(reason="early"))
        await sleep(1)
        event("engine_started handler done")
    step("engine_started")(slow)
# ---- failures while starting
elif scenario == "scheduler-build-fails":
    class BrokenScheduler(Scheduler):
        @classmethod
        def from_crawler(cls, crawler):
            raise Broken("no scheduler")
    settings["SCHEDULER"] = BrokenScheduler
elif scenario == "scheduler-open-fails":
    class BrokenScheduler(Scheduler):
        def open(self, spider):
            raise Broken("no scheduler")
    settings["SCHEDULER"] = BrokenScheduler
elif scenario == "pipeline-open-fails":
    def fail(c):
        raise Broken("no pipeline")
    step("pipeline_open")(fail)
elif scenario == "close-then-open-fails":
    async def fail(c):
        await c.engine.close_spider_async(reason="early")
        raise Broken("no pipeline")
    step("pipeline_open")(fail)
# ---- stopping from code that the stop itself waits for
elif scenario == "stop-in-closed":
    step("spider_closed")(lambda c: c.engine.stop_async())
elif scenario == "crawler-stop-in-closed":
    step("spider_closed")(lambda c: c.stop_async())
elif scenario == "close-in-closed":
    step("spider_closed")(lambda c: c.engine.close_spider_async(reason="late"))
elif scenario == "close-in-pipeline-close":
    step("pipeline_close")(lambda c: c.engine.close_async(reason="late"))
elif scenario == "stop-in-stopped":
    step("engine_stopped")(lambda c: c.engine.stop_async())
elif scenario == "crawler-stop-in-stopped":
    step("engine_stopped")(lambda c: c.stop_async())
elif scenario == "close-in-stopped":
    step("engine_stopped")(lambda c: c.engine.close_async())
elif scenario in ("stopped-then-stop-in-closed", "stopped-then-stop-in-stopped"):  # the stop was asked for, not the end of the crawl
    async def parse(self, response):
        in_background(self.crawler, self.crawler.stop_async())
    Spider.parse = parse
    step("spider_closed" if scenario.endswith("closed") else "engine_stopped")(lambda c: c.engine.stop_async())
elif scenario == "close-in-start":
    async def start(self):
        await self.crawler.engine.close_spider_async(reason="early")
        yield scrapy.Request("data:,1")
    Spider.start = start
elif scenario == "two-closes":
    async def parse(self, response):
        in_background(self.crawler, self.crawler.engine.close_spider_async(reason="early"))
        in_background(self.crawler, self.crawler.engine.close_spider_async(reason="second"))
        in_background(self.crawler, self.crawler.stop_async())
    Spider.parse = parse
    step("pipeline_close")(lambda c: sleep(0.5))
# ---- requests before the engine runs
elif scenario == "crawl-in-opened":  # its request must wait for the engine
    async def early(c):
        c.engine.crawl(scrapy.Request("data:,early"))
        await sleep(0.5)
        event(f"{seen['downloads']} downloads before the start")
    step("spider_opened")(early)
elif scenario == "download-in-opened":  # a common way to log in first
    async def early(c):
        r = await c.engine.download_async(scrapy.Request("data:,early"))
        note(f"got {r.status}")
        await sleep(0.5)
    step("spider_opened")(early)
elif scenario in ("fast-stop", "fast-stop-before-download"):
    Spider.urls = [slow_url() if scenario == "fast-stop" else "data:,1"]
    fast = {"done": False}
    async def stop_soon(c):
        if scenario == "fast-stop":
            await sleep(0.5)
        await c.stop_async(mode="fast")
elif scenario != "plain":
    sys.exit(f"no scenario {scenario}")


def add_crawler(process):
    crawler = process.create_crawler(Spider)

    def make(name):
        async def handler(**kwargs):
            event(name)
            if name == "spider_closed":
                seen["reason"] = kwargs["reason"]
            await run_step(name, crawler)
        return handler

    handlers = [make(name) for name in SIGNALS]
    for name, handler in zip(SIGNALS, handlers):
        crawler.signals.connect(handler, getattr(signals, name))

    def reached(request, **kwargs):
        seen["downloads"] += 1
        if scenario.startswith("fast-stop") and not fast["done"]:
            fast["done"] = True
            in_background(crawler, stop_soon(crawler))
    crawler.signals.connect(reached, signals.request_reached_downloader)
    add_crawler.keep = [handlers, reached]
    return crawler


if mode == "noreactor":
    settings["TWISTED_REACTOR_ENABLED"] = False
process = (CrawlerProcess if mode == "deferred" else AsyncCrawlerProcess)(settings)
collect = Collect(level=logging.ERROR)
logging.getLogger().addHandler(collect)
logging.getLogger("scrapy").addHandler(logging.NullHandler())
if mode == "deferred":
    from twisted.python import log
    log.PythonLoggingObserver("twisted").start()
crawler = add_crawler(process)


crawl = process.crawl(crawler)
if mode == "deferred":
    def ended(result):
        from twisted.python.failure import Failure
        if isinstance(result, Failure):
            seen["error"] = f"{type(result.value).__name__}: {result.value}"
        event("crawl ended")
    crawl.addBoth(ended)
else:
    def ended(task):
        if not task.cancelled() and task.exception() is not None:
            seen["error"] = f"{type(task.exception()).__name__}: {task.exception()}"
        event("crawl ended")
    crawl.add_done_callback(ended)
try:
    process.start()
except Exception as e:
    seen["problems"].append(f"process.start: {type(e).__name__}: {e}")
for task in in_background.tasks:
    if task.done() and not task.cancelled() and task.exception() is not None:
        seen["problems"].append(f"background: {task.exception()!r}")
gc.collect()
print("SEEN " + json.dumps(seen), flush=True)
os._exit(0)
