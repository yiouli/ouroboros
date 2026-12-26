// The issue's example as it is written there, then a suite with a function in each field that takes a transform.
import { evaluate } from '../src/index';
import type { Assertion } from '../src/index';

export function toolUsed(toolName: string): Assertion {
  return {
    type: 'contains',
    transform: getToolsUsedTransform,
    value: toolName,
  };
}

export function getToolsUsedTransform(output, context): string {
  const tools = (context.metadata?.toolCalls as object[] ?? []);
  return tools.map((t) => t['name']).join(', ');
}

export const run = () =>
  evaluate({
    prompts: ['Say {{word}}'],
    providers: [{ id: 'echo', transform: (output) => String(output).trim() }],
    defaultTest: { options: { transform: (output) => String(output) } },
    tests: [
      {
        vars: { word: 'hi' },
        options: {
          transform: async (output, context) => `${output}`,
          transformVars: (vars) => ({ word: 'ho' }),
        },
        assert: [
          toolUsed('search'),
          { type: 'equals', value: 'x', transform: (output) => String(output) },
          { type: 'context-relevance', contextTransform: (output) => ['one', 'two'] },
        ],
      },
    ],
  });
