// @ts-nocheck
// Each test's name starts with its item id.
import { forceParsing } from '@codemirror/language';
import { expectLatex, kinds, open } from './verify-editor-view';

const ISSUE = '$$\n\\text{This}\n=\n\\frac{broken}{b}\n$$';

it('editor-equals', async () => {
  expectLatex(await open(ISSUE), ['\\text', '\\frac'], ['$$', 'This', '=', 'broken']);
  expectLatex(await open(`# Before\n\n${ISSUE}\n\nAfter`), ['\\text', '\\frac'], ['$$', 'This', '=', 'broken', 'After']);
});

it.each(['==', '=====', '-', '--', '-----'])('editor-variants %s', async line => {
  const view = await open(`$$\n\\text{This}\n${line}\n\\frac{broken}{b}\n$$`);
  expectLatex(view, ['\\text', '\\frac'], ['$$', 'This', line, 'broken']);
});

it('editor-variants typed', async () => {
  const view = await open('Some text\n\n$$\n\\text{This}\n\n\\frac{broken}{b}\n$$\n\nAfter');
  const at = view.state.doc.line(5).from;
  view.dispatch({ changes: { from: at, insert: '=' } });
  forceParsing(view, view.state.doc.length, 5000);
  expectLatex(view, ['\\text', '\\frac'], ['This', '=', 'broken', 'After']);
});

it.each([
  ['list', '- item\n\n  $$\n  \\text{This}\n  =\n  \\frac{broken}{b}\n  $$\n- where *m* is'],
  ['quote', '> $$\n> \\text{This}\n> =\n> \\frac{broken}{b}\n> $$\n>\n> where *m* is']
])('editor-list-quote %s', async (_, source) => {
  const view = await open(source);
  expectLatex(view, ['\\text', '\\frac'], ['This', '=', 'broken', 'where']);
  expect(kinds(view, 'm*')).toContain('emphasis');
  expect(kinds(view, 'where')).not.toContain('emphasis');
});

/** Expects `where *m* is` to be Markdown text with an emphasis in it. */
function expectMarkdownAfter(view) {
  expect(kinds(view, 'where')).toEqual(kinds(view, 'plain'));
  expect(kinds(view, 'm*')).toContain('emphasis');
}

it('editor-close-after-text', async () => {
  const view = await open('plain\n\nThe energy is $$\n\\frac{E}{c}\n$$\nwhere *m* is the mass.');
  expectLatex(view, ['\\frac']);
  expectMarkdownAfter(view);
});

it('editor-text-after-close', async () => {
  const view = await open('plain\n\n$$\n\\frac{E}{c}\n$$ where *m* is the mass.');
  expectLatex(view, ['\\frac']);
  expectMarkdownAfter(view);
});

it.each(['$$\n\\frac{E}{c}', 'It costs $$ a lot'])('editor-unclosed %#', async start => {
  const view = await open(`plain\n\n${start}\n\n# Title\n\nwhere *m* is **bold**\n\nOther\n===`);
  expect(kinds(view, 'Title')).toContain('heading');
  expect(kinds(view, 'Other')).toContain('heading');
  expect(kinds(view, 'bold')).toContain('strong');
  expectMarkdownAfter(view);
});

it('editor-code-span', async () => {
  const view = await open('plain\n\nWrite `$$` around it:\n$$\n\\frac{E}{c}\n$$\nwhere *m* is the mass.');
  expectLatex(view, ['\\frac']);
  expectMarkdownAfter(view);
});

it('editor-headings-kept', async () => {
  const view = await open('First\n===\n\nSecond\n---\n\n$$\n\\frac{E}{c}\n$$\n\nThird\n===\n\n# Fourth $x$\n\n$$a$$\n\nFifth\n-');
  for (const word of ['First', 'Second', 'Third', 'Fourth', 'Fifth']) {
    expect([word, kinds(view, word)]).toEqual([word, expect.arrayContaining(['heading'])]);
  }
  expectLatex(view, ['\\frac']);
});

it.each(['=', '---'])('midline editor %s', async line => {
  const view = await open(`plain\n\nSome text $$\n\\text{This}\n${line}\n\\frac{broken}{b}\n$$\nwhere *m* is`);
  expectLatex(view, ['\\text', '\\frac'], ['Some', 'This', line, 'broken']);
  expectMarkdownAfter(view);
});
