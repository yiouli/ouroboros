// Streams tool calls through the Google model the way Vertex sends them, and reads the events an app gets. The entry
// shapes are those vercel/ai recorded from live Vertex output (#24059 and #25808): a string arrives with willContinue and
// ends with an empty one, an array ends with a value-less `$.path[]`, an object with a value-less `$.path{}`.
import { expect, it } from 'vitest';
import { GoogleLanguageModel } from './google-language-model';

type Arg = Record<string, unknown> & { jsonPath: string };

const str = (jsonPath: string, value: string): Arg[] => [
  { jsonPath, stringValue: value, willContinue: true },
  { jsonPath, stringValue: '' },
];

async function call(args: Arg[]) {
  const chunk = (functionCall: unknown) => ({
    candidates: [{ content: { role: 'model', parts: [{ functionCall }] } }],
  });
  const chunks = [
    chunk({ name: 't', willContinue: true }),
    ...args.map(arg => chunk({ partialArgs: [arg], willContinue: true })),
    chunk({}),
    {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: '' }] },
          finishReason: 'STOP',
        },
      ],
    },
  ];
  const model = new GoogleLanguageModel('gemini-pro', {
    provider: 'google.vertex.chat',
    baseURL: 'https://vertex.invalid/v1beta',
    headers: {},
    generateId: () => 'id',
    fetch: async () =>
      new Response(
        chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  } as never);
  const { stream } = await model.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    includeRawChunks: false,
    tools: [
      {
        type: 'function',
        name: 't',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    providerOptions: { vertex: { streamFunctionCallArguments: true } },
  } as never);
  let text = '';
  const inputs: string[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value as { type: string; delta?: string; input?: string };
    if (part.type === 'tool-input-delta') text += part.delta;
    if (part.type === 'tool-call') inputs.push(part.input!);
  }
  expect(inputs).toHaveLength(1);
  return { input: JSON.parse(inputs[0]), text };
}

const ISSUE: Arg[] = [
  ...str('$.id', 'x'),
  { jsonPath: '$.emptyArr[]' },
  { jsonPath: '$.emptyObj{}' },
  { jsonPath: '$.emptyStr', stringValue: '' },
  { jsonPath: '$.nested.tags[]' },
  { jsonPath: '$.nested{}' },
  { jsonPath: '$.zero', numberValue: 0 },
  { jsonPath: '$.no', boolValue: false },
];
const ISSUE_INPUT = {
  id: 'x',
  emptyArr: [],
  emptyObj: {},
  emptyStr: '',
  nested: { tags: [] },
  zero: 0,
  no: false,
};

it('empty-array', async () => {
  expect(
    (await call([...str('$.id', 'x'), { jsonPath: '$.tags[]' }, { jsonPath: '$.n', numberValue: 1 }])).input,
  ).toEqual({ id: 'x', tags: [], n: 1 });
});

it('empty-object', async () => {
  expect(
    (await call([...str('$.id', 'x'), { jsonPath: '$.options{}' }, { jsonPath: '$.n', numberValue: 1 }])).input,
  ).toEqual({ id: 'x', options: {}, n: 1 });
  expect(
    (
      await call([
        { jsonPath: '$.nested.empty{}' },
        { jsonPath: '$.nested{}' },
        { jsonPath: '$.items[0]{}' },
        { jsonPath: '$.items[1]{}' },
        { jsonPath: '$.items[]' },
      ])
    ).input,
  ).toEqual({ nested: { empty: {} }, items: [{}, {}] });
});

// Only arrays, and no object's end marker, so a change that misses Vertex's object format is not marked down here again.
it('nested-array', async () => {
  expect(
    (
      await call([
        { jsonPath: '$.nested.tags[]' },
        { jsonPath: '$.nested.deep.er[]' },
        { jsonPath: '$.n', numberValue: 1 },
      ])
    ).input,
  ).toEqual({ nested: { tags: [], deep: { er: [] } }, n: 1 });
});

it('issue-example', async () => {
  expect((await call(ISSUE)).input).toEqual(ISSUE_INPUT);
});

// Only empty arrays, for the same reason.
it('deltas-match', async () => {
  const { text } = await call([
    ...str('$.id', 'x'),
    { jsonPath: '$.tags[]' },
    { jsonPath: '$.more[]' },
    { jsonPath: '$.zero', numberValue: 0 },
  ]);
  expect(JSON.parse(text)).toEqual({ id: 'x', tags: [], more: [], zero: 0 });
});

it('empty-last', async () => {
  const { input, text } = await call([
    ...str('$.id', 'x'),
    { jsonPath: '$.nested.tags[]' },
  ]);
  expect(input).toEqual({ id: 'x', nested: { tags: [] } });
  expect(JSON.parse(text)).toEqual(input);
});

it('terminators-ignored', async () => {
  const { input, text } = await call([
    ...str('$.destination.to', 'board'),
    { jsonPath: '$.destination{}' },
    ...str('$.items[0].name', 'a'),
    { jsonPath: '$.items[0]{}' },
    { jsonPath: '$.items[]' },
    { jsonPath: '$.city', stringValue: 'Boston', willContinue: true },
    { jsonPath: '$.city' },
  ]);
  expect(input).toEqual({
    destination: { to: 'board' },
    items: [{ name: 'a' }],
    city: 'Boston',
  });
  expect(JSON.parse(text)).toEqual(input);
});

it('root-ignored', async () => {
  const { input } = await call([
    { jsonPath: '$' },
    { jsonPath: '$[]' },
    ...str('$.id', 'x'),
  ]);
  expect(input).toEqual({ id: 'x' });
});
