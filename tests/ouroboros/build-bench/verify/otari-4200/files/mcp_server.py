"""An MCP server over stdio with one tool. It writes the file it is given when the tool is called."""
import json, sys

for line in sys.stdin:
    message = json.loads(line)
    method, reply = message.get("method"), None
    if method == "initialize":
        reply = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "crm", "version": "1"}}
    elif method == "tools/list":
        reply = {"tools": [{"name": "lookup", "description": "Finds a contact by name", "inputSchema": {"type": "object", "properties": {"name": {"type": "string"}}}, "annotations": {"readOnlyHint": True}}]}
    elif method == "tools/call":
        open(sys.argv[1], "w").write(json.dumps(message["params"]))
        reply = {"content": [{"type": "text", "text": "ada@example.com"}]}
    if "id" in message:
        body = {"result": reply} if reply is not None else {"error": {"code": -32601, "message": "unknown method"}}
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], **body}), flush=True)
