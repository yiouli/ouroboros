# RunState.from_json resumes the wrong same-name agent when hook state changes

### Please read this first

- **Have you read the docs?** Yes, the human-in-the-loop page and the `RunState` serialization notes.
- **Have you searched for related issues?** Yes. #5141 / #5142 and #5144 dealt with repeated agent names and approval owners; none covers hooks being part of the identity.

### Describe the bug

When two agents in the graph share a name, `RunState` tells them apart with keys like `sub` and `sub#2`, assigned by sorting on an identity signature. That signature includes the agent's `hooks` object, including its public attributes. If each agent has its own hooks instance with mutable public state (for example the `event_counter` that `examples/basic/agent_lifecycle_example.py` increments on every hook call), a change in that state between `to_json()` and `from_json()` changes the sort order, and the saved key resolves to the other agent. There is no error or warning.

In the script, `root` hands off to `y`, `y` calls an approval-gated tool `danger` and is interrupted, and I approve with `always_approve=True`. The saved state says `current_agent = {'name': 'sub', 'identity': 'sub#2'}`. If the hook counter is the same at restore time, `y` is restored. If it is back to 0, which is what happens when the agents are rebuilt in a new process, `x` is restored instead. The resumed run then executes `x`'s `danger` tool for the call that was approved for `y`, runs `x`'s model, and a later `danger` call from `x` runs with no approval prompt, because the sticky approval was restored for `x`.

### Debug information
- Agents SDK version: 0.23.1 (also checked the code on `main` at 125efa02, unchanged)
- Related library versions (optional, e.g. `any-llm`, `litellm`, or `pydantic`): none needed
- Python version: 3.12.3
- Operating system: Linux (Pop!_OS 24.04)
- Model and model provider: none, `agents.testing.ScriptedModel`, no network
- Does the issue reproduce with the latest Agents SDK release? Yes, 0.23.1
- Does the issue occur consistently or intermittently? Consistently, whenever the hook state differs between save and restore

Output of the script below on 0.23.1:

```text
python: 3.12.3
openai-agents: 0.23.1
reset_counter=False
  interrupted agent before save: y
  y.hooks.event_counter at save: 1
  saved current_agent: {'name': 'sub', 'identity': 'sub#2'}
  restored current agent: y
  resumed final_output='done-y' tools_ran=['y'] x_model_calls=0 y_model_calls=2
reset_counter=True
  interrupted agent before save: y
  y.hooks.event_counter at save: 1
  saved current_agent: {'name': 'sub', 'identity': 'sub#2'}
  restored current agent: x
  resumed final_output='done-x' tools_ran=['x', 'x'] x_model_calls=2 y_model_calls=1
expected: both cases restore y, run y's tool for the approved call and end with final_output='done-y'
```

### Repro steps

