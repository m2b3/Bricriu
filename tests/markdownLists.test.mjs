import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { EditorSelection, EditorState } from '@codemirror/state'
import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown'
import ts from 'typescript'
import { escapeColorSpanText, findColorSpans } from '../src/markdown/colorMarkup.ts'
import { renderMarkdownPreview } from '../src/preview/MarkdownPreview.tsx'

// Run the actual editor commands against CodeMirror state without a WebView.
const source = ts.createSourceFile('main.tsx',
  readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const context = createContext({ EditorSelection, commonmarkLanguage, escapeColorSpanText, findColorSpans })
for (const name of ['formatMarkdownListSelection', 'parseMarkdownListLine',
  'renumberMarkdownOrderedLists', 'indentColumn', 'continueMarkdownList', 'buildApplyColorChanges']) {
  const declaration = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, `Missing editor command: ${name}`)
  runInContext(ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext }
  }).outputText, context)
}

function editor(doc, anchor = 0, head = doc.length) {
  return {
    state: EditorState.create({ doc, selection: { anchor, head }, extensions: [markdown()] }),
    dispatch(spec) { this.state = this.state.update(spec).state }
  }
}

test('Numbers keeps counting across empty and whitespace-only lines', () => {
  const view = editor('- first\n\n- second\n  \t\n\n- third')
  assert.equal(context.formatMarkdownListSelection(view, 'numbered'), true)
  assert.equal(view.state.doc.toString(), '1. first\n\n2. second\n  \t\n\n3. third')
})

test('Numbers converts spaced paragraphs and renumbers existing loose lists', () => {
  for (const doc of ['first\n\nsecond\n\nthird', '1. first\n\n1. second\n\n1. third']) {
    const view = editor(doc)
    context.formatMarkdownListSelection(view, 'numbered')
    assert.equal(view.state.doc.toString(), '1. first\n\n2. second\n\n3. third')
  }
})

test('Numbers on part of a loose list keeps numbering consistent with adjacent items', () => {
  const doc = '1. first\n\n1. second\n\n1. third'
  const view = editor(doc, doc.indexOf('second'), doc.indexOf('second'))
  context.formatMarkdownListSelection(view, 'numbered')
  assert.equal(view.state.doc.toString(), '1. first\n\n2. second\n\n3. third')
})

test('nested loose lists have independent counters and retain their spacing', () => {
  const view = editor('- parent\n\n    - child\n\n    - child two\n\n- parent two\n\n    - new child')
  context.formatMarkdownListSelection(view, 'numbered')
  assert.equal(view.state.doc.toString(), '1. parent\n\n    1. child\n\n    2. child two\n\n2. parent two\n\n    1. new child')
})

test('renumbering preserves continuation paragraphs within a loose list', () => {
  const view = editor('1. first\n   continuation\n\n   another paragraph\n\n1. second')
  context.renumberMarkdownOrderedLists(view)
  assert.equal(view.state.doc.toString(), '1. first\n   continuation\n\n   another paragraph\n\n2. second')
})

test('separate Markdown blocks restart numbering', () => {
  for (const separator of ['A separate paragraph.', '# Heading', '---', '- A bullet item']) {
    const view = editor(`1. first\n\n1. second\n\n${separator}\n\n1. next list\n\n1. next item`)
    context.renumberMarkdownOrderedLists(view)
    assert.equal(view.state.doc.toString(), `1. first\n\n2. second\n\n${separator}\n\n1. next list\n\n2. next item`)
  }
})

test('renumbering respects list delimiters and leaves code examples untouched', () => {
  const doc = '1) first\n\n1) second\n\n1. new list\n\n1. next item\n\n```md\n7. code\n\n7. more code\n```\n\n    8. indented code'
  const view = editor(doc)
  context.renumberMarkdownOrderedLists(view)
  assert.equal(view.state.doc.toString(), doc.replace('1) second', '2) second').replace('1. next item', '2. next item'))
})

test('Enter continues a loose list and renumbers subsequent items across blank lines', () => {
  const doc = '1. first\n\n2. second'
  const view = editor(doc, '1. first'.length, '1. first'.length)
  assert.equal(context.continueMarkdownList(view), true)
  assert.equal(view.state.doc.toString(), '1. first\n2. \n\n3. second')
  assert.equal(view.state.selection.main.head, '1. first\n2. '.length)
})

