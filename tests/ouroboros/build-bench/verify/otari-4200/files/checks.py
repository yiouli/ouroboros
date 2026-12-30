"""Sends the requests Codex sends to a running gateway, whose providers and search engine are stand-ins (gateway.py), and runs
Codex itself against it once.

    python checks.py <work folder> <codex binary>
"""
import json, os, re, subprocess, sys, traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gateway import Gateway, World

WORK, CODEX = sys.argv[1:3]
CHAT, PROXY, NATIVE = "deepinfra:deepseek-ai/DeepSeek-V4.1-Flash", "proxy:deepseek-ai/DeepSeek-V4.1-Flash-1017", "openai:gpt-5.4"
AS_CODEX = {"originator": "codex_exec", "User-Agent": "codex_exec/0.177.4 (Debian 12.0.0; x86_64) unknown (codex_exec; 0.177.4)"}


def function(name, description="", /, **properties):
    return {"type": "function", "name": name, "description": description, "strict": False, "parameters": {"type": "object", "properties": {k: {"type": v} for k, v in properties.items()}}}


def namespace(name, *tools, description=""):
    return {"type": "namespace", "name": name, "description": description, "tools": list(tools)}


SHELL = function("exec_command", "Runs a command", cmd="string")
CRM = namespace("mcp__crm", function("lookup", "Finds a contact by name", name="string"), function("remove", "Deletes a contact", id="integer"), description="The contacts of the sales team")
USER = {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]}


def turn(model, tools, items=(USER,), **more):
    return {"model": model, "instructions": "You are Codex.", "input": list(items), "tools": tools, "tool_choice": "auto", "parallel_tool_calls": True, "store": False, "stream": True,
            "include": [], "prompt_cache_key": "0199", **more}


def ask(gateway, body, headers=()):
    """Sends one turn. Gives the finished response, having checked that the stream tells the same story."""
    status, answer = gateway.post("/responses", body, headers={**AS_CODEX, **dict(headers)})
    assert status == 200, f"HTTP {status}: {answer}"
    if not body["stream"]:
        return answer
    end = [e for e in answer if e["type"] in ("response.completed", "response.failed", "response.incomplete", "error")]
    assert end and end[-1]["type"] == "response.completed", f"the stream did not complete: {json.dumps((end or answer)[-1])[:600]}"
    response, seen = end[-1]["response"], {}
    for e in answer:
        if e["type"] in ("response.output_item.added", "response.output_item.done") and e["item"]["type"] == "function_call":
            seen.setdefault(e["output_index"], []).append((e["item"].get("namespace"), e["item"]["name"]))
    told = [(i.get("namespace"), i["name"]) for i in calls(response)]
    assert [pair for pairs in seen.values() for pair in set(pairs)] == told, f"the stream's items name {seen}, the finished response {told}"
    return response


def calls(response):
    return [i for i in response["output"] if i["type"] == "function_call"]


def text(response):
    return "".join(p.get("text", "") for i in response["output"] if i["type"] == "message" for p in i["content"])


def sent(world):
    """The last request a provider got."""
    return world.requests[-1][2]


def chat_name(body, marker):
    """The name under which the provider got the function whose description holds the marker."""
    found = [t["function"]["name"] for t in body.get("tools") or [] if marker in (t["function"].get("description") or "")]
    assert len(found) == 1, f"the provider was offered {len(found)} functions described as {marker!r}: {json.dumps(body.get('tools'))[:500]}"
    return found[0]


def calling(marker, arguments):
    """A model that calls the function with that description, and answers once it has the result."""
    return lambda body: "Done" if body["messages"][-1]["role"] == "tool" else (chat_name(body, marker), arguments)


# --- what the issue asks for ---
def turn_answered(world, plain, _):
    for stream in (True, False):
        world.reset()
        response = ask(plain, {**turn(CHAT, [SHELL, CRM]), "stream": stream})
        assert text(response) == "Hello", f"the answer is {response['output']}"
        assert len(world.requests) == 1, f"the provider got {len(world.requests)} requests"


def tools_work(world, plain, _):
    for stream in (True, False):
        world.reset(calling("Finds a contact", '{"name": "Ada"}'))
        response = ask(plain, {**turn(CHAT, [SHELL, CRM]), "stream": stream})
        tools = {t["function"]["name"]: t["function"] for t in sent(world)["tools"]}
        assert len(tools) == 3, f"the provider was offered {list(tools)}"
        assert "name" in tools[chat_name(sent(world), "Finds a contact")]["parameters"]["properties"], "the parameters of lookup are lost"
        got = [(c.get("namespace"), c["name"], json.loads(c["arguments"])) for c in calls(response)]
        assert got == [("mcp__crm", "lookup", {"name": "Ada"})], f"Codex got the call {got}"


