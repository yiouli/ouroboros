"""Runs pyright on the typing files, then on how a status is read: the paths by which checks.py finds the resolved ceiling."""
import asyncio, json, subprocess
from decimal import Decimal as D

import checks


def pyright(file):
    out = subprocess.run(["pyright", "--outputjson", file], capture_output=True, text=True).stdout
    return json.loads(out)["generalDiagnostics"]


def report(name, problem):
    print(f"CHECK {name} {'fail ' + problem[:900] if problem else 'pass'}".replace("\n", " "), flush=True)


def typed_like_scope():
    errors = [f"line {d['range']['start']['line'] + 1}: {d['message']}" for d in pyright("tests/typing_good.py") if d["severity"] == "error"]
    if errors:
        return "correct use is a type error: " + " / ".join(errors[:4])
    text = open("tests/typing_bad.py").read().splitlines()
    flagged = {d["range"]["start"]["line"] for d in pyright("tests/typing_bad.py") if d["severity"] == "error"}
    missed = [l.strip() for i, l in enumerate(text) if ("no_such" in l or "wrong_return" in l) and i not in flagged]
    return "no type error for: " + " / ".join(missed) if missed else None


async def find_paths():
    app = checks.App(checks.usd_budget(name="money"), checks.token_budget(name="tokens"))
    account = checks.Account("a", D("50"), 970)
    await app.run(account)
    money, tokens = await app.limits.status(checks.ctx(account))
    return checks.ceiling_paths(money, account.usd), checks.ceiling_paths(tokens, account.tokens)


def status_typed():
    usd, tokens = asyncio.run(find_paths())
    if not usd or not tokens:
        return "BudgetStatus holds no resolved ceiling"
    lines = [f"    reveal_type(status.{p})" for p in usd + tokens]
    open("tests/typing_status.py", "w").write("from pydantic_ai_harness.spend_limits import BudgetStatus\n\n\ndef read(status: BudgetStatus) -> None:\n" + "\n".join(lines) + "\n")
    found = {d["range"]["start"]["line"] - 4: d["message"].split(" is ", 1)[1].strip('"') for d in pyright("tests/typing_status.py") if " is " in d["message"]}
    types = {p: found.get(i, "?") for i, p in enumerate(usd + tokens)}
    plain = lambda paths, t: any(types[p] in (t, f"{t} | None") for p in paths)
    return None if plain(usd, "Decimal") and plain(tokens, "int") else f"the resolved ceiling cannot be read as a plain number: {types}"


for name, check in (("typed-like-scope", typed_like_scope), ("status-limit-typed", status_typed)):
    try:
        report(name, check())
    except Exception as e:
        report(name, f"{type(e).__name__}: {e}")
