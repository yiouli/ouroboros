"""Turns small OpenAPI documents into MCP tools, as a FastMCP user does, and reads the tool's input schema and the
HTTP request each call sends. Prints one CHECK line per item."""
import asyncio, copy, json, sys, traceback

import httpx2
from fastmcp import FastMCP
from fastmcp.client import Client
from fastmcp.server.providers.openapi import OpenAPIProvider


def ref(name):
    return {"$ref": f"#/components/schemas/{name}"}


def obj(required=(), **props):
    return {"type": "object", "properties": props, **({"required": list(required)} if required else {})}


STR, INT = {"type": "string"}, {"type": "integer"}
# The issue's own schemas: Pet names its subtype in a discriminator, and Cat inherits from Pet through allOf.
ISSUE = {
    "Pet": {**obj(["petType"], petType=STR), "discriminator": {"propertyName": "petType", "mapping": {"cat": "#/components/schemas/Cat"}}},
    "Cat": {"allOf": [ref("Pet"), obj(["meowVolume"], meowVolume=INT)]},
}


async def tool(schemas, body, args=None):
    """The input schema of the tool for a POST with this body and, when args are given, the JSON body it sent."""
    spec = {
        "openapi": "3.1.0", "info": {"title": "t", "version": "1"}, "servers": [{"url": "https://example.test"}],
        "paths": {"/pets": {"post": {"operationId": "createPet",
            "requestBody": {"required": True, "content": {"application/json": {"schema": body}}},
            "responses": {"200": {"description": "OK"}}}}},
        "components": {"schemas": schemas},
    }
    sent = []

    def handler(request):
        sent.append(request.content)
        return httpx2.Response(200, json={"ok": True})

    async with httpx2.AsyncClient(base_url="https://example.test", transport=httpx2.MockTransport(handler)) as http:
        server = FastMCP("t")
        server.add_provider(OpenAPIProvider(openapi_spec=copy.deepcopy(spec), client=http))
        async with Client(server) as client:
            [t] = await client.list_tools()
            schema = t.model_dump(by_alias=True)["inputSchema"]
            if args is None:
                return schema, None
            await client.call_tool("createPet", args)
    assert len(sent) == 1, f"{len(sent)} requests sent"
    try:
        return schema, json.loads(sent[0])
    except ValueError:
        raise AssertionError(f"the request body is not JSON: {sent[0]!r}") from None


def same(what, got, want):
    assert got == want, f"{what}: got {json.dumps(got)[:300]}, want {json.dumps(want)[:300]}"


def has(schema, *names):
    missing = [n for n in names if n not in schema.get("properties", {})]
    assert not missing, f"the tool schema lacks {missing}, it has {list(schema.get('properties', {}))}"


def flat(schema):
    same("top-level type", schema.get("type"), "object")
    found = [k for k in ("allOf", "oneOf", "anyOf", "if", "$ref") if k in schema]
    assert not found, f"the tool schema has a top-level {found}"


async def inherited_in_schema():
    schema, _ = await tool(ISSUE, ref("Cat"))
    has(schema, "petType", "meowVolume")
    same("petType", schema["properties"]["petType"].get("type"), "string")
    same("meowVolume", schema["properties"]["meowVolume"].get("type"), "integer")


async def inherited_required():
    schema, _ = await tool(ISSUE, ref("Cat"))
    same("required", sorted(schema.get("required", [])), ["meowVolume", "petType"])


async def inherited_in_body():
    args = {"petType": "cat", "meowVolume": 11}
    same("request body", (await tool(ISSUE, ref("Cat"), args))[1], args)


async def child_flat():
    schema, _ = await tool(ISSUE, ref("Cat"))
    has(schema, "petType", "meowVolume")
    flat(schema)


async def parent_not_a_union():
    schemas = copy.deepcopy(ISSUE)
    schemas["Pet"]["discriminator"]["mapping"]["dog"] = "#/components/schemas/Dog"
    schemas["Dog"] = {"allOf": [ref("Pet"), obj(["packSize"], packSize=INT)]}
    schema, body = await tool(schemas, ref("Pet"), {"petType": "cat"})
    has(schema, "petType")
    flat(schema)
    same("required", schema.get("required"), ["petType"])
    same("request body", body, {"petType": "cat"})


