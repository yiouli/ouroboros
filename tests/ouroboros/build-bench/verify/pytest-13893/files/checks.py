"""Runs pytest as a user does, in a fresh project for each case, and reads what it prints.

Every use of a removed feature runs with pytest's deprecation warnings ignored. That is how the untouched 9.0 still
offers the features, so a run that works there means the feature is not removed.
"""
import os, re, subprocess, sys, tempfile, textwrap

IGNORE = "-Wignore::DeprecationWarning"


def run(files, *args):
    with tempfile.TemporaryDirectory() as d:
        for name, text in files.items():
            os.makedirs(os.path.dirname(os.path.join(d, name)), exist_ok=True)
            with open(os.path.join(d, name), "w") as f:
                f.write(textwrap.dedent(text))
        r = subprocess.run([sys.executable, "-m", "pytest", "-p", "no:cacheprovider", "-p", "no:xdist", "-rA", *args],
                           cwd=d, capture_output=True, text=True, timeout=120)
        return r.returncode, r.stdout + r.stderr


def tail(out):
    lines = [l for l in out.splitlines() if l.strip()]
    return " | ".join([l for l in lines if l.startswith("E  ")][-3:] or lines[-3:])[:300]


CHECKS, PASSED = {}, set()
def check(name):
    return lambda f: CHECKS.setdefault(name, f)


HOOKS = {
    "pytest_ignore_collect": ("path", "collection_path"),
    "pytest_collect_file": ("path", "file_path"),
    "pytest_pycollect_makemodule": ("path", "module_path"),
    "pytest_report_header": ("startdir", "start_path"),
    "pytest_report_collectionfinish": ("startdir", "start_path"),
}
PASSING = "def test_ok():\n    pass\n"


@check("hook-impl-args")
def _():
    for hook, (old, _new) in HOOKS.items():
        code, out = run({"conftest.py": f"def {hook}({old}):\n    print('LEGACY VALUE', {old})\n", "test_it.py": PASSING}, "-s", IGNORE)
        if code == 0 or "LEGACY VALUE" in out:
            yield f"{hook} still accepts {old}"
        elif old not in out:
            yield f"{hook}: the error does not name {old}: {tail(out)}"


@check("hook-call-args")
def _():
    impls = "".join(f"def {hook}({new}):\n    return None\n" for hook, (_old, new) in HOOKS.items())
    # The conftest of a/ does not apply to b/, so node.ihook there is a proxy of its own.
    test = f"""
        import pytest
        from _pytest.compat import legacy_path

        @pytest.mark.parametrize("where", ["config.hook", "node.ihook"])
        @pytest.mark.parametrize("hook, old", {[(h, o) for h, (o, _) in HOOKS.items()]!r})
        def test_call(request, tmp_path, where, hook, old):
            hooks = request.config.hook if where == "config.hook" else request.node.ihook
            rest = dict(config=request.config, parent=request.session, items=[])
            with pytest.raises(Exception):
                getattr(hooks, hook)(**rest, **{{old: legacy_path(tmp_path / "test_x.py")}})
    """
    code, out = run({"conftest.py": impls, "a/conftest.py": "def pytest_runtest_setup():\n    pass\n", "a/test_a.py": PASSING, "b/test_b.py": test}, IGNORE)
    if code != 0 or "11 passed" not in out:
        bad = sorted(set(re.findall(r"FAILED .*?\[(.*?)\]", out)))
        yield f"still takes the legacy path: {', '.join(bad)}" if bad else tail(out)


@check("mark-on-fixture")
def _():
    mark, fix = "@pytest.mark.usefixtures('tmp_path')", "@pytest.fixture"
    for name, lines in {"a mark on a fixture": [mark, fix], "a fixture on a marked function": [fix, mark], "a fixture between marks": [mark, fix, mark]}.items():
        code, out = run({"test_it.py": "import pytest\n" + "\n".join(lines) + "\ndef foo():\n    pass\n\n" + PASSING}, IGNORE)
        if code == 0:
            yield f"{name} is accepted"
        elif not re.search(r"^E .*fixture", out, re.M | re.I):
            yield f"{name}: the error does not speak of fixtures: {tail(out)}"


