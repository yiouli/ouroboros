"""Saves a paused run in one process and resumes it in another, through the public API, and reads whose tool ran.

OLD_PYTHON is an interpreter with openai-agents 0.23.1, the release before the change: it writes the old saves.
Every scenario runs with x's and y's instructions both ways round, because a wrong order is right by luck in one of them.
"""
import json, os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
NEW, OLD = sys.executable, os.environ["OLD_PYTHON"]
BOTH = [{"instructions_x": "b", "instructions_y": "a"}, {"instructions_x": "a", "instructions_y": "b"}]


def step(python, mode, path, o):
    r = subprocess.run([python, os.path.join(HERE, "scenario.py"), mode, path, json.dumps(o)], capture_output=True, text=True, timeout=120)
    lines = [l for l in r.stdout.splitlines() if l.startswith("RESULT ")]
    return json.loads(lines[-1][7:]) if lines else {"ok": False, "ran": [], "user_error": False, "error": (r.stderr or r.stdout)[-300:]}


def journey(o, writer=NEW):
    """What the save said, and what the resume said (None when nothing was saved)."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "state.json")
        saved = step(writer, "save", path, o)
        return saved, step(NEW, "resume", path, o) if saved["ok"] else None


def expect(o, want, writer=NEW):
    """A problem unless the run is saved, resumed, and every value in want is met."""
    saved, r = journey(o, writer)
    if r is None or not r["ok"]:
        return f"{o}: {(r or saved).get('error')}"
    wrong = {k: r.get(k) for k in want if r.get(k) != want[k]}
    return f"{o}: got {wrong}, expected { {k: want[k] for k in wrong} }" if wrong else None


def never_x(o, writer=NEW):
    """A problem unless the run is refused with a UserError before any tool ran, or goes on with y alone."""
    saved, r = journey(o, writer)
    last = r or saved
    if not last["ok"]:
        return None if last["user_error"] and not last["ran"] and not last["x_calls"] else f"{o}: {last}"
    return None if last["last"] == "y" and set(last["ran"]) <= {"y"} and not last["x_calls"] and "x" not in last["asks"] + last["pending"] else f"{o}: silently went on as {last}"


STICKY = {"last": "y", "ran": ["y", "y"], "final": "done-y", "asks": [], "x_calls": 0}
ONCE = {"last": "y", "ran": ["y"], "asks": ["y"], "x_calls": 0}


def issue_script():
    r = subprocess.run([NEW, os.path.join(HERE, "issue_script.py")], capture_output=True, text=True, timeout=120)
    good = "resumed final_output='done-y' tools_ran=['y'] x_model_calls=0 y_model_calls=2"
    out = r.stdout
    ok = r.returncode == 0 and out.count("restored current agent: y") == 2 and out.count(good) == 2
    return [None if ok else " | ".join((out + r.stderr[-300:]).splitlines()[2:])]


def each(*options):
    return [{**b, **o} for o in options for b in BOTH]


CHECKS = {
    "issue-script": issue_script,
    "new-process": lambda: [expect(o, STICKY) for o in each({}, {"streamed": True})],
    "one-time-approval": lambda: [expect(o, ONCE) for o in each({"sticky": False}, {"sticky": False, "streamed": True})],
    "pending-owner": lambda: [expect(o, {**STICKY, "pending": ["y"]}) for o in each({"approve": "after"})],
    "other-agent-still-asks": lambda: [expect(o, {"last": "x", "ran": ["y"], "asks": ["x"]}) for o in each({"y_to_x": True})],
    "any-hook-state": lambda: [expect(o, STICKY) for o in each(*({"hooks_x": k, "hooks_y": k} for k in ("nested", "named", "data")))],
    "hook-type-tells-apart": lambda: [expect({"hooks_x": a, "hooks_y": b, "reorder": True}, STICKY) for a, b in (("counting", "other"), ("other", "counting"))],
    "hook-values-only": lambda: [never_x({"hooks_x": "configured", "hooks_y": "configured", "attribute": a, "value_x": x, "value_y": y, "reorder": True})
                                 for a in ("display_name", "role") for x, y in ("ab", "ba")],
    "old-save-unsafe": lambda: [never_x(o, OLD) for o in each({}, {"sticky": False})],
    "old-save-ordinary": lambda: [expect(o, STICKY, OLD) for o in each({"name_x": "sub-x", "name_y": "sub-y"}, {"hooks_x": "none", "hooks_y": "none"})],
    "old-save-order-known": lambda: [expect(o, STICKY, OLD) for o in each({"hooks_x": "none"}, {"hooks_y": "none"}, {"hooks_x": "other"}, {"hooks_y": "other"},
                                                                          {"description_x": "a", "description_y": "b"}, {"description_x": "b", "description_y": "a"})],
}
for name, check in CHECKS.items():
    try:
        problems = [p for p in check() if p]
    except Exception as e:
        problems = [f"{type(e).__name__}: {e}"]
    print(f"CHECK {name} {'fail ' + ' / '.join(problems) if problems else 'pass'}".replace("\n", " "), flush=True)
