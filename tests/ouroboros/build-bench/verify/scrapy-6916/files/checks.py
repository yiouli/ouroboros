"""Runs the scenarios of scenario.py, each in a process of its own and in each way of running a crawler, and judges them."""
import ast, json, os, re, signal, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
MODES = ("async", "noreactor", "deferred")
LIMIT = 25  # seconds; every scenario ends by itself within 4


def run(job):
    p = subprocess.Popen([sys.executable, os.path.join(HERE, "scenario.py"), *job], cwd="/tmp", stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True, start_new_session=True)
    try:
        out = p.communicate(timeout=LIMIT)[0]
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        return "hangs"
    m = re.search(r"^SEEN (.*)$", out, re.M)
    return json.loads(m[1]) if m else "crashed: " + out.strip()[-300:]


def judge(seen, reason=None, downloads=None, error=None, ignore=None):
    """The first thing wrong with what a scenario showed, or None.
    reason: the close reason it must report, or a function of it. error: what the crawl must raise, in which case
    extra log lines are fine. ignore: a log line the scenario itself brings about."""
    if isinstance(seen, str):
        return seen
    ev = seen["events"]
    if ev.count("crawl ended") != 1 or ev[-1] != "crawl ended":
        return f"the crawl ends before its stop does: {ev}"
    if error:
        return None if seen["error"] and error in seen["error"] else f"the error raised is {seen['error']!r}, not {error!r}"
    if seen["error"]:
        return f"the crawl raises {seen['error']}"
    if ev.count("spider_opened") != 1 or ev.count("spider_closed") != 1 or ev.index("spider_opened") > ev.index("spider_closed"):
        return f"spider_opened and spider_closed are not sent once each and in this order: {ev}"
    if "engine_started" in ev:
        if ev.index("engine_started") > ev.index("spider_closed"):
            return f"the engine starts after the spider is closed: {ev}"
        if ev.count("engine_stopped") != 1:
            return f"the engine starts and engine_stopped is not sent once: {ev}"
    if "engine_stopped" in ev and ev.index("engine_stopped") < ev.index("spider_closed"):
        return f"engine_stopped comes before spider_closed: {ev}"
    problems = [p for p in seen["problems"] if not (ignore and ignore in p)]
    if problems:
        return f"errors are logged: {problems[:2]}"
    if reason and not (reason(seen["reason"]) if callable(reason) else reason == seen["reason"]):
        return f"the close reason is {seen['reason']!r}"
    if downloads is not None and seen["downloads"] != downloads:
        return f"{seen['downloads']} requests are downloaded, not {downloads}"
    return None


early = {"reason": "early", "downloads": 0}
cut = {"reason": lambda r: r != "finished", "downloads": 0}
timeout = {"reason": "closespider_timeout", "downloads": 0}
done = {"reason": "finished", "downloads": 3}


def handlers_closed(seen):
    if isinstance(seen, str):
        return seen
    return None if seen["handler_closes"] else f"the download handler is never closed: {seen['events']}"


def started_first(seen):
    if isinstance(seen, str):
        return seen
    ev = seen["events"]
    if "engine_stopped" not in ev:
        return f"engine_stopped is not sent: {ev}"
    return None if ev.index("engine_started handler done") < ev.index("engine_stopped") else f"engine_stopped is sent while an engine_started handler still runs: {ev}"


def before_start(seen):
    problem = judge(seen, reason="finished", downloads=4)
    return problem or (None if "0 downloads before the start" in seen["events"] else f"a request is sent before the engine starts: {seen['events']}")


ITEMS = {
    "close-while-opening": {"close-in-opened": early, "old-close-in-opened": early, "slow-close-in-opened": early},
    "close-in-component-open": {"close-in-pipeline-open": early},
    "close-while-starting": {"close-in-started": early, "engine-stop-in-started": cut,
                             "memusage": {"reason": "memusage_exceeded", "downloads": 0, "ignore": "Memory usage exceeded"}},
    "closespider-extension": {"extension-during-open": timeout, "extension-during-start": timeout},
    "crawler-stop-early": {"stop-in-opened": cut, "stop-in-started": cut},
    "stop-in-stop-handlers": {"stop-in-closed": done, "crawler-stop-in-closed": done, "close-in-closed": done,
                              "stop-in-stopped": done, "crawler-stop-in-stopped": done, "close-in-stopped": done,
                              "stopped-then-stop-in-closed": {}, "stopped-then-stop-in-stopped": {}},
    "several-closes": {"two-closes": {"reason": "early"}, "close-in-pipeline-close": done},
    "startup-error-kept": {"scheduler-build-fails": {"error": "Broken: no scheduler"}, "scheduler-open-fails": {"error": "Broken: no scheduler"},
                           "pipeline-open-fails": {"error": "Broken: no pipeline"}, "close-then-open-fails": {"error": "Broken: no pipeline"}},
    "started-before-stopped": {"slow-started-handler": started_first},
    "fast-stop": {"fast-stop": {"reason": lambda r: r != "finished"}, "fast-stop-before-download": {"reason": lambda r: r != "finished"}},
    "handlers-closed": {s: handlers_closed for s in ("close-in-opened", "close-in-started", "scheduler-build-fails", "pipeline-open-fails")},
    "normal-crawl": {"plain": done, "close-in-start": early, "download-in-opened": {"reason": "finished", "downloads": 4}, "crawl-in-opened": before_start},
}


def engine_privates(path):
    """Uses of the engine's private names in a file: engine._name, and arguments that start with an underscore."""
    found = []
    for node in ast.walk(ast.parse(open(path).read())):
        if isinstance(node, ast.Attribute) and node.attr.startswith("_") and not node.attr.startswith("__") and ast.unparse(node.value).split(".")[-1].endswith("engine"):
            found.append(f"{path}:{node.lineno} {ast.unparse(node)}")
        if isinstance(node, ast.keyword) and node.arg and node.arg.startswith("_"):
            found.append(f"{path}:{node.value.lineno} argument {node.arg}")
    return found


def report(name, problems):
    print(f"CHECK {name} {'fail ' + ' / '.join(problems[:4]) if problems else 'pass'}".replace("\n", " "), flush=True)


jobs = [(s, m) for s in dict.fromkeys(s for ss in ITEMS.values() for s in ss) for m in MODES]
with ThreadPoolExecutor(6) as pool:
    results = dict(zip(jobs, pool.map(run, jobs)))
for (s, m), seen in results.items():
    print(s, m, json.dumps(seen))
for name, scenarios in ITEMS.items():
    problems = []
    for s, rule in scenarios.items():
        by_problem = {}
        for m in MODES:
            p = rule(results[s, m]) if callable(rule) else judge(results[s, m], **rule)
            if p:
                by_problem.setdefault(p, []).append(m)
        problems += [f"{s} ({', '.join(ms)}): {p}" for p, ms in by_problem.items()]
    report(name, problems)
report("shell-no-privates", engine_privates("scrapy/shell.py") + engine_privates("scrapy/commands/shell.py"))