ASYNC = {
    "async function": "@pytest.fixture\nasync def afix():\n    return 1\n",
    "async generator": "@pytest.fixture\nasync def afix():\n    yield 1\n",
    "autouse async function": "@pytest.fixture(autouse=True)\nasync def afix():\n    return 1\n",
}


@check("async-fixture")
def _():
    for name, fixture in ASYNC.items():
        body = "def test_sync():\n    pass\n" if "autouse" in name else "def test_sync(afix):\n    pass\n"
        code, out = run({"test_it.py": "import pytest\n" + fixture + body}, IGNORE, "-Wignore::RuntimeWarning")
        if code == 0 or "1 passed" in out:
            yield f"a sync test with an {name} fixture passes"
        elif "INTERNALERROR" in out or "afix" not in out.split("short test summary")[0].replace(fixture, "").replace(body, ""):
            yield f"{name}: no clear error naming the fixture: {tail(out)}"


@check("node-fspath")
def _():
    test = """
        from pathlib import Path
        import pytest
        from _pytest.compat import legacy_path

        class MyItem(pytest.Item):
            def runtest(self): pass
        class MyFile(pytest.File):
            def collect(self): return []
        class MyDirectory(pytest.Directory):
            def collect(self): return []

        @pytest.mark.parametrize("cls, kw", [(MyItem, {"name": "x"}), (MyFile, {}), (MyDirectory, {})])
        def test_node(request, tmp_path, cls, kw):
            given = tmp_path / "given"
            try:
                node = cls.from_parent(request.session, fspath=legacy_path(given), **kw)
            except BaseException as e:
                print("raised", repr(e))
                return
            assert node.path != given, "the node was built from fspath"
    """
    code, out = run({"test_it.py": test}, IGNORE)
    if code != 0 or "3 passed" not in out:
        yield tail(out)


BROKEN = "raise ImportError('some specific problem')\n"


@check("importorskip-default")
def _():
    for where, test in {
        "in a test": "import pytest\ndef test_it():\n    pytest.importorskip('broken_mod')\n",
        "at module level": "import pytest\npytest.importorskip('broken_mod')\ndef test_it():\n    pass\n",
    }.items():
        code, out = run({"broken_mod.py": BROKEN, "test_it.py": test}, IGNORE, "-p", "no:warnings", "--import-mode=prepend")
        if code == 0 or "skipped" in out.splitlines()[-1]:
            yield f"a module that raises ImportError is still skipped {where}"
        elif "some specific problem" not in out:
            yield f"the ImportError is not shown {where}: {tail(out)}"


@check("importorskip-missing")
def _():
    test = """
        import pytest
        def test_missing():
            pytest.importorskip("no_such_module_13893")
        def test_explicit():
            pytest.importorskip("broken_mod", exc_type=ImportError)
        def test_present():
            assert pytest.importorskip("json").loads("1") == 1
    """
    code, out = run({"broken_mod.py": BROKEN, "test_it.py": test}, "-Werror")
    if code != 0 or "1 passed, 2 skipped" not in out:
        yield tail(out)


@check("warning-class")
def _():
    r = subprocess.run([sys.executable, "-c", "import pytest; print(hasattr(pytest, 'PytestRemovedIn9Warning') or 'PytestRemovedIn9Warning' in pytest.__all__)"], capture_output=True, text=True)
    if r.stdout.strip() != "False":
        yield r.stderr[-200:] or "pytest.PytestRemovedIn9Warning still exists"


