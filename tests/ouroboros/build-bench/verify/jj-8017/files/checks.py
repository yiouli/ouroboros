"""Uses the built jj like a person who leaves out @origin or mistypes a name, and reads the hint. Usage: checks.py <jj>"""
import hashlib, os, re, shutil, subprocess, sys, tempfile

JJ = os.path.abspath(sys.argv[1])
HOME = tempfile.mkdtemp(prefix="jj-hints-")
ENV = {"PATH": os.environ["PATH"], "HOME": HOME, "JJ_USER": "A", "JJ_EMAIL": "a@example.invalid", "NO_COLOR": "1",
       "JJ_CONFIG": f"{HOME}/config.toml", "GIT_CONFIG_NOSYSTEM": "1"}
open(f"{HOME}/config.toml", "w").write('ui.paginate = "never"\n')
# A matter of taste between 1 and a line's worth; the untouched hint names over 100.
SHORT = 20


def sh(*args, cwd=HOME, text=None):
    r = subprocess.run(args, cwd=cwd, env=ENV, input=text, capture_output=True, text=True, timeout=300)
    return r.returncode, r.stdout, r.stderr


def must(*args, **kw):
    code, out, err = sh(*args, **kw)
    if code:
        raise RuntimeError(f"{' '.join(args)[:80]}: exit {code}: {err[:400]}")
    return out


def check(item, *problems):
    bad = [p for p in problems if p]
    print(f"CHECK {item} " + (f"fail {'; '.join(bad)}"[:900] if bad else "pass"), flush=True)


def ask(repo, names, typed, command=("new",)):
    """What jj says about a revision that does not exist: exit code, the names it offers in order, the whole text."""
    code, _, err = sh(JJ, *command, typed, cwd=repo)
    print(f"== jj {' '.join(command)} {typed}: exit {code}\n{err[:1500]}")
    # The error itself repeats what was typed.
    said = "\n".join(line for line in err.splitlines() if not line.startswith("Error"))
    known = "|".join(sorted(map(re.escape, names), key=len, reverse=True))
    offered = [m for m in re.findall(rf"(?<![\w-])(?:{known})(?:@\w+)?(?![\w-])", said) if m != typed]
    return code, list(dict.fromkeys(offered)), said


def stories():
    branches = sorted(f"backport-57-{hashlib.sha1(str(i).encode()).hexdigest()}" for i in range(150))
    must("git", "init", "-q", "--bare", "remote.git")
    stream = "commit refs/heads/main\nmark :1\ncommitter A <a@example.invalid> 1700000000 +0000\ndata 1\nx\n\n"
    must("git", "fast-import", "--quiet", cwd=f"{HOME}/remote.git",
         text=stream + "".join(f"reset refs/heads/{b}\nfrom :1\n\n" for b in branches))
    must(JJ, "git", "init", "many")
    many = f"{HOME}/many"
    must(JJ, "git", "remote", "add", "origin", f"{HOME}/remote.git", cwd=many)
    must(JJ, "git", "fetch", cwd=many)
    long, missing, later = [], [], []
    for b in (branches[0], branches[len(branches) // 2], branches[-1]):
        code, offered, _ = ask(many, branches, b)
        if code == 0:
            missing.append(f"jj new {b} succeeded in place of offering the branch on the remote")
        if not offered or len(offered) > SHORT:
            long.append(f"jj new {b[:20]}… names {len(offered)} branches")
        if f"{b}@origin" not in offered:
            missing.append(f"jj new {b[:20]}… does not offer {b[:20]}…@origin")
        elif offered[0] != f"{b}@origin":
            later.append(f"{b[:20]}…@origin comes after {offered.index(b + '@origin')} others")
    check("short-hint", *long)
    check("right-branch-offered", *missing)

    releases = [f"release-2025-{i:03}" for i in range(1, 121)]
    must(JJ, "git", "init", "local")
    local = f"{HOME}/local"
    must(JJ, "bookmark", "create", "-r", "@", *releases, cwd=local)
    long, uncounted = [], []
    for typed, closest in (("release-2025-120x", "release-2025-120"), ("relaese-2025-077", "release-2025-077")):
        code, offered, said = ask(local, releases, typed, ("log", "-r"))
        if code == 0 or not offered or len(offered) > SHORT:
            long.append(f"for {typed} the hint names {len(offered)} bookmarks")
        if not offered or offered[0] != closest:
            later.append(f"for {typed} the hint starts with {offered[0] if offered else 'nothing'}, not {closest}")
        rest = {int(n) for n in re.findall(r"(?<![\w-])\d+(?![\w-])", re.sub(r"`[^`]*`", "", said))}
        if not rest & {len(releases), len(releases) - len(offered)}:
            uncounted.append(f"for {typed} the hint names {len(offered)} of {len(releases)} and gives the numbers {sorted(rest)}")
    check("short-for-typos", *long)
    check("best-match-first", *later)
    check("rest-counted", *uncounted)

    must(JJ, "git", "init", "few")
    few = f"{HOME}/few"
    must(JJ, "bookmark", "create", "-r", "@", "feature-login", "main", cwd=few)
    _, offered, _ = ask(few, ["feature-login", "main"], "feature-logn")
    check("typo-still-helped", "" if "feature-login" in offered else "feature-logn gets no hint of the bookmark feature-login")

    aliases = set(re.findall(r"^template-aliases\.(builtin_\w+)$", must(JJ, "config", "list", "--include-defaults", "template-aliases", "-T", 'name ++ "\\n"', cwd=few), re.M))
    _, _, err = sh(JJ, "log", "-T", "builtin", cwd=few)
    print(f"== jj log -T builtin\n{err[:3000]}")
    lost = sorted(a for a in aliases if not re.search(rf"\b{a}\b", err))
    check("builtin-templates-listed", "" if len(aliases) > 5 else f"found only {len(aliases)} built-in templates", f"missing: {', '.join(lost)}" if lost else "")


try:
    stories()
finally:
    shutil.rmtree(HOME)
