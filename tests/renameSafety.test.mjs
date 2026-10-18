import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'

const source = ts.createSourceFile('main.tsx', readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function find(predicate, node = source) {
  if (predicate(node)) return node
  return ts.forEachChild(node, (child) => find(predicate, child))
}
function evaluate(node, context) {
  return runInContext(ts.transpileModule(`(${node.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext }
  }).outputText, context)
}

function harness(folder = false) {
  const tab = { id: 'markdown:old/note.md', path: 'old/note.md', mode: 'markdown', body: 'local', savedBody: 'baseline', bodyVersion: 0 }
  const state = { tabs: [tab], error: null, activeId: tab.id, splitId: null, disk: 'baseline' }
  const context = createContext({
    fileMutationRef: { current: false },
    tabs: state.tabs, tabsRef: { current: state.tabs }, mainTab: tab,
    closingRef: { current: false }, savingPathsRef: { current: new Set() }, saveAsRunningRef: { current: false },
    latestBodiesRef: { current: new Map([[tab.id, tab.body]]) },
    latestTabBody: (value) => context.latestBodiesRef.current.get(value.id) ?? value.body,
    isTabDirty: (value) => context.latestTabBody(value) !== value.savedBody,
    samePath: (a, b) => a === b, isPathInsideFolder: (path, dir) => path.startsWith(`${dir}/`),
    tabId: (path, mode) => `${mode}:${path}`,
    window: { prompt: () => folder ? 'new' : 'new/note.md' },
    async confirmAction() { return true },
    async saveTabBodyWithConflictCheck(_tab, body) { state.disk = body; return { saved: true, note: { body } } },
    async invoke(command) {
      assert.equal(command, folder ? 'rename_folder' : 'rename_note')
      // Model an edit made after saving, while the rename IPC is in flight.
      context.latestBodiesRef.current.set(tab.id, 'newer edit during rename')
      return { path: 'new/note.md', body: state.disk, outOfVault: false }
    },
    setTabs(update) {
      const previous = state.tabs
      const first = update(previous), second = update(previous)
      assert.deepEqual(first, second)
      state.tabs = second
      context.tabsRef.current = state.tabs
    },
    setActiveId(update) { state.activeId = typeof update === 'function' ? update(state.activeId) : update },
    setSplitId(update) { state.splitId = update(state.splitId) },
    setError(value) { state.error = value }, setBusy() {}, setRecentPaths() {},
    forgetRecentPath() {}, rememberRecentPath() {}, async refreshTree() {}
  })
  const name = folder ? 'renameFolderAction' : 'renameNoteAction'
  const declaration = find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === name)
  return { state, context, run: evaluate(declaration.initializer.arguments[0], context) }
}

test('file and folder renames preserve edits made after the pre-rename save', async () => {
  for (const folder of [false, true]) {
    const { state, context, run } = harness(folder)
    await run(folder ? 'old' : 'old/note.md')
    assert.equal(state.error, null)
    assert.equal(state.disk, 'local')
    assert.equal(state.tabs[0].path, 'new/note.md')
    assert.equal(context.latestTabBody(state.tabs[0]), 'newer edit during rename')
    assert.equal(state.tabs[0].savedBody, 'local')
    assert.equal(context.isTabDirty(state.tabs[0]), true)
  }
})

test('Track mode refuses metadata for an older disk version without changing either version', async () => {
  const saved = { currentDoc: { text: 'old version' }, comments: ['keep this'] }
  const context = createContext({ async invoke(command) { assert.equal(command, 'read_track_state'); return saved },
    tiptapToMarkdown: (doc) => doc.text })
  const load = evaluate(find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'loadOrCreateTrackState'), context)
  await assert.rejects(load('note.md', 'external version'), /differs from the note on disk/)
  assert.equal(saved.currentDoc.text, 'old version')
  assert.deepEqual(saved.comments, ['keep this'])
})
