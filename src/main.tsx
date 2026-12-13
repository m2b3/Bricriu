import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { flushSync } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { availableMonitors, getCurrentWindow, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'
import { confirm as confirmDialog, open as openFileDialog, save as saveFileDialog, type ConfirmDialogOptions, type DialogFilter } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'
import {
  Annotation,
  Compartment,
  Prec,
  RangeSetBuilder,
  EditorState,
  EditorSelection,
  StateField,
  type Extension
} from '@codemirror/state'
import { acceptCompletion, autocompletion, startCompletion, type CompletionContext } from '@codemirror/autocomplete'
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate,
  WidgetType
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  undo
} from '@codemirror/commands'
import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown'
import {
  HighlightStyle,
  syntaxTree,
  syntaxHighlighting
} from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { searchKeymap } from '@codemirror/search'
import katex from 'katex'
import { renderCanvasMarkdown } from './canvas/canvasMarkdown'
import { escapeColorSpanText, findColorSpans, isSafeEditorColor } from './markdown/colorMarkup'
import { collectMarkdownHeadings, findHeadingOffset, slugifyHeading } from './markdown/headings'
import { markdownToTiptap, tiptapToMarkdown } from './track/markdown'
import { resolveWikiDocumentPath } from './wikiPaths'
import { createExternalChangeMonitor } from './externalChanges'
import { compareSearchFiles, countPathOccurrences, sortContentMatches, type ContentMatch, type SearchSort } from './searchResults'
import { applyAppearance, MAX_THEME_BYTES, parseThemeFile, readAppearance, saveAppearance, type Appearance, type AppTheme } from './appearance'
import type { PreviewFollowRequest } from './preview/sourceNavigation'
import type { CalendarEvent } from './calendar/CalendarView'
import type { TrackState } from './track/types'
import 'katex/dist/katex.min.css'
import './styles.css'
import './preview/previewTypography.css'

const CanvasEditor = React.lazy(() =>
  import('./canvas/CanvasEditor').then((module) => ({ default: module.CanvasEditor }))
)
const TrackChangesEditor = React.lazy(() =>
  import('./track/TrackChangesEditor').then((module) => ({ default: module.TrackChangesEditor }))
)
const MarkdownPreview = React.lazy(() =>
  import('./preview/MarkdownPreview').then((module) => ({ default: module.MarkdownPreview }))
)
const CalendarView = React.lazy(() =>
  import('./calendar/CalendarView').then((module) => ({ default: module.CalendarView }))
)

type EntryKind = 'file' | 'dir'

type TreeEntry = {
  path: string
  name: string
  kind: EntryKind
  children: TreeEntry[]
  hiddenChildren?: TreeEntry[]
  updatedAt?: number
  occurrences?: number
  size?: number
}

type VaultInfo = {
  root: string
  name: string
  pathsCaseSensitive: boolean
  git: GitInfo
  privateVault: PrivateVaultInfo
}

type StartupNote = {
  vaultPath: string
  path: string
}

type PrivateVaultInfo = {
  enabled: boolean
  archiveUpdated: boolean
  hooksInstalled: boolean
  message: string
}

type GitInfo = {
  isRepo: boolean
  currentBranch: string | null
  inuseBranch: string | null
  status: GitStatus
  message: string
}

type GitStatus =
  | 'notRepo'
  | 'ready'
  | 'dirtyOnInuse'
  | 'needsCheckpoint'
  | 'gitUnavailable'

type NoteContent = {
  path: string
  body: string
  updatedAt: number
  size: number
  outOfVault: boolean
}

type CreateNoteResult = {
  note: NoteContent
  createdFolder?: string | null
}

type SaveNoteCommandResult =
  | { status: 'saved'; note: NoteContent }
  | { status: 'conflict'; current: NoteContent }

type TypstPreview = {
  format: TypstPreviewFormat
  content: string
  updatedAt: number
}

type PdfExportResult = {
  path: string
}

type TypstPreviewFormat = 'svg' | 'html'

type BacklinkMatch = {
  path: string
  lineNumber: number
  lineText: string
  offset: number
}

type DirtyGitFile = {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
}

type SearchHighlight = {
  path: string
  query: string
  offset: number
}

type TextCountResult = {
  scope: 'selection' | 'document'
  words: number
  characters: number
}

type TypstPreviewState = {
  tabId: string
  format: TypstPreviewFormat
  content: string | null
  loading: boolean
  error: string | null
}

type EditorMode = 'markdown' | 'track' | 'canvas'
type WorkspaceMode = 'notes' | 'calendar'
type SearchView = 'file' | 'content'
type EditorPane = 'main' | 'split'
type CanvasMarkdownDisplayMode = 'summary' | 'raw'
type CanvasDocumentDisplayMode = 'node' | 'panel'

type OpenTab = {
  id: string
  path: string
  mode: EditorMode
  body: string
  savedBody: string
  bodyVersion: number
  updatedAt: number
  size: number
  trackState?: TrackState
  savedTrackState?: TrackState | null
  externalStatus?: 'changed' | 'deleted' | 'unavailable'
  outOfVault?: boolean
}

type NavigationEntry = {
  path: string
  mode: EditorMode
}

type PaneNavigationHistory = {
  entries: NavigationEntry[]
  index: number
}

type NavigationHistories = Record<EditorPane, PaneNavigationHistory>

type SaveConflictResult = {
  saved: false
  conflictPath?: string
  message: string
}

type SaveSuccessResult = {
  saved: true
  note: NoteContent
}

type SaveResult = SaveSuccessResult | SaveConflictResult

type VaultChangeEvent = {
  paths: string[]
}

const programmaticChange = Annotation.define<boolean>()
const editorDocumentVersion = StateField.define<number>({
  create: () => 0,
  update(value, transaction) {
    return transaction.docChanged ? value + 1 : value
  }
})
const notesHighlightStyle = HighlightStyle.define([
  { tag: tags.meta, color: 'var(--syntax-meta)' },
  { tag: tags.heading, fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.keyword, color: 'var(--syntax-keyword)' },
  { tag: [tags.atom, tags.bool, tags.url, tags.contentSeparator, tags.labelName], color: 'var(--syntax-atom)' },
  { tag: [tags.literal, tags.inserted], color: 'var(--syntax-inserted)' },
  { tag: [tags.string, tags.deleted], color: 'var(--syntax-deleted)' },
  { tag: [tags.regexp, tags.escape, tags.special(tags.string)], color: 'var(--syntax-special)' },
  { tag: tags.definition(tags.variableName), color: 'var(--syntax-definition)' },
  { tag: tags.local(tags.variableName), color: 'var(--syntax-local)' },
  { tag: [tags.typeName, tags.namespace], color: 'var(--syntax-type)' },
  { tag: tags.className, color: 'var(--syntax-class)' },
  { tag: [tags.special(tags.variableName), tags.macroName], color: 'var(--syntax-macro)' },
  { tag: tags.definition(tags.propertyName), color: 'var(--syntax-property)' },
  { tag: tags.comment, color: 'var(--syntax-comment)' },
  { tag: tags.invalid, color: 'var(--syntax-invalid)' }
])
const LAST_VAULT_KEY = 'notesproject:last-vault'
const SESSION_KEY_PREFIX = 'notesproject:session:'
const WINDOW_PLACEMENT_KEY = 'notesproject:window-placement'
const CANVAS_MARKDOWN_DISPLAY_KEY = 'notesproject:canvas-markdown-display'
const CANVAS_DOCUMENT_DISPLAY_KEY = 'notesproject:canvas-document-display'
const SIDEBAR_WIDTH_KEY = 'notesproject:sidebar-width'
const EDITOR_SPLIT_RATIO_KEY = 'notesproject:editor-split-ratio'
const PREVIEW_SPLIT_RATIO_KEY = 'notesproject:preview-split-ratio'
const SIDEBAR_MIN_WIDTH = 220
const SIDEBAR_MAX_WIDTH = 560
const EDITOR_MIN_WIDTH = 360
const EDITOR_SPLIT_MIN_RATIO = 0.2
const EDITOR_SPLIT_MAX_RATIO = 0.8
const PREVIEW_SPLIT_MIN_RATIO = 0.2
const PREVIEW_SPLIT_MAX_RATIO = 0.8
const PRIVATE_VAULT_PASSWORD_REQUIRED = 'PRIVATE_VAULT_PASSWORD_REQUIRED:'

type AppProfile = {
  autosaveDelayMs: number
  checkpointIntervalMs: number
  gitStatusPollIntervalMs: number
  typstPreviewDebounceMs: number
  closeMarkdownBeforeTrack: boolean
  persistRecentFiles: boolean
  markdownPreviewFollowCursor: boolean
}

const DEFAULT_PROFILE: AppProfile = {
  autosaveDelayMs: 5000,
  checkpointIntervalMs: 3 * 60 * 1000,
  gitStatusPollIntervalMs: 5 * 60 * 1000,
  typstPreviewDebounceMs: 250,
  closeMarkdownBeforeTrack: true,
  persistRecentFiles: true,
  markdownPreviewFollowCursor: true
}

const MAX_RECENT_FILES = 20
const MAX_NAVIGATION_HISTORY = 100

let currentPathsCaseSensitive = true

type StoredSession = {
  openTabs: Array<{ path: string; mode: EditorMode }>
  openPaths?: string[]
  activeId?: string | null
  activePath?: string | null
  splitOpen?: boolean
  splitPath?: string | null
  splitMode?: EditorMode | null
  expanded: string[]
  pinnedPaths?: string[]
  recentPaths?: string[]
  fileQuery: string
  contentUsesFileFilter: boolean
}

type RestoredSession = {
  tabs: OpenTab[]
  activeId: string | null
  splitOpen: boolean
  splitId: string | null
  expanded: string[]
  pinnedPaths: string[]
  recentPaths: string[]
  fileQuery: string
  contentUsesFileFilter: boolean
}

type DeferredPrivateRestore = {
  session: StoredSession | null
  fallbackActiveId: string | null
}

type StoredWindowPlacement = {
  x: number
  y: number
  width: number
  height: number
}

