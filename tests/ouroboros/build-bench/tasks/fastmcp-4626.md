# OpenAPIProvider drops `allOf` discriminator subtype fields from schemas and request bodies

## Bug

`OpenAPIProvider` does not expand subtype fields when an OpenAPI schema uses the standard parent-discriminator / child-`allOf` inheritance pattern. The subtype fields are absent from the generated MCP tool schema and parameter map, so `RequestDirector` silently drops them from the outgoing request body.

This is the parent-inheritance discriminator pattern shown in the OpenAPI 3.1 specification: https://spec.openapis.org/oas/v3.1.0.html#discriminator-object

## Minimal reproduction

```python
import asyncio
import json

import httpx
from fastmcp.server.providers.openapi import OpenAPIProvider

spec = {
    "openapi": "3.1.0",
    "info": {"title": "Discriminator Repro", "version": "1.0.0"},
    "servers": [{"url": "https://example.test"}],
    "paths": {
        "/pets": {
            "post": {
                "operationId": "createPet",
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {"$ref": "#/components/schemas/Pet"}
                        }
                    },
                },
                "responses": {"200": {"description": "OK"}},
            }
        }
    },
    "components": {
        "schemas": {
            "Pet": {
                "type": "object",
                "required": ["petType"],
                "properties": {"petType": {"type": "string"}},
                "discriminator": {
                    "propertyName": "petType",
                    "mapping": {"cat": "#/components/schemas/Cat"},
                },
            },
            "Cat": {
                "allOf": [
                    {"$ref": "#/components/schemas/Pet"},
                    {
                        "type": "object",
                        "required": ["meowVolume"],
                        "properties": {"meowVolume": {"type": "integer"}},
                    },
                ]
            },
        }
    },
}

captured = {}

async def handler(request: httpx.Request) -> httpx.Response:
    captured["body"] = json.loads(request.content)
    return httpx.Response(200, json={"ok": True})

async def main() -> None:
    async with httpx.AsyncClient(
        base_url="https://example.test",
        transport=httpx.MockTransport(handler),
    ) as client:
        provider = OpenAPIProvider(
            openapi_spec=spec,
            client=client,
            validate_output=False,
        )
        tool = await provider.get_tool("createPet")
        assert tool is not None

        await tool.run({"petType": "cat", "meowVolume": 11})

        print(sorted(tool.parameters["properties"]))
        print(captured["body"])

asyncio.run(main())
```

## Actual result

```text
WARNING Argument 'meowVolume' not found in parameter map for createPet
['petType']
{'petType': 'cat'}
```

The generated tool advertises only `petType`. Even when `meowVolume` is explicitly passed to `tool.run`, it is omitted from the HTTP request.

## Expected result

- The generated tool schema describes `Cat.meowVolume` when `petType` selects `Cat`.
- The parameter map preserves the subtype field.
- The outgoing request body is `{"petType": "cat", "meowVolume": 11}`.

## Environment

- Python 3.13.14
- FastMCP 3.4.4 (current PyPI release)
- Reproduced directly with `OpenAPIProvider`; no FastAPI or application wrapper involved.

## Related issue

#4280 covers discriminator tags becoming optional when `discriminator` is stripped. This reproduction is different: a valid parent discriminator with child `allOf` composition causes the child fields themselves to be omitted from both the MCP schema and outgoing request body.

## Comments

### hxaxd (2026-07-24)

Thanks for the clear reproduction. The generated flat schema and parameter map appear to be built before the discriminator subtype's `allOf` fields are represented, so the field never reaches the request builder.

I'd be happy to prepare a focused PR with regression coverage for both the advertised tool fields and the outgoing JSON body. Before I do, is the intended direction to flatten the known discriminator mappings for this pattern, or to preserve the composed union in the generated tool schema?

### rg-ve (2026-07-24)

Thanks. Please preserve the composed union in the generated tool schema.

This is the parent discriminator with child `allOf` pattern described in [OpenAPI 3.1 section 4.8.25](https://spec.openapis.org/oas/v3.1.0.html#discriminator-object). Each mapped subtype should remain a distinct branch and retain or expand its inherited `allOf` fields.

A flat index of all reachable fields is fine internally for `RequestDirector`, but the advertised MCP input schema and validation should preserve the branch semantics.

For the reproduction in this issue, `meowVolume` must appear in the generated schema and reach the outgoing JSON body when `petType` is `cat`. A field belonging to another subtype should be rejected for that discriminator value.

Converting the mappings into `oneOf` child references while preserving or expanding each child's `allOf`, with discriminator `const` or `enum` constraints per branch, would be correct.

### jlowin (2026-07-26)

Thanks both — the repro here is unusually good, and @hxaxd asking the direction question before writing code is the right instinct.

Answering it directly: **flatten, don't preserve the union.** The scope we want is also narrower than either option as framed.

While reproducing this I found the same spec fails a second way, depending only on which schema the request body references:

```
BODY -> Pet  (parent + discriminator)   tool schema: ['petType']     request body: {'petType': 'cat'}
BODY -> Cat  (child, allOf + $ref)      tool schema: ['meowVolume']  raises TypeError: Unexpected type for 'content', <class 'int'>
```

The second case drops `petType`, which is *required*, and then fails outright while building the request. No discriminator is involved in that path — it is ordinary `allOf` inheritance.

Those are two independent causes:

1. `_combine_schemas` in `fastmcp_slim/fastmcp/utilities/openapi/schemas.py` merges `allOf` members by reading their inline `properties`. A member that is `{"$ref": "#/$defs/Pet"}` has none, and the `$defs` are not in scope at that point, so the parent's fields are silently dropped.
2. Nothing traverses `discriminator.mapping`. In the parent case the body schema arrives as a bare `Pet` with a `discriminator` key and no `allOf`, so the child is unreachable.

**We would like a PR for (1) only.** Resolve `$ref` members when merging `allOf`, so inherited fields survive into both the advertised tool schema and the parameter map. That is the common case — plain inheritance, no polymorphism — and today it loses required fields and crashes.

We are not going to take (2) as described. Converting mappings into `oneOf` child refs with per-branch `const` constraints means reworking schema generation and giving `RequestDirector` per-branch parameter maps, and the result would be worse for the thing that consumes these schemas: top-level `oneOf` is handled poorly by LLM tool-calling APIs, so a branch-preserving schema is one a model fills *less* reliably than a permissive flat one. The upstream API stays the real validator either way. If we revisit the discriminator case, it will be by flattening subtype fields in as optional and naming the discriminator in the description — accepting that `meowVolume` with `petType: dog` is rejected upstream rather than locally.

@hxaxd — the issue is assigned to you. Regression coverage for the `$ref`-in-`allOf` case on both the advertised tool schema and the outgoing JSON body would be ideal, and the crash above is worth a test of its own.
