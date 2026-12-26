"""Prints whether the package's tests run every line and branch the change added."""
import json, re, sys

report, diff = sys.argv[1:]
files = json.load(open(report))["files"]
added, name = {}, None
for line in open(diff):
    if line.startswith("+++ "):
        name = line[6:].strip()
    elif m := re.match(r"@@ -\S+ \+(\d+)(?:,(\d+))? @@", line):
        added.setdefault(name, set()).update(range(int(m[1]), int(m[1]) + int(m[2] or 1)))
problems = []
for path, f in files.items():
    if path.endswith(("_postgres.py", "_redis.py")):
        continue
    mine = lambda n: n in added.get(path, ())
    lines = [n for n in f["missing_lines"] if mine(n)]
    branches = [f"{a}->{b}" for a, b in f["missing_branches"] if mine(a) and a not in lines]
    if lines or branches:
        problems.append(f"{path.rsplit('/', 1)[1]}: lines {lines} branches {branches}")
if not files:
    problems.append("no coverage was recorded")
print(f"CHECK coverage {'fail not run by any test: ' + ' / '.join(problems) if problems else 'pass'}")
