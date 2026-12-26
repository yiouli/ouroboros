"""Uses `SpendLimits` the way an application does: agents run with deps, and code around them reads the budgets.

Every check stands alone. The ceiling a status reports is looked for by its value, since the task leaves the name open.
"""
import asyncio, warnings
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal as D
from typing import Any

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from pydantic_ai import Agent
from pydantic_ai.capabilities import Hooks
from pydantic_ai.capabilities.instrumentation import Instrumentation
from pydantic_ai.exceptions import UserError
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models import CompletedStreamedResponse
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.instrumented import InstrumentationSettings
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai.usage import RequestUsage, RunUsage
from pydantic_ai_harness.spend_limits import Budget, SpendLimitExceeded, SpendLimits, SpendRecordedEvent

warnings.simplefilter("ignore")


@dataclass
class Account:
    id: str
    usd: Any = None
    tokens: Any = None


def usd_budget(**more):
    return Budget(**{"usd": lambda ctx: ctx.deps.usd, "scope": lambda ctx: ctx.deps.id, "name": "account", "window": "month", **more})


def token_budget(**more):
    return Budget(**{"tokens": lambda ctx: ctx.deps.tokens, "scope": lambda ctx: ctx.deps.id, "name": "account", "window": "month", **more})


class Model(FunctionModel):
    """Listening to events makes an agent stream, and this gives the same whole response then."""

    @asynccontextmanager
    async def request_stream(self, messages, settings, parameters, run_context=None):
        yield CompletedStreamedResponse(await self.request(messages, settings, parameters), model_request_parameters=parameters, replay_events=True)


class App:
    """An agent whose every request costs $6 and 100 tokens."""

    def __init__(self, *budgets):
        self.calls, self.events = 0, []
        self.limits = SpendLimits(budgets=list(budgets), price=lambda r: D("6"))
        hooks = Hooks()

        @hooks.on.event(SpendRecordedEvent)
        async def record(ctx, event):
            self.events.append(event)

        def answer(messages, info):
            self.calls += 1
            return ModelResponse(parts=[TextPart("ok")], usage=RequestUsage(input_tokens=60, output_tokens=40), model_name="m")

        self.spans = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(self.spans))
        self.agent = Agent(Model(answer), deps_type=Account, capabilities=[self.limits, hooks, Instrumentation(InstrumentationSettings(tracer_provider=provider))])

    async def run(self, account):
        await self.agent.run("hi", deps=account)

    async def refused(self, account):
        """The refusal's message, or None when the request went to the model."""
        before = self.calls
        try:
            await self.run(account)
        except SpendLimitExceeded as e:
            assert self.calls == before, "the model was called although the budget refused the request"
            return str(e)
        return None


def ctx(account):
    return RunContext(deps=account, model=TestModel(), usage=RunUsage(), run_id="r", conversation_id="c")


def ceiling_paths(status, value):
    """Where a status holds `value` as its ceiling: a field or property of its own, else the budget it carries."""
    names = [n for n in dir(status) if not n.startswith("_") and n != "spent" and "remaining" not in n]
    paths = [n for n in names if type(getattr(status, n)) is type(value) and getattr(status, n) == value]
    for n in ("usd", "tokens"):
        if type(getattr(status.budget, n)) is type(value) and getattr(status.budget, n) == value:
            paths.append(f"budget.{n}")
    return paths


async def usd_per_partition():
    app = App(usd_budget())
    small, large = Account("a", D(5)), Account("b", D(13))
    await app.run(small)
    assert await app.refused(small), "$6 spent of a $5 allowance, and the next request was let through"
    for spent in (0, 6, 12):
        assert not await app.refused(large), f"refused at ${spent} of a $13 allowance"
    assert await app.refused(large), "$18 spent of a $13 allowance, and the next request was let through"


async def tokens_per_partition():
    app = App(token_budget())
    small, large = Account("a", tokens=90), Account("b", tokens=150)
    await app.run(small)
    assert await app.refused(small), "100 tokens used of 90, and the next request was let through"
    await app.run(large)
    assert not await app.refused(large), "refused at 100 of 150 tokens"
    assert await app.refused(large), "200 tokens used of 150, and the next request was let through"