function App(): JSX.Element {
  const [vaultPath, setVaultPath] = useState(() => localStorage.getItem(LAST_VAULT_KEY) ?? '')
  const [vault, setVault] = useState<VaultInfo | null>(null)
  const [tree, setTree] = useState<TreeEntry[]>([])
  const [tabs, setTabs] = useState<OpenTab[]>([])
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('notes')
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([])
  const [calendarSaving, setCalendarSaving] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [splitOpen, setSplitOpen] = useState(false)
  const [splitId, setSplitId] = useState<string | null>(null)
  const [focusedPane, setFocusedPane] = useState<EditorPane>('main')
  const [navigationHistories, setNavigationHistories] = useState<NavigationHistories>(createEmptyNavigationHistories)
  const [fileQuery, setFileQuery] = useState('')
  const [contentQuery, setContentQuery] = useState('')
  const [newNoteOpen, setNewNoteOpen] = useState(false)
  const [newNotePath, setNewNotePath] = useState('')
  const [newNoteError, setNewNoteError] = useState<string | null>(null)
  const [privatePasswordOpen, setPrivatePasswordOpen] = useState(false)
  const [privatePassword, setPrivatePassword] = useState('')
  const [privatePasswordPath, setPrivatePasswordPath] = useState('')
  const [privatePasswordError, setPrivatePasswordError] = useState<string | null>(null)
  const [privatePasswordBusy, setPrivatePasswordBusy] = useState(false)
  const [activeSearchView, setActiveSearchView] = useState<SearchView>('file')
  const [contentUsesFileFilter, setContentUsesFileFilter] = useState(false)
  const [searchSort, setSearchSort] = useState<SearchSort>('newest')
  const [contentMatches, setContentMatches] = useState<ContentMatch[]>([])
  const [backlinks, setBacklinks] = useState<BacklinkMatch[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [searchExpanded, setSearchExpanded] = useState<Set<string>>(() => new Set())
  const [pinnedPaths, setPinnedPaths] = useState<Set<string>>(() => new Set())
  const [recentPaths, setRecentPaths] = useState<string[]>([])
  const [searchRevealedFolders, setSearchRevealedFolders] = useState<Set<string>>(() => new Set())
  const [jumpOffset, setJumpOffset] = useState<number | null>(null)
  const [searchHighlight, setSearchHighlight] = useState<SearchHighlight | null>(null)
  const [busy, setBusy] = useState(false)
  const [privatePending, setPrivatePending] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [showToCommit, setShowToCommit] = useState(false)
  const [toCommitFiles, setToCommitFiles] = useState<DirtyGitFile[]>([])
  const [loadingToCommit, setLoadingToCommit] = useState(false)
  const [touchedPaths, setTouchedPaths] = useState<Set<string>>(() => new Set())
  const [profile, setProfile] = useState<AppProfile>(DEFAULT_PROFILE)
  const [profileLoaded, setProfileLoaded] = useState(false)
  const [startupNote, setStartupNote] = useState<StartupNote | null>(null)
  const [openRequestsPending, setOpenRequestsPending] = useState(false)
  const openRequestFetchingRef = useRef(false)
  const startupNoteOpeningRef = useRef(false)
  const [showPreview, setShowPreview] = useState(false)
  const [previewFollowRequest, setPreviewFollowRequest] = useState<PreviewFollowRequest | null>(null)
  const [appearance, setAppearance] = useState<Appearance>(() => {
    const stored = readAppearance()
    applyAppearance(stored)
    return stored
  })
  const [canvasMarkdownDisplayMode, setCanvasMarkdownDisplayMode] = useState<CanvasMarkdownDisplayMode>(() => readCanvasMarkdownDisplayMode())
  const [canvasDocumentDisplayMode, setCanvasDocumentDisplayMode] = useState<CanvasDocumentDisplayMode>(() => readCanvasDocumentDisplayMode())
  const [typstPreviewFormat, setTypstPreviewFormat] = useState<TypstPreviewFormat>('svg')
  const [showBacklinks, setShowBacklinks] = useState(false)
  const [loadingBacklinks, setLoadingBacklinks] = useState(false)
  const [typstPreview, setTypstPreview] = useState<TypstPreviewState | null>(null)
  const [editorFocusRequest, setEditorFocusRequest] = useState(0)
  const [editorSelectAllRequest, setEditorSelectAllRequest] = useState(0)
  const [editorBulletListRequest, setEditorBulletListRequest] = useState(0)
  const [editorNumberedListRequest, setEditorNumberedListRequest] = useState(0)
  const [editorLinkifyRequest, setEditorLinkifyRequest] = useState(0)
  const [editorTextCountRequest, setEditorTextCountRequest] = useState(0)
  const [textCountResult, setTextCountResult] = useState<TextCountResult | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(readStoredSidebarWidth)
  const [editorSplitRatio, setEditorSplitRatio] = useState(readStoredEditorSplitRatio)
  const [previewSplitRatio, setPreviewSplitRatio] = useState(readStoredPreviewSplitRatio)
  const appShellRef = useRef<HTMLElement | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const mainPaneSlotRef = useRef<HTMLDivElement | null>(null)
  const splitPaneSlotRef = useRef<HTMLDivElement | null>(null)
  const newNoteInputRef = useRef<HTMLInputElement | null>(null)
  const saveAsRunningRef = useRef(false)
  const tabsRef = useRef<OpenTab[]>([])
  const contentSearchVersionRef = useRef(0)
  const latestBodiesRef = useRef<Map<string, string>>(new Map())
  const activeIdRef = useRef<string | null>(null)
  const activePathRef = useRef<string | null>(null)
  const activeIdHistoryRef = useRef<string[]>([])
  const lastMainActiveIdRef = useRef<string | null>(null)
  const splitOpenRef = useRef(false)
  const splitIdRef = useRef<string | null>(null)
  const splitPathRef = useRef<string | null>(null)
  const splitModeRef = useRef<EditorMode | null>(null)
  const expandedRef = useRef<Set<string>>(new Set())
  const pinnedPathsRef = useRef<Set<string>>(new Set())
  const recentPathsRef = useRef<string[]>([])
  const fileQueryRef = useRef('')
  const contentUsesFileFilterRef = useRef(false)
  const touchedPathsRef = useRef<Set<string>>(new Set())
  const vaultRef = useRef<VaultInfo | null>(null)
  const vaultSessionRef = useRef(0)
  const privatePendingRef = useRef(false)
  const privatePreparationIdRef = useRef(0)
  const privateUnlockWaitersRef = useRef<Array<(unlocked: boolean) => void>>([])
  const deferredPrivateRestoreRef = useRef<DeferredPrivateRestore | null>(null)
  const checkpointRunningRef = useRef(false)
  const closingRef = useRef(false)
  const savingPathsRef = useRef(new Set<string>())
  const fileMutationRef = useRef(false)
  const [lifecyclePending, setLifecyclePending] = useState(false)
  const pendingTabCloseIdsRef = useRef(new Set<string>())
  const externalMonitorRef = useRef<ReturnType<typeof createExternalChangeMonitor<OpenTab>> | null>(null)
  const externalWatchSyncRef = useRef(Promise.resolve())
  const activeTabHintRef = useRef<{ path: string; mode: EditorMode } | null>(null)
  const navigationHistoriesRef = useRef<NavigationHistories>(navigationHistories)
  const pendingNavigationTargetsRef = useRef<Record<EditorPane, NavigationEntry | null>>({
    main: null,
    split: null
  })

  const latestTabBody = useCallback((tab: OpenTab) => (
    latestBodiesRef.current.get(tab.id) ?? tab.body
  ), [])

  const confirmAction = useCallback(async (message: string, options: ConfirmDialogOptions = {}): Promise<boolean> => {
    try {
      // Tauri's window.confirm polyfill returns a Promise despite its DOM type.
      return await confirmDialog(message, { title: 'Bricriu', kind: 'warning', ...options })
    } catch (err) {
      setError(`Could not show confirmation: ${String(err)}`)
      return false
    }
  }, [])

  const updateCanvasMarkdownDisplayMode = useCallback((mode: CanvasMarkdownDisplayMode) => {
    setCanvasMarkdownDisplayMode(mode)
    try {
      localStorage.setItem(CANVAS_MARKDOWN_DISPLAY_KEY, mode)
    } catch {
      // Ignore storage failures; the in-memory setting still applies.
    }
  }, [])

  const updateCanvasDocumentDisplayMode = useCallback((mode: CanvasDocumentDisplayMode) => {
    setCanvasDocumentDisplayMode(mode)
    try {
      localStorage.setItem(CANVAS_DOCUMENT_DISPLAY_KEY, mode)
    } catch {
      // Ignore storage failures; the in-memory setting still applies.
    }
  }, [])

  const updateAppearance = useCallback((next: Appearance) => {
    setAppearance(next)
    applyAppearance(next)
    if (!saveAppearance(next)) {
      setError('Theme applied, but could not save the preference for the next launch.')
    }
  }, [])

  const importTheme = useCallback(async (file: File) => {
    try {
      if (file.size > MAX_THEME_BYTES) throw new Error('Theme files must be smaller than 512 KB.')
      const custom = parseThemeFile(await file.text(), file.name)
      setError(null)
      updateAppearance({ selected: 'custom', custom })
      setNotice(`Theme loaded: ${custom.name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [updateAppearance])

  const isTabDirty = useCallback((tab: OpenTab) => (
    latestTabBody(tab) !== tab.savedBody
    || (tab.mode === 'track' && tab.savedTrackState !== undefined
      && JSON.stringify(tab.trackState) !== JSON.stringify(tab.savedTrackState))
  ), [latestTabBody])

  const rememberRecentPath = useCallback((path: string) => {
    if (!profile.persistRecentFiles) return
    setRecentPaths((prev) => {
      const next = [path, ...prev.filter((candidate) => !samePath(candidate, path))]
      const trimmed = next.slice(0, MAX_RECENT_FILES)
      recentPathsRef.current = trimmed
      return trimmed
    })
  }, [profile.persistRecentFiles])

  const forgetRecentPath = useCallback((path: string) => {
    if (!profile.persistRecentFiles) return
    setRecentPaths((prev) => {
      const next = prev.filter((candidate) => !samePath(candidate, path))
      recentPathsRef.current = next
      return next
    })
  }, [profile.persistRecentFiles])

  const mainTab = useMemo(
    () => {
      if (activeId == null) return null
      const byId = tabs.find((tab) => tab.id === activeId)
      if (byId) return byId
      const hint = activeTabHintRef.current
      if (!hint) return null
      const activeMode = activeId?.startsWith('track:')
        ? 'track'
        : activeId?.startsWith('canvas:')
          ? 'canvas'
          : activeId?.startsWith('markdown:')
            ? 'markdown'
            : hint.mode
      return tabs.find((tab) => tab.mode === activeMode && samePath(tab.path, hint.path)) ?? null
    },
    [activeId, tabs]
  )
  const splitTab = useMemo(
    () => tabs.find((tab) => tab.id === splitId) ?? null,
    [splitId, tabs]
  )
  const documentCandidates = useMemo(
    () => [...tabs].sort((left, right) =>
      basename(left.path).localeCompare(basename(right.path), undefined, { sensitivity: 'base' }) ||
      tabLabel(left).localeCompare(tabLabel(right), undefined, { sensitivity: 'base' })
    ),
    [tabs]
  )
  const mainCandidates = useMemo(
    () => documentCandidates.filter((tab) => !splitOpen || tab.id !== splitId),
    [documentCandidates, splitId, splitOpen]
  )
  const splitCandidates = useMemo(
    () => documentCandidates.filter((tab) => tab.id !== activeId),
    [activeId, documentCandidates]
  )
  const activeTab = focusedPane === 'split' ? splitTab : mainTab
  const followMarkdownPreview = useCallback((tabId: string, line: number) => {
    if (!showPreview || !profile.markdownPreviewFollowCursor) return
    setPreviewFollowRequest((previous) => ({ tabId, line, request: (previous?.request ?? 0) + 1 }))
  }, [showPreview, profile.markdownPreviewFollowCursor])
  const activePath = activeTab?.path ?? null
  const dirty = !!activeTab && isTabDirty(activeTab)
  const activeOutOfVault = activeTab?.outOfVault === true
  const activePrintBody = activeTab ? latestTabBody(activeTab) : ''
  const gitHasDirtyFiles = vault?.git.status === 'dirtyOnInuse' || vault?.git.status === 'needsCheckpoint'
  const vaultCheckpointTitle = !vault?.git.isRepo
    ? vault?.git.message ?? 'Open a Git vault to create checkpoints.'
    : privatePending
      ? 'Commit public notes only. Locked .h and its archive will stay unchanged.'
      : busy
        ? 'Checkpoint is waiting for the current operation to finish.'
        : 'Save vault notes and commit vault changes.'
  const editorCheckpointTitle = activeOutOfVault
    ? 'Select a note inside the vault to create a checkpoint.'
    : !vault?.git.isRepo || busy || privatePending
      ? vaultCheckpointTitle
      : vault.git.currentBranch !== 'inuse'
        ? 'Editor checkpoints require the inuse branch.'
        : touchedPaths.size === 0
          ? 'No files changed through Bricriu this session to checkpoint.'
          : 'Checkpoint files changed through Bricriu this session.'

  const confirmDiscardTabs = useCallback(async (ids: string[]): Promise<(() => boolean) | null> => {
    const snapshots = tabsRef.current.filter((tab) => ids.includes(tab.id)).map((tab) => ({
      tab, revision: documentRevision(tab, latestTabBody(tab))
    }))
    const unchanged = () => snapshots.every(({ tab, revision }) => {
      const current = tabsRef.current.find((candidate) => candidate.id === tab.id)
      return current && documentRevision(current, latestTabBody(current)) === revision
    })
    for (const { tab } of snapshots) {
      const unresolved = !!tab.externalStatus || !!externalMonitorRef.current?.isBlocked(tab.path)
      if (!isTabDirty(tab) && !unresolved) continue
      const message = unresolved
        ? `${tab.path} has an unresolved change or deletion on disk. Closing discards the editor's copy, even if it has no modified marker. Use Save As first to preserve it. Close anyway?`
        : `Close ${tab.path} with unsaved changes?`
      if (!await confirmAction(message, {
        title: unresolved ? 'Unresolved disk change' : 'Unsaved changes',
        okLabel: unresolved ? 'Discard editor copy' : 'Discard changes', cancelLabel: 'Keep editing'
      })) return null
      if (!unchanged()) {
        setError('The document changed while confirmation was open. Nothing was closed; review it and try again.')
        return null
      }
    }
    return unchanged() ? unchanged : null
  }, [confirmAction, isTabDirty, latestTabBody])

  const rememberPaneNavigation = useCallback((pane: EditorPane, tab: OpenTab) => {
    const pendingTarget = pendingNavigationTargetsRef.current[pane]
    if (pendingTarget) {
      if (!sameNavigationEntry(pendingTarget, tab)) return
      pendingNavigationTargetsRef.current[pane] = null
    }

    setNavigationHistories((current) => {
      const history = current[pane]
      const entry = { path: tab.path, mode: tab.mode }
      if (sameNavigationEntry(history.entries[history.index], entry)) return current

      const entries = [...history.entries.slice(0, history.index + 1), entry]
        .slice(-MAX_NAVIGATION_HISTORY)
      const next = {
        ...current,
        [pane]: { entries, index: entries.length - 1 }
      }
      navigationHistoriesRef.current = next
      return next
    })
  }, [])

  useEffect(() => {
    const empty = createEmptyNavigationHistories()
    navigationHistoriesRef.current = empty
    pendingNavigationTargetsRef.current = { main: null, split: null }
    setNavigationHistories(empty)
  }, [vault?.root])

  useEffect(() => {
    navigationHistoriesRef.current = navigationHistories
  }, [navigationHistories])

  useEffect(() => {
    if (mainTab) rememberPaneNavigation('main', mainTab)
  }, [mainTab?.mode, mainTab?.path, rememberPaneNavigation, vault?.root])

  useEffect(() => {
    if (splitOpen && splitTab) rememberPaneNavigation('split', splitTab)
  }, [rememberPaneNavigation, splitOpen, splitTab?.mode, splitTab?.path, vault?.root])

  useEffect(() => {
    if (mainTab) activeTabHintRef.current = { path: mainTab.path, mode: mainTab.mode }
    if (mainTab && mainTab.id !== activeId) setActiveId(mainTab.id)
    activeIdRef.current = activeTab?.id ?? activeId
    activePathRef.current = activeTab?.path ?? null
  }, [activeId, activeTab, mainTab])

  useEffect(() => {
    setTextCountResult(null)
  }, [activeTab?.id, workspaceMode])

  useEffect(() => {
    const previousId = lastMainActiveIdRef.current
    if (previousId && previousId !== activeId) {
      activeIdHistoryRef.current = [
        previousId,
        ...activeIdHistoryRef.current.filter((id) => id !== previousId)
      ]
    }
    lastMainActiveIdRef.current = activeId

    const liveIds = new Set(tabs.map((tab) => tab.id))
    activeIdHistoryRef.current = activeIdHistoryRef.current.filter(
      (id) => id !== activeId && liveIds.has(id)
    )
  }, [activeId, tabs])

  useEffect(() => {
    if (focusedPane === 'split' && !splitOpen) setFocusedPane('main')
  }, [focusedPane, splitOpen])

  useEffect(() => {
    if (!newNoteOpen) return
    window.requestAnimationFrame(() => {
      newNoteInputRef.current?.focus()
      newNoteInputRef.current?.select()
    })
  }, [newNoteOpen])


  useEffect(() => {
    splitOpenRef.current = splitOpen
    splitIdRef.current = splitId
    splitPathRef.current = splitOpen ? splitTab?.path ?? null : null
    splitModeRef.current = splitOpen ? splitTab?.mode ?? null : null
  }, [splitId, splitOpen, splitTab])

  const selectMainTab = useCallback((id: string | null) => {
    if (id === splitId) setSplitId(null)
    setActiveId(id)
    setFocusedPane('main')
    setEditorFocusRequest((request) => request + 1)
  }, [splitId])

  const selectTabInPane = useCallback((id: string, pane: EditorPane) => {
    setEditorFocusRequest((request) => request + 1)
    if (pane === 'main') {
      if (id === splitId) {
        setSplitId(activeId && activeId !== id ? activeId : null)
      }
      setActiveId(id)
      setFocusedPane('main')
      return
    }

    if (id === activeId) {
      setActiveId(splitId && splitId !== id ? splitId : null)
    }
    setSplitOpen(true)
    setSplitId(id)
    setFocusedPane('split')
  }, [activeId, splitId])

  const selectFocusedTab = useCallback((id: string) => {
    setWorkspaceMode('notes')
    selectTabInPane(id, splitOpen ? focusedPane : 'main')
  }, [focusedPane, selectTabInPane, splitOpen])

  useEffect(() => {
    if (splitId && splitId === activeId) setSplitId(null)
  }, [activeId, splitId])

  const closeSplitPane = useCallback(() => {
    setSplitOpen(false)
    setSplitId(null)
    setFocusedPane('main')
  }, [])

  const closeMainPane = useCallback(() => {
    if (!splitOpen || !splitTab) return
    setActiveId(splitTab.id)
    setSplitId(null)
    setSplitOpen(false)
    setFocusedPane('main')
  }, [splitOpen, splitTab])

  const moveMainTabToSplit = useCallback(() => {
    if (!mainTab) return
    setSplitOpen(true)
    if (splitTab) {
      setActiveId(splitTab.id)
      setSplitId(mainTab.id)
    } else {
      const replacement = tabs.find((tab) => tab.id !== mainTab.id) ?? null
      setActiveId(replacement?.id ?? null)
      setSplitId(mainTab.id)
    }
    setFocusedPane('split')
  }, [mainTab, splitTab, tabs])

  const toggleSplitPane = useCallback(() => {
    if (splitOpen) {
      closeSplitPane()
      return
    }
    setSplitOpen(true)
    setSplitId(null)
    setFocusedPane('split')
  }, [closeSplitPane, splitOpen])

  const printActiveDocument = useCallback(async (mode: 'raw' | 'preview') => {
    if (!activeTab || workspaceMode !== 'notes') return
    if (isPlainTextPath(activeTab.path)) mode = 'raw'
    if (mode === 'preview' && !isTypstPath(activeTab.path)) {
      await import('./preview/MarkdownPreview')
      // The print document is hidden until printing, so its fonts may not have
      // been requested yet. Load the bundled faces before opening the dialog.
      await Promise.allSettled([
        '400 16px "IBM Plex Sans"', 'italic 400 16px "IBM Plex Sans"',
        '600 16px "IBM Plex Sans"', 'italic 600 16px "IBM Plex Sans"',
        '700 16px "IBM Plex Sans"', 'italic 700 16px "IBM Plex Sans"',
        '400 16px "Lilex"', 'italic 400 16px "Lilex"'
      ].map((font) => document.fonts.load(font)))
    }
    const body = document.body
    const cleanup = () => {
      if (body.dataset.printMode === mode) delete body.dataset.printMode
      window.removeEventListener('afterprint', cleanup)
    }
    body.dataset.printMode = mode
    window.addEventListener('afterprint', cleanup)
    window.setTimeout(cleanup, 30000)
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => window.print())
    })
  }, [activeTab, workspaceMode])

  const clearStatusLater = useCallback((kind: 'error' | 'notice', message: string) => {
    window.setTimeout(() => {
      if (kind === 'error') {
        setError((current) => (current === message ? null : current))
      } else {
        setNotice((current) => (current === message ? null : current))
      }
    }, 7000)
  }, [])

  const exportPreviewPdf = useCallback(async () => {
    if (!activeTab || activeTab.outOfVault || workspaceMode !== 'notes') return
    setError(null)
    setNotice(null)
    try {
      const result = await invoke<PdfExportResult>('export_pdf', {
        path: activeTab.path,
        body: latestTabBody(activeTab)
      })
      const message = `Exported PDF: ${result.path}`
      setNotice(message)
      clearStatusLater('notice', message)
    } catch (err) {
      const message = String(err)
      setNotice(null)
      setError(message)
      clearStatusLater('error', message)
    }
  }, [activeTab, clearStatusLater, latestTabBody, workspaceMode])

  useEffect(() => {
    void invoke<AppProfile>('load_profile')
      .then((profile) => {
        setProfile(profile)
        if (!profile.persistRecentFiles) {
          recentPathsRef.current = []
          setRecentPaths([])
        }
      })
      .catch((err) => setError(String(err)))
      .finally(() => setProfileLoaded(true))
  }, [])

  const updateProfile = useCallback((nextProfile: AppProfile) => {
    setProfile(nextProfile)
    void invoke<AppProfile>('save_profile', { profile: nextProfile })
      .then((savedProfile) => {
        setProfile(savedProfile)
        if (!savedProfile.persistRecentFiles) {
          recentPathsRef.current = []
          setRecentPaths([])
          const currentVault = vaultRef.current
          if (currentVault) {
            const existing = readStoredSession(currentVault.root)
            if (existing) writeStoredSession(currentVault.root, { ...existing, recentPaths: [] })
          }
        }
      })
      .catch((err) => setError(String(err)))
  }, [])

  useEffect(() => {
    tabsRef.current = tabs
    const liveIds = new Set(tabs.map((tab) => tab.id))
    for (const id of latestBodiesRef.current.keys()) {
      if (!liveIds.has(id)) latestBodiesRef.current.delete(id)
    }
    for (const tab of tabs) {
      const latestBody = latestBodiesRef.current.get(tab.id)
      if (latestBody == null || latestBody === tab.savedBody || tab.body !== tab.savedBody) {
        latestBodiesRef.current.set(tab.id, tab.body)
      }
    }
  }, [isTabDirty, tabs])

  useEffect(() => {
    recentPathsRef.current = recentPaths
  }, [recentPaths])

  useEffect(() => {
    expandedRef.current = expanded
  }, [expanded])

  useEffect(() => {
    pinnedPathsRef.current = pinnedPaths
  }, [pinnedPaths])

  useEffect(() => {
    fileQueryRef.current = fileQuery
  }, [fileQuery])

  useEffect(() => {
    contentUsesFileFilterRef.current = contentUsesFileFilter
  }, [contentUsesFileFilter])

  useEffect(() => {
    touchedPathsRef.current = touchedPaths
  }, [touchedPaths])

  useEffect(() => {
    vaultRef.current = vault
    currentPathsCaseSensitive = vault?.pathsCaseSensitive ?? true
  }, [vault])

  useEffect(() => {
    privatePendingRef.current = privatePending
  }, [privatePending])

  useEffect(() => {
    if (vault) return
    setSplitOpen(false)
    setSplitId(null)
    setFocusedPane('main')
    setWorkspaceMode('notes')
    setCalendarEvents([])
    setShowToCommit(false)
    setToCommitFiles([])
  }, [vault])

  useEffect(() => {
    if (gitHasDirtyFiles) return
    setShowToCommit(false)
    setToCommitFiles([])
  }, [gitHasDirtyFiles])

  const refreshTree = useCallback(async () => {
    const next = await invoke<TreeEntry[]>('list_tree')
    setTree(next)
  }, [])

  const loadCalendarEvents = useCallback(async () => {
    const events = await invoke<CalendarEvent[]>('read_calendar_events')
    setCalendarEvents(normalizeCalendarEvents(events))
  }, [])

  const saveCalendarEvents = useCallback(async (events: CalendarEvent[]) => {
    const normalized = normalizeCalendarEvents(events)
    setCalendarEvents(normalized)
    setCalendarSaving(true)
    setError(null)
    try {
      await invoke('save_calendar_events', { events: normalized })
      setTouchedPaths((prev) => new Set([...prev, '.vault-calendar/events.json']))
    } catch (err) {
      setError(String(err))
    } finally {
      setCalendarSaving(false)
    }
  }, [])

  const loadWikiCompletionBody = useCallback(async (path: string): Promise<string | null> => {
    const openTab = tabsRef.current.find((tab) => samePath(tab.path, path) && (tab.mode === 'markdown' || tab.mode === 'canvas'))
    if (openTab) return latestBodiesRef.current.get(openTab.id) ?? openTab.body
    try {
      const note = await invoke<NoteContent>('read_note', { path })
      return note.body
    } catch {
      return null
    }
  }, [])

  const loadStoredSession = useCallback(async (
    root: string,
    includePrivate = true,
    storedSession?: StoredSession | null
  ): Promise<RestoredSession | null> => {
    const session = storedSession === undefined ? readStoredSession(root) : storedSession
    if (!session) return null

    const storedTabs = (
      session.openTabs
      ?? session.openPaths?.map((path) => ({ path, mode: 'markdown' as const }))
      ?? []
    ).filter((tab) => includePrivate || !isPrivateVaultPath(tab.path))
    const restoredTabs: OpenTab[] = []
    for (const storedTab of storedTabs) {
      try {
        const note = await invoke<NoteContent>('read_note', { path: storedTab.path })
        const restoredMode = note.outOfVault ? 'markdown' : storedTab.mode
        const trackState = restoredMode === 'track'
          ? await loadOrCreateTrackState(note.path, note.body)
          : undefined
        const id = tabId(note.path, restoredMode)
        const existingIndex = restoredTabs.findIndex((tab) => tab.id === id)
        const restoredTab = {
          id,
          path: note.path,
          mode: restoredMode,
          body: note.body,
          savedBody: note.body,
          bodyVersion: 0,
          updatedAt: note.updatedAt,
          size: note.size,
          trackState,
          outOfVault: note.outOfVault
        }
        if (existingIndex >= 0) restoredTabs[existingIndex] = restoredTab
        else restoredTabs.push(restoredTab)
      } catch {
        // The file may have been moved or deleted outside the app.
      }
    }
    const active = session.activeId === null && session.activePath == null
      ? null
      : restoredTabs.find((tab) => tab.id === session.activeId)
        ?? restoredTabs.find((tab) => session.activePath != null && samePath(tab.path, session.activePath))
        ?? restoredTabs[0]
        ?? null
    const split = session.splitOpen
      ? restoredTabs.find((tab) =>
          session.splitPath != null &&
          tab.mode === (session.splitMode ?? 'markdown') &&
          samePath(tab.path, session.splitPath)
        ) ?? null
      : null
    const splitId = split && split.id !== active?.id ? split.id : null
    return {
      tabs: restoredTabs,
      activeId: active?.id ?? null,
      splitOpen: session.splitOpen === true,
      splitId,
      expanded: session.expanded,
      pinnedPaths: session.pinnedPaths ?? [],
      recentPaths: profile.persistRecentFiles
        ? uniquePaths(session.recentPaths ?? []).slice(0, MAX_RECENT_FILES)
        : [],
      fileQuery: session.fileQuery,
      contentUsesFileFilter: session.contentUsesFileFilter
    }
  }, [profile.persistRecentFiles])

  const reconcileExternalTab = useCallback(async (path: string) => {
    try {
      const note = await invoke<NoteContent>('read_note', { path })
      const activeTabForPath = tabs.find((tab) => tab.id === activeId && samePath(tab.path, path))
      setTabs((prev) =>
        prev.map((tab) => {
          if (!samePath(tab.path, path)) return tab
          const nextId = tabId(note.path, tab.mode)
          if (tab.savedBody === note.body) {
            return { ...tab, path: note.path, id: nextId, updatedAt: note.updatedAt, size: note.size, externalStatus: undefined, outOfVault: note.outOfVault }
          }
          return { ...tab, path: note.path, id: nextId, externalStatus: 'changed', outOfVault: note.outOfVault }
        })
      )
      if (activeTabForPath) setActiveId(tabId(note.path, activeTabForPath.mode))
      setSplitId((current) => {
        const splitTabForPath = tabs.find((tab) => tab.id === current && samePath(tab.path, path))
        return splitTabForPath ? tabId(note.path, splitTabForPath.mode) : current
      })
    } catch {
      setTabs((prev) =>
        prev.map((tab) => (samePath(tab.path, path) ? { ...tab, externalStatus: 'deleted' } : tab))
      )
    }
  }, [activeId, tabs])

  const completePrivateVaultPreparation = useCallback(async (
    path: string,
    info: PrivateVaultInfo,
    preparationId: number
  ) => {
    if (
      preparationId !== privatePreparationIdRef.current
      || !vaultRef.current
      || !samePath(vaultRef.current.root, path)
    ) return

    const currentVault = vaultRef.current
    let openedVault = { ...currentVault, privateVault: info }
    vaultRef.current = openedVault
    setVault(openedVault)

    const deferred = deferredPrivateRestoreRef.current
    if (deferred) {
      const restored = await loadStoredSession(path, true, deferred.session)
      if (preparationId !== privatePreparationIdRef.current) return
      const privateTabs = restored?.tabs.filter((tab) => isPrivateVaultPath(tab.path)) ?? []
      setTabs((previous) => {
        const existing = new Set(previous.map((tab) => tab.id))
        const merged = [...previous, ...privateTabs.filter((tab) => !existing.has(tab.id))]
        tabsRef.current = merged
        return merged
      })

      const restoredActive = restored?.activeId
      if (
        restoredActive
        && privateTabs.some((tab) => tab.id === restoredActive)
        && (
          activeIdRef.current == null
          || activeIdRef.current === deferred.fallbackActiveId
        )
      ) {
        activeIdRef.current = restoredActive
        setActiveId(restoredActive)
      }
      if (!splitOpenRef.current && restored?.splitId) {
        const restoredSplit = privateTabs.find((tab) => tab.id === restored.splitId)
        if (restoredSplit && restoredSplit.id !== activeIdRef.current) {
          setSplitOpen(true)
          setSplitId(restoredSplit.id)
        }
      }
      setPinnedPaths((previous) => new Set([
        ...previous,
        ...(restored?.pinnedPaths.filter(isPrivateVaultPath) ?? [])
      ]))
      deferredPrivateRestoreRef.current = null
    }

    privatePendingRef.current = false
    setPrivatePending(false)
    await refreshTree()
    if (openedVault.git.status === 'needsCheckpoint') {
      const proceed = await confirmAction(
        `${openedVault.git.message}\n\nCreate a checkpoint commit and switch to inuse?`
      )
      if (proceed) {
        const git = await invoke<GitInfo>('checkpoint_and_switch_inuse')
        openedVault = { ...openedVault, git }
        vaultRef.current = openedVault
        setVault(openedVault)
      }
    }
    setNotice(info.message)
  }, [confirmAction, loadStoredSession, refreshTree])

  const finishPrivateVaultUnlock = useCallback((unlocked: boolean) => {
    const waiters = privateUnlockWaitersRef.current
    privateUnlockWaitersRef.current = []
    for (const resolve of waiters) resolve(unlocked)
  }, [])

  const cancelPrivateVaultUnlock = useCallback(() => {
    setPrivatePassword('')
    setPrivatePasswordOpen(false)
    setPrivatePasswordError(null)
    finishPrivateVaultUnlock(false)
  }, [finishPrivateVaultUnlock])

  const requestPrivateVaultUnlock = useCallback((): Promise<boolean> => {
    const currentVault = vaultRef.current
    if (!currentVault || !privatePendingRef.current) return Promise.resolve(!!currentVault)
    if (privateUnlockWaitersRef.current.length === 0) {
      setPrivatePasswordPath(currentVault.root)
      setPrivatePassword('')
      setPrivatePasswordError(null)
      setPrivatePasswordOpen(true)
      // Explicit access should keep the user's current public tab selected.
      if (deferredPrivateRestoreRef.current) deferredPrivateRestoreRef.current.fallbackActiveId = null
    }
    return new Promise((resolve) => privateUnlockWaitersRef.current.push(resolve))
  }, [])

  const ensurePrivateVaultAccess = useCallback(async (path: string): Promise<boolean> => {
    const currentVault = vaultRef.current
    if (!currentVault || !privatePendingRef.current || !isPrivateVaultRequest(path, currentVault.root)) return true
    const unlocked = await requestPrivateVaultUnlock()
    return unlocked && !!vaultRef.current && samePath(vaultRef.current.root, currentVault.root)
  }, [requestPrivateVaultUnlock])

  const activateOpenedVault = useCallback(async (nextVault: VaultInfo, path: string) => {
    vaultSessionRef.current += 1
    privatePreparationIdRef.current += 1
    cancelPrivateVaultUnlock()
    setPrivatePasswordBusy(false)
    let openedVault = nextVault
    try {
      localStorage.setItem(LAST_VAULT_KEY, path)
    } catch {
      setError('Vault opened, but its location could not be remembered for next launch.')
    }
    if (!nextVault.privateVault.enabled && nextVault.git.status === 'needsCheckpoint') {
      const proceed = await confirmAction(
        `${nextVault.git.message}\n\nCreate a checkpoint commit and switch to inuse?`
      )
      if (proceed) {
        try {
          const git = await invoke<GitInfo>('checkpoint_and_switch_inuse')
          openedVault = { ...nextVault, git }
        } catch (err) {
          // The backend has already switched vaults. Complete UI activation
          // even if this optional checkpoint fails, so old tabs cannot save here.
          setError(`Vault opened, but its checkpoint failed: ${String(err)}`)
        }
      }
    }
    vaultRef.current = openedVault
    currentPathsCaseSensitive = openedVault.pathsCaseSensitive
    const storedSession = readStoredSession(openedVault.root)
    const restoredSession = await loadStoredSession(
      openedVault.root,
      !openedVault.privateVault.enabled,
      storedSession
    )
    deferredPrivateRestoreRef.current = openedVault.privateVault.enabled
      ? { session: storedSession, fallbackActiveId: restoredSession?.activeId ?? null }
      : null
    privatePendingRef.current = openedVault.privateVault.enabled
    setPrivatePending(openedVault.privateVault.enabled)
    setVault(openedVault)
    const restoredTabs = restoredSession?.tabs ?? []
    const restoredActiveId = restoredSession?.activeId ?? null
    latestBodiesRef.current = new Map(restoredTabs.map((tab) => [tab.id, tab.body]))
    touchedPathsRef.current = new Set()
    setTouchedPaths(new Set())
    contentSearchVersionRef.current += 1
    tabsRef.current = restoredTabs
    activeIdRef.current = restoredActiveId
    setTabs(restoredTabs)
    setActiveId(restoredActiveId)
    setSplitOpen(restoredSession?.splitOpen ?? false)
    setSplitId(restoredSession?.splitId ?? null)
    setFocusedPane(restoredSession?.splitOpen ? 'split' : 'main')
    // Each vault opens with its folder tree collapsed.
    setExpanded(new Set())
    setPinnedPaths(new Set(restoredSession?.pinnedPaths ?? []))
    recentPathsRef.current = profile.persistRecentFiles ? restoredSession?.recentPaths ?? [] : []
    setRecentPaths(profile.persistRecentFiles ? restoredSession?.recentPaths ?? [] : [])
    setFileQuery(restoredSession?.fileQuery ?? '')
    setContentUsesFileFilter(restoredSession?.contentUsesFileFilter ?? false)
    setContentMatches([])
    if (openedVault.privateVault.enabled) setNotice(openedVault.privateVault.message)
    await refreshTree()
    await loadCalendarEvents()
    await invoke('watch_vault')
  }, [
    confirmAction,
    loadCalendarEvents,
    loadStoredSession,
    cancelPrivateVaultUnlock,
    profile.persistRecentFiles,
    refreshTree
  ])

  const openVault = useCallback(async () => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before switching vaults.')
      return
    }
    let path = vaultPath.trim()
    if (!path) {
      setError(null)
      try {
        const selected = await openFileDialog({
          title: 'Open vault folder',
          directory: true,
          multiple: false,
          defaultPath: vault?.root
        })
        if (typeof selected !== 'string') return
        path = selected
        setVaultPath(selected)
      } catch (err) {
        setError(`Could not open folder dialog: ${String(err)}`)
        return
      }
    }
    // Autosave can start while the native folder chooser is open.
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before switching vaults.')
      return
    }
    closingRef.current = true
    setLifecyclePending(true)
    setBusy(true)
    setError(null)
    try {
      const ids = tabsRef.current.map((tab) => tab.id)
      const unchanged = await confirmDiscardTabs(ids)
      if (!unchanged || !unchanged() || tabsRef.current.length !== ids.length) return
      const nextVault = await invoke<VaultInfo>('open_vault', { path })
      await activateOpenedVault(nextVault, path)
    } catch (err) {
      setError(String(err))
    } finally {
      closingRef.current = false
      setLifecyclePending(false)
      setBusy(false)
    }
  }, [activateOpenedVault, confirmDiscardTabs, vault?.root, vaultPath])

  const unlockPrivateVault = useCallback(async () => {
    if (!privatePassword) {
      setPrivatePasswordError('Enter the private-vault password.')
      return
    }
    const preparationId = privatePreparationIdRef.current
    setPrivatePasswordBusy(true)
    setError(null)
    setPrivatePasswordError(null)
    try {
      const info = await invoke<PrivateVaultInfo>('prepare_private_vault', {
        path: privatePasswordPath,
        privatePassword
      })
      await completePrivateVaultPreparation(privatePasswordPath, info, preparationId)
      if (preparationId !== privatePreparationIdRef.current) return
      setPrivatePassword('')
      setPrivatePasswordOpen(false)
      finishPrivateVaultUnlock(true)
    } catch (err) {
      if (preparationId !== privatePreparationIdRef.current) return
      const message = String(err)
      setPrivatePasswordError(message.includes(PRIVATE_VAULT_PASSWORD_REQUIRED)
        ? 'The password is incorrect, or .h.zip is damaged.'
        : message)
    } finally {
      if (preparationId === privatePreparationIdRef.current) setPrivatePasswordBusy(false)
    }
  }, [completePrivateVaultPreparation, finishPrivateVaultUnlock, privatePassword, privatePasswordPath])

  useEffect(() => {
    if (!vault) return
    let refreshTimer: number | null = null
    const unlistenPromise = listen<VaultChangeEvent>('vault://changed', (event) => {
      const changedPaths = new Set(event.payload.paths.map(pathKey))
      if (refreshTimer != null) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        void refreshTree()
        refreshTimer = null
      }, 180)

      for (const tab of tabs) {
        if (changedPaths.has(pathKey(tab.path))) {
          void reconcileExternalTab(tab.path)
        }
      }
      if (changedPaths.has(pathKey('.vault-calendar/events.json'))) {
        void loadCalendarEvents()
      }
    })

    return () => {
      if (refreshTimer != null) window.clearTimeout(refreshTimer)
      void unlistenPromise.then((unlisten) => unlisten())
    }
  }, [loadCalendarEvents, reconcileExternalTab, refreshTree, tabs, vault])

  useEffect(() => {
    if (!vault?.root) return
    const monitor = createExternalChangeMonitor<OpenTab>({
      getTabs: () => tabsRef.current,
      getBody: latestTabBody,
      pathKey,
      read: (path) => invoke<NoteContent>('read_note', { path }),
      confirm: (message) => confirmDialog(message, {
        title: 'File changed on disk',
        kind: 'warning',
        okLabel: 'Reload from disk',
        cancelLabel: 'Keep editing'
      }),
      update: (expected, note, reload) => {
        let applied = false
        let committed: OpenTab[] | undefined
        const bodies = new Map(expected.map(({ tab }) => [tab.id, latestTabBody(tab)]))
        flushSync(() => setTabs((previous) => {
          if (expected.some(({ tab, body }) => {
            const current = previous.find((item) => item.id === tab.id)
            return !current || current.savedBody !== tab.savedBody || current.bodyVersion !== tab.bodyVersion || bodies.get(tab.id) !== body
          })) return previous
          const ids = new Set(expected.map(({ tab }) => tab.id))
          const next = previous.map((tab) => {
            if (!ids.has(tab.id)) return tab
            return {
              ...tab,
              ...(reload ? { body: note.body, savedBody: note.body, bodyVersion: tab.bodyVersion + 1 } : {}),
              updatedAt: note.updatedAt,
              size: note.size,
              externalStatus: undefined
            }
          })
          // Render/effects must see the accepted text immediately. These writes
          // are idempotent if React invokes the updater twice in StrictMode;
          // the edit guard above uses bodies captured before this commit.
          if (reload) for (const { tab } of expected) latestBodiesRef.current.set(tab.id, note.body)
          committed = next
          applied = true
          return next
        }))
        if (committed) {
          tabsRef.current = committed
        }
        return applied
      },
      mark: (expected, externalStatus) => {
        const ids = new Set(expected.map((tab) => tab.id))
        let committed: OpenTab[] | undefined
        flushSync(() => setTabs((previous) => {
          const next = previous.map((tab) => ids.has(tab.id) && tab.externalStatus !== externalStatus ? { ...tab, externalStatus } : tab)
          committed = next
          return next.every((tab, index) => tab === previous[index]) ? previous : next
        }))
        if (committed) tabsRef.current = committed
      },
      error: setError
    })
    externalMonitorRef.current = monitor
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const changed = new Map<string, string>()
    const checkOpenFiles = () => {
      if (!stopped) void monitor.check(tabsRef.current.filter((tab) => tab.outOfVault).map((tab) => tab.path))
    }
    const focusSubscription = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (focused) checkOpenFiles()
    })
    void focusSubscription.catch((err) => { if (!stopped) setError(`Could not check outside files on focus: ${String(err)}`) })
    const unlistenPromise = listen<VaultChangeEvent>('external-files://changed', (event) => {
      for (const path of event.payload.paths) changed.set(pathKey(path), path)
      clearTimeout(timer)
      timer = setTimeout(() => {
        void monitor.check([...changed.values()])
        changed.clear()
      }, 250)
    })
    // Wait for the listener before registering paths, then check for changes
    // made between reading a newly opened note and starting its watch.
    externalWatchSyncRef.current = externalWatchSyncRef.current.then(async () => {
      await unlistenPromise
    }).catch((err) => { if (!stopped) setError(`Could not listen for outside-file changes: ${String(err)}`) })
    return () => {
      stopped = true
      clearTimeout(timer)
      monitor.dispose()
      if (externalMonitorRef.current === monitor) externalMonitorRef.current = null
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {})
      void focusSubscription.then((unlisten) => unlisten()).catch(() => {})
    }
  }, [latestTabBody, vault?.root])

  // The serialized path set stays unchanged while typing or switching tabs.
  const externalPathsKey = JSON.stringify(uniquePaths(tabs.filter((tab) => tab.outOfVault).map((tab) => tab.path)).sort())
  useEffect(() => {
    let stopped = false
    const paths: string[] = JSON.parse(externalPathsKey)
    externalWatchSyncRef.current = externalWatchSyncRef.current.then(async () => {
      if (stopped) return
      const errors = await invoke<string[]>('watch_external_files', { paths })
      if (stopped) return
      if (errors.length) setError(errors.join('\n'))
      void externalMonitorRef.current?.check(paths)
    }).catch((err) => { if (!stopped) setError(`Could not watch outside files: ${String(err)}`) })
    return () => { stopped = true }
  }, [externalPathsKey, vault?.root])

  useEffect(() => {
    if (!vault?.git.isRepo) return
    let stopped = false

    const refreshGitInfo = async () => {
      try {
        const git = await invoke<GitInfo>('refresh_git_info')
        if (!stopped) {
          setVault((prev) => (prev ? { ...prev, git } : prev))
        }
      } catch (err) {
        if (!stopped) setError(String(err))
      }
    }

    const timer = window.setInterval(() => {
      void refreshGitInfo()
    }, profile.gitStatusPollIntervalMs)

    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [profile.gitStatusPollIntervalMs, vault?.git.isRepo, vault?.root])

  useEffect(() => {
    if (!vault) return
    writeStoredSession(vault.root, withDeferredPrivateTabs({
      openTabs: tabs.map((tab) => ({ path: tab.path, mode: tab.mode })),
      activeId,
      activePath: mainTab?.path ?? null,
      splitOpen,
      splitPath: splitOpen ? splitTab?.path ?? null : null,
      splitMode: splitOpen ? splitTab?.mode ?? null : null,
      expanded: [...expanded],
      pinnedPaths: [...pinnedPaths],
      recentPaths: profile.persistRecentFiles ? recentPaths : [],
      fileQuery,
      contentUsesFileFilter
    }, deferredPrivateRestoreRef.current?.session))
  }, [activeId, contentUsesFileFilter, expanded, fileQuery, mainTab?.path, pinnedPaths, privatePending, profile.persistRecentFiles, recentPaths, splitOpen, splitTab, tabs, vault])

  const openExternalLink = useCallback((rawUrl: string) => {
    try {
      const url = new URL(rawUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Only HTTP and HTTPS links are supported.')
      }
      void openUrl(url.href).catch((err) => {
        setError(`Could not open link: ${String(err)}`)
      })
    } catch (err) {
      setError(`Could not open link: ${String(err)}`)
    }
  }, [])

  const openNote = useCallback(async (
    destination: string,
    offset: number | null = null,
    targetPane: EditorPane = 'main',
    literalPath = false
  ): Promise<boolean> => {
    const session = vaultSessionRef.current
    if (closingRef.current) return false
    const { path, heading } = literalPath
      ? { path: destination, heading: null }
      : splitWikiDestination(destination)
    if (!await ensurePrivateVaultAccess(path)) return false
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setWorkspaceMode('notes')
    const existing = tabsRef.current.find((tab) => tab.mode === 'markdown' && samePath(tab.path, path))
    if (existing) {
      selectTabInPane(existing.id, targetPane)
      setJumpOffset(resolveNoteJumpOffset(latestTabBody(existing), heading, offset))
      rememberRecentPath(existing.path)
      return true
    }
    const rawSource = tabsRef.current.find((tab) => tab.mode === 'canvas' && samePath(tab.path, path))
    if (rawSource) {
      const id = tabId(rawSource.path, 'markdown')
      const body = latestTabBody(rawSource)
      latestBodiesRef.current.set(id, body)
      setTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [
        ...prev,
        {
          id,
          path: rawSource.path,
          mode: 'markdown',
          body,
          savedBody: rawSource.savedBody,
          bodyVersion: rawSource.bodyVersion,
          updatedAt: rawSource.updatedAt,
          size: rawSource.size,
          externalStatus: rawSource.externalStatus,
          outOfVault: rawSource.outOfVault
        }
      ])
      selectTabInPane(id, targetPane)
      setJumpOffset(resolveNoteJumpOffset(body, heading, offset))
      rememberRecentPath(rawSource.path)
      return true
    }
    const conflicting = tabsRef.current.find((tab) => samePath(tab.path, path) && tab.mode !== 'markdown' && !isRawSourceMode(tab.mode) && isTabDirty(tab))
    if (conflicting) {
      const proceed = await confirmAction(`${path} is modified in another mode. Save or close it before opening Markdown mode?`)
      if (!proceed) return false
    }
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setBusy(true)
    setError(null)
    try {
      const note = await invoke<NoteContent>('read_note', { path })
      if (closingRef.current || session !== vaultSessionRef.current) return false
      const id = tabId(note.path, 'markdown')
      setTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [
        ...prev,
        {
          id,
          path: note.path,
          mode: 'markdown',
          body: note.body,
          savedBody: note.body,
          bodyVersion: 0,
          updatedAt: note.updatedAt,
          size: note.size,
          outOfVault: note.outOfVault
        }
      ])
      selectTabInPane(id, targetPane)
      setJumpOffset(resolveNoteJumpOffset(note.body, heading, offset))
      rememberRecentPath(note.path)
      return true
    } catch (err) {
      setError(String(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [confirmAction, ensurePrivateVaultAccess, isTabDirty, latestTabBody, rememberRecentPath, selectTabInPane, tabs])

  useEffect(() => {
    let disposed = false
    const subscription = listen('notes://open-requested', () => {
      if (!disposed) setOpenRequestsPending(true)
    })
    // Subscribe before checking the backend queue so early launches are kept.
    void subscription.then(() => {
      if (!disposed) setOpenRequestsPending(true)
    }).catch((err) => {
      if (!disposed) setError(`Could not listen for opened files: ${String(err)}`)
    })
    return () => {
      disposed = true
      void subscription.then((unlisten) => unlisten()).catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (!profileLoaded || !openRequestsPending || busy || startupNote || openRequestFetchingRef.current) return
    openRequestFetchingRef.current = true
    setOpenRequestsPending(false)
    const openRequestedVault = async () => {
      setBusy(true)
      try {
        const requested = await invoke<StartupNote | null>('get_next_open_note', {
          preferredVault: localStorage.getItem(LAST_VAULT_KEY)
        })
        if (!requested) return
        if (!vaultRef.current) {
          setVaultPath(requested.vaultPath)
          const nextVault = await invoke<VaultInfo>('open_vault', { path: requested.vaultPath })
          await activateOpenedVault(nextVault, requested.vaultPath)
          setStartupNote({ ...requested, vaultPath: nextVault.root })
        } else {
          setStartupNote(requested)
        }
      } catch (err) {
        setError(String(err))
        setOpenRequestsPending(true)
      } finally {
        openRequestFetchingRef.current = false
        setBusy(false)
      }
    }
    void openRequestedVault()
  }, [activateOpenedVault, busy, openRequestsPending, profileLoaded, startupNote])

  useEffect(() => {
    if (!startupNote || startupNoteOpeningRef.current) return
    if (!vault || !samePath(vault.root, startupNote.vaultPath)) {
      setStartupNote(null)
      setOpenRequestsPending(true)
      return
    }
    // This is an explicit file-open request, including OS file associations.
    // openNote requests the password if this file is in the locked .h folder.
    if (deferredPrivateRestoreRef.current) {
      deferredPrivateRestoreRef.current.fallbackActiveId = null
    }
    startupNoteOpeningRef.current = true
    const openRequestedTab = async () => {
      try {
        // Select an existing tab in any editor mode without replacing edits.
        const existing = tabs.find((tab) => samePath(tab.path, startupNote.path))
        if (existing) {
          setWorkspaceMode('notes')
          selectTabInPane(existing.id, 'main')
          setEditorFocusRequest((previous) => previous + 1)
        } else if (await openNote(startupNote.path, null, 'main', true)) {
          setEditorFocusRequest((previous) => previous + 1)
        }
      } catch (err) {
        setError(String(err))
      } finally {
        startupNoteOpeningRef.current = false
        setStartupNote(null)
        setOpenRequestsPending(true)
      }
    }
    void openRequestedTab()
  }, [openNote, privatePending, selectTabInPane, startupNote, tabs, vault])

  const openDocumentDialog = useCallback(async () => {
    if (!vault) {
      setError('Open a vault before opening a file.')
      return
    }
    if (busy) return

    setError(null)
    try {
      const selected = await openFileDialog({
        title: 'Open note',
        directory: false,
        multiple: false,
        defaultPath: activeTab?.outOfVault ? activeTab.path : vault.root,
        filters: [{
          name: 'Text documents',
          extensions: ['md', 'markdown', 'typ', 'txt', 'csv', 'json']
        }]
      })
      if (typeof selected === 'string') await openNote(selected)
    } catch (err) {
      setError(`Could not open file dialog: ${String(err)}`)
    }
  }, [activeTab?.outOfVault, activeTab?.path, busy, openNote, vault])

  const openTrackNote = useCallback(async (
    path: string,
    targetPane: EditorPane = 'main'
  ): Promise<boolean> => {
    const session = vaultSessionRef.current
    if (closingRef.current) return false
    if (!await ensurePrivateVaultAccess(path)) return false
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setWorkspaceMode('notes')
    if (tabsRef.current.some((tab) => samePath(tab.path, path) && tab.outOfVault)) {
      setError('Track Changes is disabled for files outside the vault.')
      return false
    }
    const existing = tabsRef.current.find((tab) => tab.mode === 'track' && samePath(tab.path, path))
    if (existing) {
      selectTabInPane(existing.id, targetPane)
      rememberRecentPath(existing.path)
      return true
    }
    const markdownTab = tabsRef.current.find((tab) => samePath(tab.path, path) && tab.mode === 'markdown')
    if (markdownTab && profile.closeMarkdownBeforeTrack) {
      const closeMarkdown = await confirmAction(`${path} is already open in Markdown mode. Close that tab before opening Track mode?`)
      if (closeMarkdown) {
        const canClose = await confirmDiscardTabs([markdownTab.id])
        if (canClose && canClose()) {
          setTabs((prev) => {
            const index = prev.findIndex((tab) => tab.id === markdownTab.id)
            const next = prev.filter((tab) => tab.id !== markdownTab.id)
            if (activeId === markdownTab.id) {
              const replacement = next[Math.min(index, next.length - 1)] ?? null
              setActiveId(replacement?.id ?? null)
            }
            if (splitId === markdownTab.id) setSplitId(null)
            return next
          })
        }
      }
    }
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setBusy(true)
    setError(null)
    try {
      const note = await invoke<NoteContent>('read_note', { path })
      if (closingRef.current || session !== vaultSessionRef.current) return false
      if (note.outOfVault) {
        setError('Track Changes is disabled for files outside the vault.')
        return false
      }
      const trackState = await loadOrCreateTrackState(note.path, note.body)
      if (closingRef.current || session !== vaultSessionRef.current) return false
      const id = tabId(note.path, 'track')
      setTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [
        ...prev,
        {
          id,
          path: note.path,
          mode: 'track',
          body: note.body,
          savedBody: note.body,
          bodyVersion: 0,
          updatedAt: note.updatedAt,
          size: note.size,
          trackState,
          outOfVault: note.outOfVault
        }
      ])
      selectTabInPane(id, targetPane)
      rememberRecentPath(note.path)
      return true
    } catch (err) {
      setError(String(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [activeId, confirmAction, confirmDiscardTabs, ensurePrivateVaultAccess, profile.closeMarkdownBeforeTrack, rememberRecentPath, selectTabInPane, splitId, tabs])

  const openCanvasNote = useCallback(async (
    path: string,
    targetPane: EditorPane = 'main'
  ): Promise<boolean> => {
    const session = vaultSessionRef.current
    if (closingRef.current) return false
    if (!await ensurePrivateVaultAccess(path)) return false
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setWorkspaceMode('notes')
    if (tabsRef.current.some((tab) => samePath(tab.path, path) && tab.outOfVault)) {
      setError('Canvas is disabled for files outside the vault.')
      return false
    }
    const existing = tabsRef.current.find((tab) => tab.mode === 'canvas' && samePath(tab.path, path))
    if (existing) {
      selectTabInPane(existing.id, targetPane)
      rememberRecentPath(existing.path)
      return true
    }
    const rawSource = tabsRef.current.find((tab) => tab.mode === 'markdown' && samePath(tab.path, path))
    if (rawSource) {
      const id = tabId(rawSource.path, 'canvas')
      const body = latestTabBody(rawSource)
      latestBodiesRef.current.set(id, body)
      setTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [
        ...prev,
        {
          id,
          path: rawSource.path,
          mode: 'canvas',
          body,
          savedBody: rawSource.savedBody,
          bodyVersion: rawSource.bodyVersion,
          updatedAt: rawSource.updatedAt,
          size: rawSource.size,
          externalStatus: rawSource.externalStatus,
          outOfVault: rawSource.outOfVault
        }
      ])
      selectTabInPane(id, targetPane)
      rememberRecentPath(rawSource.path)
      return true
    }
    if (closingRef.current || session !== vaultSessionRef.current) return false
    setBusy(true)
    setError(null)
    try {
      const note = await invoke<NoteContent>('read_note', { path })
      if (closingRef.current || session !== vaultSessionRef.current) return false
      if (note.outOfVault) {
        setError('Canvas is disabled for files outside the vault.')
        return false
      }
      const id = tabId(note.path, 'canvas')
      setTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [
        ...prev,
        {
          id,
          path: note.path,
          mode: 'canvas',
          body: note.body,
          savedBody: note.body,
          bodyVersion: 0,
          updatedAt: note.updatedAt,
          size: note.size,
          outOfVault: note.outOfVault
        }
      ])
      selectTabInPane(id, targetPane)
      rememberRecentPath(note.path)
      return true
    } catch (err) {
      setError(String(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [ensurePrivateVaultAccess, rememberRecentPath, selectTabInPane, tabs])

  const openNavigationEntry = useCallback((entry: NavigationEntry, pane: EditorPane) => {
    if (entry.mode === 'track') return openTrackNote(entry.path, pane)
    if (entry.mode === 'canvas') return openCanvasNote(entry.path, pane)
    return openNote(entry.path, null, pane)
  }, [openCanvasNote, openNote, openTrackNote])

  const navigateDocumentHistory = useCallback(async (direction: -1 | 1) => {
    if (!vault || busy || workspaceMode !== 'notes') return
    const pane: EditorPane = focusedPane === 'split' && splitOpen ? 'split' : 'main'
    const histories = navigationHistoriesRef.current
    const history = histories[pane]
    const targetIndex = history.index + direction
    const target = history.entries[targetIndex]
    if (!target) return

    const next = {
      ...histories,
      [pane]: { ...history, index: targetIndex }
    }
    navigationHistoriesRef.current = next
    pendingNavigationTargetsRef.current[pane] = target
    setNavigationHistories(next)

    const opened = await openNavigationEntry(target, pane)
    if (opened) return

    pendingNavigationTargetsRef.current[pane] = null
    setNavigationHistories((current) => {
      const currentHistory = current[pane]
      if (
        currentHistory.index !== targetIndex
        || !sameNavigationEntry(currentHistory.entries[targetIndex], target)
      ) return current
      const reverted = {
        ...current,
        [pane]: { ...currentHistory, index: history.index }
      }
      navigationHistoriesRef.current = reverted
      return reverted
    })
  }, [busy, focusedPane, openNavigationEntry, splitOpen, vault, workspaceMode])

  const openSearchMatch = useCallback((match: ContentMatch) => {
    const query = contentQuery.trim()
    setSearchHighlight(query ? { path: match.path, query, offset: match.offset } : null)
    void openNote(match.path, match.offset)
  }, [contentQuery, openNote])

  const saveActive = useCallback(async () => {
    if (!activeTab || closingRef.current || fileMutationRef.current || saveAsRunningRef.current || pendingTabCloseIdsRef.current.size) return
    const saveKey = pathKey(activeTab.path)
    if (savingPathsRef.current.has(saveKey)) return
    savingPathsRef.current.add(saveKey)
    const requestedBody = latestTabBody(activeTab)
    setBusy(true)
    setError(null)
    try {
      const result = await saveTabBodyWithConflictCheck(activeTab, requestedBody)
      if (!result.saved) {
        if (result.conflictPath && !activeTab.outOfVault && activeTab.mode === 'track' && activeTab.trackState) {
          await invoke('save_track_state', { path: result.conflictPath, trackState: activeTab.trackState })
        }
        const conflictPath = result.conflictPath
        if (conflictPath) setTouchedPaths((prev) => new Set([...prev, conflictPath]))
        setTabs((prev) => prev.map((tab) => (tab.id === activeTab.id ? { ...tab, externalStatus: 'changed' } : tab)))
        if (activeTab.outOfVault) void externalMonitorRef.current?.check([activeTab.path], { force: true })
        else await refreshTree()
        setError(result.message)
        return
      }
      const saved = result.note
      const savedId = tabId(saved.path, activeTab.mode)
      if (!activeTab.outOfVault && activeTab.mode === 'track' && activeTab.trackState) {
        await invoke('save_track_state', { path: activeTab.path, trackState: activeTab.trackState })
      }
      setTabs((prev) =>
        prev.map((tab) =>
          samePath(tab.path, activeTab.path) && (activeTab.mode === 'markdown' || activeTab.mode === 'canvas') && (tab.mode === 'markdown' || tab.mode === 'canvas')
            ? (() => {
                const nextId = tabId(saved.path, tab.mode)
                const latestBody = latestBodiesRef.current.get(tab.id) ?? tab.body
                const nextBody = latestBody === requestedBody ? saved.body : latestBody
                latestBodiesRef.current.delete(tab.id)
                latestBodiesRef.current.set(nextId, nextBody)
                return {
                  ...tab,
                  id: nextId,
                  path: saved.path,
                  body: nextBody,
                  savedBody: saved.body,
                  updatedAt: saved.updatedAt,
                  size: saved.size,
                  externalStatus: undefined,
                  outOfVault: saved.outOfVault
                }
              })()
            : tab.id === activeTab.id
              ? (() => {
                  const latestBody = latestBodiesRef.current.get(activeTab.id) ?? tab.body
                  const nextBody = latestBody === requestedBody ? saved.body : latestBody
                  latestBodiesRef.current.delete(activeTab.id)
                  latestBodiesRef.current.set(savedId, nextBody)
                  return {
                    ...tab,
                    id: savedId,
                    path: saved.path,
                    body: nextBody,
                    savedBody: saved.body,
                    savedTrackState: activeTab.trackState,
                    updatedAt: saved.updatedAt,
                    size: saved.size,
                    externalStatus: undefined,
                    outOfVault: saved.outOfVault
                  }
                })()
            : tab
        )
      )
      setActiveId((current) => (current === activeTab.id ? savedId : current))
      setSplitId((current) => (current === activeTab.id ? savedId : current))
      if (!saved.outOfVault) setTouchedPaths((prev) => new Set([...prev, saved.path]))
      rememberRecentPath(saved.path)
      if (!saved.outOfVault) await refreshTree()
      if (activeTab.mode === 'markdown') setEditorFocusRequest((request) => request + 1)
    } catch (err) {
      setError(String(err))
    } finally {
      savingPathsRef.current.delete(saveKey)
      setBusy(false)
    }
  }, [activeTab, latestTabBody, refreshTree, rememberRecentPath])

  const saveTab = useCallback(async (tab: OpenTab): Promise<boolean> => {
    const current = tabsRef.current.find((item) => item.id === tab.id)
    if (!current || closingRef.current || fileMutationRef.current || saveAsRunningRef.current || pendingTabCloseIdsRef.current.size) return false
    tab = current
    const saveKey = pathKey(tab.path)
    if (savingPathsRef.current.has(saveKey)) return false
    if (tab.externalStatus || externalMonitorRef.current?.isBlocked(tab.path)) return false
    savingPathsRef.current.add(saveKey)
    try {
      const requestedBody = latestTabBody(tab)
      const result = await saveTabBodyWithConflictCheck(tab, requestedBody)
      if (!result.saved) {
        if (result.conflictPath && !tab.outOfVault && tab.mode === 'track' && tab.trackState) {
          await invoke('save_track_state', { path: result.conflictPath, trackState: tab.trackState })
        }
        const conflictPath = result.conflictPath
        if (conflictPath) setTouchedPaths((prev) => new Set([...prev, conflictPath]))
        setTabs((prev) => prev.map((item) => (item.id === tab.id ? { ...item, externalStatus: 'changed' } : item)))
        if (tab.outOfVault) void externalMonitorRef.current?.check([tab.path])
        else await refreshTree()
        setError(result.message)
        return false
      }
      const saved = result.note
      const savedId = tabId(saved.path, tab.mode)
      if (!tab.outOfVault && tab.mode === 'track' && tab.trackState) {
        await invoke('save_track_state', { path: tab.path, trackState: tab.trackState })
      }
      setTabs((prev) =>
        prev.map((item) =>
          samePath(item.path, tab.path) && (tab.mode === 'markdown' || tab.mode === 'canvas') && (item.mode === 'markdown' || item.mode === 'canvas')
            ? (() => {
                const nextId = tabId(saved.path, item.mode)
                const latestBody = latestBodiesRef.current.get(item.id) ?? item.body
                const nextBody = latestBody === requestedBody ? saved.body : latestBody
                latestBodiesRef.current.delete(item.id)
                latestBodiesRef.current.set(nextId, nextBody)
                return {
                  ...item,
                  id: nextId,
                  path: saved.path,
                  body: nextBody,
                  savedBody: saved.body,
                  updatedAt: saved.updatedAt,
                  size: saved.size,
                  externalStatus: undefined,
                  outOfVault: saved.outOfVault
                }
              })()
            : item.id === tab.id
              ? (() => {
                  const latestBody = latestBodiesRef.current.get(tab.id) ?? item.body
                  const nextBody = latestBody === requestedBody ? saved.body : latestBody
                  latestBodiesRef.current.delete(tab.id)
                  latestBodiesRef.current.set(savedId, nextBody)
                  return {
                    ...item,
                    id: savedId,
                    path: saved.path,
                    body: nextBody,
                    savedBody: saved.body,
                    savedTrackState: tab.trackState,
                    updatedAt: saved.updatedAt,
                    size: saved.size,
                    externalStatus: undefined,
                    outOfVault: saved.outOfVault
                  }
                })()
            : item
        )
      )
      setActiveId((current) => (current === tab.id ? savedId : current))
      setSplitId((current) => (current === tab.id ? savedId : current))
      if (!saved.outOfVault) setTouchedPaths((prev) => new Set([...prev, saved.path]))
      rememberRecentPath(saved.path)
      if (!saved.outOfVault) await refreshTree()
      return true
    } finally {
      savingPathsRef.current.delete(saveKey)
    }
  }, [latestTabBody, refreshTree, rememberRecentPath])

  const checkpointNow = useCallback(async () => {
    if (checkpointRunningRef.current || privatePending || !vault?.git.isRepo || vault.git.currentBranch !== 'inuse') return
    const paths = [...touchedPaths]
    if (paths.length === 0) return
    const touched = new Set(paths)
    checkpointRunningRef.current = true
    setBusy(true)
    setError(null)
    try {
      for (const tab of tabs) {
        if (!tab.outOfVault && !tab.externalStatus && !isTabDirty(tab) && tab.mode === 'track' && tab.trackState && hasPath(touched, tab.path)) {
          await invoke('save_track_state', { path: tab.path, trackState: tab.trackState })
        }
      }
      const git = await invoke<GitInfo>('checkpoint_inuse', { paths: uniquePaths(paths) })
      setVault((prev) => (prev ? { ...prev, git } : prev))
      setTouchedPaths((current) => current === touchedPaths ? new Set() : current)
    } catch (err) {
      setError(String(err))
    } finally {
      checkpointRunningRef.current = false
      setBusy(false)
    }
  }, [isTabDirty, privatePending, tabs, touchedPaths, vault])

  const checkpointVaultNow = useCallback(async () => {
    if (checkpointRunningRef.current || !vault?.git.isRepo) return
    checkpointRunningRef.current = true
    setBusy(true)
    setError(null)
    setNotice('Creating checkpoint…')
    try {
      for (const tab of uniqueSaveTargets(tabsRef.current.filter((tab) => (
        !tab.outOfVault && !(privatePending && isPrivateVaultPath(tab.path))
      )))) {
        if (isTabDirty(tab)) {
          // Use the normal save path so the editor's saved baseline advances too.
          if (!(await saveTab(tab))) {
            setNotice(null)
            return
          }
        } else if (!tab.externalStatus && tab.mode === 'track' && tab.trackState) {
          await invoke('save_track_state', { path: tab.path, trackState: tab.trackState })
        }
      }
      const checkpointedPaths = touchedPathsRef.current
      const git = await invoke<GitInfo>('checkpoint_vault')
      setVault((prev) => (prev ? { ...prev, git } : prev))
      // A save during Git's work must remain pending for the next checkpoint.
      setTouchedPaths((current) => current === checkpointedPaths
        ? new Set([...current].filter((path) => privatePending && isPrivateVaultPath(path)))
        : current)
      await refreshTree()
      const message = git.message || 'Checkpoint committed.'
      setNotice(message)
      clearStatusLater('notice', message)
    } catch (err) {
      setNotice(null)
      setError(String(err))
    } finally {
      checkpointRunningRef.current = false
      setBusy(false)
    }
  }, [clearStatusLater, isTabDirty, privatePending, refreshTree, saveTab, vault])

  const toggleToCommitFiles = useCallback(async () => {
    if (!gitHasDirtyFiles || loadingToCommit) return
    if (showToCommit) {
      setShowToCommit(false)
      return
    }
    setLoadingToCommit(true)
    setError(null)
    try {
      const files = await invoke<DirtyGitFile[]>('dirty_git_files')
      setToCommitFiles(files)
      setShowToCommit(true)
    } catch (err) {
      setError(String(err))
    } finally {
      setLoadingToCommit(false)
    }
  }, [gitHasDirtyFiles, loadingToCommit, showToCommit])

  const finalizeBeforeClose = useCallback(async () => {
    const vault = vaultRef.current
    if (vault) {
      writeStoredSession(vault.root, withDeferredPrivateTabs({
        openTabs: tabsRef.current.map((tab) => ({ path: tab.path, mode: tab.mode })),
        activeId: lastMainActiveIdRef.current,
        activePath: tabsRef.current.find((tab) => tab.id === lastMainActiveIdRef.current)?.path ?? null,
        splitOpen: splitOpenRef.current,
        splitPath: splitPathRef.current,
        splitMode: splitModeRef.current,
        expanded: [...expandedRef.current],
        pinnedPaths: [...pinnedPathsRef.current],
        recentPaths: profile.persistRecentFiles ? recentPathsRef.current : [],
        fileQuery: fileQueryRef.current,
        contentUsesFileFilter: contentUsesFileFilterRef.current
      }, deferredPrivateRestoreRef.current?.session))
    }
    const paths = new Set(touchedPathsRef.current)

    if (
      !privatePendingRef.current
      && vault?.git.isRepo
      && vault.git.currentBranch === 'inuse'
      && paths.size > 0
    ) {
      await invoke<GitInfo>('checkpoint_inuse', { paths: uniquePaths([...paths]) })
    }
  }, [])

  const openNewNoteDialog = useCallback(() => {
    if (!vault) return
    setNewNotePath(fileQuery ? `${fileQuery}.md` : 'untitled.md')
    setNewNoteError(null)
    setNewNoteOpen(true)
  }, [fileQuery, vault])

  const createNoteAction = useCallback(async () => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const path = newNotePath.trim()
    if (!path) {
      setNewNoteError('Enter a note path.')
      return
    }
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    setNewNoteError(null)
    try {
      const result = await invoke<CreateNoteResult>('create_note', { path, body: '' })
      const { note } = result
      setTabs((prev) => [
        ...prev.filter((tab) => tab.id !== tabId(note.path, 'markdown')),
        {
          id: tabId(note.path, 'markdown'),
          path: note.path,
          mode: 'markdown',
          body: note.body,
          savedBody: note.body,
          bodyVersion: 0,
          updatedAt: note.updatedAt,
          size: note.size,
          outOfVault: note.outOfVault
        }
      ])
      selectMainTab(tabId(note.path, 'markdown'))
      setJumpOffset(0)
      rememberRecentPath(note.path)
      if (!note.outOfVault) await refreshTree()
      if (!note.outOfVault && result.createdFolder) {
        const message = `Created folder: ${result.createdFolder}`
        setNotice(message)
        clearStatusLater('notice', message)
        setExpanded((prev) => new Set([...prev, ...folderAncestors(result.createdFolder ?? '')]))
      }
      setNewNoteOpen(false)
      setNewNotePath('')
    } catch (err) {
      setNewNoteError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [clearStatusLater, newNotePath, refreshTree, rememberRecentPath, selectMainTab])

  const openSaveAsDialog = useCallback(async () => {
    if (!vault || !activeTab || busy || closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    const sourceId = activeTab.id
    saveAsRunningRef.current = true
    setBusy(true)
    setError(null)
    try {
      const selectedPath = await saveFileDialog({
        title: 'Save As',
        defaultPath: saveAsDefaultPath(vault.root, activeTab.path, activeTab.outOfVault === true),
        filters: saveAsFilters(activeTab.path, activeTab.mode)
      })
      if (!selectedPath) return

      const sourceTab = tabsRef.current.find((tab) => tab.id === sourceId)
      if (!sourceTab) throw new Error('The source note is no longer open.')
      const destinationPath = saveAsRequestPath(vault.root, selectedPath, vault.pathsCaseSensitive)
      if (sourceTab.mode === 'track' && !isMarkdownPath(destinationPath)) {
        throw new Error('Track Changes notes must be saved as .md or .markdown files.')
      }
      const affectedTabs = tabsRef.current.filter((tab) => (
        tab.id === sourceTab.id
        || (isRawSourceMode(sourceTab.mode) && isRawSourceMode(tab.mode) && samePath(tab.path, sourceTab.path))
      ))
      const affectedIds = new Set(affectedTabs.map((tab) => tab.id))
      const body = latestTabBody(sourceTab)
      const note = await invoke<NoteContent>('save_note_as', {
        path: destinationPath,
        body,
        // The backend compares canonical paths, including aliases through symlinks.
        openPaths: tabsRef.current.filter((tab) => !affectedIds.has(tab.id)).map((tab) => tab.path)
      })
      const textOnly = note.outOfVault || !isMarkdownPath(note.path)
      const keepTrackSource = textOnly && sourceTab.mode === 'track'
      const idChanges = new Map(affectedTabs.map((tab) => [
        tab.id, tabId(note.path, textOnly ? 'markdown' : tab.mode)
      ]))

      let trackStateError: string | null = null
      const nextTrackState = !textOnly && sourceTab.trackState
        ? { ...sourceTab.trackState, path: note.path }
        : undefined
      if (sourceTab.mode === 'track' && nextTrackState) {
        try {
          await invoke('save_track_state', { path: note.path, trackState: nextTrackState })
        } catch (err) {
          trackStateError = `The note was saved, but its Track Changes metadata could not be saved: ${String(err)}`
        }
      }

      // Capture any edits made while the write was in flight before remapping IDs.
      const nextBodies = new Map(affectedTabs.map((tab) => [tab.id, latestTabBody(tab)]))
      if (!keepTrackSource) for (const tab of affectedTabs) latestBodiesRef.current.delete(tab.id)
      for (const tab of affectedTabs) {
        latestBodiesRef.current.set(idChanges.get(tab.id)!, nextBodies.get(tab.id)!)
      }
      setTabs((prev) => {
        const seen = new Set<string>()
        const savedTabs = prev.map((tab) => {
          if (!affectedIds.has(tab.id)) return tab
          return {
            ...tab,
            id: idChanges.get(tab.id) ?? tab.id,
            path: note.path,
            mode: textOnly ? 'markdown' as const : tab.mode,
            body: nextBodies.get(tab.id) ?? note.body,
            savedBody: note.body,
            bodyVersion: tab.bodyVersion + 1,
            updatedAt: note.updatedAt,
            size: note.size,
            trackState: textOnly ? undefined : tab.id === sourceTab.id && tab.trackState
              ? { ...tab.trackState, path: note.path } : tab.trackState,
            savedTrackState: textOnly ? undefined : tab.id === sourceTab.id
              ? trackStateError ? null : nextTrackState : tab.savedTrackState,
            externalStatus: undefined,
            outOfVault: note.outOfVault
          }
        }).filter((tab) => {
          if (seen.has(tab.id)) return false
          seen.add(tab.id)
          return true
        })
        // A text export cannot carry Track comments/snapshots. Keep their source
        // tab open, including metadata edits made while the export was saving.
        const trackSource = keepTrackSource ? prev.find((tab) => tab.id === sourceTab.id) : undefined
        return trackSource ? [...savedTabs, trackSource] : savedTabs
      })
      const nextMainId = activeId ? idChanges.get(activeId) ?? activeId : null
      const nextSplitId = splitId ? idChanges.get(splitId) ?? splitId : null
      setActiveId((current) => current ? idChanges.get(current) ?? current : current)
      if (nextSplitId && nextSplitId === nextMainId) closeSplitPane()
      else setSplitId((current) => current ? idChanges.get(current) ?? current : current)
      rememberRecentPath(note.path)
      if (!note.outOfVault) {
        setTouchedPaths((prev) => new Set([...prev, note.path]))
        await refreshTree()
        const folder = parentFolder(note.path)
        if (folder) setExpanded((prev) => new Set([...prev, ...folderAncestors(folder)]))
      }
      if (textOnly || sourceTab.mode === 'markdown') setEditorFocusRequest((request) => request + 1)
      const message = `Saved as ${note.path}`
      setNotice(message)
      clearStatusLater('notice', message)
      if (trackStateError) setError(trackStateError)
    } catch (err) {
      setError(String(err))
    } finally {
      saveAsRunningRef.current = false
      setBusy(false)
    }
  }, [activeId, activeTab, busy, clearStatusLater, closeSplitPane, latestTabBody, refreshTree, rememberRecentPath, splitId, vault])

  const createFolderAction = useCallback(async () => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    if (!vault) return
    const requestedPath = window.prompt('New folder path (relative to the vault)')
    if (requestedPath == null) return
    if (!requestedPath.trim()) {
      setError('Enter a folder path.')
      return
    }
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    try {
      const createdPath = await invoke<string>('create_folder', { path: requestedPath })
      await refreshTree()
      setExpanded((prev) => new Set([...prev, ...folderAncestors(createdPath)]))
      const message = `Created folder: ${createdPath}`
      setNotice(message)
      clearStatusLater('notice', message)
    } catch (err) {
      setError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [clearStatusLater, refreshTree, vault])

  const createFolderForNewNote = useCallback(async () => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const initialPath = parentFolder(newNotePath)
    const requestedPath = window.prompt('New folder path (relative to the vault)', initialPath)
    if (requestedPath == null) return
    if (!requestedPath.trim()) {
      setNewNoteError('Enter a folder path.')
      return
    }
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setNewNoteError(null)
    try {
      const createdPath = await invoke<string>('create_folder', { path: requestedPath })
      await refreshTree()
      setExpanded((prev) => new Set([...prev, ...folderAncestors(createdPath)]))
      setNewNotePath(`${createdPath}/${noteName(newNotePath)}`)
      const message = `Created folder: ${createdPath}`
      setNotice(message)
      clearStatusLater('notice', message)
      window.requestAnimationFrame(() => newNoteInputRef.current?.focus())
    } catch (err) {
      setNewNoteError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [clearStatusLater, newNotePath, refreshTree])

  const renameNoteAction = useCallback(async (oldPath: string) => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const nextPath = window.prompt('Rename note path', oldPath)
    if (!nextPath || nextPath === oldPath) return
    const dirtyTabsForPath = tabs.filter((tab) => samePath(tab.path, oldPath) && isTabDirty(tab))
    if (dirtyTabsForPath.length > 0) {
      const proceed = await confirmAction(`${oldPath} has unsaved changes. Save them before renaming?`)
      if (!proceed) return
    }
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    try {
      const savedBodiesById = new Map<string, string>()
      for (const tab of dirtyTabsForPath) {
        const result = await saveTabBodyWithConflictCheck(tab, latestTabBody(tab))
        if (!result.saved) {
          const conflictPath = result.conflictPath
          if (conflictPath) setTouchedPaths((prev) => new Set([...prev, conflictPath]))
          setError(result.message)
          await refreshTree()
          return
        }
        savedBodiesById.set(tab.id, result.note.body)
      }
      const note = await invoke<NoteContent>('rename_note', { oldPath, newPath: nextPath })
      const renamedBodies = new Map(tabsRef.current.filter((tab) => samePath(tab.path, oldPath))
        .map((tab) => [tab.id, latestTabBody(tab)]))
      for (const tab of tabsRef.current.filter((tab) => samePath(tab.path, oldPath))) {
        latestBodiesRef.current.delete(tab.id)
        latestBodiesRef.current.set(tabId(note.path, tab.mode), renamedBodies.get(tab.id)!)
      }
      setTabs((prev) =>
        prev.map((tab) =>
          samePath(tab.path, oldPath)
            ? (() => {
                const nextId = tabId(note.path, tab.mode)
                const body = renamedBodies.get(tab.id) ?? tab.body
                const savedBody = savedBodiesById.get(tab.id) ?? tab.savedBody
                return {
                ...tab,
                id: nextId,
                path: note.path,
                body,
                savedBody,
                externalStatus: note.body === savedBody ? undefined : 'changed' as const,
                bodyVersion: tab.bodyVersion + 1,
                updatedAt: note.updatedAt,
                size: note.size,
                trackState: tab.trackState ? { ...tab.trackState, path: note.path } : undefined,
                outOfVault: note.outOfVault
              }
              })()
            : tab
        )
      )
      setActiveId((current) => {
        const activeTab = tabs.find((tab) => tab.id === current)
        return activeTab && samePath(activeTab.path, oldPath) ? tabId(note.path, activeTab.mode) : current
      })
      setSplitId((current) => {
        const activeTab = tabs.find((tab) => tab.id === current)
        return activeTab && samePath(activeTab.path, oldPath) ? tabId(note.path, activeTab.mode) : current
      })
      forgetRecentPath(oldPath)
      rememberRecentPath(note.path)
      await refreshTree()
    } catch (err) {
      setError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [confirmAction, forgetRecentPath, isTabDirty, latestTabBody, refreshTree, rememberRecentPath, tabs])

  const removeDeletedPaths = useCallback((isDeleted: (path: string) => boolean) => {
    // Update every listing together, even if refreshing the vault later fails.
    // Ignore searches started before deletion so they cannot restore stale rows.
    contentSearchVersionRef.current += 1
    setTree((prev) => removeTreePaths(prev, isDeleted))
    setPinnedPaths((prev) => new Set([...prev].filter((path) => !isDeleted(path))))
    setRecentPaths((prev) => prev.filter((path) => !isDeleted(path)))
    setContentMatches((prev) => prev.filter((match) => !isDeleted(match.path)))
    setSearchHighlight((prev) => prev && isDeleted(prev.path) ? null : prev)
    setTabs((prev) => {
      const removedIds = new Set(prev.filter((tab) => isDeleted(tab.path)).map((tab) => tab.id))
      const next = prev.filter((tab) => !removedIds.has(tab.id))
      const index = prev.findIndex((tab) => removedIds.has(tab.id))
      const candidates = next.filter((tab) => tab.id !== splitIdRef.current)
      const replacement = candidates[Math.min(index, candidates.length - 1)] ?? null
      setActiveId((current) => current && removedIds.has(current) ? replacement?.id ?? null : current)
      setSplitId((current) => current && removedIds.has(current) ? null : current)
      return next
    })
  }, [])

  const deleteNoteAction = useCallback(async (path: string) => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const affectedDirty = tabsRef.current.some((tab) => samePath(tab.path, path) && isTabDirty(tab))
    if (affectedDirty) {
      const proceedDirty = await confirmAction(`${path} has unsaved changes. Delete it anyway?`)
      if (!proceedDirty) return
    }
    const proceed = await confirmAction(`Delete ${path}?`)
    if (!proceed) return
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    try {
      await invoke('delete_note', { path })
      removeDeletedPaths((candidate) => samePath(candidate, path))
      await refreshTree()
    } catch (err) {
      setError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [confirmAction, isTabDirty, refreshTree, removeDeletedPaths])

  const renameFolderAction = useCallback(async (oldPath: string) => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const nextPath = window.prompt('Rename folder path', oldPath)
    if (!nextPath || nextPath === oldPath) return
    const dirtyTabsInFolder = tabs.filter((tab) => isPathInsideFolder(tab.path, oldPath) && isTabDirty(tab))
    if (dirtyTabsInFolder.length > 0) {
      const proceed = await confirmAction(`Folder ${oldPath} contains open notes with unsaved changes. Save them before renaming?`)
      if (!proceed) return
    }
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    try {
      const savedBodiesById = new Map<string, string>()
      for (const tab of dirtyTabsInFolder) {
        const body = latestTabBody(tab)
        const result = await saveTabBodyWithConflictCheck(tab, body)
        if (!result.saved) {
          const conflictPath = result.conflictPath
          if (conflictPath) setTouchedPaths((prev) => new Set([...prev, conflictPath]))
          setError(result.message)
          await refreshTree()
          return
        }
        savedBodiesById.set(tab.id, result.note.body)
      }
      await invoke('rename_folder', { oldPath, newPath: nextPath })
      const normalizedNextPath = nextPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      const renamedBodies = new Map(tabsRef.current.filter((tab) => isPathInsideFolder(tab.path, oldPath))
        .map((tab) => [tab.id, latestTabBody(tab)]))
      for (const tab of tabsRef.current.filter((tab) => isPathInsideFolder(tab.path, oldPath))) {
        const nextTabPath = `${normalizedNextPath}/${tab.path.slice(oldPath.length + 1)}`
        latestBodiesRef.current.delete(tab.id)
        latestBodiesRef.current.set(tabId(nextTabPath, tab.mode), renamedBodies.get(tab.id)!)
      }
      setTabs((prev) =>
        prev.map((tab) =>
          isPathInsideFolder(tab.path, oldPath)
            ? (() => {
                const nextTabPath = `${normalizedNextPath}/${tab.path.slice(oldPath.length + 1)}`
                const savedBody = savedBodiesById.get(tab.id)
                const body = renamedBodies.get(tab.id) ?? tab.body
                return {
                ...tab,
                path: nextTabPath,
                id: tabId(nextTabPath, tab.mode),
                body,
                savedBody: savedBody ?? tab.savedBody,
                trackState: tab.trackState
                  ? { ...tab.trackState, path: nextTabPath }
                  : undefined
                }
              })()
            : tab
        )
      )
      if (mainTab != null && isPathInsideFolder(mainTab.path, oldPath)) {
        setActiveId(tabId(`${normalizedNextPath}/${mainTab.path.slice(oldPath.length + 1)}`, mainTab.mode))
      }
      setSplitId((current) => {
        const splitTab = tabs.find((tab) => tab.id === current)
        if (!splitTab || !isPathInsideFolder(splitTab.path, oldPath)) return current
        return tabId(`${normalizedNextPath}/${splitTab.path.slice(oldPath.length + 1)}`, splitTab.mode)
      })
      setRecentPaths((prev) =>
        prev.map((path) =>
          isPathInsideFolder(path, oldPath)
            ? `${normalizedNextPath}/${path.slice(oldPath.length + 1)}`
            : path
        )
      )
      await refreshTree()
    } catch (err) {
      setError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [confirmAction, isTabDirty, latestTabBody, mainTab, refreshTree, tabs])

  const deleteFolderAction = useCallback(async (path: string) => {
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('Wait for the current save or close operation before changing files.')
      return
    }
    const affectedDirty = tabsRef.current.some((tab) => isPathInsideFolder(tab.path, path) && isTabDirty(tab))
    if (affectedDirty) {
      const proceedDirty = await confirmAction(`Folder ${path} contains open notes with unsaved changes. Delete anyway?`)
      if (!proceedDirty) return
    }
    const proceed = await confirmAction(`Delete folder ${path} and everything inside it?`)
    if (!proceed) return
    if (closingRef.current || fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) return
    fileMutationRef.current = true
    setBusy(true)
    setError(null)
    try {
      await invoke('delete_folder', { path })
      removeDeletedPaths((candidate) => samePath(candidate, path) || isPathInsideFolder(candidate, path))
      await refreshTree()
    } catch (err) {
      setError(String(err))
    } finally {
      fileMutationRef.current = false
      setBusy(false)
    }
  }, [confirmAction, isTabDirty, refreshTree, removeDeletedPaths])

  const closeTab = useCallback(async (id: string) => {
    if (closingRef.current || pendingTabCloseIdsRef.current.has(id)) return
    const closing = tabsRef.current.find((tab) => tab.id === id)
    if (!closing) return
    if (fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
      setError('A save is still in progress. Wait for it to finish before closing the document.')
      return
    }
    pendingTabCloseIdsRef.current.add(id)
    setBusy(true)
    try {
      if (isTabDirty(closing) || closing.externalStatus || externalMonitorRef.current?.isBlocked(closing.path)) {
        const unchanged = await confirmDiscardTabs([id])
        if (!unchanged || !unchanged()) return
      }
      setTabs((prev) => {
        const index = prev.findIndex((tab) => tab.id === id)
        if (index < 0) return prev
        const next = prev.filter((tab) => tab.id !== id)
        // Only replace the left selection if its document was closed. Never
        // take a replacement from the right pane or change the pane layout.
        const candidates = next.filter((tab) => tab.id !== splitIdRef.current)
        const recentId = activeIdHistoryRef.current.find((candidate) => candidates.some((tab) => tab.id === candidate))
        const replacement = candidates.find((tab) => tab.id === recentId)
          ?? candidates[Math.min(index, candidates.length - 1)]
          ?? null
        setActiveId((current) => current === id ? replacement?.id ?? null : current)
        setSplitId((current) => current === id ? null : current)
        activeIdHistoryRef.current = activeIdHistoryRef.current.filter(
          (candidate) => candidate !== id && next.some((tab) => tab.id === candidate)
        )
        return next
      })
    } finally {
      pendingTabCloseIdsRef.current.delete(id)
      setBusy(false)
    }
  }, [confirmDiscardTabs, isTabDirty])

  const updateTabBody = useCallback((id: string, body: string) => {
    const sourceTab = tabsRef.current.find((tab) => tab.id === id)
    const syncSourceModes = sourceTab?.mode === 'markdown' || sourceTab?.mode === 'canvas'
    const syncedIds = syncSourceModes
      ? tabsRef.current
        .filter((tab) => samePath(tab.path, sourceTab.path) && (tab.mode === 'markdown' || tab.mode === 'canvas'))
        .map((tab) => tab.id)
      : [id]
    for (const syncedId of syncedIds) latestBodiesRef.current.set(syncedId, body)
    setTabs((prev) =>
      prev.map((tab) =>
        syncedIds.includes(tab.id)
          ? {
              ...tab,
              body,
              bodyVersion: body === tab.body ? tab.bodyVersion : tab.bodyVersion + 1
            }
          : tab
      )
    )
  }, [profile.persistRecentFiles])

  const updateTrackState = useCallback((id: string, trackState: TrackState) => {
    const sourceTab = tabsRef.current.find((tab) => tab.id === id)
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === id
          ? {
              ...tab,
              savedTrackState: tab.savedTrackState === undefined ? tab.trackState : tab.savedTrackState,
              trackState
            }
          : tab
      )
    )
    if (!sourceTab?.outOfVault) setTouchedPaths((prev) => new Set([...prev, trackState.path]))
  }, [])

  const togglePinnedPath = useCallback((path: string) => {
    setPinnedPaths((prev) => {
      const next = new Set([...prev].filter((pinnedPath) => !samePath(pinnedPath, path)))
      if (next.size === prev.size) next.add(path)
      return next
    })
  }, [])

  useEffect(() => {
    if (busy || lifecyclePending) return
    const dirtyTabs = uniqueSaveTargets(tabs.filter((tab) => (
      isTabDirty(tab) && !tab.externalStatus && !externalMonitorRef.current?.isBlocked(tab.path)
    )))
    if (dirtyTabs.length === 0) return
    const timer = window.setTimeout(() => {
      for (const tab of dirtyTabs) {
        void saveTab(tab).catch((err) => setError(String(err)))
      }
    }, profile.autosaveDelayMs)
    return () => window.clearTimeout(timer)
  }, [busy, isTabDirty, lifecyclePending, profile.autosaveDelayMs, saveTab, tabs])

  useEffect(() => {
    if (privatePending || !vault?.git.isRepo || vault.git.currentBranch !== 'inuse') return
    if (touchedPaths.size === 0) return
    const timer = window.setTimeout(() => {
      void checkpointNow()
    }, profile.checkpointIntervalMs)
    return () => window.clearTimeout(timer)
  }, [checkpointNow, privatePending, profile.checkpointIntervalMs, touchedPaths, vault])

  useEffect(() => {
    const appWindow = getCurrentWindow()
    let saveTimer: number | null = null

    const scheduleSave = () => {
      if (saveTimer != null) window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(() => {
        void saveWindowPlacement(appWindow)
        saveTimer = null
      }, 250)
    }

    void restoreWindowPlacement(appWindow).catch(() => {
      // Bad saved geometry should not block startup.
    })

    const unlistenMoved = appWindow.onMoved(scheduleSave)
    const unlistenResized = appWindow.onResized(scheduleSave)

    return () => {
      if (saveTimer != null) window.clearTimeout(saveTimer)
      void unlistenMoved.then((unlisten) => unlisten())
      void unlistenResized.then((unlisten) => unlisten())
    }
  }, [])

  useEffect(() => {
    const appWindow = getCurrentWindow()
    const unlistenPromise = appWindow.onCloseRequested(async (event) => {
      event.preventDefault()
      if (closingRef.current || pendingTabCloseIdsRef.current.size > 0) return
      if (fileMutationRef.current || savingPathsRef.current.size || saveAsRunningRef.current) {
        setError('A save is still in progress. Wait for it to finish before closing Bricriu.')
        return
      }
      closingRef.current = true
      setLifecyclePending(true)
      try {
        const ids = tabsRef.current.map((tab) => tab.id)
        const unchanged = await confirmDiscardTabs(ids)
        if (!unchanged) return

        setBusy(true)
        setError(null)
        await saveWindowPlacement(appWindow)
        await finalizeBeforeClose()
        if (!unchanged() || tabsRef.current.length !== ids.length) {
          setError('Documents changed during shutdown. Bricriu was kept open to preserve them.')
          return
        }
        await appWindow.destroy()
      } catch (err) {
        setError(`Close checkpoint failed: ${String(err)}`)
      } finally {
        closingRef.current = false
        setLifecyclePending(false)
        setBusy(false)
      }
    })

    return () => {
      void unlistenPromise.then((unlisten) => unlisten())
    }
  }, [confirmDiscardTabs, finalizeBeforeClose])

  useEffect(() => {
    const onTabKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      const tabForNavigation = activeTab ?? tabs[0]
      if (!tabForNavigation) return
      event.preventDefault()
      event.stopPropagation()
      selectAdjacentTab(tabs, tabForNavigation.id, event.shiftKey ? -1 : 1, selectFocusedTab)
    }
    // Handle tab switching before an editor or the webview can consume the key.
    window.addEventListener('keydown', onTabKeyDown, true)
    return () => window.removeEventListener('keydown', onTabKeyDown, true)
  }, [activeTab, selectFocusedTab, tabs])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()

      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        if (key === 'arrowleft') {
          event.preventDefault()
          void navigateDocumentHistory(-1)
          return
        }
        if (key === 'arrowright') {
          event.preventDefault()
          void navigateDocumentHistory(1)
          return
        }
      }

      if (!(event.ctrlKey || event.metaKey)) return

      if (key === 'o') {
        event.preventDefault()
        void openDocumentDialog()
        return
      }

      if (key === 's') {
        event.preventDefault()
        if (event.shiftKey) openSaveAsDialog()
        else void saveActive()
        return
      }

      if (key === 'n') {
        event.preventDefault()
        if (vault) {
          setWorkspaceMode('notes')
          openNewNoteDialog()
        }
        return
      }

      if (key === 'p') {
        event.preventDefault()
        void printActiveDocument(event.shiftKey ? 'raw' : 'preview')
        return
      }

      if (key === 'a' && activeTab?.mode === 'markdown' && isAppChromeTarget(event.target)) {
        event.preventDefault()
        setEditorFocusRequest((request) => request + 1)
        setEditorSelectAllRequest((request) => request + 1)
        return
      }

      if (key === 'w') {
        event.preventDefault()
        if (activeTab) void closeTab(activeTab.id)
        return
      }

      if (key === 'pagedown' || key === ']') {
        const tabForNavigation = activeTab ?? tabs[0]
        if (tabs.length <= 1 || !tabForNavigation) return
        event.preventDefault()
        selectAdjacentTab(tabs, tabForNavigation.id, event.shiftKey ? -1 : 1, selectFocusedTab)
        return
      }

      if (key === 'pageup' || key === '[') {
        const tabForNavigation = activeTab ?? tabs[0]
        if (tabs.length <= 1 || !tabForNavigation) return
        event.preventDefault()
        selectAdjacentTab(tabs, tabForNavigation.id, -1, selectFocusedTab)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeTab, closeTab, navigateDocumentHistory, openDocumentDialog, openNewNoteDialog, openSaveAsDialog, printActiveDocument, saveActive, selectFocusedTab, tabs, vault])

  useEffect(() => {
    setSearchRevealedFolders(new Set())
  }, [fileQuery])

  const filteredTree = useMemo(
    () => {
      const filtered = filterTree(tree, fileQuery, searchRevealedFolders, pinnedPaths)
      return fileQuery.trim() ? sortSearchTree(filtered, searchSort, fileQuery) : filtered
    },
    [fileQuery, pinnedPaths, searchRevealedFolders, searchSort, tree]
  )

  const newNoteSimilarPaths = useMemo(() => {
    const needle = stripMarkdownExtension(basename(newNotePath.trim()))
      .toLowerCase()
      .trim()
    if (needle.length < 2) return []
    const exactKey = pathKey(newNotePath.trim())
    return collectFilePaths(tree)
      .filter((path) => isMarkdownPath(path) || isTypstPath(path))
      .filter((path) => {
        const name = stripMarkdownExtension(basename(path)).toLowerCase()
        return pathKey(path) === exactKey || name.includes(needle) || needle.includes(name)
      })
      .slice(0, 6)
  }, [newNotePath, tree])

  useEffect(() => {
    // Search expansion is temporary; clearing the query restores the browsing tree.
    setSearchExpanded(new Set(fileQuery.trim() ? collectDirPaths(filteredTree) : []))
  }, [fileQuery, filteredTree])

  const pinnedEntries = useMemo(
    () => collectPinnedFiles(tree, pinnedPaths),
    [pinnedPaths, tree]
  )
  const focusedMarkdownPath = (
    workspaceMode === 'notes'
    && activePath
    && !activeOutOfVault
    && isMarkdownPath(activePath)
  ) ? activePath : null
  const focusedMarkdownEntry = useMemo(
    () => focusedMarkdownPath == null ? null : findFileEntry(tree, focusedMarkdownPath),
    [focusedMarkdownPath, tree]
  )
  const filteredFilePaths = useMemo(() => collectFilePaths(filteredTree), [filteredTree])
  const sortedContentMatches = useMemo(
    () => sortContentMatches(contentMatches, searchSort),
    [contentMatches, searchSort]
  )
  const showingContentSearch = activeSearchView === 'content' && contentQuery.trim().length > 0
  const showingFilenameResults = !showingContentSearch && fileQuery.trim().length > 0 && filteredFilePaths.length > 0

  useEffect(() => {
    if (!vault || !contentQuery.trim()) {
      setContentMatches([])
      setSearchHighlight(null)
      setSearching(false)
      return
    }
    let cancelled = false
    const searchVersion = contentSearchVersionRef.current
    setSearching(true)
    const timer = window.setTimeout(async () => {
      try {
        const matches = await invoke<ContentMatch[]>('search_content', {
          query: contentQuery,
          paths: contentUsesFileFilter ? filteredFilePaths : null,
          sort: searchSort,
          limit: 80
        })
        if (!cancelled && searchVersion === contentSearchVersionRef.current) {
          setContentMatches(matches)
          setError(null)
        }
      } catch (err) {
        if (!cancelled && searchVersion === contentSearchVersionRef.current) setError(String(err))
      } finally {
        if (!cancelled && searchVersion === contentSearchVersionRef.current) setSearching(false)
      }
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [contentQuery, contentUsesFileFilter, filteredFilePaths, searchSort, vault])

  useEffect(() => {
    if (!vault || !activePath || activeTab?.outOfVault || !isMarkdownPath(activePath) || !showBacklinks) {
      setBacklinks([])
      setLoadingBacklinks(false)
      return
    }
    let cancelled = false
    setLoadingBacklinks(true)
    const timer = window.setTimeout(async () => {
      try {
        const matches = await invoke<BacklinkMatch[]>('get_backlinks', {
          path: activePath,
          limit: 120
        })
        if (!cancelled) {
          setBacklinks(matches)
          setError(null)
        }
      } catch (err) {
        if (!cancelled) setError(String(err))
      } finally {
        if (!cancelled) setLoadingBacklinks(false)
      }
    }, 160)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activePath, activeTab?.outOfVault, showBacklinks, tabs, tree, vault])

  const totalFiles = useMemo(() => countFiles(tree), [tree])
  const allFilePaths = useMemo(() => collectFilePaths(tree), [tree])
  const recentClosedPaths = useMemo(
    () => recentPaths.filter((path) => !tabs.some((tab) => samePath(tab.path, path))),
    [recentPaths, tabs]
  )
  const navigationPane: EditorPane = focusedPane === 'split' && splitOpen ? 'split' : 'main'
  const focusedNavigationHistory = navigationHistories[navigationPane]
  const canNavigateBack = (
    workspaceMode === 'notes'
    && !busy
    && focusedNavigationHistory.index > 0
  )
  const canNavigateForward = (
    workspaceMode === 'notes'
    && !busy
    && focusedNavigationHistory.index >= 0
    && focusedNavigationHistory.index < focusedNavigationHistory.entries.length - 1
  )
  const activeIsTypst = !!activeTab && isTypstPath(activeTab.path)
  const previewVisible = showPreview && !!activeTab && !isPlainTextPath(activeTab.path) && !(activeTab.outOfVault && activeIsTypst)
  const backlinksVisible = showBacklinks && !!activeTab
  const auxiliaryPaneCount = Number(previewVisible) + Number(backlinksVisible)
  const editorAreaRatio = previewVisible ? previewSplitRatio : 1
  const auxiliaryPaneRatio = auxiliaryPaneCount > 0
    ? (1 - editorAreaRatio) / auxiliaryPaneCount
    : 0

  useEffect(() => {
    if (!showPreview || !activeTab || activeTab.outOfVault || !isTypstPath(activeTab.path)) return
    const tab = activeTab
    let cancelled = false
    setTypstPreview((current) => ({
      tabId: tab.id,
      format: typstPreviewFormat,
      content: current?.tabId === tab.id && current.format === typstPreviewFormat ? current.content : null,
      loading: true,
      error: null
    }))
    const timer = window.setTimeout(async () => {
      try {
        const preview = await invoke<TypstPreview>('compile_typst_preview', {
          path: tab.path,
          body: tab.body,
          format: typstPreviewFormat
        })
        if (cancelled) return
        setTypstPreview({
          tabId: tab.id,
          format: preview.format,
          content: preview.content,
          loading: false,
          error: null
        })
      } catch (err) {
        if (cancelled) return
        setTypstPreview({
          tabId: tab.id,
          format: typstPreviewFormat,
          content: null,
          loading: false,
          error: String(err)
        })
      }
    }, profile.typstPreviewDebounceMs)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    activeTab?.body,
    activeTab?.id,
    activeTab?.outOfVault,
    activeTab?.path,
    profile.typstPreviewDebounceMs,
    showPreview,
    typstPreviewFormat
  ])

  const resizeSidebarTo = useCallback((clientX: number) => {
    const shell = appShellRef.current
    const shellRect = shell?.getBoundingClientRect()
    const shellWidth = shellRect?.width ?? window.innerWidth
    const shellLeft = shellRect?.left ?? 0
    const maxWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, shellWidth - EDITOR_MIN_WIDTH))
    const nextWidth = clamp(Math.round(clientX - shellLeft), SIDEBAR_MIN_WIDTH, maxWidth)
    setSidebarWidth(nextWidth)
    writeStoredSidebarWidth(nextWidth)
  }, [])

  useEffect(() => {
    const clampSidebarWidthToWindow = () => {
      const shellWidth = appShellRef.current?.getBoundingClientRect().width ?? window.innerWidth
      const maxWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, shellWidth - EDITOR_MIN_WIDTH))
      setSidebarWidth((current) => {
        const next = clamp(current, SIDEBAR_MIN_WIDTH, maxWidth)
        if (next !== current) writeStoredSidebarWidth(next)
        return next
      })
    }
    clampSidebarWidthToWindow()
    window.addEventListener('resize', clampSidebarWidthToWindow)
    return () => window.removeEventListener('resize', clampSidebarWidthToWindow)
  }, [])

  const startSidebarResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('is-resizing-sidebar')
    resizeSidebarTo(event.clientX)
  }, [resizeSidebarTo])

  const handleSidebarResizeKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16
    let nextWidth: number | null = null
    if (event.key === 'ArrowLeft') nextWidth = sidebarWidth - step
    if (event.key === 'ArrowRight') nextWidth = sidebarWidth + step
    if (event.key === 'Home') nextWidth = SIDEBAR_MIN_WIDTH
    if (event.key === 'End') nextWidth = SIDEBAR_MAX_WIDTH
    if (nextWidth == null) return
    event.preventDefault()
    const shellWidth = appShellRef.current?.getBoundingClientRect().width ?? window.innerWidth
    const maxWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, shellWidth - EDITOR_MIN_WIDTH))
    const clampedWidth = clamp(nextWidth, SIDEBAR_MIN_WIDTH, maxWidth)
    setSidebarWidth(clampedWidth)
    writeStoredSidebarWidth(clampedWidth)
  }, [sidebarWidth])

  const resizeEditorSplitTo = useCallback((clientX: number) => {
    const mainRect = mainPaneSlotRef.current?.getBoundingClientRect()
    const splitRect = splitPaneSlotRef.current?.getBoundingClientRect()
    if (!mainRect || !splitRect) return
    const totalWidth = splitRect.right - mainRect.left
    if (totalWidth <= 0) return
    const nextRatio = clamp(
      (clientX - mainRect.left) / totalWidth,
      EDITOR_SPLIT_MIN_RATIO,
      EDITOR_SPLIT_MAX_RATIO
    )
    setEditorSplitRatio(nextRatio)
    writeStoredEditorSplitRatio(nextRatio)
  }, [])

  const startEditorSplitResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('is-resizing-editor-split')
    resizeEditorSplitTo(event.clientX)
  }, [resizeEditorSplitTo])

  const handleEditorSplitResizeKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.04
    let nextRatio: number | null = null
    if (event.key === 'ArrowLeft') nextRatio = editorSplitRatio - step
    if (event.key === 'ArrowRight') nextRatio = editorSplitRatio + step
    if (event.key === 'Home') nextRatio = EDITOR_SPLIT_MIN_RATIO
    if (event.key === 'End') nextRatio = EDITOR_SPLIT_MAX_RATIO
    if (nextRatio == null) return
    event.preventDefault()
    const clampedRatio = clamp(nextRatio, EDITOR_SPLIT_MIN_RATIO, EDITOR_SPLIT_MAX_RATIO)
    setEditorSplitRatio(clampedRatio)
    writeStoredEditorSplitRatio(clampedRatio)
  }, [editorSplitRatio])

  const resizePreviewSplitTo = useCallback((clientX: number) => {
    const workspaceRect = workspaceRef.current?.getBoundingClientRect()
    if (!workspaceRect || workspaceRect.width <= 0) return
    const nextRatio = clamp(
      (clientX - workspaceRect.left) / workspaceRect.width,
      PREVIEW_SPLIT_MIN_RATIO,
      PREVIEW_SPLIT_MAX_RATIO
    )
    setPreviewSplitRatio(nextRatio)
    writeStoredPreviewSplitRatio(nextRatio)
  }, [])

  const startPreviewSplitResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('is-resizing-preview-split')
    resizePreviewSplitTo(event.clientX)
  }, [resizePreviewSplitTo])

  const handlePreviewSplitResizeKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.04
    let nextRatio: number | null = null
    if (event.key === 'ArrowLeft') nextRatio = previewSplitRatio - step
    if (event.key === 'ArrowRight') nextRatio = previewSplitRatio + step
    if (event.key === 'Home') nextRatio = PREVIEW_SPLIT_MIN_RATIO
    if (event.key === 'End') nextRatio = PREVIEW_SPLIT_MAX_RATIO
    if (nextRatio == null) return
    event.preventDefault()
    const clampedRatio = clamp(nextRatio, PREVIEW_SPLIT_MIN_RATIO, PREVIEW_SPLIT_MAX_RATIO)
    setPreviewSplitRatio(clampedRatio)
    writeStoredPreviewSplitRatio(clampedRatio)
  }, [previewSplitRatio])

  const openTabsList = (
    <OpenTabsList
      tabs={tabs}
      activeId={activeTab?.id ?? null}
      pinnedPaths={pinnedPaths}
      isDirty={isTabDirty}
      onSelect={selectFocusedTab}
      onTogglePin={togglePinnedPath}
      onRenameFile={(path) => void renameNoteAction(path)}
      onDeleteFile={(path) => void deleteNoteAction(path)}
    />
  )

  return (
    <>
    <main
      ref={appShellRef}
      className="app-shell"
      style={{ gridTemplateColumns: `${sidebarWidth}px 6px minmax(0, 1fr)` }}
    >
      <aside className="sidebar">
        <header className="vault-header">
          <div className="vault-title">
            <img
              className="app-mark"
              src="/brand/bricriu-squaremark.png"
              alt=""
              aria-hidden="true"
              draggable={false}
            />
            <div className="vault-labels">
              <img
                className="app-wordmark"
                src="/brand/bricriu-wordmark.svg"
                alt="Bricriu"
                draggable={false}
              />
              <span title={vault?.root}>
                {vault ? `${vault.name} — ${vault.root}` : 'No vault open'}
              </span>
            </div>
          </div>
          {vault && (
            <GitBadge
              git={vault.git}
              loadingToCommit={loadingToCommit}
              showToCommit={showToCommit}
              onToggleToCommit={() => void toggleToCommitFiles()}
            />
          )}
          {showToCommit && (
            <div className="to-commit-panel">
              {loadingToCommit ? (
                <span>Loading...</span>
              ) : toCommitFiles.length > 0 ? (
                toCommitFiles.map((file) => (
                  <code key={`${file.status}:${file.path}`}>
                    {file.path}{file.status === 'deleted' ? ' (deleted)' : ''}
                  </code>
                ))
              ) : (
                <span>No dirty files.</span>
              )}
            </div>
          )}
          <form
            className="vault-open"
            onSubmit={(event) => {
              event.preventDefault()
              void openVault()
            }}
          >
            <input
              value={vaultPath}
              onChange={(event) => setVaultPath(event.target.value)}
              placeholder="Vault folder path"
              spellCheck={false}
            />
            <button type="submit" disabled={busy}>
              Open
            </button>
          </form>
        </header>

        <section className="search-panel">
          <div className="sidebar-actions">
            <button
              type="button"
              className="sidebar-checkpoint-button"
              title={vaultCheckpointTitle}
              onClick={() => void checkpointVaultNow()}
              disabled={!vault?.git.isRepo || busy}
            >
              <span className="checkpoint-label-full">Checkpoint</span>
              <span className="checkpoint-label-short">CP</span>
            </button>
            <button type="button" onClick={openNewNoteDialog} disabled={!vault || busy}>
              New note
            </button>
            <button type="button" onClick={() => void createFolderAction()} disabled={!vault || busy}>
              New folder
            </button>
          </div>
          <label>
            <span>File name</span>
            <input
              value={fileQuery}
              onChange={(event) => {
                setActiveSearchView('file')
                setFileQuery(event.target.value)
                if (isPrivateVaultPath(event.target.value.trim())) void requestPrivateVaultUnlock()
              }}
              onFocus={() => setActiveSearchView('file')}
              placeholder="Filter paths"
              spellCheck={false}
            />
          </label>
          <label>
            <span>Content</span>
            <input
              value={contentQuery}
              onChange={(event) => {
                setActiveSearchView('content')
                setContentQuery(event.target.value)
              }}
              onFocus={() => setActiveSearchView('content')}
              placeholder="Search note text"
              spellCheck={false}
            />
          </label>
          <div className="search-options">
            <label className="inline-check">
              <input
                type="checkbox"
                checked={contentUsesFileFilter}
                onChange={(event) => setContentUsesFileFilter(event.target.checked)}
              />
              <span>Search filtered files only</span>
            </label>
            <label className="search-sort">
              <span>Sort results</span>
              <select
                aria-label="Sort search results"
                title="Sort by last-modified date, occurrences, or filename"
                value={searchSort}
                onChange={(event) => setSearchSort(event.target.value as SearchSort)}
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="occurrences">Most occurrences</option>
                <option value="filename">Filename A–Z</option>
              </select>
            </label>
          </div>
        </section>

        <section className="tree-panel">
          <PinnedNotes
            entries={pinnedEntries}
            focusedEntry={focusedMarkdownEntry}
            activePath={activePath}
            onOpen={(path) => void openNote(path)}
            onOpenTrack={(path) => void openTrackNote(path)}
            onTogglePin={togglePinnedPath}
            onRenameFile={(path) => void renameNoteAction(path)}
            onDeleteFile={(path) => void deleteNoteAction(path)}
          />
          {showingContentSearch && contentMatches.length > 0 && (
            <SearchResults
              matches={sortedContentMatches}
              searching={searching}
              activePath={activePath}
              onOpen={openSearchMatch}
            />
          )}
          {!showingFilenameResults && openTabsList}
          {showingContentSearch ? (
            contentMatches.length === 0 && (
              <SearchResults
                matches={sortedContentMatches}
                searching={searching}
                activePath={activePath}
                onOpen={openSearchMatch}
              />
            )
          ) : (
            <FileTree
              entries={filteredTree}
              activePath={activePath}
              expanded={fileQuery.trim() ? searchExpanded : expanded}
              pinnedPaths={pinnedPaths}
              onToggle={(path) => {
                const setTreeExpanded = fileQuery.trim() ? setSearchExpanded : setExpanded
                setTreeExpanded((prev) => {
                  const next = new Set(prev)
                  if (next.has(path)) next.delete(path)
                  else next.add(path)
                  return next
                })
              }}
              onOpen={(path) => void openNote(path)}
              onOpenTrack={(path) => void openTrackNote(path)}
              onTogglePin={togglePinnedPath}
              onRenameFile={(path) => void renameNoteAction(path)}
              onDeleteFile={(path) => void deleteNoteAction(path)}
              onRenameFolder={(path) => void renameFolderAction(path)}
              onDeleteFolder={(path) => void deleteFolderAction(path)}
              onRevealHidden={(path) => {
                setSearchRevealedFolders((prev) => new Set([...prev, path]))
              }}
            />
          )}
          {showingFilenameResults && openTabsList}
        </section>

        <footer className="sidebar-footer">
          <span>{totalFiles} files</span>
          {privatePending && <span>Private .h locked</span>}
          {busy && <span>Working...</span>}
        </footer>
      </aside>

      <div
        className="pane-resizer"
        role="separator"
        aria-label="Resize sidebar"
        aria-orientation="vertical"
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        onPointerDown={startSidebarResize}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          resizeSidebarTo(event.clientX)
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId)
          }
          document.body.classList.remove('is-resizing-sidebar')
        }}
        onPointerCancel={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId)
          }
          document.body.classList.remove('is-resizing-sidebar')
        }}
        onKeyDown={handleSidebarResizeKey}
      />

      <section className="editor-pane">
        <header
          className="editor-header"
          onMouseDown={(event) => {
            const target = event.target as HTMLElement | null
            if (target?.closest('button, input, select, textarea, a, [role="button"]')) return
            event.preventDefault()
            setEditorFocusRequest((request) => request + 1)
          }}
        >
          <div className="editor-header-start">
            <nav className="document-navigation" aria-label="Document history">
              <button
                type="button"
                className="document-navigation-button"
                title="Back (Alt+Left)"
                aria-label="Back to previous document"
                onClick={() => void navigateDocumentHistory(-1)}
                disabled={!canNavigateBack}
              >
                ←
              </button>
              <button
                type="button"
                className="document-navigation-button"
                title="Forward (Alt+Right)"
                aria-label="Forward to next document"
                onClick={() => void navigateDocumentHistory(1)}
                disabled={!canNavigateForward}
              >
                →
              </button>
            </nav>
            <AppMenuBar
              activeTab={activeTab}
              activeIsTypst={activeIsTypst}
              busy={busy}
              canvasDocumentDisplayMode={canvasDocumentDisplayMode}
              checkpointDisabled={activeOutOfVault || !vault?.git.isRepo || busy || (!privatePending && (vault.git.currentBranch !== 'inuse' || touchedPaths.size === 0))}
              checkpointTitle={editorCheckpointTitle}
              profile={profile}
              recentClosedPaths={recentClosedPaths}
              showBacklinks={showBacklinks}
              showPreview={showPreview}
              theme={appearance.selected}
              importedThemeName={appearance.custom?.name ?? null}
              typstPreviewFormat={typstPreviewFormat}
              vaultOpen={!!vault}
              onCheckpoint={() => void (privatePending ? checkpointVaultNow() : checkpointNow())}
              onDeleteCurrent={() => {
                if (activeTab) void deleteNoteAction(activeTab.path)
              }}
              onLinkifyUrls={() => setEditorLinkifyRequest((request) => request + 1)}
              onOpenFile={() => void openDocumentDialog()}
              onOpenRecent={(path) => void openNote(path)}
              onSaveAs={openSaveAsDialog}
              onSetCanvasDocumentDisplay={updateCanvasDocumentDisplayMode}
              onSetTheme={(selected) => updateAppearance({ ...appearance, selected })}
              onImportTheme={importTheme}
              onSetTypstPreviewFormat={setTypstPreviewFormat}
              onToggleBacklinks={() => setShowBacklinks((current) => !current)}
              onToggleHistory={(persistRecentFiles) => updateProfile({ ...profile, persistRecentFiles })}
              onTogglePreview={() => setShowPreview((current) => !current)}
              onExportPreviewPdf={() => void exportPreviewPdf()}
              onPrintPreview={() => printActiveDocument('preview')}
              onPrintRaw={() => printActiveDocument('raw')}
              pathKey={pathKey}
            />
          </div>
          <div className="note-heading">
            <span className="note-path">
              {workspaceMode === 'calendar' ? 'Calendar' : activeTab?.path ?? 'Open a Markdown file'}
            </span>
            {textCountResult && workspaceMode === 'notes' && activeTab?.mode === 'markdown' && (
              <span className="text-count-pill">
                {textCountResult.scope === 'selection' ? 'Selection' : 'Document'}: {formatCount(textCountResult.words)} words, {formatCount(textCountResult.characters)} characters
              </span>
            )}
            {workspaceMode === 'notes' && activeTab?.outOfVault && <span className="outside-pill">Outside vault</span>}
            {workspaceMode === 'calendar' && calendarSaving && <span className="dirty-pill">Saving</span>}
            {workspaceMode === 'notes' && dirty && <span className="dirty-pill">Modified</span>}
            {workspaceMode === 'notes' && activeTab?.externalStatus === 'changed' && <span className="external-pill">Changed on disk</span>}
            {workspaceMode === 'notes' && activeTab?.externalStatus === 'deleted' && <span className="external-pill danger">Deleted on disk</span>}
            {workspaceMode === 'notes' && activeTab?.externalStatus === 'unavailable' && <span className="external-pill danger">Unavailable on disk</span>}
          </div>
          <div className="editor-actions">
            <label className={canvasMarkdownDisplayMode === 'raw' ? 'raw-toggle active' : 'raw-toggle'}>
              <input
                type="checkbox"
                checked={canvasMarkdownDisplayMode === 'raw'}
                onChange={(event) => updateCanvasMarkdownDisplayMode(event.target.checked ? 'raw' : 'summary')}
                disabled={workspaceMode === 'calendar' || activeTab?.mode !== 'markdown'}
              />
              <span>Raw</span>
            </label>
            <button
              type="button"
              className={workspaceMode === 'calendar' ? 'secondary-button active' : 'secondary-button'}
              onClick={() => setWorkspaceMode((mode) => (mode === 'calendar' ? 'notes' : 'calendar'))}
              disabled={!vault}
            >
              Calendar
            </button>
            <button
              type="button"
              className={activeTab?.mode === 'canvas' ? 'secondary-button active' : 'secondary-button'}
              onClick={() => {
                setWorkspaceMode('notes')
                if (activeTab) void openCanvasNote(activeTab.path, focusedPane)
              }}
              disabled={workspaceMode === 'calendar' || !activeTab || activeTab.outOfVault || !isMarkdownPath(activeTab.path)}
            >
              Canvas
            </button>
            <button
              type="button"
              className={activeTab?.mode === 'markdown' ? 'secondary-button active' : 'secondary-button'}
              onClick={() => {
                setWorkspaceMode('notes')
                if (activeTab) void openNote(activeTab.path, null, focusedPane)
              }}
              disabled={workspaceMode === 'calendar' || !activeTab || activeTab.outOfVault || !isMarkdownPath(activeTab.path)}
            >
              Text
            </button>
            <button
              type="button"
              className="secondary-button"
              title="Count words and characters in the selection or document"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setEditorTextCountRequest((request) => request + 1)}
              disabled={workspaceMode === 'calendar' || activeTab?.mode !== 'markdown'}
            >
              Count
            </button>
            <button
              type="button"
              className="secondary-button"
              title="Make selection a bulleted Markdown list"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setEditorBulletListRequest((request) => request + 1)}
              disabled={workspaceMode === 'calendar' || activeTab?.mode !== 'markdown' || isPlainTextPath(activeTab.path)}
            >
              Bullets
            </button>
            <button
              type="button"
              className="secondary-button"
              title="Make selection a numbered Markdown list"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setEditorNumberedListRequest((request) => request + 1)}
              disabled={workspaceMode === 'calendar' || activeTab?.mode !== 'markdown' || isPlainTextPath(activeTab.path)}
            >
              Numbers
            </button>
            {splitOpen && (
              <button
                type="button"
                className="secondary-button"
                onClick={moveMainTabToSplit}
                disabled={lifecyclePending || !mainTab}
              >
                Move right
              </button>
            )}
            <button
              type="button"
              className={splitOpen ? 'secondary-button active' : 'secondary-button'}
              onClick={toggleSplitPane}
              disabled={!vault || workspaceMode === 'calendar'}
            >
              {splitOpen ? 'Close split' : 'Split'}
            </button>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void saveActive()}
              disabled={workspaceMode === 'calendar' || !activeTab || !dirty || busy}
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => void (privatePending ? checkpointVaultNow() : checkpointNow())}
              title={editorCheckpointTitle}
              disabled={activeOutOfVault || !vault?.git.isRepo || busy || (!privatePending && (vault.git.currentBranch !== 'inuse' || touchedPaths.size === 0))}
            >
              Checkpoint
            </button>
          </div>
        </header>

        {workspaceMode === 'notes' && (
          <TabStrip
            tabs={tabs}
            activeId={activeTab?.id ?? null}
            isDirty={isTabDirty}
            onSelect={selectFocusedTab}
            onClose={closeTab}
          />
        )}

        {error && <div className="error-banner">{error}</div>}
        {notice && <div className="notice-banner">{notice}</div>}

        {workspaceMode === 'calendar' && (
          <React.Suspense fallback={<EditorLoading label="Loading Calendar..." />}>
            <CalendarView
              events={calendarEvents}
              saving={calendarSaving}
              onSaveEvents={(events) => void saveCalendarEvents(events)}
            />
          </React.Suspense>
        )}
        <div
          ref={workspaceRef}
          className={`${splitOpen || ((showPreview || showBacklinks) && activeTab) ? 'workspace split' : 'workspace'}${splitOpen ? ' editor-split' : ''}${workspaceMode === 'calendar' ? ' is-hidden-workspace' : ''}`}
          aria-hidden={workspaceMode === 'calendar' ? 'true' : undefined}
        >
          <div
            ref={mainPaneSlotRef}
            className={focusedPane === 'main' ? 'editor-pane-slot active' : 'editor-pane-slot'}
            style={splitOpen || previewVisible
              ? { flex: `${(splitOpen ? editorSplitRatio : 1) * editorAreaRatio} 1 0` }
              : undefined}
            onMouseDown={() => setFocusedPane('main')}
            onFocusCapture={() => setFocusedPane('main')}
          >
            <div className="pane-toolbar">
              <div className="pane-document-picker">
                <span className="pane-file-path" title={mainTab?.path}>
                  {mainTab ? panePathLabel(mainTab.path) : splitOpen ? 'Left pane' : 'No document selected'}
                </span>
                <select
                  className="split-file-select"
                  value={mainTab?.id ?? ''}
                  onChange={(event) => selectMainTab(event.target.value || null)}
                  disabled={mainCandidates.length === 0}
                  aria-label={splitOpen ? 'Left pane document' : 'Document'}
                  title={splitOpen ? 'Left pane document' : 'Document'}
                >
                  <option value="">Choose file</option>
                  {mainCandidates.map((tab) => (
                    <option key={tab.id} value={tab.id}>
                      {tabLabel(tab)}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                aria-label={splitOpen ? 'Close document in left pane' : 'Close document'}
                title="Close document (Ctrl+W / Cmd+W)"
                onClick={() => mainTab && void closeTab(mainTab.id)}
                disabled={lifecyclePending || !mainTab}
              >Close document</button>
              {splitOpen && (
                <button type="button" onClick={closeMainPane} disabled={lifecyclePending || !splitTab} aria-label="Close left pane">Close pane</button>
              )}
            </div>
            {mainTab?.mode === 'track' && mainTab.trackState ? (
              <React.Suspense fallback={<EditorLoading label="Loading Track editor..." />}>
                <TrackChangesEditor
                  key={vault?.root}
                  tabId={mainTab.id}
                  path={mainTab.path}
                  state={mainTab.trackState}
                  disabled={lifecyclePending}
                  onMarkdownChange={updateTabBody}
                  onTrackStateChange={updateTrackState}
                />
              </React.Suspense>
              ) : mainTab?.mode === 'canvas' ? (
                <React.Suspense fallback={<EditorLoading label="Loading Canvas..." />}>
                  <CanvasEditor
                    key={vault?.root}
                    tabId={mainTab.id}
                    sourcePath={mainTab.path}
                    body={mainTab.body}
                    disabled={lifecyclePending || !mainTab}
                    documentDisplayMode={canvasDocumentDisplayMode}
                    notePaths={allFilePaths}
                    onChange={updateTabBody}
                    onOpenWikiLink={(path) => void openNote(path, null, 'main')}
                  />
                </React.Suspense>
              ) : (
                <MarkdownEditor
                  key={vault?.root}
                  activePath={mainTab?.path ?? null}
                  changeId={mainTab?.id ?? null}
                  filePath={mainTab?.path ?? null}
                  body={mainTab?.body ?? ''}
                  disabled={lifecyclePending || !mainTab}
                  notePaths={allFilePaths}
                  canvasMarkdownDisplayMode={canvasMarkdownDisplayMode}
                  searchHighlight={searchHighlight && mainTab?.path != null && samePath(searchHighlight.path, mainTab.path) ? searchHighlight : null}
                  jumpOffset={focusedPane === 'main' ? jumpOffset : null}
                  isActivePane={focusedPane === 'main'}
                  focusRequest={editorFocusRequest}
                  selectAllRequest={editorSelectAllRequest}
                  bulletListRequest={editorBulletListRequest}
                  numberedListRequest={editorNumberedListRequest}
                  linkifyRequest={editorLinkifyRequest}
                  textCountRequest={editorTextCountRequest}
                  onJumpHandled={() => setJumpOffset(null)}
                  onTextCount={setTextCountResult}
                  onChange={updateTabBody}
                  onOpenExternalLink={openExternalLink}
                  onOpenWikiLink={(path) => void openNote(path, null, 'main')}
                  onLoadWikiCompletionBody={loadWikiCompletionBody}
                  onPreviewNavigate={followMarkdownPreview}
                />
            )}
          </div>
          {splitOpen && (
            <div
              className="editor-split-resizer"
              role="separator"
              aria-label="Resize editor panes"
              aria-orientation="vertical"
              aria-valuemin={Math.round(EDITOR_SPLIT_MIN_RATIO * 100)}
              aria-valuemax={Math.round(EDITOR_SPLIT_MAX_RATIO * 100)}
              aria-valuenow={Math.round(editorSplitRatio * 100)}
              tabIndex={0}
              onPointerDown={startEditorSplitResize}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
                resizeEditorSplitTo(event.clientX)
              }}
              onPointerUp={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
                document.body.classList.remove('is-resizing-editor-split')
              }}
              onPointerCancel={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
                document.body.classList.remove('is-resizing-editor-split')
              }}
              onKeyDown={handleEditorSplitResizeKey}
            />
          )}
          {splitOpen && (
            <div
              ref={splitPaneSlotRef}
              className={focusedPane === 'split' ? 'editor-pane-slot active' : 'editor-pane-slot'}
              style={{ flex: `${(1 - editorSplitRatio) * editorAreaRatio} 1 0` }}
              onMouseDown={() => setFocusedPane('split')}
              onFocusCapture={() => setFocusedPane('split')}
            >
              <div className="pane-toolbar">
                <div className="pane-document-picker">
                  <span className="pane-file-path" title={splitTab?.path}>
                    {splitTab ? panePathLabel(splitTab.path) : 'Right pane'}
                  </span>
                  <select
                    className="split-file-select"
                    value={splitTab?.id ?? ''}
                    onChange={(event) => {
                      if (event.target.value) selectTabInPane(event.target.value, 'split')
                      else {
                        setSplitId(null)
                        setFocusedPane('split')
                      }
                    }}
                    disabled={splitCandidates.length === 0}
                    aria-label="Right pane document"
                    title="Right pane document"
                  >
                    <option value="">Choose file</option>
                    {splitCandidates.map((tab) => (
                      <option key={tab.id} value={tab.id}>
                        {tabLabel(tab)}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  aria-label="Close document in right pane"
                  title="Close document (Ctrl+W / Cmd+W)"
                  onClick={() => splitTab && void closeTab(splitTab.id)}
                  disabled={lifecyclePending || !splitTab}
                >Close document</button>
                <button type="button" onClick={closeSplitPane} aria-label="Close right pane">Close pane</button>
              </div>
              {splitTab?.mode === 'track' && splitTab.trackState ? (
                <React.Suspense fallback={<EditorLoading label="Loading Track editor..." />}>
                  <TrackChangesEditor
                    key={vault?.root}
                    tabId={splitTab.id}
                    path={splitTab.path}
                    state={splitTab.trackState}
                    disabled={lifecyclePending}
                    onMarkdownChange={updateTabBody}
                    onTrackStateChange={updateTrackState}
                  />
                </React.Suspense>
                ) : splitTab?.mode === 'canvas' ? (
                  <React.Suspense fallback={<EditorLoading label="Loading Canvas..." />}>
                    <CanvasEditor
                      key={vault?.root}
                      tabId={splitTab.id}
                      sourcePath={splitTab.path}
                      body={splitTab.body}
                      disabled={lifecyclePending || !splitTab}
                      documentDisplayMode={canvasDocumentDisplayMode}
                      notePaths={allFilePaths}
                      onChange={updateTabBody}
                      onOpenWikiLink={(path) => void openNote(path, null, 'split')}
                    />
                  </React.Suspense>
                ) : (
                  <MarkdownEditor
                    key={vault?.root}
                    activePath={splitTab?.path ?? null}
                    changeId={splitTab?.id ?? null}
                    filePath={splitTab?.path ?? null}
                    body={splitTab?.body ?? ''}
                    disabled={lifecyclePending || !splitTab}
                    notePaths={allFilePaths}
                    canvasMarkdownDisplayMode={canvasMarkdownDisplayMode}
                    searchHighlight={searchHighlight && splitTab?.path != null && samePath(searchHighlight.path, splitTab.path) ? searchHighlight : null}
                    jumpOffset={focusedPane === 'split' ? jumpOffset : null}
                    isActivePane={focusedPane === 'split'}
                    focusRequest={editorFocusRequest}
                    selectAllRequest={editorSelectAllRequest}
                    bulletListRequest={editorBulletListRequest}
                    numberedListRequest={editorNumberedListRequest}
                    linkifyRequest={editorLinkifyRequest}
                    textCountRequest={editorTextCountRequest}
                    onJumpHandled={() => setJumpOffset(null)}
                    onTextCount={setTextCountResult}
                    onChange={updateTabBody}
                    onOpenExternalLink={openExternalLink}
                    onOpenWikiLink={(path) => void openNote(path, null, 'split')}
                    onLoadWikiCompletionBody={loadWikiCompletionBody}
                    onPreviewNavigate={followMarkdownPreview}
                  />
              )}
            </div>
          )}
          {previewVisible && (
            <div
              className="preview-split-resizer"
              role="separator"
              aria-label="Resize document and preview"
              aria-orientation="vertical"
              aria-valuemin={Math.round(PREVIEW_SPLIT_MIN_RATIO * 100)}
              aria-valuemax={Math.round(PREVIEW_SPLIT_MAX_RATIO * 100)}
              aria-valuenow={Math.round(previewSplitRatio * 100)}
              tabIndex={0}
              onPointerDown={startPreviewSplitResize}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
                resizePreviewSplitTo(event.clientX)
              }}
              onPointerUp={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
                document.body.classList.remove('is-resizing-preview-split')
              }}
              onPointerCancel={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
                document.body.classList.remove('is-resizing-preview-split')
              }}
              onKeyDown={handlePreviewSplitResizeKey}
            />
          )}
          {previewVisible && activeTab && (
            <div className="auxiliary-pane-slot preview-pane-slot" style={{ flex: `${auxiliaryPaneRatio} 1 0` }}>
              <button
                type="button"
                className="preview-close-button"
                aria-label="Close preview"
                title="Close preview"
                onClick={() => setShowPreview(false)}
              >
                <span aria-hidden="true">×</span>
              </button>
              {activeIsTypst ? (
                <TypstPreviewPane preview={typstPreview?.tabId === activeTab.id ? typstPreview : null} />
              ) : (
                <React.Suspense fallback={<EditorLoading label="Loading Preview..." />}>
                  <MarkdownPreview
                    body={activeTab.body}
                    version={activeTab.bodyVersion}
                    notePaths={allFilePaths}
                    sourcePath={activeTab.path}
                    followRequest={profile.markdownPreviewFollowCursor && previewFollowRequest?.tabId === activeTab.id ? previewFollowRequest : null}
                    onOpenWikiLink={(path) => void openNote(path, null, focusedPane)}
                  />
                </React.Suspense>
              )}
            </div>
          )}
          {backlinksVisible && activeTab && (
            <div
              className="auxiliary-pane-slot"
              style={previewVisible ? { flex: `${auxiliaryPaneRatio} 1 0` } : undefined}
            >
              <BacklinksPanel
                activePath={activeTab.path}
                backlinks={backlinks}
                loading={loadingBacklinks}
                onOpen={(match) => void openNote(match.path, match.offset, focusedPane)}
              />
            </div>
          )}
        </div>
      </section>
      {activeTab && workspaceMode === 'notes' && (
        <div className="print-root" aria-hidden="true">
          <article className="print-document print-raw-document">
            <header className="print-document-header">
              <h1>{activeTab.path}</h1>
              <span>Raw Markdown</span>
            </header>
            <pre>{activePrintBody}</pre>
          </article>
          <div className="print-document print-preview-document">
            {activeIsTypst ? (
              <TypstPreviewPane preview={typstPreview?.tabId === activeTab.id ? typstPreview : null} />
            ) : (
              <React.Suspense fallback={<div className="preview-status">Loading preview...</div>}>
                <MarkdownPreview
                  body={activePrintBody}
                  version={activeTab.bodyVersion}
                  notePaths={allFilePaths}
                  sourcePath={activeTab.path}
                  onOpenWikiLink={() => undefined}
                />
              </React.Suspense>
            )}
          </div>
        </div>
      )}
    </main>
    {newNoteOpen && (
      <div className="modal-backdrop" role="presentation" onMouseDown={() => setNewNoteOpen(false)}>
        <form
          className="new-note-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-note-title"
          onMouseDown={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault()
            void createNoteAction()
          }}
        >
          <header>
            <strong id="new-note-title">New note</strong>
            <button type="button" className="icon-button" onClick={() => setNewNoteOpen(false)} aria-label="Close new note dialog">
              x
            </button>
          </header>
          <label>
            <span>Path</span>
            <input
              ref={newNoteInputRef}
              value={newNotePath}
              onChange={(event) => {
                setNewNotePath(event.target.value)
                setNewNoteError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setNewNoteOpen(false)
                }
              }}
              placeholder="untitled.md"
              spellCheck={false}
            />
          </label>
          {newNoteError && <div className="dialog-error">{newNoteError}</div>}
          {newNoteSimilarPaths.length > 0 && (
            <div className="similar-notes">
              <span>Similar existing notes</span>
              <ul>
                {newNoteSimilarPaths.map((path) => (
                  <li key={pathKey(path)}>{path}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="dialog-actions">
            <button type="button" className="secondary-button" onClick={() => void createFolderForNewNote()} disabled={busy}>
              New folder
            </button>
            <button type="button" className="secondary-button" onClick={() => setNewNoteOpen(false)} disabled={busy}>
              Cancel
            </button>
            <button type="submit" disabled={busy}>
              Create
            </button>
          </div>
        </form>
      </div>
    )}
    {privatePasswordOpen && (
      <div className="modal-backdrop" role="presentation">
        <form
          className="new-note-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="private-password-title"
          onSubmit={(event) => {
            event.preventDefault()
            void unlockPrivateVault()
          }}
        >
          <header>
            <strong id="private-password-title">Unlock private notes</strong>
            <button
              type="button"
              className="icon-button"
              onClick={cancelPrivateVaultUnlock}
              disabled={privatePasswordBusy}
              aria-label="Cancel private vault unlock"
            >
              x
            </button>
          </header>
          <p>
            This vault contains <code>.h</code> or <code>.h.zip</code>. Enter its password to
            decrypt the private notes.
          </p>
          <label>
            <span>Password</span>
            <input
              type="password"
              value={privatePassword}
              onChange={(event) => {
                setPrivatePassword(event.target.value)
                setPrivatePasswordError(null)
              }}
              autoFocus
              autoComplete="current-password"
            />
          </label>
          {privatePasswordError && <div className="dialog-error">{privatePasswordError}</div>}
          <div className="dialog-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={cancelPrivateVaultUnlock}
              disabled={privatePasswordBusy}
            >
              Cancel
            </button>
            <button type="submit" disabled={privatePasswordBusy || !privatePassword}>
              Unlock
            </button>
          </div>
        </form>
      </div>
    )}
    </>
  )
}

function BacklinksPanel({
  activePath,
  backlinks,
  loading,
  onOpen
}: {
  activePath: string
  backlinks: BacklinkMatch[]
  loading: boolean
  onOpen: (match: BacklinkMatch) => void
}): JSX.Element {
  return (
    <aside className="backlinks-pane">
      <header className="backlinks-header">
        <strong>Backlinks</strong>
        <span>{loading ? 'Scanning...' : `${backlinks.length} found`}</span>
      </header>
      {backlinks.length === 0 ? (
        <div className="empty-list">
          {loading ? 'Scanning for links...' : `No notes link to ${basename(activePath)}`}
        </div>
      ) : (
        <div className="backlinks-list">
          {backlinks.map((match, index) => (
            <button
              key={`${match.path}:${match.lineNumber}:${index}`}
              type="button"
              className="backlink-row"
              onClick={() => onOpen(match)}
              title={`${match.path}:${match.lineNumber}`}
            >
              <span className="backlink-path">{match.path}</span>
              <span className="backlink-line">{match.lineNumber}</span>
              <span className="backlink-text">{match.lineText}</span>
            </button>
          ))}
        </div>
      )}
    </aside>
  )
}

function TypstPreviewPane({ preview }: { preview: TypstPreviewState | null }): JSX.Element {
  const hasContent = !!preview?.content
  return (
    <article className="preview-pane typst-preview-pane">
      {preview?.error && <pre className="preview-error">{preview.error}</pre>}
      {preview?.content && !preview.error && (
        preview.format === 'html' ? (
          <iframe
            className="typst-html-preview-frame"
            sandbox=""
            title="Typst HTML preview"
            srcDoc={preview.content}
          />
        ) : (
          <div
            className="typst-preview-frame"
            dangerouslySetInnerHTML={{ __html: preview.content }}
          />
        )
      )}
      {preview?.loading && !hasContent && !preview.error && (
        <div className="preview-status">Compiling...</div>
      )}
      {!preview?.loading && !preview?.error && !hasContent && (
        <div className="preview-status">No Typst preview yet.</div>
      )}
    </article>
  )
}

function EditorLoading({ label }: { label: string }): JSX.Element {
  return (
    <div className="editor-host">
      <div className="empty-editor">
        <strong>{label}</strong>
      </div>
    </div>
  )
}

function AppMenuBar({
  activeTab,
  activeIsTypst,
  busy,
  canvasDocumentDisplayMode,
  checkpointDisabled,
  checkpointTitle,
  profile,
  recentClosedPaths,
  showBacklinks,
  showPreview,
  theme,
  importedThemeName,
  typstPreviewFormat,
  vaultOpen,
  onCheckpoint,
  onDeleteCurrent,
  onLinkifyUrls,
  onOpenFile,
  onOpenRecent,
  onSaveAs,
  onSetCanvasDocumentDisplay,
  onSetTheme,
  onImportTheme,
  onSetTypstPreviewFormat,
  onToggleBacklinks,
  onToggleHistory,
  onTogglePreview,
  onExportPreviewPdf,
  onPrintPreview,
  onPrintRaw,
  pathKey
}: {
  activeTab: OpenTab | null
  activeIsTypst: boolean
  busy: boolean
  canvasDocumentDisplayMode: CanvasDocumentDisplayMode
  checkpointDisabled: boolean
  checkpointTitle: string
  profile: AppProfile
  recentClosedPaths: string[]
  showBacklinks: boolean
  showPreview: boolean
  theme: AppTheme
  importedThemeName: string | null
  typstPreviewFormat: TypstPreviewFormat
  vaultOpen: boolean
  onCheckpoint: () => void
  onDeleteCurrent: () => void
  onLinkifyUrls: () => void
  onOpenFile: () => void
  onOpenRecent: (path: string) => void
  onSaveAs: () => void
  onSetCanvasDocumentDisplay: (mode: CanvasDocumentDisplayMode) => void
  onSetTheme: (theme: AppTheme) => void
  onImportTheme: (file: File) => Promise<void>
  onSetTypstPreviewFormat: React.Dispatch<React.SetStateAction<TypstPreviewFormat>>
  onToggleBacklinks: () => void
  onToggleHistory: (persistRecentFiles: boolean) => void
  onTogglePreview: () => void
  onExportPreviewPdf: () => void
  onPrintPreview: () => void
  onPrintRaw: () => void
  pathKey: (path: string) => string
}): JSX.Element {
  const activeIsMarkdown = !!activeTab && isMarkdownPath(activeTab.path)
  const activeCanLinkify = activeIsMarkdown && activeTab?.mode === 'markdown'
  const activeOutOfVault = activeTab?.outOfVault === true
  const [openMenu, setOpenMenu] = useState<'file' | 'edit' | 'view' | 'options' | null>(null)
  const menuRef = useRef<HTMLElement | null>(null)
  const themeFileRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!openMenu) return

    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (target && menuRef.current?.contains(target)) return
      setOpenMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenu(null)
    }

    document.addEventListener('pointerdown', closeOnOutsidePointer, true)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [openMenu])

  const toggleMenu = (menu: 'file' | 'edit' | 'view' | 'options') => {
    setOpenMenu((current) => (current === menu ? null : menu))
  }

  return (
    <nav ref={menuRef} className="app-menu-bar" aria-label="Application menu">
      <details className="app-menu" open={openMenu === 'file'}>
        <summary onClick={(event) => {
          event.preventDefault()
          toggleMenu('file')
        }}>File</summary>
        <div className="app-menu-popover">
          <button
            type="button"
            title="Ctrl+O"
            onClick={() => {
              setOpenMenu(null)
              onOpenFile()
            }}
            disabled={!vaultOpen || busy}
          >
            Open file...
          </button>
          <button
            type="button"
            title="Ctrl+Shift+S"
            onClick={() => {
              setOpenMenu(null)
              onSaveAs()
            }}
            disabled={!activeTab || busy}
          >
            Save As...
          </button>
          <label className="app-menu-field">
            <span>Recent</span>
            <select
              value=""
              onChange={(event) => {
                const path = event.target.value
                event.currentTarget.value = ''
                if (path) onOpenRecent(path)
              }}
              disabled={!vaultOpen || recentClosedPaths.length === 0}
            >
              <option value="">Open recent...</option>
              {recentClosedPaths.map((path) => (
                <option key={pathKey(path)} value={path}>{path}</option>
              ))}
            </select>
          </label>
          <label className="app-menu-check">
            <input
              type="checkbox"
              checked={profile.persistRecentFiles}
              onChange={(event) => onToggleHistory(event.target.checked)}
            />
            <span>Persist recent files</span>
          </label>
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null)
              onDeleteCurrent()
            }}
            disabled={!activeTab || activeOutOfVault || busy}
          >
            Delete current file
          </button>
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null)
              onPrintRaw()
            }}
            disabled={!activeTab || busy}
          >
            Print raw text
          </button>
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null)
              onPrintPreview()
            }}
            disabled={!activeTab || isPlainTextPath(activeTab.path) || (activeOutOfVault && activeIsTypst) || busy}
          >
            Print preview / PDF
          </button>
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null)
              onExportPreviewPdf()
            }}
            disabled={!activeTab || isPlainTextPath(activeTab.path) || activeOutOfVault || busy}
          >
            Export PDF
          </button>
        </div>
      </details>

      <details className="app-menu" open={openMenu === 'edit'}>
        <summary onClick={(event) => {
          event.preventDefault()
          toggleMenu('edit')
        }}>Edit</summary>
        <div className="app-menu-popover">
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null)
              onLinkifyUrls()
            }}
            disabled={!activeCanLinkify || busy}
          >
            Toggle URL links in selection (Ctrl+L)
          </button>
        </div>
      </details>

      <details className="app-menu" open={openMenu === 'view'}>
        <summary onClick={(event) => {
          event.preventDefault()
          toggleMenu('view')
        }}>View</summary>
        <div className="app-menu-popover">
          <label className="app-menu-check">
            <input type="checkbox" checked={showPreview} onChange={onTogglePreview} disabled={!activeTab || isPlainTextPath(activeTab.path) || (activeOutOfVault && activeIsTypst)} />
            <span>Preview</span>
          </label>
          <label className="app-menu-check">
            <input type="checkbox" checked={showBacklinks} onChange={onToggleBacklinks} disabled={!activeIsMarkdown || activeOutOfVault} />
            <span>Backlinks</span>
          </label>
          {activeIsTypst && showPreview && (
            <label className="app-menu-field">
              <span>Typst preview</span>
              <select
                value={typstPreviewFormat}
                onChange={(event) => onSetTypstPreviewFormat(event.target.value as TypstPreviewFormat)}
              >
                <option value="svg">SVG</option>
                <option value="html">HTML</option>
              </select>
            </label>
          )}
        </div>
      </details>

      <details className="app-menu" open={openMenu === 'options'}>
        <summary onClick={(event) => {
          event.preventDefault()
          toggleMenu('options')
        }}>Options</summary>
        <div className="app-menu-popover">
          <label className="app-menu-field">
            <span>Theme</span>
            <select
              aria-label="Theme"
              value={theme}
              onChange={(event) => onSetTheme(event.target.value as AppTheme)}
            >
              <option value="classic">Classic</option>
              <option value="bright">Bright contrast</option>
              <option value="dark">Dark — VS Code Dark+</option>
              {importedThemeName && <option value="custom">Imported: {importedThemeName}</option>}
            </select>
          </label>
          <input
            ref={themeFileRef}
            type="file"
            accept=".css,.json,.jsonc"
            aria-label="Import theme file"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void onImportTheme(file)
            }}
          />
          <button type="button" onClick={() => themeFileRef.current?.click()}>
            Import theme…
          </button>
          <label className="app-menu-field">
            <span>Canvas document</span>
            <select
              value={canvasDocumentDisplayMode}
              onChange={(event) => onSetCanvasDocumentDisplay(event.target.value as CanvasDocumentDisplayMode)}
              disabled={activeTab?.mode !== 'canvas'}
            >
              <option value="node">Node</option>
              <option value="panel">Panel</option>
            </select>
          </label>
          <button type="button" onClick={onCheckpoint} disabled={checkpointDisabled} title={checkpointTitle}>
            Checkpoint
          </button>
        </div>
      </details>
    </nav>
  )
}

