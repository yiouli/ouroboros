"""Runs pytest as a user does, in a fresh project for each configuration, and reads what it prints."""
import os, subprocess, sys, tempfile

TEN_LINES = 'def test():\n    a = "\\n".join(str(i) for i in range(30))\n    b = "\\n".join(str(i + 1000) for i in range(30))\n    assert a == b\n'
LONG_LINE = 'def test():\n    a = "x" * 300 + "\\n" + "y" * 300\n    b = "p" * 300 + "\\n" + "q" * 300\n    assert a == b\n'
ISSUE = "def test_failure():\n    assert {1: 2} == {3: 4}\n"
MARK = "Full output truncated"


def run(file, text, test, *args):
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, file), "w").write(text)
        open(os.path.join(d, "test_it.py"), "w").write(test)
        r = subprocess.run([sys.executable, "-m", "pytest", "-p", "no:cacheprovider", *args], cwd=d, capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr


def message(out):
    """The lines of the assertion message, up to the truncation note."""
    return [l for l in out.splitlines() if l.startswith("E  ")]


def report(name, problems):
    problems = [p for p in problems if p]
    print(f"CHECK {name} {'fail ' + ' / '.join(problems) if problems else 'pass'}".replace("\n", " "), flush=True)


def limited(file, table, lines, chars, test, *args, truncated=True, quote=""):
    """A problem when the run errors, or truncates when it should not, or the reverse."""
    text = f"[{table}]\ntruncation_limit_lines = {quote}{lines}{quote}\ntruncation_limit_chars = {quote}{chars}{quote}\n"
    code, out = run(file, text, test, *args)
    where = f"{file} [{table}] lines={quote}{lines}{quote} chars={quote}{chars}{quote} {' '.join(args)}"
    if code != 1 or "1 failed" not in out or "INTERNALERROR" in out or "TypeError" in out:
        return f"{where}: exit {code}: {' '.join((message(out) or out.splitlines())[-3:])[:300]}"
    if (MARK in out) != truncated:
        return f"{where}: {'not ' if truncated else ''}truncated"
    return None


T = "tool.pytest"
# A small line limit cuts the message, and a larger one shows more of it.
def shown(lines):
    return len(message(run("pyproject.toml", f"[{T}]\ntruncation_limit_lines = {lines}\ntruncation_limit_chars = 0\n", TEN_LINES)[1]))

report("toml-int-lines", [limited("pyproject.toml", T, 3, 0, TEN_LINES), limited("pyproject.toml", T, 1000000, 0, TEN_LINES, truncated=False),
                          None if shown(3) < shown(15) else "a limit of 15 lines shows no more than a limit of 3"])
report("toml-int-chars", [limited("pyproject.toml", T, 0, 100, LONG_LINE), limited("pyproject.toml", T, 0, 1000000, LONG_LINE, truncated=False)])
report("issue-example", [limited("pyproject.toml", T, 0, 0, ISSUE, truncated=False), limited("pyproject.toml", T, 0, 0, TEN_LINES, truncated=False)])
report("pytest-toml-int", [limited("pytest.toml", "pytest", 3, 0, TEN_LINES), limited("pytest.toml", "pytest", 0, 0, TEN_LINES, truncated=False)])
report("toml-string-still-works", [limited("pyproject.toml", T, 3, 0, TEN_LINES, quote='"'), limited("pyproject.toml", T, 0, 0, TEN_LINES, quote='"', truncated=False)])
report("ini-and-override", [
    limited("pytest.ini", "pytest", 3, 0, TEN_LINES), limited("pytest.ini", "pytest", 0, 0, TEN_LINES, truncated=False),
    limited("pyproject.toml", f"{T}.ini_options", 3, 0, TEN_LINES), limited("pyproject.toml", f"{T}.ini_options", 3, 0, TEN_LINES, quote='"'),
    limited("pytest.ini", "pytest", 3, 0, TEN_LINES, "-o", "truncation_limit_lines=0", truncated=False)])
code, out = run("pyproject.toml", f"[{T}]\ntruncation_limit_lines = [1, 2]\n", TEN_LINES)
report("bad-value-named", [None if code != 0 and "truncation_limit_lines" in out else f"exit {code}, no error naming the option"])
