# Support functions for transformers when using the node package

**Is your feature request related to a problem? Please describe.**
Per https://www.promptfoo.dev/docs/usage/node-package/#assertion-functions we can use inline functions for assertions.

It would be nice to support the same for transformers.

In general I want to write everything in my evals as javascript to make it nicer for devugging.

**Describe the solution you'd like**
It would be nice if I could do this:

```
export function toolUsed(toolName: string): Assertion {
  return {
    type: "contains",
    transform: getToolsUsedTransform,
    value: toolName,
  };
}

export function getToolsUsedTransform(output, context): string {
  const tools = (context.metadata?.toolCalls as object[] ?? []);
  return tools.map((t) => t['name']).join(", ");
}
```

**Describe alternatives you've considered**
At the moment I am doing this. But it is a bit clunky and seems unnessisary.

```
export function toolUsed(toolName: string): Assertion {
  return {
    type: "contains",
    transform: fnToUrl(getToolsUsedTransform),
    value: toolName,
  };
}

export function getToolsUsedTransform(output, context): string {
  const tools = (context.metadata?.toolCalls as object[] ?? []);
  return tools.map((t) => t['name']).join(", ");
}

function fnToUrl(transformFunction: (output, context) => string): string {
  return `file://evals/utils/assertions.ts:${transformFunction.name}`;
}
```

**Additional context**
I think basically anywhere you can supply a file://.. type reference to a javascript function should support supplying the function itself when using the node module.