function MarkdownEditor({
  activePath,
  changeId,
  filePath,
  body,
  disabled,
  notePaths,
  canvasMarkdownDisplayMode,
  searchHighlight,
  jumpOffset,
  isActivePane,
  focusRequest,
  selectAllRequest,
  bulletListRequest,
  numberedListRequest,
  linkifyRequest,
  textCountRequest,
  onJumpHandled,
  onTextCount,
  onChange,
  onOpenExternalLink,
  onOpenWikiLink,
  onLoadWikiCompletionBody,
  onPreviewNavigate
}: {
  activePath: string | null
  changeId: string | null
  filePath: string | null
  body: string
  disabled: boolean
  notePaths: string[]
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode
  searchHighlight: SearchHighlight | null
  jumpOffset: number | null
  isActivePane: boolean
  focusRequest: number
  selectAllRequest: number
  bulletListRequest: number
  numberedListRequest: number
  linkifyRequest: number
  textCountRequest: number
  onJumpHandled: () => void
  onTextCount: (result: TextCountResult) => void
  onChange: (path: string, body: string) => void
  onOpenExternalLink: (url: string) => void
  onOpenWikiLink: (path: string) => void
  onLoadWikiCompletionBody: (path: string) => Promise<string | null>
  onPreviewNavigate: (tabId: string, line: number) => void
}): JSX.Element {
  type ColorMenuState = {
    x: number
    y: number
    colorOpen: boolean
    colorValue: string
    message: string | null
    selectionRanges: Array<{ from: number; to: number }>
  }

  const hostRef = useRef<HTMLDivElement | null>(null)
  const colorInputRef = useRef<HTMLInputElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const editableRef = useRef<Compartment | null>(null)
  const languageRef = useRef<Compartment | null>(null)
  const markdownToolsRef = useRef<Compartment | null>(null)
  const spellcheckRef = useRef<Compartment | null>(null)
  const pathRef = useRef<string | null>(activePath)
  const changeIdRef = useRef<string | null>(changeId)
  const statesRef = useRef<Map<string, EditorState>>(new Map())
  const scrollSnapshotsRef = useRef<Map<string, ReturnType<EditorView['scrollSnapshot']>>>(new Map())
  const scrollPositionsRef = useRef<Map<string, { top: number; left: number }>>(new Map())
  const pendingEditorEchoesRef = useRef<Map<string, string[]>>(new Map())
  const baseExtensionsRef = useRef<Extension[] | null>(null)
  const onChangeRef = useRef(onChange)
  const notePathsRef = useRef(notePaths)
  const canvasMarkdownDisplayModeRef = useRef(canvasMarkdownDisplayMode)
  const searchHighlightRef = useRef<SearchHighlight | null>(searchHighlight)
  const onOpenExternalLinkRef = useRef(onOpenExternalLink)
  const onOpenWikiLinkRef = useRef(onOpenWikiLink)
  const onLoadWikiCompletionBodyRef = useRef(onLoadWikiCompletionBody)
  const onPreviewNavigateRef = useRef(onPreviewNavigate)
  const handledFocusRequestRef = useRef(0)
  const handledSelectAllRequestRef = useRef(selectAllRequest)
  const handledBulletListRequestRef = useRef(bulletListRequest)
  const handledNumberedListRequestRef = useRef(numberedListRequest)
  const handledLinkifyRequestRef = useRef(linkifyRequest)
  const handledTextCountRequestRef = useRef(textCountRequest)
  const [colorMenu, setColorMenu] = useState<ColorMenuState | null>(null)

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    onPreviewNavigateRef.current = onPreviewNavigate
  }, [onPreviewNavigate])

  useEffect(() => {
    changeIdRef.current = changeId
  }, [changeId])

  useEffect(() => {
    notePathsRef.current = notePaths
  }, [notePaths])

  useEffect(() => {
    canvasMarkdownDisplayModeRef.current = canvasMarkdownDisplayMode
  }, [canvasMarkdownDisplayMode])

  useEffect(() => {
    searchHighlightRef.current = searchHighlight
    viewRef.current?.dispatch({})
  }, [searchHighlight])

  useEffect(() => {
    onOpenExternalLinkRef.current = onOpenExternalLink
  }, [onOpenExternalLink])

  useEffect(() => {
    onOpenWikiLinkRef.current = onOpenWikiLink
  }, [onOpenWikiLink])

  useEffect(() => {
    onLoadWikiCompletionBodyRef.current = onLoadWikiCompletionBody
  }, [onLoadWikiCompletionBody])

  useEffect(() => {
    if (!colorMenu) return
    const close = () => setColorMenu(null)
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', closeOnEscape)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('scroll', close, true)
    }
  }, [colorMenu])

  useEffect(() => {
    if (!colorMenu?.colorOpen) return
    window.requestAnimationFrame(() => {
      colorInputRef.current?.focus()
      colorInputRef.current?.select()
    })
  }, [colorMenu?.colorOpen])

  const openColorMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!event.shiftKey || isPlainTextPath(filePath)) return
    const view = viewRef.current
    if (!view || disabled) return
    event.preventDefault()
    event.stopPropagation()
    setColorMenu({
      x: event.clientX,
      y: event.clientY,
      colorOpen: false,
      colorValue: 'red',
      message: null,
      selectionRanges: view.state.selection.ranges
        .filter((range) => !range.empty)
        .map((range) => ({ from: range.from, to: range.to }))
    })
  }, [disabled, filePath])

  const preserveSelectionForColorMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!event.shiftKey || event.button !== 2 || isPlainTextPath(filePath)) return
    event.preventDefault()
    event.stopPropagation()
  }, [filePath])

  const applyColorValueToSelection = useCallback((rawColor: string) => {
    const view = viewRef.current
    if (!view || !colorMenu || disabled) return
    const color = rawColor.trim()
    if (colorMenu.selectionRanges.length === 0) {
      setColorMenu((current) => current ? { ...current, message: 'No selection.' } : current)
      return
    }
    if (!isSafeEditorColor(color)) {
      setColorMenu((current) => current ? { ...current, message: 'Wrong color name.' } : current)
      return
    }
    const changes = buildApplyColorChanges(view.state.doc.toString(), colorMenu.selectionRanges, color)
    if (changes === 'crosses-color-markup') {
      setColorMenu((current) => current ? { ...current, message: 'Selection crosses color markup.' } : current)
      return
    }
    view.dispatch({ changes })
    view.focus()
    setColorMenu((current) => current ? { ...current, message: `Applied ${color}.` } : current)
  }, [colorMenu, disabled])

  const applyColorToSelection = useCallback(() => {
    applyColorValueToSelection(colorMenu?.colorValue ?? '')
  }, [applyColorValueToSelection, colorMenu?.colorValue])

  useEffect(() => {
    const host = hostRef.current
    if (!host || viewRef.current) return

    const editable = new Compartment()
    const language = new Compartment()
    const markdownTools = new Compartment()
    const spellcheck = new Compartment()
    editableRef.current = editable
    languageRef.current = language
    markdownToolsRef.current = markdownTools
    spellcheckRef.current = spellcheck

    const markdownCommand = (command: (view: EditorView) => boolean) => (view: EditorView) => (
      !isPlainTextPath(pathRef.current) && command(view)
    )

    const extensions: Extension[] = [
      language.of(markdown()),
      history({ minDepth: 10000, newGroupDelay: 500 }),
      editorDocumentVersion,
      drawSelection(),
      lineNumbers(),
      highlightActiveLine(),
      syntaxHighlighting(notesHighlightStyle, { fallback: true }),
      markdownTools.of(noteMarkdownTools(
        notePathsRef,
        pathRef,
        canvasMarkdownDisplayModeRef,
        searchHighlightRef,
        onOpenExternalLinkRef,
        onOpenWikiLinkRef,
        onLoadWikiCompletionBodyRef
      )),
      spellcheck.of([]),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        spellcheck: 'false',
        writingsuggestions: 'false',
        autocorrect: 'off',
        autocapitalize: 'off'
      }),
      EditorView.theme({
        '&': {
          height: '100%',
          fontSize: '15px'
        },
        '.cm-scroller': {
          fontFamily: 'var(--font-mono)',
          lineHeight: '1.62'
        },
        '.cm-content': {
          padding: '22px 28px 48px',
          caretColor: 'var(--accent)'
        },
        '.cm-cursor, .cm-dropCursor': {
          borderLeftColor: 'var(--accent)'
        },
        '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
          backgroundColor: 'var(--selection)'
        },
        '.cm-content ::selection': {
          backgroundColor: 'var(--selection)'
        },
        '.cm-gutters': {
          backgroundColor: 'var(--cm-gutter-bg)',
          borderRight: '1px solid var(--cm-gutter-line)',
          color: 'var(--cm-gutter-text)'
        },
        '.cm-activeLine': {
          backgroundColor: 'var(--cm-active-line)'
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'var(--cm-active-line)',
          color: 'var(--cm-active-gutter-text)'
        },
        '&.cm-focused': {
          outline: 'none'
        }
      }),
      keymap.of([
        // Let the app handle document history without moving the saved cursor first.
        { key: 'Alt-ArrowLeft', run: () => true, shift: () => true },
        { key: 'Alt-ArrowRight', run: () => true, shift: () => true },
        { key: 'Tab', run: markdownCommand(indentMarkdownList) },
        { key: 'Shift-Tab', run: markdownCommand(outdentMarkdownList) },
        { key: 'Enter', run: markdownCommand(continueMarkdownList) },
        {
          key: 'Ctrl-Space',
          run: startCompletion
        },
        {
          key: 'Mod-l',
          run: (view) => !!pathRef.current && isMarkdownPath(pathRef.current) && toggleHttpLink(view),
          preventDefault: true
        },
        { key: 'Ctrl-b', run: markdownCommand(toggleMarkdownBold), preventDefault: true },
        { key: 'Ctrl-i', run: markdownCommand(toggleMarkdownItalic), preventDefault: true },
        { key: 'Ctrl-Shift-8', run: markdownCommand((view) => formatMarkdownListSelection(view, 'bullet')), preventDefault: true },
        { key: 'Ctrl-Shift-7', run: markdownCommand((view) => formatMarkdownListSelection(view, 'numbered')), preventDefault: true },
        { key: 'Ctrl-Enter', run: markdownCommand(calculateMarkdownLine), preventDefault: true },
        { key: 'Mod-z', run: undoAndKeepEditorFocus, preventDefault: true, stopPropagation: true },
        { key: 'Mod-y', run: redoAndKeepEditorFocus, preventDefault: true, stopPropagation: true },
        { key: 'Mod-Shift-z', run: redoAndKeepEditorFocus, preventDefault: true, stopPropagation: true },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap
      ]),
      editable.of(EditorView.editable.of(!disabled)),
      EditorView.domEventHandlers({
        click(event, view) {
          const path = pathRef.current
          const id = changeIdRef.current
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey
            || !path || !id || !isMarkdownPath(path) || !view.contentDOM.contains(event.target as Node)) return false
          // click runs after CodeMirror has placed the caret, including when a
          // repeated click leaves the selection unchanged. Keep editor focus.
          onPreviewNavigateRef.current(id, view.state.doc.lineAt(view.state.selection.main.head).number - 1)
          return false
        }
      }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return
        if (update.transactions.some((tr) => tr.annotation(programmaticChange))) return
        const path = pathRef.current
        const changeId = changeIdRef.current
        if (!path || !changeId) return
        const nextBody = update.state.doc.toString()
        rememberEditorEcho(pendingEditorEchoesRef.current, path, nextBody)
        onChangeRef.current(changeId, nextBody)
      })
    ]
    baseExtensionsRef.current = extensions

    const view = new EditorView({
      parent: host,
      state: createEditorState(body, extensions)
    })
    viewRef.current = view
    pathRef.current = activePath
    return () => {
      view.destroy()
      viewRef.current = null
      editableRef.current = null
      languageRef.current = null
      markdownToolsRef.current = null
      spellcheckRef.current = null
      baseExtensionsRef.current = null
    }
  }, [])

  useEffect(() => {
    const view = viewRef.current
    const editable = editableRef.current
    if (!view || !editable) return
    view.dispatch({
      effects: editable.reconfigure(EditorView.editable.of(!disabled))
    })
  }, [disabled])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const previousPath = pathRef.current
    const sameActivePath = previousPath != null && activePath != null && samePath(previousPath, activePath)
    if (previousPath && !sameActivePath) {
      statesRef.current.set(previousPath, view.state)
      scrollSnapshotsRef.current.set(previousPath, view.scrollSnapshot())
      scrollPositionsRef.current.set(previousPath, {
        top: view.scrollDOM.scrollTop,
        left: view.scrollDOM.scrollLeft
      })
    }
    if (sameActivePath) {
      const current = view.state.doc.toString()
      if (current === body) return
      if (activePath && consumeEditorEcho(pendingEditorEchoesRef.current, activePath, body)) return
      const anchor = Math.min(view.state.selection.main.head, body.length)
      const scrollTop = view.scrollDOM.scrollTop
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: body },
        annotations: programmaticChange.of(true),
        selection: { anchor }
      })
      view.scrollDOM.scrollTop = scrollTop
      return
    }

    pathRef.current = activePath
    if (!activePath) {
      view.setState(createEditorState('', baseExtensionsRef.current ?? []))
      applyEditable(view, editableRef.current, false)
      return
    }

    const cached = statesRef.current.get(activePath)
    if (cached) {
      const cachedMatchesBody = cached.doc.toString() === body
      view.setState(cached)
      applyEditable(view, editableRef.current, !disabled)
      if (!cachedMatchesBody) {
        const scrollTop = view.scrollDOM.scrollTop
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: body },
          annotations: programmaticChange.of(true),
          selection: { anchor: Math.min(view.state.selection.main.head, body.length) }
        })
        view.scrollDOM.scrollTop = scrollTop
      }
      const scrollSnapshot = scrollSnapshotsRef.current.get(activePath)
      if (scrollSnapshot && cachedMatchesBody) {
        view.dispatch({ effects: scrollSnapshot })
        return
      }
      const scrollPosition = scrollPositionsRef.current.get(activePath)
      if (scrollPosition) {
        view.scrollDOM.scrollTop = scrollPosition.top
        view.scrollDOM.scrollLeft = scrollPosition.left
        view.requestMeasure({
          read: () => null,
          write: (_, measuredView) => {
            if (pathRef.current == null || !samePath(pathRef.current, activePath)) return
            measuredView.scrollDOM.scrollTop = scrollPosition.top
            measuredView.scrollDOM.scrollLeft = scrollPosition.left
          }
        })
      }
      return
    }

    view.setState(createEditorState(body, baseExtensionsRef.current ?? []))
    applyEditable(view, editableRef.current, !disabled)
    view.scrollDOM.scrollTop = 0
  }, [activePath, body, disabled, filePath])

  // Configure after restoring the document state, including cached tabs.
  useEffect(() => {
    const view = viewRef.current
    const language = languageRef.current
    if (!view || !language) return
    let cancelled = false
    if (!isTypstPath(filePath)) {
      view.dispatch({ effects: language.reconfigure(isPlainTextPath(filePath) ? [] : markdown()) })
      return
    }
    void import('codemirror-lang-typst')
      .then(({ typst }) => {
        if (!cancelled) view.dispatch({ effects: language.reconfigure(typst()) })
      })
      .catch(() => {
        if (!cancelled) view.dispatch({ effects: language.reconfigure(markdown()) })
      })
    return () => {
      cancelled = true
    }
  }, [activePath, filePath])

  useEffect(() => {
    const view = viewRef.current
    const markdownTools = markdownToolsRef.current
    if (!view || !markdownTools) return
    view.dispatch({
      effects: markdownTools.reconfigure(noteMarkdownTools(
        notePathsRef,
        pathRef,
        canvasMarkdownDisplayModeRef,
        searchHighlightRef,
        onOpenExternalLinkRef,
        onOpenWikiLinkRef,
        onLoadWikiCompletionBodyRef
      ))
    })
  }, [activePath, filePath, canvasMarkdownDisplayMode, notePaths])

  useEffect(() => {
    const view = viewRef.current
    const spellcheck = spellcheckRef.current
    if (!view || !spellcheck) return
    let cancelled = false

    if (!filePath || !isMarkdownPath(filePath)) {
      view.dispatch({ effects: spellcheck.reconfigure([]) })
      return
    }

    void import('./spellcheck/markdownSpellcheck')
      .then(({ createMarkdownSpellcheckExtension }) => {
        if (cancelled || viewRef.current !== view || !pathRef.current || !isMarkdownPath(pathRef.current)) return
        view.dispatch({ effects: spellcheck.reconfigure(createMarkdownSpellcheckExtension()) })
      })
      .catch((error: unknown) => {
        console.warn('Spellcheck could not be loaded.', error)
      })

    return () => {
      cancelled = true
    }
  }, [activePath, filePath])

  useEffect(() => {
    const view = viewRef.current
    if (!view || jumpOffset == null) return
    const anchor = Math.max(0, Math.min(jumpOffset, view.state.doc.length))
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' })
    })
    view.focus()
    onJumpHandled()
  }, [jumpOffset, onJumpHandled])

  useEffect(() => {
    if (focusRequest === handledFocusRequestRef.current) return
    handledFocusRequestRef.current = focusRequest
    if (disabled || !isActivePane || focusRequest === 0) return
    const view = viewRef.current
    if (!view) return
    // Tab/history navigation restores the cached selection before returning focus.
    view.focus()
    if (jumpOffset == null) {
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main) })
    }
  }, [disabled, focusRequest, isActivePane, jumpOffset])

  useEffect(() => {
    const view = viewRef.current
    if (selectAllRequest === handledSelectAllRequestRef.current) return
    handledSelectAllRequestRef.current = selectAllRequest
    if (disabled || !isActivePane || selectAllRequest === 0 || !view) return
    view.dispatch({
      selection: EditorSelection.range(0, view.state.doc.length)
    })
    view.focus()
  }, [disabled, isActivePane, selectAllRequest])

  useEffect(() => {
    const view = viewRef.current
    if (bulletListRequest === handledBulletListRequestRef.current) return
    handledBulletListRequestRef.current = bulletListRequest
    if (disabled || !isActivePane || bulletListRequest === 0 || !view || isPlainTextPath(filePath)) return
    formatMarkdownListSelection(view, 'bullet')
    view.focus()
  }, [bulletListRequest, disabled, filePath, isActivePane])

  useEffect(() => {
    const view = viewRef.current
    if (numberedListRequest === handledNumberedListRequestRef.current) return
    handledNumberedListRequestRef.current = numberedListRequest
    if (disabled || !isActivePane || numberedListRequest === 0 || !view || isPlainTextPath(filePath)) return
    formatMarkdownListSelection(view, 'numbered')
    view.focus()
  }, [disabled, filePath, isActivePane, numberedListRequest])

  useEffect(() => {
    const view = viewRef.current
    if (linkifyRequest === handledLinkifyRequestRef.current) return
    handledLinkifyRequestRef.current = linkifyRequest
    if (disabled || !isActivePane || linkifyRequest === 0 || !view || !filePath || !isMarkdownPath(filePath)) return
    toggleHttpLink(view)
    view.focus()
  }, [disabled, filePath, isActivePane, linkifyRequest])

  useEffect(() => {
    const view = viewRef.current
    if (textCountRequest === handledTextCountRequestRef.current) return
    handledTextCountRequestRef.current = textCountRequest
    if (disabled || !isActivePane || textCountRequest === 0 || !view) return
    onTextCount(countEditorText(view.state))
    view.focus()
  }, [disabled, isActivePane, onTextCount, textCountRequest])

  return (
    <div
      className={disabled ? 'editor-host is-empty' : 'editor-host'}
      onMouseDownCapture={preserveSelectionForColorMenu}
      onContextMenu={openColorMenu}
    >
      <div ref={hostRef} className="cm-host" />
      {colorMenu && (
        <div
          className="markdown-action-menu"
          style={{ left: colorMenu.x, top: colorMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {!colorMenu.colorOpen ? (
            <button
              type="button"
              onClick={() => setColorMenu((current) => current ? { ...current, colorOpen: true, message: null } : current)}
            >
              Color selection
            </button>
          ) : (
            <form
              className="markdown-color-form"
              onSubmit={(event) => {
                event.preventDefault()
                applyColorToSelection()
              }}
            >
              <label>
                <span>Color</span>
                <input
                  ref={colorInputRef}
                  value={colorMenu.colorValue}
                  onChange={(event) => setColorMenu((current) => current ? { ...current, colorValue: event.target.value, message: null } : current)}
                  placeholder="red, #b33, rgb(180, 30, 30)"
                  spellCheck={false}
                />
              </label>
              <div className="markdown-color-swatches">
                {['red', 'orange', 'gold', 'green', 'blue', 'purple'].map((color) => (
                  <button
                    key={color}
                    type="button"
                    title={color}
                    style={{ backgroundColor: color }}
                    onClick={() => {
                      setColorMenu((current) => current ? { ...current, colorValue: color, message: null } : current)
                      applyColorValueToSelection(color)
                    }}
                  />
                ))}
              </div>
              {colorMenu.message && <div className="markdown-color-message">{colorMenu.message}</div>}
            </form>
          )}
        </div>
      )}
      {disabled && (
        <div className="empty-editor">
          <strong>No file selected</strong>
          <span>Open a vault, then choose a Markdown file from the left pane.</span>
        </div>
      )}
    </div>
  )
}

function noteMarkdownTools(
  notePathsRef: React.MutableRefObject<string[]>,
  sourcePathRef: React.MutableRefObject<string | null>,
  canvasMarkdownDisplayModeRef: React.MutableRefObject<CanvasMarkdownDisplayMode>,
  searchHighlightRef: React.MutableRefObject<SearchHighlight | null>,
  onOpenExternalLinkRef: React.MutableRefObject<(url: string) => void>,
  onOpenWikiLinkRef: React.MutableRefObject<(path: string) => void>,
  onLoadWikiCompletionBodyRef: React.MutableRefObject<(path: string) => Promise<string | null>>
): Extension {
  if (isPlainTextPath(sourcePathRef.current)) return []
  const displayMathField = StateField.define<DisplayMathState>({
    create(state) {
      return buildDisplayMathState(state, canvasMarkdownDisplayModeRef.current)
    },
    update(displayMath, transaction) {
      return transaction.docChanged
        ? buildDisplayMathState(transaction.state, canvasMarkdownDisplayModeRef.current)
        : displayMath
    },
    provide: (field) => EditorView.decorations.from(field, (displayMath) => displayMath.decorations)
  })

  const canvasSummaryField = StateField.define<DecorationSet>({
    create(state) {
      return buildCanvasSummaryDecorations(state, notePathsRef.current, sourcePathRef.current, canvasMarkdownDisplayModeRef.current, onOpenWikiLinkRef)
    },
    update(_decorations, transaction) {
      return buildCanvasSummaryDecorations(transaction.state, notePathsRef.current, sourcePathRef.current, canvasMarkdownDisplayModeRef.current, onOpenWikiLinkRef)
    },
    provide: (field) => EditorView.decorations.from(field)
  })

  const wikiLinkPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = buildVersionedNoteDecorations(view, notePathsRef.current, sourcePathRef.current, canvasMarkdownDisplayModeRef.current, searchHighlightRef.current, view.state.field(displayMathField).blocks, onOpenWikiLinkRef.current)
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.transactions.length > 0) {
          this.decorations = buildVersionedNoteDecorations(update.view, notePathsRef.current, sourcePathRef.current, canvasMarkdownDisplayModeRef.current, searchHighlightRef.current, update.state.field(displayMathField).blocks, onOpenWikiLinkRef.current)
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations
    }
  )

  return [
    displayMathField,
    canvasSummaryField,
    wikiLinkPlugin,
    Prec.highest(keymap.of([
      { key: 'Tab', run: acceptCompletion }
    ])),
    autocompletion({
      override: [wikiCompletionSource(notePathsRef, sourcePathRef, onLoadWikiCompletionBodyRef)],
      activateOnTyping: true
    }),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged || !update.state.selection.main.empty) return
      const position = update.state.selection.main.head
      if (position < 2) return
      if (update.state.doc.sliceString(position - 2, position) === '[[') {
        window.setTimeout(() => startCompletion(update.view), 0)
      }
    }),
    EditorView.domEventHandlers({
      copy(event, view) {
        return copyExpandedConcealedMarkdownSelection(event, view, canvasMarkdownDisplayModeRef.current)
      },
      cut(event, view) {
        return cutExpandedConcealedMarkdownSelection(event, view, canvasMarkdownDisplayModeRef.current)
      },
      mousedown(event, view) {
        if (!(event.ctrlKey || event.metaKey)) return false
        const target = event.target as HTMLElement | null
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (pos == null) return false

        if (target?.closest('.cm-external-link')) {
          const url = externalUrlAt(view.state, pos)
          if (!url) return false
          event.preventDefault()
          onOpenExternalLinkRef.current(url)
          return true
        }

        if (target?.closest('.cm-heading-anchor')) {
          const heading = headingAnchorAt(view.state, pos)
          const sourcePath = sourcePathRef.current
          if (!heading || !sourcePath) return false
          event.preventDefault()
          onOpenWikiLinkRef.current(formatWikiDestination(sourcePath, heading))
          return true
        }

        if (!target?.closest('.cm-wiki-link')) return false
        const link = wikiLinkAt(view.state, pos, notePathsRef.current, sourcePathRef.current)
        if (!link) return false
        event.preventDefault()
        onOpenWikiLinkRef.current(link.destination)
        return true
      }
    }),
    keymap.of([
      {
        key: 'Backspace',
        run(view) {
          return deleteMarkdownSelection(view, canvasMarkdownDisplayModeRef.current)
        }
      },
      {
        key: 'Delete',
        run(view) {
          return deleteMarkdownSelection(view, canvasMarkdownDisplayModeRef.current)
        }
      },
      {
        key: 'Mod-Enter',
        run(view) {
          const link = wikiLinkAt(view.state, view.state.selection.main.head, notePathsRef.current, sourcePathRef.current)
          if (link) {
            onOpenWikiLinkRef.current(link.destination)
            return true
          }
          const heading = headingAnchorAt(view.state, view.state.selection.main.head)
          const sourcePath = sourcePathRef.current
          if (!heading || !sourcePath) return false
          onOpenWikiLinkRef.current(formatWikiDestination(sourcePath, heading))
          return true
        }
      }
    ])
  ]
}

