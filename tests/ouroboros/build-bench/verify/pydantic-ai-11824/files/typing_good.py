from dataclasses import dataclass
from decimal import Decimal

from pydantic_ai import Agent
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import RunContext
from pydantic_ai_harness.spend_limits import Budget, SpendLimits


@dataclass
class Deps:
    account_id: str
    allowance_usd: Decimal | None
    allowance_tokens: int


def allowance(ctx: RunContext[Deps]) -> Decimal | None:
    return ctx.deps.allowance_usd


budget = Budget[Deps](usd=allowance, tokens=lambda ctx: ctx.deps.allowance_tokens)
agent = Agent(
    TestModel(),
    deps_type=Deps,
    capabilities=[
        SpendLimits(
            budgets=[
                Budget(usd=lambda ctx: ctx.deps.allowance_usd, window='month', scope=lambda ctx: ctx.deps.account_id),
                Budget(tokens=lambda ctx: ctx.deps.allowance_tokens, name='tokens'),
                Budget(usd=Decimal('5'), tokens=100, name='plain'),
            ]
        )
    ],
)
