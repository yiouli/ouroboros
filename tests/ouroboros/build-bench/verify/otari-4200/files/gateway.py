"""A real gateway on a real port, and the services it talks to: model providers and a search engine, all in this process."""
import http.server, json, os, re, socket, subprocess, sys, threading, time, urllib.error, urllib.parse, urllib.request

# What the issue quotes from a LiteLLM proxy in front of Together AI.
REFUSED_EFFORT = ("litellm.UnsupportedParamsError: together_ai does not support parameters: ['reasoning_effort'], for model=deepseek-ai/DeepSeek-V4.1-Flash-1017. "
                  "To drop these, set `litellm.drop_params=True` or for proxy: `litellm_settings: drop_params: true` . If you want to use these params dynamically "
                  "send allowed_openai_params=['reasoning_effort'] in your request.No fallback model group found")
NAME = re.compile(r"[a-zA-Z0-9_-]{1,64}")
USAGE = {"prompt_tokens": 9, "completion_tokens": 3, "total_tokens": 12}


def bad_chat(body):
    """Why a strict Chat Completions provider would refuse this request, or None."""
    names = []
    for tool in body.get("tools") or []:
        f = tool.get("function")
        if tool.get("type") != "function" or not isinstance(f, dict):
            return f"tool type `{tool.get('type')}` is not supported"
        if set(tool) - {"type", "function"} or set(f) - {"name", "description", "parameters", "strict"}:
            return f"unknown field in tool {json.dumps(tool)[:200]}"
        if not NAME.fullmatch(str(f.get("name"))):
            return f"invalid function name {f.get('name')!r}"
        names.append(f["name"])
    if len(set(names)) != len(names):
        return f"function names are not unique: {names}"
    choice = body.get("tool_choice")
    if choice is not None and not names:
        return "tool_choice is only allowed when tools are specified"
    if isinstance(choice, dict) and choice.get("type") == "function" and choice["function"]["name"] not in names:
        return f"tool_choice names an unknown function {choice['function']['name']!r}"
    open_calls = set()
    for m in body["messages"]:
        for call in m.get("tool_calls") or []:
            if not NAME.fullmatch(str(call["function"]["name"])):
                return f"invalid function name in history {call['function']['name']!r}"
            json.loads(call["function"]["arguments"])
            open_calls.add(call["id"])
        if m["role"] == "tool" and m["tool_call_id"] not in open_calls:
            return "a tool message answers no tool call"
    return None