function buildVersionedNoteDecorations(
  view: EditorView,
  notePaths: string[],
  sourcePath: string | null,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode,
  searchHighlight: SearchHighlight | null,
  blockMathRanges: DisplayMathBlock[],
  onOpenWikiLink: (path: string) => void
): DecorationSet {
  const version = view.state.field(editorDocumentVersion)
  const decorations = buildNoteDecorations(view, notePaths, sourcePath, canvasMarkdownDisplayMode, searchHighlight, blockMathRanges, version, onOpenWikiLink)
  return version === view.state.field(editorDocumentVersion) ? decorations : Decoration.none
}

function buildNoteDecorations(
  view: EditorView,
  notePaths: string[],
  sourcePath: string | null,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode,
  searchHighlight: SearchHighlight | null,
  blockMathRanges: DisplayMathBlock[],
  version: number,
  _onOpenWikiLink: (path: string) => void
): DecorationSet {
  const ranges: Array<{ from: number; to: number; decoration: Decoration }> = []
  const doc = view.state.doc
  const fullText = doc.toString()
  const showRawMarkdown = canvasMarkdownDisplayMode === 'raw'
  const canvasBlockRanges = canvasMarkdownDisplayMode === 'summary'
    ? findCanvasBlockRanges(doc.toString(), view.visibleRanges)
    : []
  const markdownExternalLinks = findMarkdownExternalLinks(fullText)
  const markdownHeadingLinks = findMarkdownHeadingLinks(fullText)
  const rawExternalLinks = findRawHttpUrls(fullText).filter((url) => (
    !markdownExternalLinks.some((link) => url.from >= link.from && url.to <= link.to)
  ))

  if (!showRawMarkdown) {
    for (const colorSpan of findColorSpans(fullText)) {
      if (rangesOverlapAny(colorSpan.from, colorSpan.to, canvasBlockRanges)) continue
      if (!view.visibleRanges.some((range) => colorSpan.from <= range.to && colorSpan.to >= range.from)) continue
      ranges.push({ from: colorSpan.from, to: colorSpan.textFrom, decoration: Decoration.replace({}) })
      const closeFrom = colorSpan.textFrom < doc.lineAt(colorSpan.textTo).from && /^\s*$/.test(doc.sliceString(doc.lineAt(colorSpan.textTo).from, colorSpan.textTo))
        ? doc.lineAt(colorSpan.textTo).from
        : colorSpan.textTo
      let lineNumber = doc.lineAt(colorSpan.textFrom).number
      const lastLineNumber = doc.lineAt(closeFrom).number
      while (lineNumber <= lastLineNumber) {
        const line = doc.line(lineNumber)
        const from = Math.max(colorSpan.textFrom, line.from)
        const to = Math.min(closeFrom, line.to)
        if (from < to) {
          ranges.push({
            from,
            to,
            decoration: Decoration.mark({
              class: 'cm-color-span',
              attributes: {
                style: `color: ${colorSpan.color}`
              }
            })
          })
        }
        lineNumber += 1
      }
      ranges.push({ from: closeFrom, to: colorSpan.to, decoration: Decoration.replace({}) })
    }

    for (const emphasisSpan of findMarkdownEmphasisSpans(view)) {
      if (rangesOverlapAny(emphasisSpan.from, emphasisSpan.to, canvasBlockRanges)) continue
      if (!view.visibleRanges.some((range) => emphasisSpan.from <= range.to && emphasisSpan.to >= range.from)) continue
      ranges.push({ from: emphasisSpan.from, to: emphasisSpan.textFrom, decoration: Decoration.replace({}) })
      ranges.push({
        from: emphasisSpan.textFrom,
        to: emphasisSpan.textTo,
        decoration: Decoration.mark({
          class: emphasisSpan.kind === 'strong' ? 'cm-markdown-strong' : 'cm-markdown-emphasis'
        })
      })
      ranges.push({ from: emphasisSpan.textTo, to: emphasisSpan.to, decoration: Decoration.replace({}) })
    }

    for (const escape of findMarkdownEscapes(view)) {
      if (rangesOverlapAny(escape.from, escape.to, canvasBlockRanges)) continue
      ranges.push({ from: escape.from, to: escape.from + 1, decoration: Decoration.replace({}) })
    }
  }

  for (const link of markdownExternalLinks) {
    if (rangesOverlapAny(link.from, link.to, canvasBlockRanges)) continue
    if (!view.visibleRanges.some((range) => link.from <= range.to && link.to >= range.from)) continue
    if (!showRawMarkdown) {
      ranges.push({ from: link.from, to: link.textFrom, decoration: Decoration.replace({}) })
      ranges.push({ from: link.textTo, to: link.to, decoration: Decoration.replace({}) })
    }
    ranges.push({
      from: showRawMarkdown ? link.from : link.textFrom,
      to: showRawMarkdown ? link.to : link.textTo,
      decoration: Decoration.mark({
        class: 'cm-external-link',
        attributes: { title: `Ctrl+click to open ${link.url}` }
      })
    })
  }

  for (const link of markdownHeadingLinks) {
    if (rangesOverlapAny(link.from, link.to, canvasBlockRanges)) continue
    if (!view.visibleRanges.some((range) => link.from <= range.to && link.to >= range.from)) continue
    if (!showRawMarkdown) {
      ranges.push({ from: link.from, to: link.textFrom, decoration: Decoration.replace({}) })
      ranges.push({ from: link.textTo, to: link.to, decoration: Decoration.replace({}) })
    }
    ranges.push({
      from: showRawMarkdown ? link.from : link.textFrom,
      to: showRawMarkdown ? link.to : link.textTo,
      decoration: Decoration.mark({
        class: 'cm-heading-anchor',
        attributes: { title: `Ctrl+click to jump to ${link.destination}` }
      })
    })
  }

  for (const url of rawExternalLinks) {
    if (rangesOverlapAny(url.from, url.to, canvasBlockRanges)) continue
    if (!view.visibleRanges.some((range) => url.from <= range.to && url.to >= range.from)) continue
    ranges.push({
      from: url.from,
      to: url.to,
      decoration: Decoration.mark({
        class: 'cm-external-link',
        attributes: { title: `Ctrl+click to open ${url.url}` }
      })
    })
  }

  for (const { from, to } of view.visibleRanges) {
    let pos = from
    while (pos <= to) {
      const line = doc.lineAt(pos)
      if (line.from >= to) break
      if (rangesOverlapAny(line.from, line.to, canvasBlockRanges)) {
        pos = line.to + 1
        continue
      }
      const text = line.text
      const callout = text.match(/^\s*>\s*\[!([A-Za-z][A-Za-z0-9_-]*)\]/)
      if (callout) {
        ranges.push({ from: line.from, to: line.from, decoration: Decoration.line({
          class: `cm-callout-line cm-callout-${callout[1].toLowerCase()}`
        }) })
      }

      for (const match of text.matchAll(/\[\[([^\]\n|#]*)(#[^\]\n|]+)?(?:\|([^\]\n]+))?\]\]/g)) {
        const label = match[1].trim()
        const heading = match[2]?.slice(1).trim()
        if (!label && !heading) continue
        const start = line.from + (match.index ?? 0)
        const end = start + match[0].length
        const linkStart = start + 2
        const linkEnd = end - 2
        const displayRange = wikiLinkDisplayRange(line.from + (match.index ?? 0), match)
        const target = resolveWikiPath(label, notePaths, sourcePath)
        if (!showRawMarkdown) {
          ranges.push({ from: start, to: linkStart, decoration: Decoration.replace({}) })
          ranges.push({ from: linkEnd, to: end, decoration: Decoration.replace({}) })
          if (displayRange.from > linkStart) {
            ranges.push({ from: linkStart, to: displayRange.from, decoration: Decoration.replace({}) })
          }
          if (displayRange.to < linkEnd) {
            ranges.push({ from: displayRange.to, to: linkEnd, decoration: Decoration.replace({}) })
          }
        }
        ranges.push({ from: showRawMarkdown ? start : displayRange.from, to: showRawMarkdown ? end : displayRange.to, decoration: Decoration.mark({
          class: target ? 'cm-wiki-link' : 'cm-wiki-link cm-wiki-missing',
          attributes: {
            title: target
              ? `Ctrl+click or Ctrl+Enter to open ${formatWikiDestination(target, heading)}`
              : `No matching note for ${label}`
          }
        }) })
      }

      if (!showRawMarkdown) {
        for (const math of findInlineMath(text)) {
          const start = line.from + math.from
          const end = line.from + math.to
          if (!blockMathRanges.some((range) => start >= range.from && end <= range.to)) {
            ranges.push({ from: end, to: end, decoration: Decoration.widget({
              widget: new MathPreviewWidget(math.source, false, version),
              side: 1
            }) })
          }
        }
      }
      pos = line.to + 1
    }
  }

  if (searchHighlight?.query.trim()) {
    const query = searchHighlight.query.trim()
    const needle = query.toLowerCase()
    for (const { from, to } of view.visibleRanges) {
      const text = doc.sliceString(from, to)
      const haystack = text.toLowerCase()
      let index = haystack.indexOf(needle)
      while (index >= 0) {
        const start = from + index
        const end = start + query.length
        if (rangesOverlapAny(start, end, canvasBlockRanges)) {
          index = haystack.indexOf(needle, index + Math.max(needle.length, 1))
          continue
        }
        const active =
          searchHighlight.offset >= start &&
          searchHighlight.offset <= end
        ranges.push({
          from: start,
          to: end,
          decoration: Decoration.mark({
            class: active ? 'cm-search-hit cm-search-hit-active' : 'cm-search-hit'
          })
        })
        index = haystack.indexOf(needle, index + Math.max(needle.length, 1))
      }
    }
  }

  ranges.sort((left, right) => left.from - right.from || left.to - right.to)
  const builder = new RangeSetBuilder<Decoration>()
  for (const range of ranges) {
    builder.add(range.from, range.to, range.decoration)
  }
  return builder.finish()
}

type DisplayMathBlock = {
  from: number
  to: number
  source: string
}

type DisplayMathState = {
  blocks: DisplayMathBlock[]
  decorations: DecorationSet
}

function buildDisplayMathState(
  state: EditorState,
  markdownDisplayMode: CanvasMarkdownDisplayMode
): DisplayMathState {
  if (markdownDisplayMode === 'raw') {
    return { blocks: [], decorations: Decoration.none }
  }

  const version = state.field(editorDocumentVersion)
  const builder = new RangeSetBuilder<Decoration>()
  const blocks = findDisplayMathBlocks(state.doc.toString())
  for (const block of blocks) {
    builder.add(block.to, block.to, Decoration.widget({
      widget: new MathPreviewWidget(block.source, true, version),
      block: true,
      side: 1
    }))
  }
  return { blocks, decorations: builder.finish() }
}

function findDisplayMathBlocks(text: string): DisplayMathBlock[] {
  const blocks: DisplayMathBlock[] = []
  let fence: { marker: '`' | '~'; length: number } | null = null
  let openBlock: { from: number; contentFrom: number } | null = null
  let offset = 0

  for (const lineWithEnding of text.match(/.*(?:\r\n|\n|\r|$)/g) ?? []) {
    if (!lineWithEnding) break
    const line = lineWithEnding.replace(/(?:\r\n|\n|\r)$/, '')
    const lineTo = offset + line.length
    const trimmed = line.trim()

    if (openBlock) {
      if (trimmed === '$$') {
        blocks.push({
          from: openBlock.from,
          to: lineTo,
          source: text.slice(openBlock.contentFrom, offset).trim()
        })
        openBlock = null
      }
      offset += lineWithEnding.length
      continue
    }

    if (fence) {
      const closingFence = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
      if (
        closingFence &&
        closingFence[1][0] === fence.marker &&
        closingFence[1].length >= fence.length
      ) {
        fence = null
      }
      offset += lineWithEnding.length
      continue
    }

    const openingFence = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (openingFence) {
      fence = {
        marker: openingFence[1][0] as '`' | '~',
        length: openingFence[1].length
      }
      offset += lineWithEnding.length
      continue
    }

    const singleLineBlock = trimmed.match(/^\$\$([\s\S]+)\$\$$/)
    if (singleLineBlock) {
      blocks.push({ from: offset, to: lineTo, source: singleLineBlock[1].trim() })
    } else if (trimmed === '$$') {
      openBlock = { from: offset, contentFrom: offset + lineWithEnding.length }
    }

    offset += lineWithEnding.length
  }

  return blocks
}

function buildCanvasSummaryDecorations(
  state: EditorState,
  notePaths: string[],
  sourcePath: string | null,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode,
  onOpenWikiLinkRef: React.MutableRefObject<(path: string) => void>
): DecorationSet {
  if (canvasMarkdownDisplayMode !== 'summary') return Decoration.none

  const version = state.field(editorDocumentVersion)
  const builder = new RangeSetBuilder<Decoration>()
  const text = state.doc.toString()
  const canvasBlockRegex = /(^|\n)```canvas[ \t]*\n([\s\S]*?)(?:\n```)(?=\n|$)/g
  let match: RegExpExecArray | null
  while ((match = canvasBlockRegex.exec(text))) {
    const from = match.index + match[1].length
    const to = match.index + match[0].length
    builder.add(from, to, Decoration.replace({
      widget: new CanvasMarkdownSummaryWidget(extractCanvasNodeTexts(match[2]), notePaths, sourcePath, onOpenWikiLinkRef, version),
      block: true
    }))
  }
  return builder.finish()
}

function findCanvasBlockRanges(
  text: string,
  visibleRanges: readonly { from: number; to: number }[]
): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = []
  const canvasBlockRegex = /(^|\n)```canvas[ \t]*\n([\s\S]*?)(?:\n```)(?=\n|$)/g
  let match: RegExpExecArray | null
  while ((match = canvasBlockRegex.exec(text))) {
    const from = match.index + match[1].length
    const to = match.index + match[0].length
    if (visibleRanges.some((range) => from <= range.to && to >= range.from)) {
      ranges.push({ from, to })
    }
  }
  return ranges
}

class MathPreviewWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly displayMode: boolean,
    private readonly version: number
  ) {
    super()
  }

  eq(other: MathPreviewWidget): boolean {
    return this.source === other.source && this.displayMode === other.displayMode && this.version === other.version
  }

  toDOM(): HTMLElement {
    const element = document.createElement(this.displayMode ? 'div' : 'span')
    element.className = this.displayMode ? 'cm-math-preview block' : 'cm-math-preview inline'
    element.dataset.editorVersion = String(this.version)
    try {
      katex.render(this.source, element, {
        displayMode: this.displayMode,
        throwOnError: false,
        strict: false,
        trust: false
      })
    } catch {
      element.classList.add('error')
      element.textContent = this.source
    }
    return element
  }

  ignoreEvent(): boolean {
    return true
  }
}

