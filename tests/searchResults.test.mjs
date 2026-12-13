import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'
import { compareSearchFiles, countPathOccurrences, sortContentMatches } from '../src/searchResults.ts'

const match = (path, updatedAt, occurrences, lineNumber = 1) =>
  Object.freeze({ path, updatedAt, occurrences, lineNumber, offset: lineNumber * 20, lineText: 'match' })
const matches = Object.freeze([
  match('a/zulu.md', 300, 2), match('z/Alpha.md', 200, 5, 3),
  match('z/Alpha.md', 200, 5, 1), match('b/middle.md', 100, 8)
])

test('content results sort by date, whole-file count, or basename and keep lines in document order', () => {
  const paths = (sort) => sortContentMatches(matches, sort).map(m => `${m.path}:${m.lineNumber}`)
  assert.deepEqual(paths('newest'), ['a/zulu.md:1', 'z/Alpha.md:1', 'z/Alpha.md:3', 'b/middle.md:1'])
  assert.deepEqual(paths('oldest'), ['b/middle.md:1', 'z/Alpha.md:1', 'z/Alpha.md:3', 'a/zulu.md:1'])
  // The most frequent file has only one returned snippet; counts aren't inferred from visible rows.
  assert.deepEqual(paths('occurrences'), ['b/middle.md:1', 'z/Alpha.md:1', 'z/Alpha.md:3', 'a/zulu.md:1'])
  assert.deepEqual(paths('filename'), ['z/Alpha.md:1', 'z/Alpha.md:3', 'b/middle.md:1', 'a/zulu.md:1'])
  assert.equal(matches[1].lineNumber, 3)
})

test('ties use filename then path deterministically, including case-sensitive vaults', () => {
  const tied = ['z/a.md', 'b/A.md', 'b/a.md'].map(path => match(path, 100, 2))
  for (const sort of ['newest', 'oldest', 'occurrences', 'filename']) {
    assert.deepEqual(sortContentMatches(tied, sort).map(m => m.path), ['b/A.md', 'b/a.md', 'z/a.md'])
  }
  assert.deepEqual(sortContentMatches([], 'newest'), [])
})

const source = ts.createSourceFile('main.tsx', readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function findNode(predicate, node = source) {
  if (predicate(node)) return node
  return ts.forEachChild(node, child => findNode(predicate, child))
}
function evaluate(node, context) {
  return runInContext(ts.transpileModule(`(${node.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext }
  }).outputText, context)
}
const declaration = name => findNode(node => ts.isVariableDeclaration(node)
  && (node.name.getText(source) === name || (ts.isArrayBindingPattern(node.name)
    && node.name.elements.some(element => element.name?.getText(source) === name))))

test('the actual dropdown works before searching and immediately reorders populated results', async () => {
  const calls = [], timers = []
  const context = createContext({
    searchSort: evaluate(declaration('searchSort').initializer.arguments[0], createContext({})),
    contentMatches: [], sortContentMatches, contentQuery: 'needle', vault: {},
    contentUsesFileFilter: true, filteredFilePaths: [], contentSearchVersionRef: { current: 0 },
    setSearchSort(value) { context.searchSort = value },
    setContentMatches(value) { context.contentMatches = value },
    setSearching() {}, setError() {}, setSearchHighlight() {},
    window: { setTimeout(fn) { timers.push(fn); return timers.length }, clearTimeout() {} },
    async invoke(command, payload) { calls.push({ command, payload }); return [...matches] }
  })
  assert.equal(context.searchSort, 'newest')
  const select = findNode(node => ts.isJsxOpeningElement(node) && node.tagName.getText(source) === 'select'
    && node.attributes.properties.some(prop => prop.name?.getText(source) === 'aria-label'
      && prop.initializer?.text === 'Sort search results'))
  const change = evaluate(select.attributes.properties.find(prop => prop.name?.getText(source) === 'onChange').initializer.expression, context)
  const displayed = evaluate(declaration('sortedContentMatches').initializer.arguments[0], context)
  change({ target: { value: 'filename' } })
  assert.deepEqual(Array.from(displayed()), [])
  const effect = findNode(node => ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0].getText(source).includes("invoke<ContentMatch[]>('search_content'"))
  const search = evaluate(effect.arguments[0], context)
  search()
  await timers.shift()()
  assert.equal(calls[0].payload.sort, 'filename')
  assert.deepEqual(Array.from(calls[0].payload.paths), [])
  assert.equal(displayed()[0].path, 'z/Alpha.md')
  change({ target: { value: 'occurrences' } })
  assert.equal(displayed()[0].path, 'b/middle.md')
  // A new backend request uses the new ranking before applying the result limit.
  assert.ok(effect.arguments[1].elements.some(node => node.getText(source) === 'searchSort'))
  search()
  await timers.shift()()
  assert.equal(calls[1].payload.sort, 'occurrences')
})

test('filename results retain folders while sorting dates, names, and path occurrences', () => {
  const context = createContext({ compareSearchFiles, countPathOccurrences })
  context.sortSearchTree = evaluate(findNode(node => ts.isFunctionDeclaration(node) && node.name?.text === 'sortSearchTree'), context)
  const file = (path, updatedAt) => Object.freeze({ path, name: path.split('/').pop(), kind: 'file', children: [], updatedAt })
  const tree = Object.freeze([
    Object.freeze({ path: 'z', name: 'z', kind: 'dir', children: Object.freeze([file('z/note-note.md', 100), file('z/note.md', 300)]) }),
    file('note.md', 200)
  ])
  const sorted = sort => context.sortSearchTree(tree, sort, 'note')
  assert.equal(sorted('newest')[0].children[0].path, 'z/note.md')
  assert.equal(sorted('oldest')[0].children[0].path, 'z/note-note.md')
  assert.equal(sorted('filename')[0].path, 'note.md')
  assert.equal(sorted('occurrences')[0].children[0].path, 'z/note-note.md')
  assert.equal(sorted('occurrences')[0].occurrences, 3)
  assert.equal(tree[0].children[0].path, 'z/note-note.md')
})
