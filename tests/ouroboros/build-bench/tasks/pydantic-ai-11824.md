# Harness `SpendLimits`: let a `Budget` ceiling be resolved per scope

> Researched and posted by Claude Code (claude-fable-5-1) on behalf of Richard (@rscholz98).

### Description

`Budget.scope` splits one budget into a counter per partition: per user, per agent, per team, per job, per API key, whatever the callable returns. The ceiling does not split with it. `Budget.usd` and `Budget.tokens` are one fixed number, so every partition gets the same allowance.

In practice the allowance is usually what differs between partitions, and it lives next to the identity the scope is derived from: a user's plan, an agent's configured cap, a job's approved budget, a key's quota. The application already has that value in `deps` when the run starts. The budget cannot read it.

The workarounds give up what the capability is for:

- One `Budget` per partition value, each with a `scope` that matches only its own, rebuilt whenever the source changes. The `budgets` list scales with the number of partitions and every request walks all of it.
- A ceiling-less `Budget` as a counter plus a `before_model_request` capability of one's own that compares `status(ctx)` to the external value. That gate then owns the refusal, so `warn_at`, `BudgetStatus.exhausted`, `exhausted()` as a workflow admission check, the `spend budget exhausted` span and `SpendLimitExceeded` all stop applying.

The docs show a third path, reassigning `budgets` after a refusal, and say themselves that it raises the ceiling for every run sharing the `SpendLimits`.

### Proposal

`usd` and `tokens` accept a callable of `RunContext[AgentDepsT]` next to the plain value, typed against the agent's deps exactly like `scope`:

```python
Budget(
    usd=lambda ctx: ctx.deps.allowance_usd,
    window='month',
    scope=lambda ctx: ctx.deps.account_id,
    name='account',
)
```

The same shape covers a per-agent cap (`scope=lambda ctx: ctx.deps.agent_id`, `usd=lambda ctx: ctx.deps.agent_cap`) or a per-job approval, with no new concept.

- Resolved once per request alongside `scope`, sync, from deps the application loaded before the run. No I/O in the hook.
- `BudgetStatus` reports the resolved ceiling, so `warn_at` and `exhausted` keep their meaning per partition.
- `status()` without a run context omits a budget whose ceiling is a callable, as it already does for one whose `scope` is; `exhausted(scope=...)` raises naming it, as today.
- Same determinism requirement as `scope` under durable execution, stated in the docstring: the ceiling is read in orchestration, so a changed value can flip a replayed refusal.
- `from_spec` rejects a callable here, as it does for `scope`, so a spec cannot promise a resolved ceiling it does not deliver.
- A callable returning `None` means no ceiling for that partition, matching the plain `None`.

The counter key does not change, so nothing migrates. What is already spent carries over.

### References

- `Budget` fields: `src/pydantic_ai_harness/pydantic_ai_harness/spend/_budget.py`
- `scope` typing precedent and the `budgets` reassignment caveat: `docs/harness/spend.md`
- Design issue that introduced `scope` with one shared ceiling: pydantic/pydantic-ai-harness#473
- Adjacent, not the same ask: pydantic/pydantic-ai#9019 (disclose remaining budget to the model), pydantic/pydantic-ai#11276 (external costs into budgets)

Happy to take this once the shape is agreed.