class CanvasMarkdownSummaryWidget extends WidgetType {
  constructor(
    private readonly nodeTexts: string[],
    private readonly notePaths: string[],
    private readonly sourcePath: string | null,
    private readonly onOpenWikiLinkRef: React.MutableRefObject<(path: string) => void>,
    private readonly version: number
  ) {
    super()
  }

  eq(other: CanvasMarkdownSummaryWidget): boolean {
    return (
      this.version === other.version &&
      this.nodeTexts.join('\n---\n') === other.nodeTexts.join('\n---\n') &&
      this.notePaths.join('\n') === other.notePaths.join('\n') &&
      this.sourcePath === other.sourcePath
    )
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement('section')
    wrapper.className = 'cm-canvas-summary'
    wrapper.dataset.editorVersion = String(this.version)

    const header = document.createElement('div')
    header.className = 'cm-canvas-summary-header'
    header.textContent = 'Canvas'
    wrapper.appendChild(header)

    const content = document.createElement('div')
    content.className = 'cm-canvas-summary-content'
    if (this.nodeTexts.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'cm-canvas-summary-empty'
      empty.textContent = 'Empty canvas'
      content.appendChild(empty)
    } else {
      for (const text of this.nodeTexts) {
        const node = document.createElement('div')
        node.className = 'cm-canvas-summary-node'
        node.innerHTML = renderCanvasMarkdown(text || 'Empty block', this.notePaths, this.sourcePath)
        content.appendChild(node)
      }
    }
    content.addEventListener('click', (event) => {
      const target = event.target instanceof HTMLElement
        ? event.target.closest('a.canvas-wiki') as HTMLAnchorElement | null
        : null
      const href = target?.getAttribute('href')
      if (!href?.startsWith('notesproject-wiki:')) return

      event.preventDefault()
      event.stopPropagation()
      this.onOpenWikiLinkRef.current(decodeURIComponent(href.slice('notesproject-wiki:'.length)))
    })
    wrapper.appendChild(content)

    return wrapper
  }