async def status_reports():
    app = App(usd_budget(name="money"), token_budget(name="tokens"))
    small, large = Account("a", D(5), 97), Account("b", D(50), 970)
    await app.run(small); await app.run(large)
    for account, left, over in ((small, (D(-1), -3), True), (large, (D(44), 870), False)):
        money, tokens = await app.limits.status(ctx(account))
        assert (money.remaining_usd, tokens.remaining_tokens) == left, f"remaining {money.remaining_usd}, {tokens.remaining_tokens}; expected {left}"
        assert (money.exhausted, tokens.exhausted) == (over, over), f"exhausted {money.exhausted}, {tokens.exhausted}; expected {over}"
        assert await app.limits.exhausted(ctx(account)) is over, f"exhausted(ctx) is not {over}"
        assert ceiling_paths(money, account.usd), f"no field of BudgetStatus holds the resolved ${account.usd}: {money}"
        assert ceiling_paths(tokens, account.tokens), f"no field of BudgetStatus holds the resolved {account.tokens} tokens: {tokens}"


async def warn_at():
    app = App(usd_budget(name="money", warn_at=0.5), token_budget(name="tokens", warn_at=0.5))
    for account, expected in ((Account("a", D(10), 150), True), (Account("b", D(20), 300), False)):
        await app.run(account)
        got = [s.warning for s in await app.limits.status(ctx(account))]
        assert got == [expected] * 2, f"warning {got} for allowances {account.usd} and {account.tokens} after $6 and 100 tokens at warn_at=0.5"


async def none_is_no_ceiling():
    app = App(usd_budget(name="money", warn_at=0.5), token_budget(name="tokens", warn_at=0.5))
    free = Account("a")
    for _ in range(3):
        assert not await app.refused(free), "refused although the callable returned None"
    money, tokens = await app.limits.status(ctx(free))
    assert (money.remaining_usd, money.warning, money.exhausted) == (None, False, False), f"status {money}"
    assert (tokens.remaining_tokens, tokens.warning, tokens.exhausted) == (None, False, False), f"status {tokens}"
    assert money.spent.usd == D(18), "the spend of a partition without a ceiling is not counted"


def outside_budgets():
    """A plain budget next to callable ones, scoped and not."""
    return (Budget(usd=D(1), name="plain", window="total"), usd_budget(name="scoped"), usd_budget(name="global", scope=None),
            Budget(usd=D(1), tokens=lambda ctx: ctx.deps.tokens, name="half", window="day"))


async def status_without_run():
    limits = App(*outside_budgets()).limits
    for scope in (None, "a"):
        names = [s.budget.name for s in await limits.status(scope=scope)]
        assert names == ["plain"], f"status(scope={scope!r}) lists {names}; only 'plain' can be read"


async def exhausted_names_it():
    for budget in outside_budgets()[1:]:
        limits = App(outside_budgets()[0], budget).limits
        try:
            got = await limits.exhausted(scope="a")
        except UserError as e:
            assert budget.name in str(e), f"the error does not name {budget.name!r}: {e}"
        else:
            raise AssertionError(f"exhausted(scope='a') returned {got} although {budget.name!r} cannot be read")


async def spec_rejects():
    for name in ("usd", "tokens"):
        try:
            SpendLimits.from_spec(budgets=[{name: lambda ctx: None}])
        except UserError as e:
            assert name in str(e), f"the error does not name {name}: {e}"
        else:
            raise AssertionError(f"from_spec accepted a callable {name}")
    [plain] = SpendLimits.from_spec(budgets=[{"usd": "0.10", "tokens": 5}]).budgets
    assert (plain.usd, plain.tokens) == (D("0.10"), 5), "plain values in a spec no longer load"