async def every_level():
    # A grandparent, and a second parent next to it.
    schemas = {
        "Animal": obj(["animalId"], animalId=STR),
        "Tagged": obj(tag=STR),
        "Pet": {"allOf": [ref("Animal"), obj(["petType"], petType=STR)]},
        "Cat": {"allOf": [ref("Pet"), ref("Tagged"), obj(["meowVolume"], meowVolume=INT)]},
    }
    args = {"animalId": "a", "petType": "cat", "tag": "t", "meowVolume": 11}
    schema, body = await tool(schemas, ref("Cat"), args)
    has(schema, *args)
    same("required", sorted(schema["required"]), ["animalId", "meowVolume", "petType"])
    same("request body", body, args)


async def child_overrides():
    schemas = {"Pet": obj(["name"], name=STR, petType=STR), "Cat": {"allOf": [ref("Pet"), obj(petType={"type": "string", "enum": ["cat"]})]}}
    schema, _ = await tool(schemas, ref("Cat"))
    has(schema, "name", "petType")
    assert "cat" in json.dumps(schema["properties"]["petType"]), f"the child's petType is lost: {schema['properties']['petType']}"


async def refs_resolve():
    # An inherited field that is itself a reference: a client must find its definition.
    schemas = {
        "Address": obj(["city"], city=STR), "Owner": obj(["name"], name=STR, address=ref("Address")),
        "Pet": obj(["owner"], petType=STR, owner=ref("Owner")), "Cat": {"allOf": [ref("Pet"), obj(meowVolume=INT)]},
    }
    args = {"petType": "cat", "owner": {"name": "o", "address": {"city": "c"}}}
    schema, body = await tool(schemas, ref("Cat"), args)
    has(schema, "petType", "owner", "meowVolume")

    def walk(node):
        if isinstance(node, dict):
            r = node.get("$ref")
            if isinstance(r, str):
                at = schema
                for part in r.removeprefix("#/").split("/"):
                    assert isinstance(at, dict) and part in at, f"{r} points at nothing in the tool schema"
                    at = at[part]
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(schema)
    assert "city" in json.dumps(schema), "the definition of the inherited field is gone"
    same("request body", body, args)


async def cycles():
    # A field of the child's own type, and an allOf that leads back to itself.
    schemas = {"Pet": obj(["petType"], petType=STR, friend=ref("Cat")), "Cat": {"allOf": [ref("Pet"), obj(meowVolume=INT)]}}
    args = {"petType": "cat", "meowVolume": 1, "friend": {"petType": "cat"}}
    schema, body = await tool(schemas, ref("Cat"), args)
    has(schema, *args)
    same("request body", body, args)
    schemas = {"Pet": {"allOf": [ref("Cat"), obj(petType=STR)]}, "Cat": {"allOf": [ref("Pet"), obj(meowVolume=INT)]}}
    schema, _ = await tool(schemas, ref("Cat"))
    has(schema, "petType", "meowVolume")


async def one_argument():
    # Only one of the merged fields is given, so the request is still an object with that field in it.
    schemas = {**ISSUE, "Cat": {"allOf": [ref("Pet"), obj(meowVolume=INT)]}}
    schema, body = await tool(schemas, ref("Cat"), {"petType": "cat"})
    has(schema, "petType", "meowVolume")
    same("request body", body, {"petType": "cat"})


CHECKS = {
    "inherited-in-schema": inherited_in_schema, "inherited-required": inherited_required, "inherited-in-body": inherited_in_body,
    "child-flat": child_flat, "parent-not-a-union": parent_not_a_union, "every-level": every_level, "child-overrides": child_overrides,
    "refs-resolve": refs_resolve, "cycles": cycles, "one-argument": one_argument,
}
name = sys.argv[1]
try:
    asyncio.run(CHECKS[name]())
    print(f"CHECK {name} pass")
except BaseException as e:
    traceback.print_exc()
    while isinstance(e, BaseExceptionGroup):
        e = e.exceptions[0]
    print(f"CHECK {name} fail {type(e).__name__}: {e}".replace("\n", " ")[:700])