  ignoreEvent(): boolean {
    return false
  }
}

function extractCanvasNodeTexts(source: string): string[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const texts: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const blockStart = lines[index].match(/^(\s*)text:\s*\|[+-]?\s*$/)
    if (blockStart) {
      const keyIndent = blockStart[1].length
      const collected: string[] = []
      index += 1
      while (index < lines.length) {
        const line = lines[index]
        const indent = leadingWhitespaceLength(line)
        if (line.trim() && indent <= keyIndent) {
          index -= 1
          break
        }
        collected.push(line)
        index += 1
      }
      texts.push(stripCommonIndent(collected).trim())
      continue
    }

    const inlineText = lines[index].match(/^\s*text:\s+(.+?)\s*$/)
    if (inlineText) texts.push(inlineText[1].replace(/^['"]|['"]$/g, '').trim())
  }
  return texts.filter((text) => text.length > 0)
}

function stripCommonIndent(lines: string[]): string {
  const nonBlankIndents = lines
    .filter((line) => line.trim())
    .map(leadingWhitespaceLength)
  const commonIndent = nonBlankIndents.length > 0 ? Math.min(...nonBlankIndents) : 0
  return lines.map((line) => line.slice(Math.min(commonIndent, leadingWhitespaceLength(line)))).join('\n')
}

function leadingWhitespaceLength(value: string): number {
  const match = value.match(/^\s*/)
  return match?.[0].length ?? 0
}

function rangesOverlapAny(from: number, to: number, ranges: Array<{ from: number; to: number }>): boolean {
  return ranges.some((range) => from < range.to && to > range.from)
}

type ConcealedMarkdownSpan = {
  from: number
  to: number
  textFrom: number
  textTo: number
}

type ExternalUrlSpan = {
  from: number
  to: number
  url: string
}

type MarkdownExternalLinkSpan = ExternalUrlSpan & {
  textFrom: number
  textTo: number
}

type MarkdownLinkSpan = {
  from: number
  to: number
  textFrom: number
  textTo: number
  destination: string
}

function findMarkdownExternalLinks(text: string): MarkdownExternalLinkSpan[] {
  return findMarkdownLinks(text)
    .filter((link) => isHttpUrl(link.destination))
    .map((link) => ({ ...link, url: link.destination }))
}

function findMarkdownHeadingLinks(text: string): MarkdownLinkSpan[] {
  return findMarkdownLinks(text).filter((link) => /^#[^#]/.test(link.destination))
}

function findMarkdownLinks(text: string): MarkdownLinkSpan[] {
  const links: MarkdownLinkSpan[] = []
  const opener = /\[([^\]\n]+)\]\(/g
  let match: RegExpExecArray | null

  while ((match = opener.exec(text))) {
    const from = match.index
    const textFrom = from + 1
    const textTo = textFrom + match[1].length
    const destinationFrom = from + match[0].length
    let depth = 1
    let escaped = false
    let cursor = destinationFrom

    for (; cursor < text.length; cursor += 1) {
      const char = text[cursor]
      if (char === '\n' || char === '\r') break
      if (escaped) {
        escaped = false
        continue
      }
      if (char === '\\') {
        escaped = true
        continue
      }
      if (char === '(') depth += 1
      if (char === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }

    if (depth !== 0) continue
    const destination = text.slice(destinationFrom, cursor).trim()
    if (/\s/.test(destination)) {
      opener.lastIndex = cursor + 1
      continue
    }
    links.push({
      from,
      to: cursor + 1,
      textFrom,
      textTo,
      destination
    })
    opener.lastIndex = cursor + 1
  }

  return links
}

function findRawHttpUrls(text: string): ExternalUrlSpan[] {
  const urls: ExternalUrlSpan[] = []
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`\[\]]+/gi)) {
    const from = match.index ?? 0
    const url = trimHttpUrlTail(match[0])
    if (!url || !isHttpUrl(url)) continue
    urls.push({ from, to: from + url.length, url })
  }
  return urls
}

function trimHttpUrlTail(raw: string): string {
  let url = raw.replace(/[.,;:!?]+$/g, '')
  for (const [open, close] of [['(', ')'], ['{', '}']] as const) {
    while (url.endsWith(close) && countCharacter(url, close) > countCharacter(url, open)) {
      url = url.slice(0, -1)
    }
  }
  return url
}

function countCharacter(value: string, character: string): number {
  let count = 0
  for (const current of value) {
    if (current === character) count += 1
  }
  return count
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0
  } catch {
    return false
  }
}

function externalUrlAt(state: EditorState, position: number): string | null {
  const text = state.doc.toString()
  const markdownLinks = findMarkdownExternalLinks(text)
  const markdownLink = markdownLinks.find((link) => position >= link.from && position <= link.to)
  if (markdownLink) return markdownLink.url

  const rawUrl = findRawHttpUrls(text).find((url) => (
    position >= url.from &&
    position <= url.to &&
    !markdownLinks.some((link) => url.from >= link.from && url.to <= link.to)
  ))
  return rawUrl?.url ?? null
}

function linkifyHttpUrls(view: EditorView): boolean {
  const text = view.state.doc.toString()
  const markdownLinks = findMarkdownExternalLinks(text)
  const rawUrls = findRawHttpUrls(text).filter((url) => (
    !markdownLinks.some((link) => url.from >= link.from && url.to <= link.to) &&
    !(text[url.from - 1] === '<' && text[url.to] === '>')
  ))
  const targets = rawUrls.filter((url) => view.state.selection.ranges.some((range) => (
    range.empty
      ? range.head >= url.from && range.head <= url.to
      : url.from >= range.from && url.to <= range.to
  )))
  if (targets.length === 0) return false

  view.dispatch({
    changes: targets.map((url) => ({
      from: url.from,
      to: url.to,
      insert: `[${url.url}](${url.url})`
    })),
    userEvent: 'input'
  })
  return true
}

function toggleHttpLink(view: EditorView): boolean {
  const range = view.state.selection.main
  if (view.state.selection.ranges.some((selection) => !selection.empty)) {
    return toggleSelectedHttpLinks(view)
  }

  const text = view.state.doc.toString()
  const link = findMarkdownExternalLinks(text).find((candidate) => (
    range.head >= candidate.from && range.head <= candidate.to
  ))
  if (!link) return linkifyHttpUrls(view)

  const label = text.slice(link.textFrom, link.textTo)
  const labelOffset = clamp(range.head - link.textFrom, 0, label.length)
  view.dispatch({
    changes: { from: link.from, to: link.to, insert: label },
    selection: EditorSelection.cursor(link.from + labelOffset),
    userEvent: 'input'
  })
  return true
}

function toggleSelectedHttpLinks(view: EditorView): boolean {
  const text = view.state.doc.toString()
  const selections = view.state.selection.ranges.filter((range) => !range.empty)
  if (selections.length === 0) return false

  const markdownLinks = findMarkdownExternalLinks(text)
  const linkedCandidates = markdownLinks
    .filter((link) => selections.some((range) => (
      (link.textFrom >= range.from && link.textTo <= range.to) ||
      (link.from >= range.from && link.to <= range.to)
    )))
    .map((link) => ({
      kind: 'linked' as const,
      from: link.from,
      to: link.to,
      insert: text.slice(link.textFrom, link.textTo)
    }))
  const bareCandidates = findRawHttpUrls(text)
    .filter((url) => (
      !markdownLinks.some((link) => url.from >= link.from && url.to <= link.to) &&
      !(text[url.from - 1] === '<' && text[url.to] === '>') &&
      selections.some((range) => url.from >= range.from && url.to <= range.to)
    ))
    .map((url) => ({
      kind: 'bare' as const,
      from: url.from,
      to: url.to,
      insert: `[${url.url}](${url.url})`
    }))
  const candidates = [...linkedCandidates, ...bareCandidates]
    .sort((left, right) => left.from - right.from)
  const first = candidates[0]
  if (!first) return false

  view.dispatch({
    changes: candidates
      .filter((candidate) => candidate.kind === first.kind)
      .map(({ from, to, insert }) => ({ from, to, insert })),
    userEvent: 'input'
  })
  return true
}

function copyExpandedConcealedMarkdownSelection(
  event: ClipboardEvent,
  view: EditorView,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode
): boolean {
  const expandedRanges = expandedConcealedMarkdownSelectionRanges(view, canvasMarkdownDisplayMode)
  if (!expandedRanges) return false
  const clipboard = event.clipboardData
  if (!clipboard) return false

  clipboard.setData('text/plain', expandedRanges
    .map((range) => view.state.doc.sliceString(range.from, range.to))
    .join('\n'))
  event.preventDefault()
  return true
}

function cutExpandedConcealedMarkdownSelection(
  event: ClipboardEvent,
  view: EditorView,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode
): boolean {
  const expandedRanges = expandedConcealedMarkdownSelectionRanges(view, canvasMarkdownDisplayMode)
  if (!expandedRanges) return false
  const clipboard = event.clipboardData
  if (!clipboard) return false

  clipboard.setData('text/plain', expandedRanges
    .map((range) => view.state.doc.sliceString(range.from, range.to))
    .join('\n'))
  event.preventDefault()
  deleteMarkdownRanges(view, expandedRanges)
  return true
}

function deleteMarkdownSelection(
  view: EditorView,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode
): boolean {
  const selectedRanges = view.state.selection.ranges
    .filter((range) => !range.empty)
    .map((range) => ({ from: range.from, to: range.to }))
  if (selectedRanges.length === 0) return false

  const ranges = expandedConcealedMarkdownSelectionRanges(view, canvasMarkdownDisplayMode)
    ?? selectedRanges
  deleteMarkdownRanges(view, ranges)
  return true
}

function deleteMarkdownRanges(
  view: EditorView,
  ranges: Array<{ from: number; to: number }>
): void {
  const transaction = view.state.changeByRange((range) => {
    const expanded = ranges.find((candidate) => range.from >= candidate.from && range.to <= candidate.to)
    if (!expanded) return { range }
    return {
      changes: { from: expanded.from, to: expanded.to },
      range: EditorSelection.cursor(expanded.from)
    }
  })
  view.dispatch({
    ...transaction,
    userEvent: 'delete.selection'
  })
}

function expandedConcealedMarkdownSelectionRanges(
  view: EditorView,
  canvasMarkdownDisplayMode: CanvasMarkdownDisplayMode
): Array<{ from: number; to: number }> | null {
  if (canvasMarkdownDisplayMode === 'raw') return null

  const selectedRanges = view.state.selection.ranges.filter((range) => !range.empty)
  if (selectedRanges.length === 0) return null

  const spans = findConcealedMarkdownSpans(view)
  if (spans.length === 0) return null

  let changed = false
  const expandedRanges = selectedRanges.map((range) => {
    const expanded = expandConcealedMarkdownRange(range.from, range.to, spans)
    if (expanded.from !== range.from || expanded.to !== range.to) changed = true
    return expanded
  })

  return changed ? expandedRanges : null
}

function expandConcealedMarkdownRange(
  from: number,
  to: number,
  spans: ConcealedMarkdownSpan[]
): { from: number; to: number } {
  let expandedFrom = from
  let expandedTo = to
  let changed = true

  while (changed) {
    changed = false
    for (const span of spans) {
      if (expandedFrom === span.textFrom && expandedTo >= span.textTo && expandedFrom !== span.from) {
        expandedFrom = span.from
        changed = true
      }
      if (expandedTo === span.textTo && expandedFrom <= span.textFrom && expandedTo !== span.to) {
        expandedTo = span.to
        changed = true
      }
    }
  }

  return { from: expandedFrom, to: expandedTo }
}

function findConcealedMarkdownSpans(view: EditorView): ConcealedMarkdownSpan[] {
  const text = view.state.doc.toString()
  const spans: ConcealedMarkdownSpan[] = [
    ...findColorSpans(text).map((span) => ({
      from: span.from,
      to: span.to,
      textFrom: span.textFrom,
      textTo: span.textTo
    })),
    ...findMarkdownEmphasisSpans(view).map((span) => ({
      from: span.from,
      to: span.to,
      textFrom: span.textFrom,
      textTo: span.textTo
    })),
    ...findMarkdownExternalLinks(text).map((span) => ({
      from: span.from,
      to: span.to,
      textFrom: span.textFrom,
      textTo: span.textTo
    })),
    ...findMarkdownHeadingLinks(text).map((span) => ({
      from: span.from,
      to: span.to,
      textFrom: span.textFrom,
      textTo: span.textTo
    })),
    ...findWikiLinkSpans(view)
  ]

  return spans.sort((left, right) => (left.to - left.from) - (right.to - right.from))
}

function findWikiLinkSpans(view: EditorView): ConcealedMarkdownSpan[] {
  const spans: ConcealedMarkdownSpan[] = []
  const doc = view.state.doc
  for (const { from, to } of view.visibleRanges) {
    let pos = from
    while (pos <= to) {
      const line = doc.lineAt(pos)
      if (line.from >= to) break
      for (const match of line.text.matchAll(/\[\[([^\]\n|#]*)(#[^\]\n|]+)?(?:\|([^\]\n]+))?\]\]/g)) {
        if (!match[1].trim() && !match[2]) continue
        const start = line.from + (match.index ?? 0)
        const end = start + match[0].length
        const displayRange = wikiLinkDisplayRange(start, match)
        spans.push({
          from: start,
          to: end,
          textFrom: displayRange.from,
          textTo: displayRange.to
        })
      }
      pos = line.to + 1
    }
  }
  return spans
}

function wikiCompletionSource(
  notePathsRef: React.MutableRefObject<string[]>,
  sourcePathRef: React.MutableRefObject<string | null>,
  onLoadWikiCompletionBodyRef: React.MutableRefObject<(path: string) => Promise<string | null>>
) {
  return async (context: CompletionContext) => {
    const before = context.matchBefore(/\[\[[^\]\n]*/)
    if (!before) return null
    const source = before.text.slice(2)
    const hashIndex = source.indexOf('#')
    const notePaths = notePathsRef.current
    if (!context.explicit && before.text === '') return null

    if (hashIndex >= 0) {
      const label = source.slice(0, hashIndex).trim()
      const headingQuery = source.slice(hashIndex + 1)
      if (headingQuery.includes('|')) return null

      const target = label
        ? resolveWikiPath(label, notePaths, sourcePathRef.current)
        : sourcePathRef.current
      if (!target) return null

      const body = label
        ? await onLoadWikiCompletionBodyRef.current(target)
        : context.state.doc.toString()
      if (body == null) return null

      const needle = headingQuery.trim().toLowerCase()
      const options = collectMarkdownHeadings(body)
        .filter((heading) => heading.searchText.includes(needle))
        .slice(0, 40)
        .map((heading) => ({
          label: heading.text,
          detail: `${target} H${heading.level} · #${heading.slug}`,
          type: 'text',
          apply: heading.slug === slugifyHeading(heading.text)
            ? `${heading.text}]]`
            : `${heading.slug}|${heading.text}]]`
        }))

      return {
        from: before.from + 2 + hashIndex + 1,
        options,
        validFor: /^[^\]\n|]*$/
      }
    }

    const query = source.trim().toLowerCase()
    const options = notePaths
      .filter((path) => wikiSearchText(path).includes(query))
      .slice(0, 40)
      .map((path) => ({
        label: wikiLabel(path),
        detail: path,
        type: 'file',
        apply: `${wikiLabel(path)}]]`
      }))
    return {
      from: before.from + 2,
      options,
      validFor: /^[^\]\n]*$/
    }
  }
}

