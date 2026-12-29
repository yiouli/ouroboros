// @ts-nocheck
// Shows Markdown in a CodeMirror editor with the language JupyterLab gives Markdown files and cells, and reads the
// classes of what is on the page.
import { forceParsing, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import plugins from '@jupyterlab/codemirror-extension';
import { classHighlighter } from '@lezer/highlight';

// The languages as the application registers them.
const languages = plugins
  .find(plugin => plugin.id === '@jupyterlab/codemirror-extension:languages')
  .activate(null, null);

export async function open(source) {
  const { support } = await languages.getLanguage('text/x-ipythongfm');
  const view = new EditorView({
    doc: source,
    parent: document.body,
    extensions: [support, syntaxHighlighting(classHighlighter)]
  });
  forceParsing(view, view.state.doc.length, 5000);
  return view;
}

/** The kinds of highlighting on the first `word` found from line `line` on, without the `tok-` prefix. */
export function kinds(view, word, line = 0) {
  const lines = [...view.contentDOM.querySelectorAll('.cm-line')];
  for (const node of lines.slice(line)) {
    const at = node.textContent.indexOf(word);
    if (at < 0) continue;
    const found = new Set();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let pos = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (pos < at + word.length && pos + text.length > at) {
        for (let el = text.parentElement; el !== node; el = el.parentElement) {
          for (const name of el.classList) if (name.startsWith('tok-')) found.add(name.slice(4));
        }
      }
      pos += text.length;
    }
    return [...found].sort();
  }
  throw new Error(`"${word}" is not in the editor`);
}

/** Expects each LaTeX command to be colored as LaTeX, and nothing in the math to be a heading. */
export function expectLatex(view, commands, others = []) {
  for (const command of commands) {
    expect([command, kinds(view, command)]).toEqual([command, expect.arrayContaining(['typeName'])]);
  }
  for (const word of [...commands, ...others]) {
    expect([word, kinds(view, word)]).toEqual([word, expect.not.arrayContaining(['heading'])]);
  }
}