class World:
    def __init__(self):
        self.requests, self.searches = [], []
        # What the model answers: a text, or (function name, arguments).
        self.model = lambda body: "Hello"
        world = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def send(self, code, data, kind="application/json"):
                data = data if isinstance(data, bytes) else json.dumps(data).encode()
                self.send_response(code)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                url = urllib.parse.urlsplit(self.path)
                if url.path == "/search":
                    world.searches.append(urllib.parse.parse_qs(url.query).get("q", [""])[0])
                    return self.send(200, {"results": [{"url": "https://example.com/otters", "title": "Otters", "content": "Sea otters hold hands."}], "unresponsive_engines": []})
                self.send(404, {"error": {"message": "no such route"}})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                provider, _, route = self.path.strip("/").partition("/v1/")
                refuse = lambda code, why: self.send(code, {"error": {"message": why, "type": "invalid_request_error", "param": None, "code": str(code)}})
                if route == "responses" and provider != "native":
                    return refuse(404, "Not Found")
                world.requests.append((provider, route, body))
                if route == "responses":
                    return self.response(body)
                if route != "chat/completions":
                    return refuse(404, "Not Found")
                if provider == "litellm" and "reasoning_effort" in body:
                    return refuse(400, REFUSED_EFFORT)
                if why := bad_chat(body):
                    return refuse(400, why)
                try:
                    answer = world.model(body)
                except AssertionError as e:
                    return refuse(400, str(e))
                self.chat(body, answer)

            def chat(self, body, answer):
                base = {"id": "chatcmpl-1", "created": int(time.time()), "model": body["model"]}
                if isinstance(answer, str):
                    message, reason = {"role": "assistant", "content": answer}, "stop"
                else:
                    message, reason = {"role": "assistant", "content": None, "tool_calls": [{"id": f"call_{time.time_ns()}", "type": "function", "function": {"name": answer[0], "arguments": answer[1]}}]}, "tool_calls"
                if not body.get("stream"):
                    return self.send(200, {**base, "object": "chat.completion", "choices": [{"index": 0, "message": message, "finish_reason": reason}], "usage": USAGE})
                delta = {**message, **({"tool_calls": [{"index": 0, **message["tool_calls"][0]}]} if "tool_calls" in message else {})}
                chunks = [{"choices": [{"index": 0, "delta": delta, "finish_reason": None}]}, {"choices": [{"index": 0, "delta": {}, "finish_reason": reason}]}, {"choices": [], "usage": USAGE}]
                self.sse([{**base, "object": "chat.completion.chunk", **c} for c in chunks], done=True)

            def response(self, body):
                item = {"type": "message", "id": "msg_1", "status": "completed", "role": "assistant", "content": [{"type": "output_text", "text": "Hello", "annotations": []}]}
                usage = {"input_tokens": 9, "output_tokens": 3, "total_tokens": 12, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}
                response = {"id": "resp_1", "object": "response", "created_at": int(time.time()), "model": body["model"], "status": "completed", "output": [item], "usage": usage,
                            "parallel_tool_calls": True, "tool_choice": "auto", "tools": []}
                if not body.get("stream"):
                    return self.send(200, response)
                self.sse([{"type": "response.created", "sequence_number": 0, "response": {**response, "status": "in_progress", "output": [], "usage": None}},
                          {"type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": {**item, "status": "in_progress", "content": []}},
                          {"type": "response.output_item.done", "sequence_number": 2, "output_index": 0, "item": item},
                          {"type": "response.completed", "sequence_number": 3, "response": response}])

            def sse(self, events, done=False):
                data = "".join((f"event: {e['type']}\n" if "type" in e else "") + f"data: {json.dumps(e)}\n\n" for e in events)
                self.send(200, (data + ("data: [DONE]\n\n" if done else "")).encode(), "text/event-stream")

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self, model=None):
        self.requests, self.searches = [], []
        self.model = model or (lambda body: "Hello")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Gateway:
    """`otari serve` with three providers: `deepinfra` has only Chat Completions, `proxy` is a LiteLLM proxy that refuses a
    reasoning effort, and `openai` has a Responses API of its own. With `search`, the gateway has a search engine too."""

    def __init__(self, world, work, search):
        os.makedirs(work)
        port = free_port()
        self.url = f"http://127.0.0.1:{port}/api/v1"
        config = {
            "database_url": f"sqlite:///{work}/otari.db", "host": "127.0.0.1", "port": port, "master_key": "master-key-for-these-checks", "require_pricing": False, "default_pricing": False,
            "providers": {"deepinfra": {"api_key": "x", "api_base": f"{world.url}/deepinfra/v1"},
                          "proxy": {"provider_type": "openai", "api_key": "x", "api_base": f"{world.url}/litellm/v1"},
                          "openai": {"api_key": "x", "api_base": f"{world.url}/native/v1"}},
        }
        if search:
            config |= {"search_tools": {"local": {"provider": "searxng", "api_base": world.url, "fetch_tool": "none", "price_per_call": 0}}, "web_search_default_tool": "local"}
        json.dump(config, open(f"{work}/config.yml", "w"))
        self.log = f"{work}/gateway.log"
        env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
        self.process = subprocess.Popen([os.path.join(os.path.dirname(sys.executable), "otari"), "serve", "--config", f"{work}/config.yml"], stdout=open(self.log, "wb"), stderr=subprocess.STDOUT, cwd=work, env=env)
        for _ in range(240):
            try:
                self.key = self.post("/keys", {"key_name": "codex"}, key="master-key-for-these-checks")[1]["key"]
                return
            except (OSError, KeyError, TypeError):
                if self.process.poll() is not None:
                    break
                time.sleep(0.5)
        raise RuntimeError("the gateway did not start: " + open(self.log).read()[-1500:])

    def post(self, path, body, key=None, headers=()):
        """The status and the answer: parsed JSON, or a stream's list of events."""
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "Authorization": f"Bearer {key or self.key}", **dict(headers)})
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=60) as r:
                text = r.read().decode()
                if "event-stream" in r.headers.get("Content-Type", ""):
                    return r.status, [json.loads(line[5:]) for line in text.splitlines() if line.startswith("data:") and line[5:].strip() != "[DONE]"]
                return r.status, json.loads(text)
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()[:600]
