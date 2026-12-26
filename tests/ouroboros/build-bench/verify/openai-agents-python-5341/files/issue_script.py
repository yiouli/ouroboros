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