function wikiLinkAt(
  state: EditorState,
  pos: number,
  notePaths: string[],
  sourcePath: string | null
): { destination: string; from: number; to: number } | null {
  const line = state.doc.lineAt(pos)
  for (const match of line.text.matchAll(/\[\[([^\]\n|#]*)(#[^\]\n|]+)?(?:\|[^\]\n]+)?\]\]/g)) {
    if (!match[1].trim() && !match[2]) continue
    const from = line.from + (match.index ?? 0)
    const to = from + match[0].length
    if (pos < from || pos > to) continue
    const path = resolveWikiPath(match[1].trim(), notePaths, sourcePath)
    const heading = match[2]?.slice(1).trim()
    return path ? { destination: formatWikiDestination(path, heading), from, to } : null
  }
  return null
}

function wikiLinkDisplayRange(
  matchStart: number,
  match: RegExpMatchArray
): { from: number; to: number } {
  const linkStart = matchStart + 2
  const linkEnd = matchStart + match[0].length - 2
  const labelLength = match[1].length
  const anchorLength = match[2]?.length ?? 0
  if (match[3]) {
    const aliasStart = linkStart + labelLength + anchorLength + 1
    return { from: aliasStart, to: linkEnd }
  }
  if (match[2]) {
    const headingStart = linkStart + labelLength + 1
    return { from: headingStart, to: linkEnd }
  }
  return { from: linkStart, to: linkEnd }
}

function splitWikiDestination(destination: string): { path: string; heading: string | null } {
  const hashIndex = destination.indexOf('#')
  if (hashIndex < 0) return { path: destination, heading: null }
  const path = destination.slice(0, hashIndex)
  const heading = destination.slice(hashIndex + 1).trim()
  return { path, heading: heading || null }
}

function formatWikiDestination(path: string, heading: string | null | undefined): string {
  const normalizedHeading = heading?.trim()
  return normalizedHeading ? `${path}#${normalizedHeading}` : path
}

function resolveNoteJumpOffset(body: string, heading: string | null, fallbackOffset: number | null): number | null {
  if (!heading) return fallbackOffset
  return findHeadingOffset(body, heading)
}

function resolveWikiPath(label: string, notePaths: string[], sourcePath: string | null = null): string | null {
  return label.trim() ? resolveWikiDocumentPath(label, notePaths, sourcePath) : sourcePath
}

function headingAnchorAt(state: EditorState, position: number): string | null {
  return findMarkdownHeadingLinks(state.doc.toString()).find((link) => (
    position >= link.from && position <= link.to
  ))?.destination.slice(1) ?? null
}

function wikiSearchText(path: string): string {
  return `${path} ${wikiLabel(path)} ${stripMarkdownExtension(path)}`.toLowerCase()
}

function wikiLabel(path: string): string {
  return stripMarkdownExtension(basename(path))
}

function stripMarkdownExtension(path: string): string {
  return path.replace(/\.(md|markdown)$/i, '')
}

function findInlineMath(text: string): Array<{ from: number; to: number; source: string }> {
  const results: Array<{ from: number; to: number; source: string }> = []
  let start = -1
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '$') continue
    if (text[index - 1] === '\\' || text[index + 1] === '$') continue
    if (start < 0) {
      start = index
      continue
    }
    const source = text.slice(start + 1, index).trim()
    if (source) results.push({ from: start, to: index + 1, source })
    start = -1
  }
  return results
}

function findMarkdownEmphasisSpans(view: EditorView): Array<{ from: number; to: number; textFrom: number; textTo: number; kind: 'strong' | 'emphasis' }> {
  const spans: Array<{ from: number; to: number; textFrom: number; textTo: number; kind: 'strong' | 'emphasis' }> = []
  const tree = syntaxTree(view.state)

  for (const range of view.visibleRanges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(ref) {
        if (ref.name !== 'Emphasis' && ref.name !== 'StrongEmphasis') return

        const marks: Array<{ from: number; to: number }> = []
        const cursor = ref.node.cursor()
        if (cursor.firstChild()) {
          do {
            if (cursor.name === 'EmphasisMark') marks.push({ from: cursor.from, to: cursor.to })
          } while (cursor.nextSibling())
        }
        if (marks.length < 2) return

        const firstMark = marks[0]
        const lastMark = marks[marks.length - 1]
        if (firstMark.to >= lastMark.from) return
        spans.push({
          from: firstMark.from,
          to: lastMark.to,
          textFrom: firstMark.to,
          textTo: lastMark.from,
          kind: ref.name === 'StrongEmphasis' ? 'strong' : 'emphasis'
        })
      }
    })
  }

  return spans
}

function findMarkdownEscapes(view: EditorView): Array<{ from: number; to: number }> {
  const escapes: Array<{ from: number; to: number }> = []
  const tree = syntaxTree(view.state)

  for (const range of view.visibleRanges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(ref) {
        if (ref.name === 'Escape' && ref.to > ref.from + 1) {
          escapes.push({ from: ref.from, to: ref.to })
        }
      }
    })
  }

  return escapes
}

function buildApplyColorChanges(
  text: string,
  ranges: Array<{ from: number; to: number }>,
  color: string
): Array<{ from: number; to: number; insert: string }> | 'crosses-color-markup' {
  const spans = findColorSpans(text)
  const changes: Array<{ from: number; to: number; insert: string }> = []
  const recoloredSpanStarts = new Set<number>()

  for (const range of ranges) {
    const containingSpan = spans.find((span) => range.from >= span.textFrom && range.to <= span.textTo)
    if (containingSpan) {
      if (recoloredSpanStarts.has(containingSpan.from)) continue
      changes.push({ from: containingSpan.colorFrom, to: containingSpan.colorTo, insert: color })
      recoloredSpanStarts.add(containingSpan.from)
      continue
    }

    if (spans.some((span) => range.from < span.to && range.to > span.from)) {
      return 'crosses-color-markup'
    }

    changes.push({
      from: range.from,
      to: range.to,
      insert: `{color:${color}|${escapeColorSpanText(text.slice(range.from, range.to))}}`
    })
  }

  return changes.sort((left, right) => left.from - right.from)
}

function GitBadge({
  git,
  loadingToCommit,
  showToCommit,
  onToggleToCommit
}: {
  git: GitInfo
  loadingToCommit: boolean
  showToCommit: boolean
  onToggleToCommit: () => void
}): JSX.Element {
  if (!git.isRepo) {
    return <div className="git-badge muted">{git.message}</div>
  }
  const branch = git.currentBranch ?? 'detached'
  const hasDirtyFiles = git.status === 'dirtyOnInuse' || git.status === 'needsCheckpoint'
  const className =
    git.status === 'needsCheckpoint' || git.status === 'gitUnavailable'
      ? 'git-badge warn'
      : git.status === 'dirtyOnInuse'
        ? 'git-badge dirty'
        : 'git-badge'
  return (
    <div className={className} title={git.message}>
      <span>Git</span>
      <strong>{branch}</strong>
      {git.status === 'dirtyOnInuse' && <em>dirty</em>}
      {git.status === 'needsCheckpoint' && <em>needs checkpoint</em>}
      {hasDirtyFiles && (
        <button
          type="button"
          className={showToCommit ? 'to-commit-button active' : 'to-commit-button'}
          onClick={onToggleToCommit}
          disabled={loadingToCommit}
          aria-pressed={showToCommit}
        >
          ToCommit
        </button>
      )}
    </div>
  )
}

function createEditorState(doc: string, extensions: Extension[]): EditorState {
  return EditorState.create({
    doc,
    extensions
  })
}

function isTypstPath(path: string | null): boolean {
  return !!path && path.toLowerCase().endsWith('.typ')
}

function rememberEditorEcho(
  pendingEchoes: Map<string, string[]>,
  path: string,
  body: string
): void {
  const echoes = pendingEchoes.get(path) ?? []
  echoes.push(body)
  pendingEchoes.set(path, echoes.slice(-20))
}

function consumeEditorEcho(
  pendingEchoes: Map<string, string[]>,
  path: string,
  body: string
): boolean {
  const echoes = pendingEchoes.get(path)
  if (!echoes) return false
  const index = echoes.indexOf(body)
  if (index < 0) return false
  const remaining = echoes.slice(index + 1)
  if (remaining.length > 0) {
    pendingEchoes.set(path, remaining)
  } else {
    pendingEchoes.delete(path)
  }
  return true
}

function applyEditable(
  view: EditorView,
  editable: Compartment | null,
  enabled: boolean
): void {
  if (!editable) return
  view.dispatch({
    effects: editable.reconfigure(EditorView.editable.of(enabled))
  })
}

function undoAndKeepEditorFocus(view: EditorView): boolean {
  return runHistoryCommandAndKeepEditorFocus(view, undo)
}

function redoAndKeepEditorFocus(view: EditorView): boolean {
  return runHistoryCommandAndKeepEditorFocus(view, redo)
}

function runHistoryCommandAndKeepEditorFocus(
  view: EditorView,
  command: (target: EditorView) => boolean
): boolean {
  command(view)
  view.focus()
  window.requestAnimationFrame(() => {
    if (view.dom.isConnected && !view.hasFocus) view.focus()
  })
  return true
}

function indentMarkdownList(view: EditorView): boolean {
  const range = view.state.selection.main
  if (!range.empty) return false
  const line = view.state.doc.lineAt(range.head)
  const match = parseMarkdownListLine(line.text)
  if (!match) return false

  view.dispatch({
    changes: { from: line.from, insert: '    ' },
    selection: EditorSelection.cursor(range.head + 4),
    userEvent: 'input.indent'
  })
  renumberMarkdownOrderedLists(view)
  return true
}

function outdentMarkdownList(view: EditorView): boolean {
  const range = view.state.selection.main
  if (!range.empty) return false
  const line = view.state.doc.lineAt(range.head)
  const match = parseMarkdownListLine(line.text)
  if (!match || match.indent.length === 0) return false

  const remove = Math.min(4, match.indent.length)
  view.dispatch({
    changes: { from: line.from, to: line.from + remove },
    selection: EditorSelection.cursor(Math.max(line.from, range.head - remove)),
    userEvent: 'input.dedent'
  })
  renumberMarkdownOrderedLists(view)
  return true
}

function continueMarkdownList(view: EditorView): boolean {
  const range = view.state.selection.main
  if (!range.empty) return false
  const line = view.state.doc.lineAt(range.head)
  const match = parseMarkdownListLine(line.text)
  if (!match) return false

  if (match.body.trim().length === 0) {
    view.dispatch({
      changes: { from: line.from, to: line.from + match.markerEnd },
      selection: EditorSelection.cursor(line.from),
      userEvent: 'input'
    })
    renumberMarkdownOrderedLists(view)
    return true
  }

  const nextMarker = match.ordered
    ? `${match.indent}${match.number + 1}${match.delimiter} `
    : `${match.indent}${match.bullet} `
  view.dispatch({
    changes: { from: range.head, insert: `\n${nextMarker}` },
    selection: EditorSelection.cursor(range.head + nextMarker.length + 1),
    userEvent: 'input'
  })
  renumberMarkdownOrderedLists(view)
  return true
}

type MarkdownListStyle = 'bullet' | 'numbered'

function formatMarkdownListSelection(view: EditorView, style: MarkdownListStyle): boolean {
  const transaction = view.state.changeByRange((range) => {
    const startLine = view.state.doc.lineAt(range.from)
    const endPosition = range.to > range.from && range.to === view.state.doc.lineAt(range.to).from
      ? range.to - 1
      : range.to
    const endLine = view.state.doc.lineAt(Math.max(range.from, endPosition))
    const lines: string[] = []

    for (let lineNumber = startLine.number; lineNumber <= endLine.number; lineNumber += 1) {
      lines.push(view.state.doc.line(lineNumber).text)
    }

    const counters = new Map<number, number>()
    const formattedLines = lines.map((line) => {
      if (line.trim().length === 0) return line

      const existing = parseMarkdownListLine(line)
      const indent = existing?.indent ?? line.match(/^\s*/)?.[0] ?? ''
      const body = existing ? existing.body : line.slice(indent.length)

      if (style === 'bullet') return `${indent}- ${body.trimStart()}`

      const level = Math.floor(indentColumn(indent) / 4)
      for (const key of [...counters.keys()]) {
        if (key > level) counters.delete(key)
      }
      const next = (counters.get(level) ?? 0) + 1
      counters.set(level, next)
      return `${indent}${next}. ${body.trimStart()}`
    })

    const insert = formattedLines.join('\n')
    return {
      changes: { from: startLine.from, to: endLine.to, insert },
      range: EditorSelection.range(startLine.from, startLine.from + insert.length)
    }
  })

  if (transaction.changes.empty) return false
  view.dispatch({
    ...transaction,
    userEvent: 'input'
  })
  if (style === 'numbered') renumberMarkdownOrderedLists(view)
  return true
}

type MarkdownListLine = {
  indent: string
  markerEnd: number
  body: string
} & (
  | {
      ordered: true
      number: number
      delimiter: string
      bullet?: never
    }
  | {
      ordered: false
      bullet: string
      number?: never
      delimiter?: never
    }
)

function parseMarkdownListLine(text: string): MarkdownListLine | null {
  const ordered = text.match(/^(\s*)(\d+)([.)])(\s+)(.*)$/)
  if (ordered) {
    return {
      ordered: true,
      indent: ordered[1],
      number: Number.parseInt(ordered[2], 10),
      delimiter: ordered[3],
      markerEnd: ordered[1].length + ordered[2].length + ordered[3].length + ordered[4].length,
      body: ordered[5]
    }
  }

  const bullet = text.match(/^(\s*)([-+*])(\s+)(.*)$/)
  if (bullet) {
    return {
      ordered: false,
      indent: bullet[1],
      bullet: bullet[2],
      markerEnd: bullet[1].length + bullet[2].length + bullet[3].length,
      body: bullet[4]
    }
  }

  return null
}

function renumberMarkdownOrderedLists(view: EditorView): void {
  const changes: Array<{ from: number; to: number; insert: string }> = []
  const doc = view.state.doc
  // Blank lines can belong to a list; use Markdown's boundaries for each counter.
  const tree = commonmarkLanguage.parser.parse(doc.toString())
  tree.iterate({
    enter(node) {
      if (node.name !== 'OrderedList') return
      node.node.getChildren('ListItem').forEach((item, index) => {
        const marker = item.getChild('ListMark')
        if (!marker) return
        const from = marker.from
        const to = marker.to - 1 // Preserve the '.' or ')' delimiter.
        const next = index + 1
        if (Number.parseInt(doc.sliceString(from, to), 10) !== next) {
          changes.push({ from, to, insert: String(next) })
        }
      })
    }
  })

  if (changes.length > 0) {
    view.dispatch({
      changes: changes.sort((left, right) => left.from - right.from),
      userEvent: 'input'
    })
  }
}

function indentColumn(indent: string): number {
  return [...indent].reduce((total, char) => total + (char === '\t' ? 4 : 1), 0)
}

function calculateMarkdownLine(view: EditorView): boolean {
  const range = view.state.selection.main
  if (!range.empty) return false
  const line = view.state.doc.lineAt(range.head)
  const calculation = parseMarkdownCalculationLine(line.text)
  if (!calculation) return false

  const value = evaluateArithmeticExpression(calculation.expression)
  if (value == null) return false

  const result = formatCalculationResult(value)
  const nextText = `${calculation.prefix}${calculation.expression} = ${result}`
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: nextText },
    selection: EditorSelection.cursor(line.from + nextText.length),
    userEvent: 'input'
  })
  return true
}

function parseMarkdownCalculationLine(text: string): { prefix: string; expression: string } | null {
  const match = text.match(/^(\s*)((?:[-+*/().%\d\s]|\*\*)+?)(?:\s*=\s*[-+.\deE]*)?\s*$/)
  if (!match) return null
  const expression = match[2].trim()
  if (!/[+\-*/%]/.test(expression)) return null
  if (!/\d/.test(expression)) return null
  return {
    prefix: match[1],
    expression
  }
}

