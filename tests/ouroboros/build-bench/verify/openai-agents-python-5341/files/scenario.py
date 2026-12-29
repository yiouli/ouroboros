"""One run that is saved in one process and resumed in another, with every agent, hook, tool and model built anew.

root hands off to y, and y calls the approval-gated tool `danger`. x is the other agent, with the same name as y.
  python scenario.py save <state file> <options as JSON>
  python scenario.py resume <state file> <options as JSON>
Prints one JSON object: what ran and who owned it, or the error. Works with the released SDK too, to write old saves.
"""
import asyncio, json, os, sys
from dataclasses import dataclass, field

os.environ["OPENAI_API_KEY"] = "sk-test"
os.environ["OPENAI_AGENTS_DISABLE_TRACING"] = "1"
from agents import Agent, AgentHooks, Runner, RunState, UserError, function_tool, handoff
from agents.testing import ScriptedModel, assistant_message, function_call


class Counting(AgentHooks):
    def __init__(self):
        self.event_counter = 0

    async def on_start(self, context, agent):
        self.event_counter += 1


class Other(Counting):
    pass


class Configured(Counting):
    """Hooks with a value the application sets, in an attribute that sorts before or after the counter."""
    def __init__(self, attribute, value):
        super().__init__()
        setattr(self, attribute, value)


class Nested(AgentHooks):
    def __init__(self):
        self.stats = {"events": [], "last": None}

    async def on_start(self, context, agent):
        self.stats["events"].append(agent.name)
        self.stats["last"] = {"agent": agent.name}


class Named(AgentHooks):
    def __init__(self):
        self.name = "idle"

    async def on_start(self, context, agent):
        self.name = "started"


@dataclass
class Data(AgentHooks):
    event_counter: int = 0
    seen: list = field(default_factory=list)

    async def on_start(self, context, agent):
        self.event_counter += 1
        self.seen.append(agent.name)


KINDS = {"counting": Counting, "other": Other, "nested": Nested, "named": Named, "data": Data, "none": lambda: None}


def build(o, resuming, ran):
    # What each agent's model answers after the pause: another gated call and then the end, or a handoff from y to x.
    after = [[function_call("danger", {}, call_id="d2")], ["done"]]
    scripts = {"x": after, "y": [[function_call("to_other", {}, call_id="h2")]] if o.get("y_to_x") else after}

    def agent(who):
        @function_tool(name_override="danger", needs_approval=True)
        def danger() -> str:
            """Approval-gated tool."""
            ran.append(who)
            return f"done-{who}"

        steps = [[assistant_message(f"done-{who}")] if s == ["done"] else s for s in scripts[who]]
        if not resuming:
            steps = [[function_call("danger", {}, call_id="d1")]]
        kind = o.get(f"hooks_{who}", "counting")
        return Agent(name=o.get(f"name_{who}", "sub"), instructions=o.get(f"instructions_{who}", "same"),
                     handoff_description=o.get(f"description_{who}"), tools=[danger], model=ScriptedModel(steps=steps),
                     hooks=Configured(o["attribute"], o[f"value_{who}"]) if kind == "configured" else KINDS[kind]())

    x, y = agent("x"), agent("y")
    if o.get("y_to_x"):
        y.handoffs, x.handoffs = [handoff(x, tool_name_override="to_other")], [handoff(y, tool_name_override="to_other")]
    order = [handoff(x, tool_name_override="to_x"), handoff(y, tool_name_override="to_y")]
    if o.get("reorder") and resuming:
        order.reverse()
    root = Agent(name="root", handoffs=order, model=ScriptedModel(steps=[[function_call("to_y", {}, call_id="h1")]]))
    return root, x, y


async def run(o, agent, value):
    if not o.get("streamed"):
        return await Runner.run(agent, value)
    result = Runner.run_streamed(agent, value)
    async for _ in result.stream_events():
        pass
    return result


async def main(mode, path, o):
    ran, said = [], {}
    root, x, y = build(o, mode == "resume", ran)
    who = lambda a: "y" if a is y else "x" if a is x else "root" if a is root else "?"
    try:
        if mode == "save":
            first = await run(o, root, "hi")
            assert first.last_agent is y and len(first.interruptions) == 1, "the scenario did not pause at y"
            state = first.to_state()
            if o.get("approve") != "after":
                state.approve(first.interruptions[0], always_approve=o.get("sticky", True))
            said["stage"] = "save"
            text = state.to_string()
            open(path, "w").write(text)
            said["schema"] = json.loads(text)["$schemaVersion"]
        else:
            said["stage"] = "restore"
            state = await RunState.from_string(root, open(path).read())
            said["pending"] = [who(i.agent) for i in state.get_interruptions()]
            if o.get("approve") == "after":
                state.approve(state.get_interruptions()[0], always_approve=o.get("sticky", True))
            said["stage"] = "resume"
            r = await run(o, root, state)
            said.update(last=who(r.last_agent), final=r.final_output, asks=[who(i.agent) for i in r.interruptions])
        said["ok"] = True
    except Exception as e:
        said.update(ok=False, user_error=isinstance(e, UserError), error=f"{type(e).__name__}: {e}"[:300])
    said.update(ran=ran, x_calls=len(x.model.calls), y_calls=len(y.model.calls))
    print("RESULT " + json.dumps(said))


asyncio.run(main(sys.argv[1], sys.argv[2], json.loads(sys.argv[3])))