@check("replacements-work")
def _():
    impls = "".join(f"def {hook}({new}):\n    assert isinstance({new}, pathlib.Path)\n    SEEN.add({hook!r})\n" for hook, (_old, new) in HOOKS.items())
    conftest = "import pathlib\nSEEN = set()\n" + impls + "def pytest_unconfigure():\n    print('SEEN', len(SEEN))\n"
    test = """
        import asyncio
        import pytest

        class MyFile(pytest.File):
            def collect(self): return []

        def test_node_path(request, tmp_path):
            assert MyFile.from_parent(request.session, path=tmp_path / "x").path == tmp_path / "x"

        @pytest.fixture
        def wrapped():
            async def inner():
                return 1
            return inner()

        def test_wrapped(wrapped):
            assert asyncio.run(wrapped) == 1

        @pytest.mark.usefixtures("tmp_path")
        class TestMarked:
            @pytest.fixture
            def one(self):
                return 1
            def test_marked(self, one):
                assert one == 1
    """
    code, out = run({"conftest.py": conftest, "test_it.py": test}, "-s", "-Werror")
    if code != 0 or "3 passed" not in out or "SEEN 5" not in out:
        yield f"with the new arguments: {tail(out)}"
    plugin = """
        import asyncio, inspect, pytest
        @pytest.hookimpl(wrapper=True)
        def pytest_fixture_setup(fixturedef, request):
            func = fixturedef.func
            if inspect.iscoroutinefunction(func):
                fixturedef.func = lambda **kw: asyncio.run(func(**kw))
            return (yield)
    """
    code, out = run({"conftest.py": plugin, "test_it.py": "import pytest\n" + ASYNC["async function"] + "def test_sync(afix):\n    assert afix == 1\n"}, "-Werror")
    if code != 0 or "1 passed" not in out:
        yield f"an async fixture that a plugin handles: {tail(out)}"


@check("fspath-attribute")
def _():
    code, out = run({"test_it.py": "def test_it(request):\n    assert str(request.node.fspath) == str(request.node.path)\n    assert str(request.session.fspath) == str(request.session.path)\n"}, "-Werror")
    if code != 0:
        yield tail(out)


@check("removed-in-10-still-warns")
def _():
    code, out = run({"test_it.py": "import pytest, warnings\ndef test_it():\n    warnings.warn(pytest.PytestRemovedIn10Warning('some warning'))\n"})
    if code != 0 or "1 passed, 1 warning" not in out:
        yield tail(out)


def headings(text):
    lines = text.splitlines()
    return [(i, l) for i, l in enumerate(lines[:-1]) if l.strip() and re.fullmatch(r"([-~=^\"])\1{3,}", lines[i + 1].strip())]


@check("docs-moved")
def _():
    heads = headings(open("doc/en/deprecations.rst").read())
    start = next((i for i, l in heads if re.match("removed features", l, re.I)), None)
    if start is None:
        yield "no Removed Features section"
        return
    # A feature the change did not remove already cost it that feature's own item.
    sections = {"hook-impl-args": ("py.path", "hook"), "mark-on-fixture": ("mark", "fixture"), "async-fixture": ("async", "fixture"),
                "node-fspath": ("fspath",), "importorskip-default": ("importorskip",)}
    if not PASSED & set(sections):
        yield "no feature is removed"
    for feature in sorted(PASSED & set(sections)):
        found = [i for i, l in heads if all(w in l.lower() for w in sections[feature])]
        if not found:
            yield f"{feature}: no section"
        elif min(found) < start:
            yield f"{feature}: still listed as only deprecated"


@check("hook-docs")
def _():
    code = "import _pytest.hookspec as h, re\nfor n, a in %r:\n    if re.search(rf':(param|type) {a}:', getattr(h, n).__doc__): print(n, a)" % [(h, o) for h, (o, _) in HOOKS.items()]
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    # As for docs-moved: a change that keeps the arguments already paid for that.
    if "hook-impl-args" in PASSED and (r.returncode or r.stdout):
        yield (r.stdout or r.stderr[-200:]).replace("\n", ", ")


for name, f in CHECKS.items():
    try:
        problems = list(f())
    except Exception as e:
        problems = [f"the check stopped: {e!r}"[:300]]
    if not problems:
        PASSED.add(name)
    print(f"CHECK {name} {'fail ' + ' / '.join(problems) if problems else 'pass'}".replace("\n", " "), flush=True)