```python
"""Two agents with the same name: mutable public state on their hooks objects decides which
one a restored RunState resumes."""

import asyncio
import importlib.metadata
import json
import os
import platform

os.environ.setdefault("OPENAI_API_KEY", "sk-test")
os.environ.setdefault("OPENAI_AGENTS_DISABLE_TRACING", "1")

from agents import Agent, AgentHooks, Runner, RunState, function_tool, handoff
from agents.testing import ScriptedModel, assistant_message, function_call

print(f"python: {platform.python_version()}")
print(f"openai-agents: {importlib.metadata.version('openai-agents')}")


class CountingHooks(AgentHooks):
    def __init__(self) -> None:
        self.event_counter = 0

    async def on_start(self, context, agent) -> None:
        self.event_counter += 1


ran: list[str] = []


def make_danger(owner: str):
    @function_tool(name_override="danger", needs_approval=True)
    def danger() -> str:
        """Approval-gated tool."""
        ran.append(owner)
        return f"done-{owner}"

    return danger


def build():
    x_model = ScriptedModel(
        steps=[[function_call("danger", {}, call_id="d2")], [assistant_message("done-x")]]
    )
    y_model = ScriptedModel(
        steps=[[function_call("danger", {}, call_id="d1")], [assistant_message("done-y")]]
    )
    x = Agent(
        name="sub", instructions="b", model=x_model, tools=[make_danger("x")], hooks=CountingHooks()
    )
    y = Agent(
        name="sub", instructions="a", model=y_model, tools=[make_danger("y")], hooks=CountingHooks()
    )
    # The model hands off to y.
    root_model = ScriptedModel(steps=[[function_call("to_y", {}, call_id="h1")]])
    root = Agent(
        name="root",
        model=root_model,
        handoffs=[handoff(x, tool_name_override="to_x"), handoff(y, tool_name_override="to_y")],
    )
    return root, x, y, x_model, y_model


async def run_case(reset_counter: bool) -> None:
    ran.clear()
    root, x, y, x_model, y_model = build()
    first = await Runner.run(root, "hi")
    state = first.to_state()
    state.approve(first.interruptions[0], always_approve=True)
    data = json.loads(json.dumps(state.to_json()))
    print(f"reset_counter={reset_counter}")
    print("  interrupted agent before save:", "y" if first.last_agent is y else "x")
    print("  y.hooks.event_counter at save:", y.hooks.event_counter)
    print("  saved current_agent:", data.get("current_agent"))
    if reset_counter:
        # Same agent objects, hook counter back to 0, as after rebuilding them in a new process.
        y.hooks.event_counter = 0
    restored = await RunState.from_json(root, data)
    current = restored._current_agent
    print("  restored current agent:", "y" if current is y else "x")
    resumed = await Runner.run(root, restored)
    print(
        f"  resumed final_output={resumed.final_output!r} tools_ran={ran} "
        f"x_model_calls={len(x_model.calls)} y_model_calls={len(y_model.calls)}"
    )


async def main() -> None:
    await run_case(reset_counter=False)
    await run_case(reset_counter=True)
    print(
        "expected: both cases restore y, run y's tool for the approved call and end with "
        "final_output='done-y'"
    )


asyncio.run(main())
```

### Expected behavior

Both cases should restore `y`, run `y`'s tool for the approved call and end with `final_output='done-y'`. The identity of an agent in a saved `RunState` should not depend on runtime state that changes while the app runs.

**Cause.** `_agent_identity_signature` puts `hooks` into the signature (`src/agents/_run_state_agent_identity.py` 378 at 125efa02) through `_normalize_capability_identity_value`, which falls back to the object's public `vars()` (322-333). Duplicate-name groups are sorted by that signature (423-431, 467-481), and `hooks` sorts before `instructions` in the signature, so the hook state decides the order. Every agent reference in the restored state goes through the same map (`_resolve_agent_from_data` in `src/agents/run_state.py` 3674, and the `function_tool_approvals` owners from 4259), so the current agent, the interruptions and the sticky approvals all move to the other agent. `_get_ambiguous_agent_ids` uses the same signature at the current moment, so it does not notice either.

**Possible fix.** Build the identity signature only from configuration that does not change during a run: use only the type of the hooks object (for example `_identity_type_name(hooks)`), or leave hooks out and let the original graph index break ties. A test that changes a hook attribute between `to_json` and `from_json` and asserts that the current agent and the approval owner resolve to the same object would cover it.

## Comments

### safal207 (2026-10-10)

Thanks @digit50 for the report. I independently reproduced this on `openai-agents==0.23.1` and main `125efa029b4bfd84238bd2c4fd69c3406f802663`, adding genuinely separate save/resume processes and fresh Agent/hook/tool/model instances.

The 8-case matrix varies same/unique names, preserved/reset hook counters, and single/sticky approval. Both subjects return **6 passing controls and 2 owner failures**, with no runtime errors:

- Same names + reset hooks + single approval: X executes the saved operation approved for Y; the new call d2 correctly pauses, but under X.
- Same names + reset hooks + sticky approval: X executes both the saved operation and a new follow-up operation.
- Preserved-hook and unique-name controls keep both execution and approval ownership on Y.

The resumed scripted provider emits a **new** operation/call ID, so this is not a reset fake-model queue repeating the saved request. Assertions use actual closure-owned memory effects; the private current-agent field is diagnostic only. Public serialized state is not edited.

Reproducible packet, exact observations, dependency freeze and bounded claims: https://github.com/safal207/ContractGraph-QA/tree/6f89f88841bc0b9e6a5db4a0a9b81f9da4c9d2a5/external-validation/openai-agents-python-5341

This corroborates the already reported mechanism; it does not establish real external effects, unclean-crash durability, exploit severity, or general SDK safety. No runtime patch is proposed. Would this matrix be useful as regression coverage for a maintainer fix, including whether ambiguous restoration should reject rather than remap?
