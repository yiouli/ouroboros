"""Prints the packages that tox.ini on standard input lists for type checking the tests."""
import configparser, sys

tox = configparser.ConfigParser(interpolation=None)
tox.read_file(sys.stdin)
for section in ("testenv:mypy", "test-requirements"):
    print(*(l for l in tox[section]["deps"].splitlines() if l and not l.startswith("{")), sep="\n")
