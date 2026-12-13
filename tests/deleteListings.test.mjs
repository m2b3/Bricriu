import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'

// Exercise the real delete callbacks and search effect without deleting files.
const source = ts.createSourceFile('main.tsx',
  readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

function findNode(predicate, node = source) {
  if (predicate(node)) return node
  return ts.forEachChild(node, (child) => findNode(predicate, child))
}

function evaluate(node, context) {
  const { outputText } = ts.transpileModule(`(${node.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext }
  })
  return runInContext(outputText, context)
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const target = 'projects/note.md'
const sibling = 'projects/keep.md'
const outside = 'projects-old/note.md'
const file = (path) => ({ path, name: path.split('/').pop(), kind: 'file', children: [] })
const tab = (path, mode = 'markdown') => ({ id: `${mode}:${path}`, path, mode, body: 'saved', savedBody: 'saved' })

function harness({ answers = [], deleteError, refreshError, deleteResult, searchResult, caseSensitive = true } = {}) {
  const tabs = [tab(target), tab(target, 'track'), tab(target, 'canvas'), tab(sibling), tab(outside)]
  const state = {
    tabs, activeId: tabs[0].id, splitId: tabs[1].id,
    tree: [{ path: 'projects', name: 'projects', kind: 'dir', children: [file(target), file(sibling)] }, file(outside)],
    pinnedPaths: new Set([target, sibling, outside]), recentPaths: [target, sibling, outside],
    contentMatches: [target, target, sibling, outside].map((path, i) => ({ path, lineNumber: i + 1, lineText: 'match' })),
    searchHighlight: { path: target, query: 'match', offset: 0 },
    error: null, busy: false, searching: false
  }
  const calls = [], prompts = [], timers = []
  const context = createContext({
    fileMutationRef: { current: false },
    closingRef: { current: false }, savingPathsRef: { current: new Set() }, saveAsRunningRef: { current: false },
    currentPathsCaseSensitive: caseSensitive,
    tabsRef: { current: tabs }, splitIdRef: { current: state.splitId },
    contentSearchVersionRef: { current: 0 },
    vault: {}, contentQuery: 'match', contentUsesFileFilter: false, filteredFilePaths: [], searchSort: 'newest',
    isTabDirty: (tab) => tab.body !== tab.savedBody,
    async confirmAction(message) { prompts.push(message); return answers.length ? answers.shift() : true },
    async invoke(command, payload) {
      calls.push({ command, payload })
      if (command === 'search_content') return searchResult?.promise ?? []
      assert.ok(['delete_note', 'delete_folder'].includes(command))
      if (deleteError) throw deleteError
      return deleteResult?.promise
    },
    async refreshTree() { if (refreshError) throw refreshError },
    window: { setTimeout(fn) { timers.push(fn); return timers.length }, clearTimeout() {} }
  })
  for (const key of Object.keys(state)) {
    context[`set${key[0].toUpperCase()}${key.slice(1)}`] = (update) => {
      state[key] = typeof update === 'function' ? update(state[key]) : update
      if (key === 'tabs') context.tabsRef.current = state.tabs
      if (key === 'splitId') context.splitIdRef.current = state.splitId
    }
  }
  for (const name of ['pathKey', 'samePath', 'isPathInsideFolder', 'removeTreePaths', 'collectFilePaths', 'collectPinnedFiles', 'hasPath']) {
    context[name] = evaluate(findNode((node) => ts.isFunctionDeclaration(node) && node.name?.text === name), context)
  }
  for (const name of ['removeDeletedPaths', 'deleteNoteAction', 'deleteFolderAction']) {
    const declaration = findNode((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === name)
    context[name] = evaluate(declaration.initializer.arguments[0], context)
  }
  const searchEffect = findNode((node) => ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0].getText(source).includes("invoke<ContentMatch[]>('search_content'"))
  return { state, context, calls, prompts, timers, startSearch: evaluate(searchEffect.arguments[0], context) }
}

function listings(app) {
  const { state, context } = app
  return {
    tree: Array.from(context.collectFilePaths(state.tree)),
    pins: Array.from(context.collectPinnedFiles(state.tree, state.pinnedPaths), (entry) => entry.path),
    openTabs: Array.from(state.tabs, (tab) => tab.path),
    search: Array.from(state.contentMatches, (match) => match.path),
    recent: Array.from(state.recentPaths)
  }
}

test('deleting a note removes every listing and editor mode while preserving other files', async () => {
  const app = harness()
  for (const paths of Object.values(listings(app))) assert.ok(paths.includes(target))
  await app.context.deleteNoteAction(target)
  assert.equal(app.state.error, null)
  for (const paths of Object.values(listings(app))) {
    assert.ok(!paths.includes(target))
    assert.ok(paths.includes(sibling))
    assert.ok(paths.includes(outside))
  }
  assert.ok(!app.state.pinnedPaths.has(target))
  assert.equal(app.state.searchHighlight, null)
  assert.equal(app.state.splitId, null)
  assert.ok(app.state.tabs.some((tab) => tab.id === app.state.activeId))
  assert.deepEqual(app.calls.map((call) => call.command), ['delete_note'])
})

test('deleting a folder removes descendants from every listing without matching a similar folder name', async () => {
  const app = harness()
  await app.context.deleteFolderAction('projects')
  assert.equal(app.state.error, null)
  for (const paths of Object.values(listings(app))) assert.deepEqual(paths, [outside])
  assert.deepEqual(Array.from(app.state.pinnedPaths), [outside])
  assert.equal(app.state.tree.some((entry) => entry.path === 'projects'), false)
  assert.equal(app.state.splitId, null)
})

test('deletion respects the vault path comparison rules across all listings', async () => {
  const app = harness({ caseSensitive: false })
  await app.context.deleteNoteAction('PROJECTS\\NOTE.MD')
  for (const paths of Object.values(listings(app))) assert.ok(!paths.includes(target))
  assert.ok(!app.state.pinnedPaths.has(target))
})

test('an unsaved secondary editor mode prevents deletion when its warning is cancelled', async () => {
  for (const action of ['deleteNoteAction', 'deleteFolderAction']) {
    const app = harness({ answers: [false] })
    app.state.tabs[1].body = 'unsaved track edits'
    const before = listings(app)
    await app.context[action](action === 'deleteNoteAction' ? target : 'projects')
    assert.match(app.prompts[0], /unsaved changes/)
    assert.equal(app.calls.length, 0)
    assert.deepEqual(listings(app), before)
  }
})

test('cancelled or failed deletion leaves all listings and selections intact', async () => {
  for (const action of ['deleteNoteAction', 'deleteFolderAction']) {
    for (const options of [{ answers: [false] }, { deleteError: new Error('delete denied') }]) {
      const app = harness(options)
      const before = listings(app)
      const activeId = app.state.activeId, splitId = app.state.splitId
      await app.context[action](action === 'deleteNoteAction' ? target : 'projects')
      assert.deepEqual(listings(app), before)
      assert.equal(app.state.activeId, activeId)
      assert.equal(app.state.splitId, splitId)
      assert.equal(app.state.busy, false)
      if (options.deleteError) assert.match(app.state.error, /delete denied/)
    }
  }
})

test('a failed tree refresh after successful deletion cannot leave stale listings', async () => {
  for (const action of ['deleteNoteAction', 'deleteFolderAction']) {
    const app = harness({ refreshError: new Error('refresh failed') })
    await app.context[action](action === 'deleteNoteAction' ? target : 'projects')
    for (const paths of Object.values(listings(app))) assert.ok(!paths.includes(target))
    assert.ok(!app.state.pinnedPaths.has(target))
    assert.match(app.state.error, /refresh failed/)
  }
})

test('a search started before deletion cannot restore deleted rows or report a stale error', async () => {
  for (const failSearch of [false, true]) {
    const searchResult = deferred()
    const app = harness({ searchResult })
    app.startSearch()
    const searching = app.timers.shift()()
    await app.context.deleteNoteAction(target)
    if (failSearch) searchResult.reject(new Error('file disappeared'))
    else searchResult.resolve([{ path: target, lineNumber: 1, lineText: 'old match' }])
    await searching
    assert.ok(!listings(app).search.includes(target))
    assert.equal(app.state.error, null)
    // The next effect, triggered by the updated tree, may still show live matches.
    app.startSearch()
    app.context.invoke = async () => [{ path: sibling, lineNumber: 1, lineText: 'live match' }]
    await app.timers.shift()()
    assert.deepEqual(listings(app).search, [sibling])
    assert.equal(app.state.searching, false)
  }
})

test('deleting the left document never takes the surviving right document as its replacement', async () => {
  const app = harness()
  app.context.setSplitId(`markdown:${sibling}`)
  await app.context.deleteNoteAction(target)
  assert.equal(app.state.splitId, `markdown:${sibling}`)
  assert.equal(app.state.activeId, `markdown:${outside}`)
})

test('selection changes during deletion are preserved unless that selected file was deleted', async () => {
  const deleteResult = deferred()
  const app = harness({ deleteResult })
  const deleting = app.context.deleteNoteAction(target)
  await new Promise((resolve) => setImmediate(resolve))
  app.context.setActiveId(`markdown:${outside}`)
  app.context.setSplitId(`markdown:${sibling}`)
  deleteResult.resolve()
  await deleting
  assert.equal(app.state.activeId, `markdown:${outside}`)
  assert.equal(app.state.splitId, `markdown:${sibling}`)
})
