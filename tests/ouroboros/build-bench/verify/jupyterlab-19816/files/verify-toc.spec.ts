// @ts-nocheck
// Reads the table of contents the way the panel does: through the file editor's model for Markdown files, and through
// the Markdown cell for notebooks. Each test's name starts with its item id.
import { MarkdownCell, MarkdownCellModel } from '@jupyterlab/cells';
import { NBTestUtils } from '@jupyterlab/cells/lib/testutils';
import { EditorLanguageRegistry } from '@jupyterlab/codemirror';
import { MarkdownTableOfContentsModel } from '@jupyterlab/fileeditor';
import { createMarkdownParser } from '@jupyterlab/markedparser-extension';
import { defaultRenderMime } from '@jupyterlab/rendermime/lib/testutils';

const parser = createMarkdownParser(new EditorLanguageRegistry());

/** The headings listed for a Markdown file open in the editor. */
async function file(source) {
  const widget = {
    content: { model: { mimeType: 'text/x-ipythongfm', sharedModel: { getSource: () => source } } }
  };
  const model = new MarkdownTableOfContentsModel(widget, undefined, parser);
  let done = false;
  const get = model.getHeadings.bind(model);
  let result;
  model.getHeadings = async () => {
    result = await get();
    done = true;
    return result;
  };
  model.isActive = true;
  while (!done) await new Promise(r => setTimeout(r, 10));
  return result.map(h => ({ text: h.text, level: h.level, line: h.line }));
}

/** The headings of a notebook's Markdown cell. */
async function cell(source) {
  const widget = new MarkdownCell({
    model: new MarkdownCellModel(),
    rendermime: defaultRenderMime().clone({ markdownParser: parser }),
    contentFactory: NBTestUtils.createBaseCellFactory(),
    placeholder: false
  });
  widget.initializeState();
  widget.model.sharedModel.setSource(source);
  return (await widget.getHeadings()).map(h => ({ text: h.text, level: h.level }));
}

const ISSUE = '$$\n\\text{This}\n=\n\\text{broken.}\n$$';
const texts = headings => headings.map(h => h.text);

it('toc-file', async () => {
  expect(await file(ISSUE)).toEqual([]);
  expect(texts(await file(`# Before\n\n${ISSUE}\n\n## After`))).toEqual(['Before', 'After']);
});

it('toc-notebook', async () => {
  expect(await cell(ISSUE)).toEqual([]);
  expect(texts(await cell(`# Before\n\n${ISSUE}\n\n## After`))).toEqual(['Before', 'After']);
});

it.each(['==', '=====', '-', '--', '-----'])('toc-variants %s', async line => {
  const source = `$$\n\\text{This}\n${line}\n\\text{broken.}\n$$`;
  expect(await file(source)).toEqual([]);
  expect(await cell(source)).toEqual([]);
});

it('toc-line-numbers', async () => {
  const headings = await file(
    '# One\n\n$$\n\\frac{a}{b}\n+ c\n$$\n\n## Two\n\nText $x$ and\n\n$$\nx < y\n$$\n\nThree\n---\n\nText'
  );
  expect(headings).toEqual([
    { text: 'One', level: 1, line: 0 },
    { text: 'Two', level: 2, line: 7 },
    { text: 'Three', level: 2, line: 15 }
  ]);
});

it.each([
  ['# Title $x=1$', 'Title $x=1$'],
  ['# Case $n > 0$', 'Case $n > 0$'],
  ['## Sum $$a < b$$ here', 'Sum $$a < b$$ here'],
  ['Mass $m$\n===', 'Mass $m$']
])('toc-math-in-heading %#', async (source, text) => {
  expect(texts(await file(source))).toEqual([text]);
  expect(texts(await cell(source))).toEqual([text]);
});

it.each([
  ['# Pricing\nBasic costs $5.\n## FAQ\nFree tier costs $0.', ['Pricing', 'FAQ']],
  ['## Revenue ($M)\nQ1 revenue was $5M.', ['Revenue ($M)']],
  ['Costs $$ a lot\n\n# Title\n\nText', ['Title']],
  ['$$\nx = 1\n\n# Title\n\nMore\n===\n', ['Title', 'More']],
  ['Write `$$` first\n\n# Title\n\nand `$$` last', ['Title']],
  ['```\n$$\n```\n\n# Title\n\n```\n$$\n```', ['Title']]
])('toc-other-dollars %#', async (source, expected) => {
  expect(texts(await file(source))).toEqual(expected);
});

it.each(['=', '---'])('midline toc %s', async line => {
  expect(await file(`Some text $$\n\\text{This}\n${line}\n\\frac{broken}{b}\n$$\nwhere *m* is`)).toEqual([]);
});