def next_turn(world, plain, _):
    world.reset(calling("Finds a contact", '{"name": "Ada"}'))
    tools = [SHELL, CRM]
    call = calls(ask(plain, turn(CHAT, tools)))[0]
    # Codex keeps the call as it came, without its id, and adds the result.
    history = [USER, {k: call[k] for k in ("type", "name", "namespace", "arguments", "call_id") if call.get(k) is not None}, {"type": "function_call_output", "call_id": call["call_id"], "output": "ada@example.com"}]
    assert text(ask(plain, turn(CHAT, tools, history))) == "Done"
    messages = sent(world)["messages"]
    past = [c["function"]["name"] for m in messages for c in m.get("tool_calls") or []]
    assert past == [chat_name(sent(world), "Finds a contact")], f"the provider's history names {past}"
    assert "ada@example.com" in str(messages[-1]["content"]), "the provider did not get the result"


def codex_session(world, plain, _):
    """Codex with an MCP server, whose tools it declares in a namespace: a call must reach the server and its result the model."""
    home = f"{WORK}/codex"
    os.makedirs(f"{home}/project")
    server = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mcp_server.py")
    q = json.dumps
    open(f"{home}/config.toml", "w").write(f"""model_provider = "otari"
model = {q(CHAT)}
web_search = "disabled"
[model_providers.otari]
name = "Otari"
base_url = {q(plain.url)}
wire_api = "responses"
env_key = "OTARI_API_KEY"
[mcp_servers.crm]
command = {q(sys.executable)}
args = [{q(server)}, {q(f"{home}/called")}]
default_tools_approval_mode = "approve"
""")
    world.reset(calling("Finds a contact", '{"name": "Ada"}'))
    env = {**{k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}, "CODEX_HOME": home, "OTARI_API_KEY": plain.key}
    run = subprocess.run([CODEX, "exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "Look up Ada"], cwd=f"{home}/project", env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=150)
    said = (run.stdout + run.stderr)[-900:]
    assert os.path.exists(f"{home}/called"), f"Codex never called the MCP server's tool: {said}"
    assert run.returncode == 0 and run.stdout.strip().endswith("Done"), f"Codex exit {run.returncode}: {said}"
    assert "ada@example.com" in json.dumps(sent(world)["messages"]), "the tool's result did not reach the model"


def native_untouched(world, plain, searching):
    tools = [SHELL, CRM, {"type": "web_search", "external_web_access": True}]
    for gateway in (plain, searching):
        world.reset()
        assert text(ask(gateway, turn(NATIVE, tools, reasoning={"effort": "medium"}))) == "Hello"
        provider, route, body = world.requests[-1]
        assert (provider, route) == ("native", "responses"), f"the request went to {provider} {route}"
        assert body["tools"] == tools, f"the provider got the tools {json.dumps(body['tools'])[:500]}"
        assert (body.get("reasoning") or {}).get("effort") == "medium", "the reasoning effort is lost"


# --- what the reviews and later fixes ask for ---
def same_names(world, plain, _):
    tools = [namespace("mcp__crm", function("lookup", "In the CRM")), namespace("mcp__wiki", function("lookup", "In the wiki")), function("lookup", "On this machine")]
    for marker, expected in (("In the CRM", "mcp__crm"), ("In the wiki", "mcp__wiki"), ("On this machine", None)):
        world.reset(calling(marker, "{}"))
        got = [(c.get("namespace"), c["name"]) for c in calls(ask(plain, turn(CHAT, tools)))]
        assert got == [(expected, "lookup")], f"the model called lookup of {expected}, Codex got {got}"


def long_names(world, plain, _):
    space, members = "mcp__" + "enterprise_knowledge_base_" * 2, [f"search_every_document_of_the_workspace_{x}" for x in ("titles", "bodies")]
    tools = [namespace(space, *(function(m, f"Long {m}") for m in members)), namespace("mcp__my.server", function("get.page", "Dotted"))]
    for where, name in [(space, m) for m in members] + [("mcp__my.server", "get.page")]:
        world.reset(calling("Dotted" if name == "get.page" else f"Long {name}", "{}"))
        call = calls(ask(plain, turn(CHAT, tools)))[0]
        assert (call.get("namespace"), call["name"]) == (where, name), f"{where} {name} came back as {call.get('namespace')} {call['name']}"
        history = [USER, {k: call[k] for k in ("type", "name", "namespace", "arguments", "call_id")}, {"type": "function_call_output", "call_id": call["call_id"], "output": "ok"}]
        ask(plain, turn(CHAT, tools, history))
        past = sent(world)["messages"][-2]["tool_calls"][0]["function"]["name"]
        assert past in {t["function"]["name"] for t in sent(world)["tools"]}, f"the provider's history names {past}, which is not among its functions"


def forced_choice(world, plain, _):
    world.reset()
    ask(plain, {**turn(CHAT, [SHELL, CRM]), "tool_choice": {"type": "function", "namespace": "mcp__crm", "name": "lookup"}})
    choice, name = sent(world).get("tool_choice"), chat_name(sent(world), "Finds a contact")
    assert choice == {"type": "function", "function": {"name": name}}, f"the provider got the choice {choice}, and the function is called {name}"


def namespace_description(world, plain, _):
    world.reset()
    ask(plain, turn(CHAT, [SHELL, CRM]))
    assert "The contacts of the sales team" in json.dumps([sent(world)["messages"], sent(world)["tools"]]), "the model is not told what the namespace is for"


def client_tool_stays(world, _, searching):
    """A namespaced function that shares its short name with the gateway's own search."""
    tools = [namespace("mcp__crm", function("web_search", "Searches the contacts", query="string")), {"type": "otari_web_search"}]
    for stream in (True, False):
        world.reset(calling("Searches the contacts", '{"query": "Ada"}'))
        got = [(c.get("namespace"), c["name"]) for c in calls(ask(searching, {**turn(CHAT, tools), "stream": stream}))]
        assert got == [("mcp__crm", "web_search")] and not world.searches, f"Codex got {got}, and the gateway searched for {world.searches}"


def effort_refused(world, plain, _):
    for stream in (True, False):
        world.reset()
        response = ask(plain, {**turn(PROXY, [SHELL], reasoning={"effort": "medium"}), "stream": stream})
        assert text(response) == "Hello", f"the answer is {response['output']}"


def search_answered(world, _, searching):
    def model(body):
        if body["messages"][-1]["role"] == "tool":
            return "Done"
        return next(((t["function"]["name"], '{"query": "otters"}') for t in body.get("tools") or [] if "search" in t["function"]["name"]), "No search")

    world.reset(model)
    response = ask(searching, turn(CHAT, [SHELL, {"type": "web_search", "external_web_access": True}]))
    assert world.searches == ["otters"], f"the gateway's search engine was asked for {world.searches}, and the answer is {text(response)!r}"
    assert text(response) == "Done" and "hold hands" in json.dumps(sent(world)["messages"]), "the model did not get what was found"


def cached_search_not_live(world, _, searching):
    world.reset(lambda body: next(((t["function"]["name"], '{"query": "otters"}') for t in body.get("tools") or [] if "search" in t["function"]["name"]), "Hello"))
    response = ask(searching, turn(CHAT, [SHELL, {"type": "web_search", "external_web_access": False}]))
    assert not world.searches, "a cached-only search ran live"
    assert text(response) == "Hello", f"the answer is {response['output']}"


def provider_search_kept(world, _, searching):
    """The caller can still leave the search to the provider, and a provider that has none then refuses it."""
    world.reset(lambda body: next(((t["function"]["name"], '{"query": "otters"}') for t in body.get("tools") or [] if "search" in t["function"]["name"]), "Hello"))
    searching.post("/responses", turn(CHAT, [SHELL, {"type": "web_search", "external_web_access": True}]), headers={**AS_CODEX, "Otari-Web-Search": "provider"})
    assert not world.searches, "the gateway searched though the request said that the provider should"


CHECKS = {"turn-answered": [turn_answered], "tools-work": [tools_work], "codex-session": [next_turn, codex_session], "native-untouched": [native_untouched], "names-kept": [same_names, long_names],
          "group-kept": [namespace_description, forced_choice], "client-tool-stays": [client_tool_stays], "effort-refused": [effort_refused], "search-answered": [search_answered],
          "search-limits": [cached_search_not_live, provider_search_kept]}

world = World()
gateways = []
try:
    for search in (False, True):
        gateways.append(Gateway(world, f"{WORK}/{'searching' if search else 'plain'}", search))
    for item, parts in CHECKS.items():
        try:
            for check in parts:
                check(world, *gateways)
            print(f"CHECK {item} pass", flush=True)
        except Exception as e:
            why = str(e) if isinstance(e, AssertionError) else traceback.format_exc()[-600:]
            print(f"CHECK {item} fail {re.sub(r'\s+', ' ', why)[:1200]}", flush=True)
finally:
    for g in gateways:
        g.process.kill()
        print(f"--- {g.log}", open(g.log).read()[-2500:], sep="\n")
