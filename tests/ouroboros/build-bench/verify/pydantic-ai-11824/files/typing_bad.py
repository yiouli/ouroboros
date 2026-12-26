from dataclasses import dataclass
from decimal import Decimal

from pydantic_ai import Agent
from pydantic_ai.models.test import TestModel
from pydantic_ai_harness.spend_limits import Budget, SpendLimits


@dataclass
class Deps:
    account_id: str
    allowance_usd: Decimal


agent = Agent(
    TestModel(),
    deps_type=Deps,
    capabilities=[
        SpendLimits(
            budgets=[
                Budget(usd=lambda ctx: ctx.deps.no_such_usd),
                Budget(tokens=lambda ctx: ctx.deps.no_such_tokens, name='tokens'),
            ]
        )
    ],
)
wrong_return = Budget[Deps](usd=lambda ctx: ctx.deps.account_id)
