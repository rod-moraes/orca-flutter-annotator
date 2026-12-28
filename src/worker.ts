import { spawnSync } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import { formatFlutterFeedbackMarkdown } from './markdown'
import type {
  AgentTarget,
  AnnotationIntent,
  AnnotatorSnapshot,
  ConnectionStatus,
  WidgetAnnotation,
  WidgetDraft
} from './protocol'
import {
  extractVmServiceUriFromTerminal,
  normalizeVmServiceUri,
  VmServiceInspectorClient,
  type SelectedWidgetInfo,
  type WebSocketFactory
} from './vm_service'

const STATUS_BAR_ID = 'flutter-annotator-status'
const DEFAULT_WORKSPACE_KEY = '__default__'
const LEGACY_STORAGE_ANNOTATIONS = 'annotations'
const LEGACY_STORAGE_VM_URL = 'vmServiceUrl'

export interface WorkerRuntimeOptions {
  createSocket?: WebSocketFactory
  copyToClipboard?: (text: string) => boolean
}

interface WorkspaceSession {
  key: string
  workspaceId: string | null
  workspacePath: string | null
  client: VmServiceInspectorClient
  status: ConnectionStatus
  vmServiceUrl: string
  lastError: string | null
  flutterTerminalId: string | null
  draft: WidgetDraft | null
  annotations: WidgetAnnotation[]
  targets: AgentTarget[]
  annotationSeq: number
  initPromise: Promise<void> | null
}

function defaultCopyToClipboard(text: string): boolean {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === 'darwin'
      ? [{ cmd: 'pbcopy', args: [] }]
      : process.platform === 'win32'
        ? [{ cmd: 'clip', args: [] }]
        : [
            { cmd: 'wl-copy', args: [] },
            { cmd: 'xclip', args: ['-selection', 'clipboard'] }
          ]

  for (const candidate of candidates) {
    const result = spawnSync(candidate.cmd, candidate.args, {
      input: text,
      encoding: 'utf8'
    })
    if (!result.error && result.status === 0) {
      return true
    }
  }
  return false
}

function parseStoredAnnotations(raw: unknown): WidgetAnnotation[] {
  if (!Array.isArray(raw)) return []
  const items: WidgetAnnotation[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    if (typeof obj.id !== 'string' || typeof obj.widgetName !== 'string') continue
    const intent: AnnotationIntent = obj.intent === 'question' ? 'question' : 'change'
    const rawLoc = obj.location as Record<string, unknown> | undefined
    const location =
      rawLoc && typeof rawLoc.file === 'string'
        ? {
            file: rawLoc.file,
            line: typeof rawLoc.line === 'number' ? rawLoc.line : 1,
            column: typeof rawLoc.column === 'number' ? rawLoc.column : 1
          }
        : undefined
    const item: WidgetAnnotation = {
      id: obj.id,
      widgetName: obj.widgetName,
      widgetPath: Array.isArray(obj.widgetPath)
        ? obj.widgetPath.filter((name): name is string => typeof name === 'string')
        : [],
      intent,
      feedback: typeof obj.feedback === 'string' ? obj.feedback : '',
      createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now()
    }
    if (typeof obj.runtimeType === 'string') item.runtimeType = obj.runtimeType
    if (location) item.location = location
    if (typeof obj.textPreview === 'string') item.textPreview = obj.textPreview
    items.push(item)
  }
  return items
}

function draftToAnnotation(draft: WidgetDraft, id: string): WidgetAnnotation {
  const item: WidgetAnnotation = {
    id,
    widgetName: draft.widgetName,
    widgetPath: draft.widgetPath,
    intent: draft.intent,
    feedback: draft.feedback,
    createdAt: Date.now()
  }
  if (draft.runtimeType) item.runtimeType = draft.runtimeType
  if (draft.location) item.location = draft.location
  if (draft.textPreview) item.textPreview = draft.textPreview
  return item
}

function annotationsStorageKey(workspaceKey: string): string {
  return workspaceKey === DEFAULT_WORKSPACE_KEY
    ? LEGACY_STORAGE_ANNOTATIONS
    : `ws:${workspaceKey}:annotations`
}

function vmUrlStorageKey(workspaceKey: string): string {
  return workspaceKey === DEFAULT_WORKSPACE_KEY
    ? LEGACY_STORAGE_VM_URL
    : `ws:${workspaceKey}:vmServiceUrl`
}

let activeSessionsRegistry: Map<string, WorkspaceSession> | null = null