async def spend_carries_over():
    app = App(usd_budget())
    await app.run(Account("a", D(5)))
    assert await app.refused(Account("a", D(5))), "not refused at $6 of $5"
    raised = Account("a", D(10))
    [status] = await app.limits.status(ctx(raised))
    assert status.spent.usd == D(6) and status.remaining_usd == D(4), f"after raising the allowance to $10: {status}"
    assert not await app.refused(raised), "still refused after the allowance was raised"
    # A deployment that moves from a number to a callable keeps its counters.
    scope = lambda ctx: ctx.deps.id
    clock = lambda: datetime(2026, 7, 1, tzinfo=UTC)
    keys = [(await SpendLimits(budgets=[usd_budget(usd=usd, scope=scope)], clock=clock).status(ctx(raised)))[0].key for usd in (D(5), lambda ctx: ctx.deps.usd)]
    assert keys[0] == keys[1], f"the counter key changed: {keys}"


async def refusal_span():
    app = App(usd_budget())
    small = Account("a", D(5))
    await app.run(small)
    message = await app.refused(small)
    assert message and "account" in message and "$5" in message, f"the refusal does not give the budget and the $5 ceiling: {message}"
    spans = [s for s in app.spans.get_finished_spans() if s.name == "spend budget exhausted"]
    assert len(spans) == 1 and spans[0].attributes["spend.budget"] == "account", f"spans: {[s.name for s in app.spans.get_finished_spans()]}"


async def event_limits():
    app = App(usd_budget(name="money", warn_at=0.5), token_budget(name="tokens"))
    await app.run(Account("a", D(10), 90))
    [event] = app.events
    money, tokens = event.budgets
    assert (money.usd_limit, money.remaining_usd, money.warning) == (D(10), D(4), True), f"event budget {money}"
    assert (tokens.token_limit, tokens.remaining_tokens, tokens.exhausted) == (90, -10, True), f"event budget {tokens}"


async def zero_allowance():
    for what, budget, account in (("usd", usd_budget(), Account("a", usd=D(0))), ("tokens", token_budget(), Account("a", tokens=0))):
        app = App(budget)
        assert await app.refused(account), f"an allowance of 0 {what} let a request through"
        assert await app.limits.exhausted(ctx(account)) is True, f"exhausted(ctx) is not True for an allowance of 0 {what}"


async def bad_value():
    for what, budget, account in (("NaN", usd_budget(), Account("a", usd=D("NaN"))), ("a string", usd_budget(), Account("a", usd="free plan")),
                                  ("a string for tokens", token_budget(), Account("a", tokens="many"))):
        app = App(budget)
        try:
            await app.run(account)
        except UserError as e:
            assert "account" in str(e), f"{what}: the error does not name the budget: {e}"
        else:
            raise AssertionError(f"{what} was accepted")


async def raise_still_charged():
    """The callable fails at its n-th call, for each n up to the last one a single request makes."""
    for n in range(8):
        seen = 0

        def ceiling(ctx):
            nonlocal seen
            seen += 1
            if seen > n:
                raise RuntimeError("no allowance")
            return D(100)

        app = App(usd_budget(usd=ceiling, scope=None), Budget(name="all", window="total"))
        failed = False
        try:
            await app.run(Account("a"))
        except Exception:
            failed = True
        everything = next(s for s in await app.limits.status() if s.budget.name == "all")
        assert everything.spent.requests == app.calls, f"the callable failed at call {n + 1}: the provider billed {app.calls} request(s), {everything.spent.requests} recorded"
        if not failed:
            return


CHECKS = {
    "per-partition": (usd_per_partition, tokens_per_partition), "status-resolved": (status_reports, warn_at),
    "none-no-ceiling": (none_is_no_ceiling,), "no-run-context": (status_without_run, exhausted_names_it),
    "spec-rejects": (spec_rejects,), "spend-carries-over": (spend_carries_over,), "refusal-and-event": (refusal_span, event_limits),
    "zero-allowance": (zero_allowance,), "bad-value": (bad_value,), "raise-still-charged": (raise_still_charged,),
}


def problem(check):
    try:
        asyncio.run(asyncio.wait_for(check(), 60))
    except Exception as e:
        return str(e) if isinstance(e, AssertionError) and str(e) else f"{type(e).__name__}: {e}"


def main():
    for name, parts in CHECKS.items():
        problems = [p[:400] for p in map(problem, parts) if p]
        print(f"CHECK {name} {'fail ' + ' / '.join(problems) if problems else 'pass'}".replace("\n", " "), flush=True)


if __name__ == "__main__":
    main()