test('a selection ending at the next line leaves that line unformatted', () => {
  const doc = 'first\n\nsecond\nLeave this line alone'
  const view = editor(doc, 0, doc.indexOf('Leave'))
  context.formatMarkdownListSelection(view, 'numbered')
  assert.equal(view.state.doc.toString(), '1. first\n\n2. second\nLeave this line alone')
})

function previewItems(markdown) {
  const html = renderMarkdownPreview(markdown, [], 'note.md')
  assert.doesNotMatch(html, /@@NZHTML|\{color:/)
  return [...html.matchAll(/<li\b([^>]*)>/g)].map(([, attributes]) => ({
    line: Number(attributes.match(/data-source-line="(\d+)"/)?.[1]),
    color: attributes.match(/style="--preview-marker-color: ([^"]+)"/)?.[1] ?? null
  }))
}

test('applying Color to an entire numbered list preserves its structure and colors every number', () => {
  const doc = '3. first\n4. second\n5. third'
  const view = editor(doc)
  view.dispatch({ changes: context.buildApplyColorChanges(doc, [{ from: 0, to: doc.length }], 'red') })
  const markdown = view.state.doc.toString()
  assert.deepEqual(previewItems(markdown), [
    { line: 0, color: 'red' }, { line: 1, color: 'red' }, { line: 2, color: 'red' }
  ])
  assert.match(renderMarkdownPreview(markdown, []), /<ol start="3"/)
})

test('whole item colors work with loose lists, both number delimiters, and CRLF', () => {
  for (const delimiter of ['.', ')']) {
    for (const newline of ['\n', '\r\n']) {
      const markdown = [`1${delimiter} {color:red|first}`, '', `2${delimiter} {color:#008800|second}  `].join(newline)
      assert.deepEqual(previewItems(markdown), [{ line: 0, color: 'red' }, { line: 2, color: '#008800' }])
    }
  }
})

test('whole-list color includes nested numbers and bullets without flattening the lists', () => {
  const markdown = '{color:purple|1. parent\n    1. child\n        - bullet\n2. next}'
  assert.deepEqual(previewItems(markdown), [0, 1, 2, 3].map((line) => ({ line, color: 'purple' })))
  const html = renderMarkdownPreview(markdown, [])
  assert.equal((html.match(/<ol\b/g) ?? []).length, 2)
  assert.equal((html.match(/<ul\b/g) ?? []).length, 1)
})

test('a parent item color stays off uncolored children and neighboring items', () => {
  assert.deepEqual(previewItems('1. {color:red|parent}\n   1. plain child\n   2. {color:blue|colored child}\n2. plain sibling'), [
    { line: 0, color: 'red' }, { line: 1, color: null }, { line: 2, color: 'blue' }, { line: 3, color: null }
  ])
})

test('partial and mixed text colors leave the number unchanged', () => {
  for (const item of ['{color:red|first} rest', 'first {color:red|rest}', '{color:red|first} {color:blue|rest}']) {
    assert.deepEqual(previewItems(`1. ${item}`), [{ line: 0, color: null }])
  }
})

test('quoted lists and color wrappers on separate lines preserve marker colors and source locations', () => {
  assert.deepEqual(previewItems('> {color:green|1. first\n> 2. second}'), [
    { line: 0, color: 'green' }, { line: 1, color: 'green' }
  ])
  assert.deepEqual(previewItems('{color:green|\n1. first\n2. second\n}'), [
    { line: 1, color: 'green' }, { line: 2, color: 'green' }
  ])
})

test('literal color markup and invalid colors do not style list markers', () => {
  const html = renderMarkdownPreview('1. `{color:red|code}`\n2. \\{color:red|escaped}\n3. {color:red;display:none|invalid}\n\n```md\n{color:red|1. example}\n```', [])
  assert.doesNotMatch(html, /--preview-marker-color|class="preview-color"/)
  assert.match(html, /<code>\{color:red\|code\}<\/code>/)
  assert.equal((html.match(/<li\b/g) ?? []).length, 3)
})