function evaluateArithmeticExpression(expression: string): number | null {
  if (!/^[\d+\-*/().%\s]+$/.test(expression)) return null
  if (!/\d/.test(expression)) return null
  try {
    const value = Function(`"use strict"; return (${expression})`)()
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

function formatCalculationResult(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return Number.parseFloat(value.toPrecision(12)).toString()
}

function toggleMarkdownBold(view: EditorView): boolean {
  return toggleMarkdownWrap(view, '**')
}

function toggleMarkdownItalic(view: EditorView): boolean {
  return toggleMarkdownWrap(view, '*')
}

function toggleMarkdownWrap(view: EditorView, marker: string): boolean {
  const transaction = view.state.changeByRange((range) => {
    if (range.empty) {
      return {
        changes: { from: range.head, insert: `${marker}${marker}` },
        range: EditorSelection.cursor(range.head + marker.length)
      }
    }

    const selected = view.state.doc.sliceString(range.from, range.to)
    const beforeFrom = Math.max(0, range.from - marker.length)
    const afterTo = Math.min(view.state.doc.length, range.to + marker.length)
    const before = view.state.doc.sliceString(beforeFrom, range.from)
    const after = view.state.doc.sliceString(range.to, afterTo)

    if (before === marker && after === marker) {
      return {
        changes: [
          { from: afterTo - marker.length, to: afterTo },
          { from: beforeFrom, to: range.from }
        ],
        range: EditorSelection.range(beforeFrom, range.to - marker.length)
      }
    }

    return {
      changes: [
        { from: range.from, insert: marker },
        { from: range.to, insert: marker }
      ],
      range: EditorSelection.range(
        range.from + marker.length,
        range.to + marker.length
      )
    }
  })
  view.dispatch({
    ...transaction,
    userEvent: 'input'
  })
  return true
}

function TabStrip({
  tabs,
  activeId,
  isDirty,
  onSelect,
  onClose
}: {
  tabs: OpenTab[]
  activeId: string | null
  isDirty: (tab: OpenTab) => boolean
  onSelect: (id: string) => void
  onClose: (id: string) => void
}): JSX.Element | null {
  const activeButtonRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    activeButtonRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, tabs.length])

  if (tabs.length === 0) return null
  return (
    <nav className="tab-strip" aria-label="Open files">
      {tabs.map((tab) => {
        const active = tab.id === activeId
        const dirty = isDirty(tab)
        return (
          <button
            key={tab.id}
            ref={active ? activeButtonRef : undefined}
            type="button"
            className={active ? 'tab active' : 'tab'}
            onClick={() => onSelect(tab.id)}
            title={tabLabel(tab)}
          >
            <span className="tab-title">{basename(tab.path)}{tab.mode === 'markdown' ? '' : ` - ${modeLabel(tab.mode)}`}</span>
            {tab.outOfVault && <span className="tab-outside" aria-label="Outside vault">OUT</span>}
            {dirty && <span className="tab-dirty" aria-label="Modified" />}
            {tab.externalStatus && <span className="tab-external" aria-label={tab.externalStatus} />}
            <span
              role="button"
              tabIndex={0}
              className="tab-close"
              aria-label={`Close ${tab.path}`}
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab.id)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                event.stopPropagation()
                onClose(tab.id)
              }}
            >
              x
            </span>
          </button>
        )
      })}
    </nav>
  )
}

function OpenTabsList({
  tabs,
  activeId,
  pinnedPaths,
  isDirty,
  onSelect,
  onTogglePin,
  onRenameFile,
  onDeleteFile
}: {
  tabs: OpenTab[]
  activeId: string | null
  pinnedPaths: Set<string>
  isDirty: (tab: OpenTab) => boolean
  onSelect: (id: string) => void
  onTogglePin: (path: string) => void
  onRenameFile: (path: string) => void
  onDeleteFile: (path: string) => void
}): JSX.Element | null {
  if (tabs.length === 0) return null
  return (
    <section className="open-tabs-panel" aria-labelledby="open-tabs-label">
      <h2 id="open-tabs-label" title="All open tabs">
        Open tabs <span>{tabs.length}</span>
      </h2>
      <div className="open-tabs-list">
        {tabs.map((tab) => {
          const pinned = !tab.outOfVault && hasPath(pinnedPaths, tab.path)
          const actionsUnavailable = tab.outOfVault === true
          const unavailableTitle = 'File actions are available for notes inside the current vault'
          return (
            <div
              key={tab.id}
              className={`tree-row open-tab-row${tab.id === activeId ? ' active' : ''}${pinned ? ' pinned' : ''}`}
            >
              <button
                type="button"
                className="open-tab-select"
                aria-current={tab.id === activeId ? 'true' : undefined}
                onClick={() => onSelect(tab.id)}
                title={tabLabel(tab)}
              >
                <span className="tree-icon">{fileIcon(tab.path)}</span>
                <span className="open-tab-title">{tabLabel(tab)}</span>
                {tab.outOfVault && <span className="tab-outside" aria-label="Outside vault">OUT</span>}
                {isDirty(tab) && <span className="tab-dirty" aria-label="Modified" />}
                {tab.externalStatus && <span className="tab-external" aria-label={tab.externalStatus} />}
              </button>
              <span className="tree-actions open-tab-actions" title={actionsUnavailable ? unavailableTitle : undefined}>
                <button
                  type="button"
                  disabled={actionsUnavailable}
                  aria-label={`${pinned ? 'Unpin' : 'Pin'} ${tab.path}`}
                  title={actionsUnavailable ? unavailableTitle : pinned ? 'Unpin note' : 'Pin note'}
                  onClick={() => onTogglePin(tab.path)}
                >
                  {pinned ? 'unpin' : 'pin'}
                </button>
                <button
                  type="button"
                  disabled={actionsUnavailable}
                  aria-label={`Rename ${tab.path}`}
                  title={actionsUnavailable ? unavailableTitle : 'Rename note'}
                  onClick={() => onRenameFile(tab.path)}
                >
                  rename
                </button>
                <button
                  type="button"
                  disabled={actionsUnavailable}
                  aria-label={`Delete ${tab.path}`}
                  title={actionsUnavailable ? unavailableTitle : 'Delete note'}
                  onClick={() => onDeleteFile(tab.path)}
                >
                  delete
                </button>
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function FileTree({
  entries,
  activePath,
  expanded,
  pinnedPaths,
  onToggle,
  onOpen,
  onOpenTrack,
  onTogglePin,
  onRenameFile,
  onDeleteFile,
  onRenameFolder,
  onDeleteFolder,
  onRevealHidden,
  depth = 0
}: {
  entries: TreeEntry[]
  activePath: string | null
  expanded: Set<string>
  pinnedPaths: Set<string>
  onToggle: (path: string) => void
  onOpen: (path: string) => void
  onOpenTrack: (path: string) => void
  onTogglePin: (path: string) => void
  onRenameFile: (path: string) => void
  onDeleteFile: (path: string) => void
  onRenameFolder: (path: string) => void
  onDeleteFolder: (path: string) => void
  onRevealHidden: (path: string) => void
  depth?: number
}): JSX.Element {
  if (entries.length === 0) {
    return <div className="empty-list">No note files</div>
  }

  return (
    <div className="tree-list">
      {entries.map((entry) => {
        const isDir = entry.kind === 'dir'
        const isExpanded = expanded.has(entry.path)
        const active = activePath != null && samePath(activePath, entry.path)
        const pinned = hasPath(pinnedPaths, entry.path)
        return (
          <div key={entry.path}>
            <button
              type="button"
              className={`${active ? 'tree-row active' : 'tree-row'}${pinned ? ' pinned' : ''}`}
              style={{ paddingLeft: 10 + depth * 16 }}
              onClick={() => {
                if (isDir) onToggle(entry.path)
                else onOpen(entry.path)
              }}
              title={entry.path}
            >
              <span className="tree-chevron">{isDir ? (isExpanded ? 'v' : '>') : ''}</span>
              <span className="tree-icon">{isDir ? 'folder' : fileIcon(entry.path)}</span>
              <span className="tree-name">{entry.name}</span>
              <span className="tree-actions">
                {!isDir && (
                  <span
                    role="button"
                    tabIndex={0}
                    title={pinned ? 'Unpin note' : 'Pin note'}
                    onClick={(event) => {
                      event.stopPropagation()
                      onTogglePin(entry.path)
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      event.stopPropagation()
                      onTogglePin(entry.path)
                    }}
                  >
                    {pinned ? 'unpin' : 'pin'}
                  </span>
                )}
                <span
                  role="button"
                  tabIndex={0}
                  title={isDir ? 'Open folder' : isMarkdownPath(entry.path) ? 'Open with Track Changes' : 'Track Changes is Markdown-only'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (!isDir && isMarkdownPath(entry.path)) onOpenTrack(entry.path)
                  }}
                  onKeyDown={(event) => {
                    if (isDir || !isMarkdownPath(entry.path) || (event.key !== 'Enter' && event.key !== ' ')) return
                    event.preventDefault()
                    event.stopPropagation()
                    onOpenTrack(entry.path)
                  }}
                >
                  track
                </span>
                <span
                  role="button"
                  tabIndex={0}
                  title={isDir ? 'Rename folder' : 'Rename note'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (isDir) onRenameFolder(entry.path)
                    else onRenameFile(entry.path)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    event.stopPropagation()
                    if (isDir) onRenameFolder(entry.path)
                    else onRenameFile(entry.path)
                  }}
                >
                  rename
                </span>
                <span
                  role="button"
                  tabIndex={0}
                  title={isDir ? 'Delete folder' : 'Delete note'}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (isDir) onDeleteFolder(entry.path)
                    else onDeleteFile(entry.path)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    event.stopPropagation()
                    if (isDir) onDeleteFolder(entry.path)
                    else onDeleteFile(entry.path)
                  }}
                >
                  delete
                </span>
              </span>
            </button>
            {isDir && isExpanded && (
              <>
                <FileTree
                  entries={entry.children}
                  activePath={activePath}
                  expanded={expanded}
                  pinnedPaths={pinnedPaths}
                  onToggle={onToggle}
                  onOpen={onOpen}
                  onOpenTrack={onOpenTrack}
                  onTogglePin={onTogglePin}
                  onRenameFile={onRenameFile}
                  onDeleteFile={onDeleteFile}
                  onRenameFolder={onRenameFolder}
                  onDeleteFolder={onDeleteFolder}
                  onRevealHidden={onRevealHidden}
                  depth={depth + 1}
                />
                {entry.hiddenChildren && entry.hiddenChildren.length > 0 && (
                  <button
                    type="button"
                    className="tree-row tree-reveal-row"
                    style={{ paddingLeft: 10 + (depth + 1) * 16 }}
                    onClick={() => onRevealHidden(entry.path)}
                    title={`Show hidden files under ${entry.path}`}
                  >
                    <span className="tree-chevron" />
                    <span className="tree-icon">+</span>
                    <span className="tree-name">Show {countFiles(entry.hiddenChildren)} more files</span>
                  </button>
                )}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PinnedNotes({
  entries,
  focusedEntry,
  activePath,
  onOpen,
  onOpenTrack,
  onTogglePin,
  onRenameFile,
  onDeleteFile
}: {
  entries: TreeEntry[]
  focusedEntry: TreeEntry | null
  activePath: string | null
  onOpen: (path: string) => void
  onOpenTrack: (path: string) => void
  onTogglePin: (path: string) => void
  onRenameFile: (path: string) => void
  onDeleteFile: (path: string) => void
}): JSX.Element | null {
  const focusedIsPinned = focusedEntry != null && entries.some((entry) => samePath(entry.path, focusedEntry.path))
  const visibleFocusedEntry = focusedIsPinned ? null : focusedEntry
  if (entries.length === 0 && visibleFocusedEntry == null) return null
  return (
    <div className="pinned-notes">
      <div className="tree-list">
        {entries.map((entry) => (
          <SidebarNoteRow
            key={entry.path}
            entry={entry}
            active={activePath != null && samePath(activePath, entry.path)}
            pinned
            onOpen={onOpen}
            onOpenTrack={onOpenTrack}
            onTogglePin={onTogglePin}
            onRenameFile={onRenameFile}
            onDeleteFile={onDeleteFile}
          />
        ))}
        {visibleFocusedEntry && (
          <SidebarNoteRow
            key={`focused:${visibleFocusedEntry.path}`}
            entry={visibleFocusedEntry}
            active
            pinned={false}
            onOpen={onOpen}
            onOpenTrack={onOpenTrack}
            onTogglePin={onTogglePin}
            onRenameFile={onRenameFile}
            onDeleteFile={onDeleteFile}
          />
        )}
      </div>
    </div>
  )
}

function SidebarNoteRow({
  entry,
  active,
  pinned,
  onOpen,
  onOpenTrack,
  onTogglePin,
  onRenameFile,
  onDeleteFile
}: {
  entry: TreeEntry
  active: boolean
  pinned: boolean
  onOpen: (path: string) => void
  onOpenTrack: (path: string) => void
  onTogglePin: (path: string) => void
  onRenameFile: (path: string) => void
  onDeleteFile: (path: string) => void
}): JSX.Element {
  return (
    <button
      type="button"
      className={`${active ? 'tree-row active' : 'tree-row'}${pinned ? ' pinned' : ''}`}
      onClick={() => onOpen(entry.path)}
      title={entry.path}
    >
      <span className="tree-chevron" />
      <span className="tree-icon">{fileIcon(entry.path)}</span>
      <span className="tree-name">{entry.path}</span>
      <span className="tree-actions">
        <span
          role="button"
          tabIndex={0}
          title={pinned ? 'Unpin note' : 'Pin note'}
          onClick={(event) => {
            event.stopPropagation()
            onTogglePin(entry.path)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            onTogglePin(entry.path)
          }}
        >
          {pinned ? 'unpin' : 'pin'}
        </span>
        <span
          role="button"
          tabIndex={0}
          title={isMarkdownPath(entry.path) ? 'Open with Track Changes' : 'Track Changes is Markdown-only'}
          onClick={(event) => {
            event.stopPropagation()
            if (isMarkdownPath(entry.path)) onOpenTrack(entry.path)
          }}
          onKeyDown={(event) => {
            if (!isMarkdownPath(entry.path) || (event.key !== 'Enter' && event.key !== ' ')) return
            event.preventDefault()
            event.stopPropagation()
            onOpenTrack(entry.path)
          }}
        >
          track
        </span>
        <span
          role="button"
          tabIndex={0}
          title="Rename note"
          onClick={(event) => {
            event.stopPropagation()
            onRenameFile(entry.path)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            onRenameFile(entry.path)
          }}
        >
          rename
        </span>
        <span
          role="button"
          tabIndex={0}
          title="Delete note"
          onClick={(event) => {
            event.stopPropagation()
            onDeleteFile(entry.path)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            onDeleteFile(entry.path)
          }}
        >
          delete
        </span>
      </span>
    </button>
  )
}

function SearchResults({
  matches,
  searching,
  activePath,
  onOpen
}: {
  matches: ContentMatch[]
  searching: boolean
  activePath: string | null
  onOpen: (match: ContentMatch) => void
}): JSX.Element {
  if (searching && matches.length === 0) {
    return <div className="empty-list">Searching...</div>
  }
  if (matches.length === 0) {
    return <div className="empty-list">No content matches</div>
  }
  return (
    <div className="result-list">
      {matches.map((match, index) => (
        <button
          key={`${match.path}:${match.lineNumber}:${index}`}
          type="button"
          className={activePath != null && samePath(activePath, match.path) ? 'result-row active' : 'result-row'}
          onClick={() => onOpen(match)}
          title={`${match.path}:${match.lineNumber} — ${match.occurrences ?? 0} occurrences in file`}
        >
          <span className="result-path">{match.path}</span>
          <span className="result-line">{match.lineNumber}</span>
          <span className="result-text">{match.lineText}</span>
        </button>
      ))}
    </div>
  )
}

function removeTreePaths(entries: TreeEntry[], isDeleted: (path: string) => boolean): TreeEntry[] {
  return entries.filter((entry) => !isDeleted(entry.path)).map((entry) => entry.kind === 'dir'
    ? {
        ...entry,
        children: removeTreePaths(entry.children, isDeleted),
        ...(entry.hiddenChildren ? { hiddenChildren: removeTreePaths(entry.hiddenChildren, isDeleted) } : {})
      }
    : entry)
}

function filterTree(
  entries: TreeEntry[],
  query: string,
  revealedFolders: Set<string>,
  pinnedPaths: Set<string>
): TreeEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return entries

  return entries.flatMap((entry) => {
    const selfMatches =
      entry.name.toLowerCase().includes(needle) ||
      entry.path.toLowerCase().includes(needle)
    if (entry.kind === 'file') return selfMatches ? [entry] : []

    if (selfMatches) {
      return [entry]
    }

    const children = filterTree(entry.children, query, revealedFolders, pinnedPaths)
    if (children.length > 0) {
      return [{ ...entry, children }]
    }
    return []
  })
}

function sortSearchTree(entries: TreeEntry[], sort: SearchSort = 'newest', query = ''): TreeEntry[] {
  return entries
    .map((entry) => {
      if (entry.kind === 'file') return { ...entry, occurrences: countPathOccurrences(entry.path, query) }
      const children = sortSearchTree(entry.children, sort, query)
      // Date ordering uses the first matching descendant; occurrence ordering
      // ranks folders by the total matches in their visible descendant paths.
      return {
        ...entry,
        children,
        updatedAt: children[0]?.updatedAt ?? 0,
        occurrences: children.reduce((total, child) => total + (child.occurrences ?? 0), 0)
      }
    })
    .sort((left, right) => compareSearchFiles(left, right, sort))
}

function countFiles(entries: TreeEntry[]): number {
  return entries.reduce((total, entry) => {
    if (entry.kind === 'file') return total + 1
    return total + countFiles(entry.children)
  }, 0)
}

function collectFilePaths(entries: TreeEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === 'file') return [entry.path]
    return collectFilePaths(entry.children)
  })
}

function collectPinnedFiles(entries: TreeEntry[], pinnedPaths: Set<string>): TreeEntry[] {
  const filesByPath = new Map<string, TreeEntry>()
  const visit = (items: TreeEntry[]) => {
    for (const item of items) {
      if (item.kind === 'file') {
        filesByPath.set(pathKey(item.path), item)
      } else {
        visit(item.children)
      }
    }
  }
  visit(entries)
  const seen = new Set<string>()
  return [...pinnedPaths]
    .map((path) => filesByPath.get(pathKey(path)))
    .filter((entry): entry is TreeEntry => Boolean(entry))
    .filter((entry) => {
      const key = pathKey(entry.path)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

function findFileEntry(entries: TreeEntry[], path: string): TreeEntry | null {
  for (const entry of entries) {
    if (entry.kind === 'file') {
      if (samePath(entry.path, path)) return entry
      continue
    }
    const match = findFileEntry(entry.children, path)
    if (match) return match
  }
  return null
}

function collectDirPaths(entries: TreeEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === 'file') return []
    return [entry.path, ...collectDirPaths(entry.children)]
  })
}

function basename(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.split('/').filter(Boolean).pop() ?? path
}

function panePathLabel(path: string): string {
  // In-vault tab paths are already vault-relative; never prepend the vault root.
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  const label = parts.slice(-3).join('/')
  return parts.length > 3 ? `…/${label}` : label
}

function parentFolder(path: string): string {
  const normalized = path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
}

function noteName(path: string): string {
  const name = basename(path.trim())
  return name || 'untitled.md'
}

function saveAsDefaultPath(root: string, path: string, outOfVault: boolean): string {
  if (!path) return root
  if (outOfVault) return path
  return `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${path.replace(/\\/g, '/')}`
}

function saveAsRequestPath(root: string, selectedPath: string, caseSensitive: boolean): string {
  const prefix = `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/`
  const normalized = selectedPath.replace(/\\/g, '/')
  const inside = caseSensitive
    ? normalized.startsWith(prefix)
    : normalized.toLowerCase().startsWith(prefix.toLowerCase())
  return inside ? normalized.slice(prefix.length) : selectedPath
}

function saveAsFilters(path: string, mode: EditorMode): DialogFilter[] {
  const extension = path.match(/\.([^.\/\\]+)$/)?.[1].toLowerCase()
  const markdown = { name: 'Markdown', extensions: extension === 'markdown' ? ['markdown', 'md'] : ['md', 'markdown'] }
  if (mode === 'track') return [markdown]
  const filters = [
    markdown,
    { name: 'Typst', extensions: ['typ'] },
    { name: 'Plain text', extensions: ['txt'] },
    { name: 'CSV', extensions: ['csv'] },
    { name: 'JSON', extensions: ['json'] }
  ]
  const preferred = filters.findIndex((filter) => filter.extensions.includes(extension ?? 'md'))
  if (preferred > 0) filters.unshift(...filters.splice(preferred, 1))
  return filters
}

function folderAncestors(path: string): string[] {
  const parts = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path)
}

function isPlainTextPath(path: string | null): boolean {
  return !!path && /\.(txt|csv|json)$/i.test(path)
}

function fileIcon(path: string): string {
  return isPlainTextPath(path) ? path.split('.').pop()!.toLowerCase() : isTypstPath(path) ? 'typ' : 'md'
}

function createEmptyNavigationHistories(): NavigationHistories {
  return {
    main: { entries: [], index: -1 },
    split: { entries: [], index: -1 }
  }
}

function sameNavigationEntry(
  left: NavigationEntry | undefined,
  right: NavigationEntry | undefined
): boolean {
  return !!left && !!right && left.mode === right.mode && samePath(left.path, right.path)
}

function selectAdjacentTab(
  tabs: OpenTab[],
  activeId: string,
  direction: -1 | 1,
  select: (id: string) => void
): void {
  const index = tabs.findIndex((tab) => tab.id === activeId)
  if (index < 0) return
  const nextIndex = (index + direction + tabs.length) % tabs.length
  select(tabs[nextIndex].id)
}

function tabId(path: string, mode: EditorMode): string {
  return `${mode}:${pathKey(path)}`
}

function modeLabel(mode: EditorMode): string {
  if (mode === 'track') return 'Track'
  if (mode === 'canvas') return 'Canvas'
  return 'Markdown'
}

function tabLabel(tab: OpenTab): string {
  return tab.mode === 'markdown' ? tab.path : `${tab.path} - ${modeLabel(tab.mode)}`
}

function pathKey(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return currentPathsCaseSensitive ? normalized : normalized.toLowerCase()
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

function isPrivateVaultPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return normalized === '.h' || normalized.startsWith('.h/')
}

function isPrivateVaultRequest(path: string, root: string): boolean {
  const normalized = pathKey(path).replace(/^(\.\/)+/, '')
  const prefix = `${pathKey(root)}/`
  return isPrivateVaultPath(normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized)
}

// Public sessions still persist while locked, without losing deferred private tabs.
function withDeferredPrivateTabs(session: StoredSession, deferred?: StoredSession | null): StoredSession {
  if (!deferred) return session
  const privateTabs = (deferred.openTabs ?? deferred.openPaths?.map((path) => ({ path, mode: 'markdown' as const })) ?? [])
    .filter((tab) => isPrivateVaultPath(tab.path))
  const existing = new Set(session.openTabs.map((tab) => tabId(tab.path, tab.mode)))
  return { ...session, openTabs: [...session.openTabs, ...privateTabs.filter((tab) => !existing.has(tabId(tab.path, tab.mode)))] }
}

function hasPath(paths: Set<string>, path: string): boolean {
  const key = pathKey(path)
  return [...paths].some((candidate) => pathKey(candidate) === key)
}

function isPathInsideFolder(path: string, folder: string): boolean {
  const folderKey = pathKey(folder)
  return pathKey(path).startsWith(`${folderKey}/`)
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>()
  return paths.filter((path) => {
    const key = pathKey(path)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function isRawSourceMode(mode: EditorMode): boolean {
  return mode === 'markdown' || mode === 'canvas'
}

function countEditorText(state: EditorState): TextCountResult {
  const selectedRanges = state.selection.ranges.filter((range) => !range.empty)
  const scope = selectedRanges.length > 0 ? 'selection' : 'document'
  const texts = selectedRanges.length > 0
    ? selectedRanges.map((range) => state.doc.sliceString(range.from, range.to))
    : [state.doc.toString()]
  const characters = texts.reduce((total, text) => total + text.length, 0)
  const words = texts.reduce((total, text) => total + countWords(text), 0)
  return { scope, words, characters }
}

function countWords(text: string): number {
  return text.trim().match(/\S+/g)?.length ?? 0
}

function formatCount(count: number): string {
  return new Intl.NumberFormat().format(count)
}

function documentRevision(tab: OpenTab, body: string): string {
  return JSON.stringify([tab.id, tab.path, body, tab.savedBody, tab.externalStatus, tab.trackState])
}

function uniqueSaveTargets(tabs: OpenTab[]): OpenTab[] {
  const seenRawPaths = new Set<string>()
  return tabs.filter((tab) => {
    if (!isRawSourceMode(tab.mode)) return true
    const key = pathKey(tab.path)
    if (seenRawPaths.has(key)) return false
    seenRawPaths.add(key)
    return true
  })
}

async function saveTabBodyWithConflictCheck(tab: OpenTab, body: string): Promise<SaveResult> {
  let result: SaveNoteCommandResult
  try {
    result = await invoke<SaveNoteCommandResult>('save_note_if_unchanged', {
      path: tab.path,
      body,
      expectedBody: tab.savedBody
    })
  } catch (err) {
    return {
      saved: false,
      message: `Could not verify disk state for ${tab.path}; save blocked to avoid overwriting a moved or deleted file. ${String(err)}`
    }
  }

  if (result.status === 'conflict') {
    const disk = result.current
    if (disk.body === body) {
      return { saved: true, note: disk }
    }
    if (isMarkdownPath(tab.path) && !tab.outOfVault) {
      const candidate = await invoke<NoteContent>('write_track_merge_candidate', {
        path: tab.path,
        body
      })
      return {
        saved: false,
        conflictPath: candidate.path,
        message: `Disk changed for ${tab.path}. Wrote your unsaved version to ${candidate.path} for diff/merge; original disk file was not overwritten.`
      }
    }
    return {
      saved: false,
      message: `Disk changed for ${tab.path}. Save blocked to avoid overwriting external changes.`
    }
  }

  return { saved: true, note: result.note }
}

async function saveWindowPlacement(appWindow: ReturnType<typeof getCurrentWindow>): Promise<void> {
  try {
    const [position, size] = await Promise.all([
      appWindow.outerPosition(),
      appWindow.innerSize()
    ])
    writeStoredWindowPlacement({
      x: position.x,
      y: position.y,
      width: size.width,
      height: size.height
    })
  } catch {
    // Window placement is best effort.
  }
}

async function restoreWindowPlacement(appWindow: ReturnType<typeof getCurrentWindow>): Promise<void> {
  const placement = readStoredWindowPlacement()
  if (!placement) return

  const monitors = await availableMonitors()
  if (!windowPlacementIsVisible(placement, monitors)) return

  await appWindow.setSize(new PhysicalSize(placement.width, placement.height))
  await appWindow.setPosition(new PhysicalPosition(placement.x, placement.y))
}

function readStoredWindowPlacement(): StoredWindowPlacement | null {
  try {
    const raw = localStorage.getItem(WINDOW_PLACEMENT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredWindowPlacement>
    if (
      typeof parsed.x !== 'number' ||
      typeof parsed.y !== 'number' ||
      typeof parsed.width !== 'number' ||
      typeof parsed.height !== 'number' ||
      parsed.width < 480 ||
      parsed.height < 320
    ) {
      return null
    }
    return {
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      width: Math.round(parsed.width),
      height: Math.round(parsed.height)
    }
  } catch {
    return null
  }
}

function writeStoredWindowPlacement(placement: StoredWindowPlacement): void {
  try {
    localStorage.setItem(WINDOW_PLACEMENT_KEY, JSON.stringify(placement))
  } catch {
    // Ignore quota/storage failures; placement restore is best effort.
  }
}

function readStoredSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY)
    if (!raw) return 340
    return clamp(Number(raw), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
  } catch {
    return 340
  }
}

function writeStoredSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)))
  } catch {
    // Ignore storage failures; the in-memory width still applies.
  }
}

function readStoredEditorSplitRatio(): number {
  try {
    const raw = localStorage.getItem(EDITOR_SPLIT_RATIO_KEY)
    if (!raw) return 0.5
    return clamp(Number(raw), EDITOR_SPLIT_MIN_RATIO, EDITOR_SPLIT_MAX_RATIO)
  } catch {
    return 0.5
  }
}

function writeStoredEditorSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(EDITOR_SPLIT_RATIO_KEY, String(clamp(ratio, EDITOR_SPLIT_MIN_RATIO, EDITOR_SPLIT_MAX_RATIO)))
  } catch {
    // Ignore storage failures; the in-memory ratio still applies.
  }
}

function readStoredPreviewSplitRatio(): number {
  try {
    const raw = localStorage.getItem(PREVIEW_SPLIT_RATIO_KEY)
    if (!raw) return 0.5
    return clamp(Number(raw), PREVIEW_SPLIT_MIN_RATIO, PREVIEW_SPLIT_MAX_RATIO)
  } catch {
    return 0.5
  }
}

function writeStoredPreviewSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(PREVIEW_SPLIT_RATIO_KEY, String(clamp(ratio, PREVIEW_SPLIT_MIN_RATIO, PREVIEW_SPLIT_MAX_RATIO)))
  } catch {
    // Ignore storage failures; the in-memory ratio still applies.
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

function readCanvasMarkdownDisplayMode(): CanvasMarkdownDisplayMode {
  try {
    return localStorage.getItem(CANVAS_MARKDOWN_DISPLAY_KEY) === 'raw' ? 'raw' : 'summary'
  } catch {
    return 'summary'
  }
}

function readCanvasDocumentDisplayMode(): CanvasDocumentDisplayMode {
  try {
    return localStorage.getItem(CANVAS_DOCUMENT_DISPLAY_KEY) === 'panel' ? 'panel' : 'node'
  } catch {
    return 'node'
  }
}


function windowPlacementIsVisible(
  placement: StoredWindowPlacement,
  monitors: Awaited<ReturnType<typeof availableMonitors>>
): boolean {
  if (monitors.length === 0) return true
  const centerX = placement.x + placement.width / 2
  const centerY = placement.y + placement.height / 2
  return monitors.some((monitor) => {
    const area = monitor.workArea
    return (
      centerX >= area.position.x &&
      centerX <= area.position.x + area.size.width &&
      centerY >= area.position.y &&
      centerY <= area.position.y + area.size.height
    )
  })
}

function isAppChromeTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : null
  if (!element) return true
  return !element.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"], .cm-editor')
}

async function loadOrCreateTrackState(path: string, body: string): Promise<TrackState> {
  const saved = await invoke<TrackState | null>('read_track_state', { path })
  if (saved) {
    if (tiptapToMarkdown(saved.currentDoc).trimEnd() !== body.trimEnd()) {
      throw new Error(`Track metadata for ${path} differs from the note on disk. Open it in Markdown and reconcile the two versions before using Track mode. Both versions have been kept.`)
    }
    return saved
  }
  const { createInitialTrackState } = await import('./track/TrackChangesEditor')
  return createInitialTrackState(path, markdownToTiptap(body))
}

function sessionKey(root: string): string {
  return `${SESSION_KEY_PREFIX}${root}`
}

function readStoredSession(root: string): StoredSession | null {
  try {
    const raw = localStorage.getItem(sessionKey(root))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSession>
    const openTabs = Array.isArray(parsed.openTabs)
        ? parsed.openTabs.filter((tab): tab is { path: string; mode: EditorMode } =>
          typeof tab?.path === 'string' && (tab.mode === 'markdown' || tab.mode === 'track' || tab.mode === 'canvas')
        )
      : []
    return {
      openTabs,
      openPaths: Array.isArray(parsed.openPaths)
        ? parsed.openPaths.filter((path): path is string => typeof path === 'string')
        : [],
      activeId: typeof parsed.activeId === 'string' ? parsed.activeId : parsed.activeId === null ? null : undefined,
      activePath: typeof parsed.activePath === 'string' ? parsed.activePath : null,
      splitOpen: parsed.splitOpen === true,
      splitPath: typeof parsed.splitPath === 'string' ? parsed.splitPath : null,
      splitMode: parsed.splitMode === 'markdown' || parsed.splitMode === 'track' || parsed.splitMode === 'canvas' ? parsed.splitMode : null,
      expanded: Array.isArray(parsed.expanded)
        ? parsed.expanded.filter((path): path is string => typeof path === 'string')
        : [],
      pinnedPaths: Array.isArray(parsed.pinnedPaths)
        ? parsed.pinnedPaths.filter((path): path is string => typeof path === 'string')
        : [],
      recentPaths: Array.isArray(parsed.recentPaths)
        ? parsed.recentPaths.filter((path): path is string => typeof path === 'string')
        : [],
      fileQuery: typeof parsed.fileQuery === 'string' ? parsed.fileQuery : '',
      contentUsesFileFilter: parsed.contentUsesFileFilter === true
    }
  } catch {
    return null
  }
}

function writeStoredSession(root: string, session: StoredSession): void {
  try {
    localStorage.setItem(sessionKey(root), JSON.stringify(session))
  } catch {
    // Ignore quota/storage failures; session restore is best effort.
  }
}

function normalizeCalendarEvents(events: CalendarEvent[]): CalendarEvent[] {
  return events
    .map(normalizeCalendarEvent)
    .filter((event) => event.id && event.date && event.title)
    .sort(compareCalendarEvents)
}

function normalizeCalendarEvent(event: CalendarEvent): CalendarEvent {
  const date = isIsoDate(event.date) ? event.date : todayIsoDate()
  const recurrence = normalizeCalendarRecurrence(event.recurrence)
  const recurrenceEndDate =
    recurrence !== 'none' && isIsoDate(event.recurrenceEndDate) && event.recurrenceEndDate >= date
      ? event.recurrenceEndDate
      : ''
  return {
    id: event.id || createCalendarEventId(),
    date,
    title: event.title.trim(),
    time: isTimeValue(event.time) ? event.time : '',
    notes: event.notes ?? '',
    recurrence,
    recurrenceEndDate
  }
}

function compareCalendarEvents(left: CalendarEvent, right: CalendarEvent): number {
  return (
    left.date.localeCompare(right.date) ||
    (left.time || '99:99').localeCompare(right.time || '99:99') ||
    left.title.localeCompare(right.title)
  )
}

function createCalendarEventId(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `evt_${random}`
}

function todayIsoDate(): string {
  const now = new Date()
  const offsetMs = now.getTimezoneOffset() * 60 * 1000
  return new Date(now.getTime() - offsetMs).toISOString().slice(0, 10)
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function isTimeValue(value: string): boolean {
  return value === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function normalizeCalendarRecurrence(value: string | undefined): CalendarEvent['recurrence'] {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'none'
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