export function createWorkerActivator(options: WorkerRuntimeOptions = {}) {
  const copyClipboard = options.copyToClipboard ?? defaultCopyToClipboard

  return function activate(orca: OrcaWorkerApi): void {
    const sessions = new Map<string, WorkspaceSession>()
    activeSessionsRegistry = sessions
    let activeWorkspaceKey = DEFAULT_WORKSPACE_KEY

    function getOrCreateSession(workspaceKey: string, workspaceId: string | null): WorkspaceSession {
      const existing = sessions.get(workspaceKey)
      if (existing) {
        if (workspaceId) existing.workspaceId = workspaceId
        return existing
      }

      const session: WorkspaceSession = {
        key: workspaceKey,
        workspaceId,
        workspacePath: null,
        client: null as unknown as VmServiceInspectorClient,
        status: 'disconnected',
        vmServiceUrl: '',
        lastError: null,
        flutterTerminalId: null,
        draft: null,
        annotations: [],
        targets: [],
        annotationSeq: 1,
        initPromise: null
      }

      session.client = new VmServiceInspectorClient(
        {
          onWidgetSelected: (info) => {
            setDraftFromWidget(session, info)
          },
          onInspectModeChanged: () => {
            if (session.key === activeWorkspaceKey) {
              void syncStatusBar(session)
              postSnapshot(session)
            }
          },
          onServicesChanged: () => postSnapshot(session),
          onDisconnected: () => {
            session.status = 'disconnected'
            if (session.key === activeWorkspaceKey) {
              void syncStatusBar(session)
              postSnapshot(session)
            }
          }
        },
        options.createSocket
      )

      sessions.set(workspaceKey, session)
      return session
    }

    function ensureSessionStorage(session: WorkspaceSession): Promise<void> {
      if (!session.initPromise) {
        session.initPromise = (async () => {
          const [storedAnnotations, storedUrl] = await Promise.all([
            orca.storage.get(annotationsStorageKey(session.key)).catch(() => null),
            orca.storage.get(vmUrlStorageKey(session.key)).catch(() => null)
          ])
          session.annotations = parseStoredAnnotations(storedAnnotations)
          if (typeof storedUrl === 'string') {
            session.vmServiceUrl = storedUrl
          }
        })()
      }
      return session.initPromise
    }

    function buildSnapshot(session: WorkspaceSession): AnnotatorSnapshot {
      const hasTerminal = Boolean(session.flutterTerminalId)
      return {
        status: session.status,
        vmServiceUrl: session.client.url ?? session.vmServiceUrl,
        isolateName: session.client.currentIsolateName,
        inspecting: session.client.isInspecting,
        canHotReload: hasTerminal || session.client.canHotReload,
        canHotRestart: hasTerminal || session.client.canHotRestart,
        flutterTerminalId: session.flutterTerminalId,
        lastError: session.lastError,
        draft: session.draft,
        annotations: session.annotations,
        targets: session.targets,
        workspaceId: session.workspaceId,
        workspacePath: session.workspacePath
      }
    }

    function postSnapshot(session: WorkspaceSession): void {
      if (session.key !== activeWorkspaceKey) return
      orca.panels.post('annotator.changed', buildSnapshot(session))
    }

    async function persistAnnotations(session: WorkspaceSession): Promise<void> {
      await orca.storage
        .set(annotationsStorageKey(session.key), session.annotations as unknown as never)
        .catch(() => undefined)
    }

    async function syncStatusBar(session: WorkspaceSession): Promise<void> {
      if (session.key !== activeWorkspaceKey) return
      const countSuffix = session.annotations.length > 0 ? ` (${session.annotations.length})` : ''
      const text = session.client.isInspecting ? `Annotating${countSuffix}` : `Flutter${countSuffix}`
      const tone = session.client.isInspecting
        ? 'accent'
        : session.status === 'connected'
          ? 'success'
          : 'neutral'
      const tooltip = session.client.isInspecting
        ? 'Click to exit Flutter widget annotate mode'
        : 'Toggle Flutter widget annotate mode (Cmd+Option+A)'

      await orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ID,
          icon: 'layers',
          text,
          tone,
          tooltip
        })
        .catch(() => undefined)
    }

    async function listAgents(session: WorkspaceSession) {
      const listed = await orca.host
        .call('agents.list', session.workspaceId ? { workspaceId: session.workspaceId } : undefined)
        .catch(() => orca.host.call('agents.list').catch(() => null))
      return listed?.agents ?? []
    }

    /**
     * Sends Markdown and presses Enter only in a terminal that runs an agent right now: in a plain
     * shell, text taken from the app or the repository would run as a command.
     */
    async function sendMarkdown(session: WorkspaceSession, terminalId: string, markdown: string): Promise<boolean> {
      const agents = await listAgents(session)
      if (!agents.some((agent) => agent.terminalId === terminalId)) {
        session.lastError = 'That terminal has no running agent. Pick another one or use Copy Markdown.'
        return false
      }
      session.lastError = null
      const result = await orca.host.call('terminal.sendText', { terminalId, text: markdown, enter: true })
      return result.accepted
    }

    async function resolveActiveSession(options?: { refreshDetails?: boolean }): Promise<WorkspaceSession> {
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      const workspaceId = context?.workspaceId ?? null
      const workspaceKey = workspaceId ?? DEFAULT_WORKSPACE_KEY
      activeWorkspaceKey = workspaceKey

      const session = getOrCreateSession(workspaceKey, workspaceId)
      await ensureSessionStorage(session)

      if (options?.refreshDetails === false) {
        return session
      }

      if (workspaceId) {
        const listed = await orca.host.call('workspace.list').catch(() => null)
        session.workspacePath = listed?.workspaces.find((ws) => ws.id === workspaceId)?.path ?? session.workspacePath
      }

      const agents = await listAgents(session)
      const nextTargets: AgentTarget[] = []
      const seenTerminals = new Set<string>()
      const activeTerminalIds = new Set((context?.terminals ?? []).map((t) => t.id))

      if (session.flutterTerminalId && !activeTerminalIds.has(session.flutterTerminalId)) {
        session.flutterTerminalId = null
      }

      for (const agent of agents) {
        if (!agent.terminalId || seenTerminals.has(agent.terminalId)) continue
        if (activeTerminalIds.size > 0 && !activeTerminalIds.has(agent.terminalId)) continue
        seenTerminals.add(agent.terminalId)
        const title = agent.title?.trim() || agent.agent || 'Agent'
        nextTargets.push({
          terminalId: agent.terminalId,
          label: `${title} (${agent.state})`,
          agent: agent.agent,
          state: agent.state
        })
      }

      // Agent terminals are never taken for the `flutter run` one: hot reload types keys into it.
      const agentTerminals = new Set(agents.map((agent) => agent.terminalId))
      if (session.flutterTerminalId && agentTerminals.has(session.flutterTerminalId)) {
        session.flutterTerminalId = null
      }
      session.flutterTerminalId ??=
        context?.terminals.find((term) => /flutter run/i.test(term.title ?? '') && !agentTerminals.has(term.id))?.id ??
        null

      session.targets = nextTargets
      return session
    }

    async function resolveTargetSession(workspaceId?: string): Promise<WorkspaceSession> {
      if (workspaceId) {
        const session = getOrCreateSession(workspaceId, workspaceId)
        await ensureSessionStorage(session)
        return session
      }
      return resolveActiveSession({ refreshDetails: false })
    }

    function setDraftFromWidget(session: WorkspaceSession, info: SelectedWidgetInfo): void {
      const prevIntent: AnnotationIntent = session.draft?.intent ?? 'change'
      const prevFeedback = session.draft?.feedback ?? ''
      const nextDraft: WidgetDraft = {
        widgetName: info.widgetName,
        widgetPath: info.widgetPath,
        candidates: info.candidates,
        selectedCandidateIndex: 0,
        intent: prevIntent,
        feedback: prevFeedback
      }
      if (info.runtimeType) nextDraft.runtimeType = info.runtimeType
      if (info.location) nextDraft.location = info.location
      if (info.textPreview) nextDraft.textPreview = info.textPreview
      session.draft = nextDraft
      session.lastError = null
      postSnapshot(session)
    }

    async function connectToUrl(session: WorkspaceSession, rawUrl: string): Promise<AnnotatorSnapshot> {
      const normalized = normalizeVmServiceUri(rawUrl)
      if (!normalized) {
        session.status = 'error'
        session.lastError = 'Enter a local Dart VM Service URL (127.0.0.1, localhost or ::1), for example http://127.0.0.1:54321/token=/'
        postSnapshot(session)
        return buildSnapshot(session)
      }

      session.status = 'connecting'
      session.lastError = null
      session.vmServiceUrl = normalized
      postSnapshot(session)

      try {
        await session.client.connect(normalized, { projectRoot: session.workspacePath })
        session.status = 'connected'
        session.lastError = null
        await orca.storage.set(vmUrlStorageKey(session.key), normalized).catch(() => undefined)
      } catch (error) {
        session.status = 'error'
        session.lastError = error instanceof Error ? error.message : String(error)
      }

      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    }

    async function discoverAndConnect(session: WorkspaceSession): Promise<AnnotatorSnapshot> {
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      const agentTerminals = new Set((await listAgents(session)).map((agent) => agent.terminalId))
      const terminalIds = (context?.terminals.map((t) => t.id) ?? []).filter((id) => !agentTerminals.has(id))

      let foundUri: string | null = null
      let foundTerminalId: string | null = null
      for (const terminalId of terminalIds) {
        const readResult = await orca.host
          .call('terminal.read', { terminalId, maxLines: 300 })
          .catch(() => null)
        if (!readResult?.lines?.length) continue
        const uri = extractVmServiceUriFromTerminal(readResult.lines.join('\n'))
        if (uri) {
          foundUri = uri
          foundTerminalId = terminalId
          break
        }
      }

      if (foundTerminalId) {
        session.flutterTerminalId = foundTerminalId
      }

      if (!foundUri) {
        if (session.vmServiceUrl) {
          const previous = await connectToUrl(session, session.vmServiceUrl)
          if (previous.status === 'connected') return previous
        }
        session.status = 'disconnected'
        session.lastError =
          'No running `flutter run` found in the terminals of this worktree. Paste the Dart VM Service URL below (Flutter Toolkit: Copy VM URI).'
        await syncStatusBar(session)
        postSnapshot(session)
        return buildSnapshot(session)
      }

      return connectToUrl(session, foundUri)
    }

    async function setInspectMode(session: WorkspaceSession, enabled: boolean): Promise<AnnotatorSnapshot> {
      if (!session.client.isConnected) {
        if (!enabled) {
          return buildSnapshot(session)
        }
        const connected = await discoverAndConnect(session)
        if (connected.status !== 'connected') {
          return connected
        }
      }

      try {
        await session.client.setInspectMode(enabled)
        session.lastError = null
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
      }
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    }

    orca.panels.handle('annotator.state', async () => {
      const session = await resolveActiveSession()
      void syncStatusBar(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.flutterControl', async ({ action }) => {
      const session = await resolveActiveSession()
      const reload = action === 'reload'
      session.lastError = null
      try {
        if (reload ? session.client.canHotReload : session.client.canHotRestart) {
          await (reload ? session.client.hotReload() : session.client.hotRestart())
        } else if (session.flutterTerminalId) {
          const sent = await orca.host.call('terminal.sendText', {
            terminalId: session.flutterTerminalId,
            text: reload ? 'r' : 'R',
            enter: false
          })
          if (!sent.accepted) throw new Error('The `flutter run` terminal did not accept input')
        } else {
          throw new Error('No `flutter run` attached to this app was found')
        }
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
      }
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.discover', async () => {
      const session = await resolveActiveSession()
      return discoverAndConnect(session)
    })

    orca.panels.handle('annotator.connect', async ({ url }) => {
      const session = await resolveActiveSession()
      return connectToUrl(session, url)
    })

    orca.panels.handle('annotator.disconnect', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.client.disconnect(false)
      session.status = 'disconnected'
      session.lastError = null
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.setInspect', async ({ enabled }) => {
      const session = await resolveActiveSession()
      return setInspectMode(session, enabled)
    })

    orca.panels.handle('annotator.captureCurrent', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.client.isConnected) {
        session.lastError = 'Connect to Flutter VM Service first'
        postSnapshot(session)
        return buildSnapshot(session)
      }
      try {
        const info = await session.client.fetchSelectedWidget()
        if (!info) {
          session.lastError = 'No widget is currently selected in Flutter Inspector'
          postSnapshot(session)
        } else {
          setDraftFromWidget(session, info)
        }
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.updateDraft', async ({ intent, feedback, selectedCandidateIndex, workspaceId }) => {
      const session = await resolveTargetSession(workspaceId)
      if (!session.draft) {
        return buildSnapshot(session)
      }
      const feedbackOnly = intent === undefined && selectedCandidateIndex === undefined && feedback !== undefined
      const next: WidgetDraft = {
        widgetName: session.draft.widgetName,
        widgetPath: session.draft.widgetPath,
        candidates: session.draft.candidates,
        selectedCandidateIndex: session.draft.selectedCandidateIndex,
        intent: intent ?? session.draft.intent,
        feedback: feedback !== undefined ? feedback : session.draft.feedback
      }
      if (session.draft.runtimeType) next.runtimeType = session.draft.runtimeType
      if (session.draft.location) next.location = session.draft.location
      if (session.draft.textPreview) next.textPreview = session.draft.textPreview

      if (
        typeof selectedCandidateIndex === 'number' &&
        selectedCandidateIndex >= 0 &&
        selectedCandidateIndex < session.draft.candidates.length
      ) {
        const chosen = session.draft.candidates[selectedCandidateIndex]
        next.selectedCandidateIndex = selectedCandidateIndex
        next.widgetName = chosen.widgetName
        next.widgetPath = chosen.widgetPath
        delete next.runtimeType
        if (chosen.location) {
          next.location = chosen.location
        } else {
          delete next.location
        }
      }

      session.draft = next
      if (!feedbackOnly) {
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.commitDraft', async (input) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return buildSnapshot(session)
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: input?.intent ?? session.draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : session.draft.feedback
      }
      const id = `ann_${Date.now()}_${session.annotationSeq++}`
      session.annotations = [...session.annotations, draftToAnnotation(finalized, id)]
      session.draft = null
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.discardDraft', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.draft = null
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.copyDraft', async (input) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return { markdown: '', copied: false }
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: input?.intent ?? session.draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : session.draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown(
        [draftToAnnotation(finalized, 'draft')],
        session.workspacePath
      )
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendDraft', async ({ terminalId, intent, feedback }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return { sent: false, markdown: '', snapshot: buildSnapshot(session) }
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: intent ?? session.draft.intent,
        feedback: feedback !== undefined ? feedback : session.draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown(
        [draftToAnnotation(finalized, 'draft')],
        session.workspacePath
      )
      const sent = await sendMarkdown(session, terminalId, markdown)
      if (sent) {
        session.draft = null
        postSnapshot(session)
      }
      return { sent, markdown, snapshot: buildSnapshot(session) }
    })

    orca.panels.handle('annotator.update', async ({ id, intent, feedback, workspaceId }) => {
      const session = await resolveTargetSession(workspaceId)
      const feedbackOnly = intent === undefined && feedback !== undefined
      session.annotations = session.annotations.map((item) =>
        item.id === id
          ? {
              ...item,
              intent: intent ?? item.intent,
              feedback: feedback !== undefined ? feedback : item.feedback
            }
          : item
      )
      await persistAnnotations(session)
      if (!feedbackOnly) {
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.remove', async ({ id }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.annotations = session.annotations.filter((item) => item.id !== id)
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.clear', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.annotations = []
      session.draft = null
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.copyMarkdown', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      const markdown = formatFlutterFeedbackMarkdown(session.annotations, session.workspacePath)
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendToAgent', async ({ terminalId, clearAfterSend }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      const markdown = formatFlutterFeedbackMarkdown(session.annotations, session.workspacePath)
      if (!markdown) {
        return { sent: false, markdown: '', snapshot: buildSnapshot(session) }
      }
      const sent = await sendMarkdown(session, terminalId, markdown)
      if (sent && clearAfterSend !== false) {
        session.annotations = []
        await persistAnnotations(session)
        if (session.client.isConnected && session.client.isInspecting) {
          await session.client.setInspectMode(false).catch(() => undefined)
        }
        await syncStatusBar(session)
        postSnapshot(session)
      }
      return { sent, markdown, snapshot: buildSnapshot(session) }
    })

    orca.commands.register('flutter-annotator.toggleInspect', async () => {
      const session = await resolveActiveSession()
      const next = !session.client.isInspecting
      const snap = await setInspectMode(session, next)
      return snap.inspecting ? 'Flutter widget annotate mode enabled' : 'Flutter widget annotate mode disabled'
    })

    orca.commands.register('flutter-annotator.discover', async () => {
      const session = await resolveActiveSession()
      const snap = await discoverAndConnect(session)
      return snap.status === 'connected'
        ? `Connected to ${snap.vmServiceUrl}`
        : snap.lastError ?? 'Failed to connect to Flutter VM Service'
    })

    void resolveActiveSession().then((session) => syncStatusBar(session)).catch(() => undefined)
  }
}

const activate = createWorkerActivator()
export default activate

export function deactivate(): void {
  if (activeSessionsRegistry) {
    for (const session of activeSessionsRegistry.values()) {
      session.client.disconnect(false)
    }
    activeSessionsRegistry.clear()
    activeSessionsRegistry = null
  }
}
