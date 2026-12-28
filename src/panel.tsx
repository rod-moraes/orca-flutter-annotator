import {
  atom,
  Badge,
  Button,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { formatFlutterFeedbackMarkdown, shortenFilePath } from './markdown'
import type {
  AnnotationIntent,
  AnnotatorSnapshot,
  ParentWidgetCandidate,
  WidgetAnnotation,
  WidgetDraft
} from './protocol'

const DEFAULT_WORKSPACE_KEY = '__default__'

const EMPTY_SNAPSHOT: AnnotatorSnapshot = {
  status: 'disconnected',
  vmServiceUrl: '',
  isolateName: null,
  inspecting: false,
  canHotReload: false,
  canHotRestart: false,
  flutterTerminalId: null,
  lastError: null,
  draft: null,
  annotations: [],
  targets: [],
  workspaceId: null,
  workspacePath: null
}

const snapshotAtom = atom<AnnotatorSnapshot>(EMPTY_SNAPSHOT)
const manualUrlAtom = atom('manualVmUrl', '', { persist: 'workspace' })
const selectedTargetAtom = atom('selectedTarget', '', { persist: 'workspace' })
const busyAtom = atom(false)
const feedbackNoticeAtom = atom<string | null>(null)

// Local synchronous text buffers scoped per worktree avoid IPC lag and cross-worktree leaks.
const draftFeedbackByWorkspaceAtom = atom<Record<string, string | null>>({})
const annotationFeedbacksByWorkspaceAtom = atom<Record<string, Record<string, string>>>({})

const FEEDBACK_SYNC_DEBOUNCE_MS = 250
const draftFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
const annotationFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
let lastWorkspaceKey: string | null = null

function workspaceKeyOf(workspaceId: string | null): string {
  return workspaceId ?? DEFAULT_WORKSPACE_KEY
}

function annotationTimerKey(wsKey: string, id: string): string {
  return `${wsKey}:${id}`
}

function clearDraftFeedbackTimer(wsKey: string): void {
  const timer = draftFeedbackTimers.get(wsKey)
  if (timer) {
    clearTimeout(timer)
    draftFeedbackTimers.delete(wsKey)
  }
}

function clearAnnotationFeedbackTimer(wsKey: string, id: string): void {
  const key = annotationTimerKey(wsKey, id)
  const timer = annotationFeedbackTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    annotationFeedbackTimers.delete(key)
  }
}

function clearWorkspaceFeedbackTimers(wsKey: string): void {
  clearDraftFeedbackTimer(wsKey)
  const prefix = `${wsKey}:`
  for (const [key, timer] of annotationFeedbackTimers.entries()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer)
      annotationFeedbackTimers.delete(key)
    }
  }
}

function clearAllFeedbackTimers(): void {
  for (const timer of draftFeedbackTimers.values()) {
    clearTimeout(timer)
  }
  draftFeedbackTimers.clear()
  for (const timer of annotationFeedbackTimers.values()) {
    clearTimeout(timer)
  }
  annotationFeedbackTimers.clear()
}

function setDraftFeedbackFor(wsKey: string, value: string | null): void {
  const current = read(draftFeedbackByWorkspaceAtom)
  if (value === null) {
    if (!(wsKey in current)) return
    const next = { ...current }
    delete next[wsKey]
    set(draftFeedbackByWorkspaceAtom, next)
    return
  }
  set(draftFeedbackByWorkspaceAtom, { ...current, [wsKey]: value })
}

function setAnnotationFeedbacksFor(wsKey: string, nextMap: Record<string, string>): void {
  const current = read(annotationFeedbacksByWorkspaceAtom)
  if (Object.keys(nextMap).length === 0) {
    if (!(wsKey in current)) return
    const next = { ...current }
    delete next[wsKey]
    set(annotationFeedbacksByWorkspaceAtom, next)
    return
  }
  set(annotationFeedbacksByWorkspaceAtom, { ...current, [wsKey]: nextMap })
}

function currentDraftFeedback(wsKey: string): string {
  const local = read(draftFeedbackByWorkspaceAtom)[wsKey]
  if (local !== undefined && local !== null) return local
  return read(snapshotAtom).draft?.feedback ?? ''
}

function applySnapshot(next: AnnotatorSnapshot): void {
  const wsKey = workspaceKeyOf(next.workspaceId)
  const workspaceSwitched = lastWorkspaceKey !== null && lastWorkspaceKey !== wsKey
  lastWorkspaceKey = wsKey

  set(snapshotAtom, next)

  if (workspaceSwitched) {
    set(feedbackNoticeAtom, null)
    set(manualUrlAtom, next.vmServiceUrl)
  } else if (next.vmServiceUrl && !read(manualUrlAtom)) {
    set(manualUrlAtom, next.vmServiceUrl)
  }

  if (!next.draft) {
    clearDraftFeedbackTimer(wsKey)
    setDraftFeedbackFor(wsKey, null)
  }

  const localFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey]
  if (localFeedbacks && Object.keys(localFeedbacks).length > 0) {
    const validIds = new Set(next.annotations.map((item) => item.id))
    let changed = false
    const pruned: Record<string, string> = {}
    for (const [id, text] of Object.entries(localFeedbacks)) {
      if (validIds.has(id)) {
        pruned[id] = text
      } else {
        clearAnnotationFeedbackTimer(wsKey, id)
        changed = true
      }
    }
    if (changed) {
      setAnnotationFeedbacksFor(wsKey, pruned)
    }
  }

  const currentTarget = read(selectedTargetAtom)
  if (next.targets.length === 0) {
    if (currentTarget) set(selectedTargetAtom, '')
  } else if (!next.targets.some((t) => t.terminalId === currentTarget)) {
    set(selectedTargetAtom, next.targets[0].terminalId)
  }
}

async function runAction<T>(fn: () => Promise<T>): Promise<T | null> {
  set(busyAtom, true)
  set(feedbackNoticeAtom, null)
  try {
    return await fn()
  } catch (error) {
    set(feedbackNoticeAtom, error instanceof Error ? error.message : String(error))
    return null
  } finally {
    set(busyAtom, false)
  }
}

async function flutterControl(action: 'reload' | 'restart'): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.flutterControl', { action }))
  if (next) {
    applySnapshot(next)
    if (!next.lastError) {
      set(feedbackNoticeAtom, action === 'reload' ? 'Hot Reload triggered' : 'Hot Restart triggered')
    }
  }
}

async function discover(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.discover'))
  if (next) applySnapshot(next)
}

async function connectManual(): Promise<void> {
  const url = read(manualUrlAtom).trim()
  if (!url) return
  const next = await runAction(() => plugin.request('annotator.connect', { url }))
  if (next) applySnapshot(next)
}

async function disconnect(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.disconnect'))
  if (next) applySnapshot(next)
}

async function toggleInspect(): Promise<void> {
  const enabled = !read(snapshotAtom).inspecting
  const next = await runAction(() => plugin.request('annotator.setInspect', { enabled }))
  if (next) applySnapshot(next)
}

async function captureCurrent(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.captureCurrent'))
  if (next) applySnapshot(next)
}

function onDraftFeedbackInput(value: string): void {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  setDraftFeedbackFor(wsKey, value)
  clearDraftFeedbackTimer(wsKey)
  const timer = setTimeout(() => {
    draftFeedbackTimers.delete(wsKey)
    const latest = read(draftFeedbackByWorkspaceAtom)[wsKey]
    if (latest === undefined || latest === null) return
    void plugin
      .request('annotator.updateDraft', {
        feedback: latest,
        ...(wsId ? { workspaceId: wsId } : {})
      })
      .catch(() => undefined)
  }, FEEDBACK_SYNC_DEBOUNCE_MS)
  draftFeedbackTimers.set(wsKey, timer)
}

async function updateDraft(patch: {
  intent?: AnnotationIntent
  feedback?: string
  selectedCandidateIndex?: number
}): Promise<void> {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = patch.feedback !== undefined ? patch.feedback : currentDraftFeedback(wsKey)
  const next = await plugin.request('annotator.updateDraft', {
    ...patch,
    feedback,
    ...(wsId ? { workspaceId: wsId } : {})
  })
  applySnapshot(next)
}

async function commitDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const next = await runAction(() => plugin.request('annotator.commitDraft', { feedback }))
  if (next) applySnapshot(next)
}

async function discardDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  setDraftFeedbackFor(wsKey, null)
  const next = await plugin.request('annotator.discardDraft')
  applySnapshot(next)
}

async function copyDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const result = await runAction(() => plugin.request('annotator.copyDraft', { feedback }))
  if (result?.copied) {
    set(feedbackNoticeAtom, 'Annotation copied to clipboard (Cmd+V)')
  }
}

async function sendDraft(): Promise<void> {
  const terminalId = read(selectedTargetAtom)
  if (!terminalId) {
    await copyDraft()
    return
  }
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const result = await runAction(() => plugin.request('annotator.sendDraft', { terminalId, feedback }))
  if (result) {
    applySnapshot(result.snapshot)
    set(feedbackNoticeAtom, result.sent ? 'Annotation sent to agent' : 'Terminal did not accept input')
  }
}

function onAnnotationFeedbackInput(id: string, value: string): void {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  const currentForWs = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  setAnnotationFeedbacksFor(wsKey, { ...currentForWs, [id]: value })
  clearAnnotationFeedbackTimer(wsKey, id)
  const timerKey = annotationTimerKey(wsKey, id)
  const timer = setTimeout(() => {
    annotationFeedbackTimers.delete(timerKey)
    const latest = read(annotationFeedbacksByWorkspaceAtom)[wsKey]?.[id]
    if (latest === undefined) return
    void plugin
      .request('annotator.update', {
        id,
        feedback: latest,
        ...(wsId ? { workspaceId: wsId } : {})
      })
      .catch(() => undefined)
  }, FEEDBACK_SYNC_DEBOUNCE_MS)
  annotationFeedbackTimers.set(timerKey, timer)
}

async function flushAnnotationFeedbacks(): Promise<void> {
  const snapshot = read(snapshotAtom)
  const wsId = snapshot.workspaceId
  const wsKey = workspaceKeyOf(wsId)
  const localFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  const pending: Promise<unknown>[] = []
  for (const item of snapshot.annotations) {
    clearAnnotationFeedbackTimer(wsKey, item.id)
    const local = localFeedbacks[item.id]
    if (local !== undefined && local !== item.feedback) {
      pending.push(
        plugin.request('annotator.update', {
          id: item.id,
          feedback: local,
          ...(wsId ? { workspaceId: wsId } : {})
        })
      )
    }
  }
  if (pending.length > 0) {
    await Promise.all(pending)
  }
}

async function updateAnnotation(id: string, patch: { intent?: AnnotationIntent; feedback?: string }): Promise<void> {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  clearAnnotationFeedbackTimer(wsKey, id)
  const local = read(annotationFeedbacksByWorkspaceAtom)[wsKey]?.[id]
  const feedback = patch.feedback !== undefined ? patch.feedback : local
  const next = await plugin.request('annotator.update', {
    id,
    ...patch,
    ...(feedback !== undefined ? { feedback } : {}),
    ...(wsId ? { workspaceId: wsId } : {})
  })
  applySnapshot(next)
}

async function removeAnnotation(id: string): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearAnnotationFeedbackTimer(wsKey, id)
  const next = await plugin.request('annotator.remove', { id })
  applySnapshot(next)
}

async function clearAnnotations(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearWorkspaceFeedbackTimers(wsKey)
  setDraftFeedbackFor(wsKey, null)
  setAnnotationFeedbacksFor(wsKey, {})
  const next = await plugin.request('annotator.clear')
  applySnapshot(next)
}

async function copyMarkdown(): Promise<void> {
  const result = await runAction(async () => {
    await flushAnnotationFeedbacks()
    return plugin.request('annotator.copyMarkdown')
  })
  if (result?.copied) {
    set(feedbackNoticeAtom, 'Markdown copied to clipboard — paste it into agent chat (Cmd+V)')
  } else if (result?.markdown) {
    set(feedbackNoticeAtom, 'Could not copy automatically — expand the Markdown preview below')
  }
}

async function sendToAgent(): Promise<void> {
  const terminalId = read(selectedTargetAtom)
  if (!terminalId) {
    set(feedbackNoticeAtom, 'Select an agent terminal or click Copy Markdown for a chat tab')
    return
  }
  const result = await runAction(async () => {
    await flushAnnotationFeedbacks()
    return plugin.request('annotator.sendToAgent', { terminalId, clearAfterSend: true })
  })
  if (result) {
    applySnapshot(result.snapshot)
    set(feedbackNoticeAtom, result.sent ? 'Feedback sent to agent' : 'Terminal did not accept input')
  }
}

export function setup(ctx: PanelContext): void {
  lastWorkspaceKey = null
  ctx.subscriptions.push({
    dispose: () => {
      clearAllFeedbackTimers()
      lastWorkspaceKey = null
    }
  })
  ctx.subscriptions.push(plugin.on('annotator.changed', applySnapshot))
  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
    })
  )
  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
    })
  )
  void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
}

function statusBadge(snapshot: AnnotatorSnapshot) {
  if (snapshot.inspecting) {
    return <Badge tone="accent">Inspecting</Badge>
  }
  switch (snapshot.status) {
    case 'connected':
      return <Badge tone="success">Connected</Badge>
    case 'connecting':
      return <Badge tone="warning">Connecting…</Badge>
    case 'error':
      return <Badge tone="danger">Error</Badge>
    default:
      return <Badge tone="neutral">Disconnected</Badge>
  }
}

function formatCandidateOption(
  candidate: ParentWidgetCandidate,
  index: number,
  workspacePath: string | null
): string {
  const prefix = index === 0 ? '' : '↑ '.repeat(Math.min(index, 3))
  if (!candidate.location) {
    return `${prefix}${candidate.widgetName}`
  }
  const shortFile = shortenFilePath(candidate.location.file, workspacePath)
  const fileName = shortFile.split('/').pop() ?? shortFile
  return `${prefix}${candidate.widgetName} (${fileName}:${candidate.location.line})`
}

function DraftCard(props: {
  draft: WidgetDraft
  feedbackValue: string
  workspacePath: string | null
  hasTarget: boolean
  busy: boolean
}) {
  const { draft, feedbackValue, workspacePath, hasTarget, busy } = props
  const sourceLabel = draft.location
    ? `${shortenFilePath(draft.location.file, workspacePath)}:${draft.location.line}:${draft.location.column}`
    : null

  return (
    <Card
      title={`Selected · ${draft.widgetName}`}
      description={draft.textPreview ? `"${draft.textPreview.slice(0, 72)}"` : 'Tap another widget to re-select'}
    >
      <Stack gap="sm">
        {draft.candidates.length > 1 ? (
          <Select
            label="Widget or parent"
            value={String(draft.selectedCandidateIndex)}
            options={draft.candidates.map((candidate, index) => ({
              value: String(index),
              label: formatCandidateOption(candidate, index, workspacePath)
            }))}
            onChange={(value) => {
              const idx = Number.parseInt(value, 10)
              if (!Number.isNaN(idx)) {
                void updateDraft({ selectedCandidateIndex: idx })
              }
            }}
          />
        ) : null}

        {sourceLabel ? <Code>{sourceLabel}</Code> : null}

        {draft.widgetPath.length > 0 ? (
          <Text muted size="xs" truncate>
            {draft.widgetPath.join(' › ')}
          </Text>
        ) : null}

        <RadioGroup
          label="Draft intent"
          labelHidden
          orientation="horizontal"
          value={draft.intent}
          options={[
            { value: 'change', label: 'Change' },
            { value: 'question', label: 'Question' }
          ]}
          onChange={(value) => {
            const intent: AnnotationIntent = value === 'question' ? 'question' : 'change'
            void updateDraft({ intent })
          }}
        />

        <Textarea
          label="Feedback for selected widget"
          labelHidden
          rows={2}
          value={feedbackValue}
          placeholder="What should change? (Tapping another widget keeps your text)"
          onChange={(value) => onDraftFeedbackInput(value)}
          onSubmit={() => void commitDraft()}
        />

        <Row gap="xs" wrap>
          <Button variant="solid" tone="accent" size="sm" icon="add" disabled={busy} onPress={() => void commitDraft()}>
            Add
          </Button>
          {hasTarget ? (
            <Button variant="outline" size="sm" icon="agent" disabled={busy} onPress={() => void sendDraft()}>
              Send now
            </Button>
          ) : (
            <Button variant="outline" size="sm" icon="copy" disabled={busy} onPress={() => void copyDraft()}>
              Copy
            </Button>
          )}
          <Button variant="ghost" size="sm" disabled={busy} onPress={() => void discardDraft()}>
            Discard
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function AnnotationCard(props: { item: WidgetAnnotation; index: number; workspacePath: string | null }) {
  const { item, index, workspacePath } = props
  const sourceLabel = item.location
    ? `${shortenFilePath(item.location.file, workspacePath)}:${item.location.line}:${item.location.column}`
    : null

  return (
    <Card
      title={`${index + 1}. ${item.widgetName}`}
      description={item.textPreview ? `"${item.textPreview.slice(0, 72)}"` : undefined}
    >
      <Stack gap="sm">
        <Row justify="between" align="center">
          <RadioGroup
            label="Annotation intent"
            labelHidden
            orientation="horizontal"
            value={item.intent}
            options={[
              { value: 'change', label: 'Change' },
              { value: 'question', label: 'Question' }
            ]}
            onChange={(value) => {
              const intent: AnnotationIntent = value === 'question' ? 'question' : 'change'
              void updateAnnotation(item.id, { intent })
            }}
          />
          <IconButton
            icon="delete"
            label="Remove annotation"
            variant="ghost"
            size="xs"
            tone="danger"
            onPress={() => void removeAnnotation(item.id)}
          />
        </Row>

        {sourceLabel ? <Code>{sourceLabel}</Code> : null}

        {item.widgetPath.length > 0 ? (
          <Text muted size="xs" truncate>
            {item.widgetPath.join(' › ')}
          </Text>
        ) : null}

        <Textarea
          label="Widget feedback"
          labelHidden
          rows={2}
          value={item.feedback}
          placeholder="Describe what to change or ask…"
          onChange={(value) => onAnnotationFeedbackInput(item.id, value)}
        />
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const manualUrl = read(manualUrlAtom)
  const selectedTarget = read(selectedTargetAtom)
  const busy = read(busyAtom)
  const notice = read(feedbackNoticeAtom)
  const wsKey = workspaceKeyOf(snapshot.workspaceId)
  const draftFeedback = read(draftFeedbackByWorkspaceAtom)[wsKey] ?? null
  const annotationFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  const effectiveAnnotations = snapshot.annotations.map((item) => {
    const local = annotationFeedbacks[item.id]
    return local !== undefined && local !== item.feedback ? { ...item, feedback: local } : item
  })
  const markdown = formatFlutterFeedbackMarkdown(effectiveAnnotations, snapshot.workspacePath)
  const hasTarget = snapshot.targets.length > 0 && Boolean(selectedTarget)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Flutter Annotator</Heading>
        {statusBadge(snapshot)}
      </Row>

      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            tone={snapshot.inspecting ? 'danger' : 'accent'}
            icon={snapshot.inspecting ? 'stop' : 'layers'}
            disabled={busy}
            onPress={() => void toggleInspect()}
          >
            {snapshot.inspecting ? 'Stop annotating' : 'Annotate widget'}
          </Button>
          {snapshot.status === 'connected' ? (
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={busy}
              tooltip="Capture the currently selected inspector widget into the draft"
              onPress={() => void captureCurrent()}
            >
              Capture
            </Button>
          ) : (
            <Button variant="outline" size="sm" icon="plug" disabled={busy} onPress={() => void discover()}>
              Find flutter run
            </Button>
          )}
          {snapshot.canHotReload ? (
            <Button
              variant="outline"
              size="sm"
              icon="zap"
              disabled={busy}
              tooltip="Hot Reload"
              onPress={() => void flutterControl('reload')}
            >
              Reload
            </Button>
          ) : null}
          {snapshot.canHotRestart ? (
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={busy}
              tooltip="Hot Restart"
              onPress={() => void flutterControl('restart')}
            >
              Restart
            </Button>
          ) : null}
          {busy ? <Spinner label="Working" /> : null}
        </Row>

        {snapshot.inspecting && !snapshot.draft ? (
          <Text size="xs" tone="accent">
            Inspect mode is active: tap any widget on the simulator to preview it in the draft card, then click Add.
          </Text>
        ) : null}

        {snapshot.lastError ? (
          <Text size="xs" tone="danger">
            {snapshot.lastError}
          </Text>
        ) : null}

        {notice ? (
          <Text size="xs" tone="success">
            {notice}
          </Text>
        ) : null}
      </Stack>

      {snapshot.draft ? (
        <DraftCard
          draft={snapshot.draft}
          feedbackValue={draftFeedback ?? snapshot.draft.feedback}
          workspacePath={snapshot.workspacePath}
          hasTarget={hasTarget}
          busy={busy}
        />
      ) : null}

      <Collapsible
        title="Dart VM Service connection"
        description={snapshot.vmServiceUrl || 'Paste the URL when flutter run is not in a terminal'}
        defaultOpen={snapshot.status !== 'connected'}
      >
        <Stack gap="sm">
          <Input
            label="Dart VM Service URL"
            placeholder="http://127.0.0.1:54321/token=/"
            value={manualUrl}
            onChange={(value) => set(manualUrlAtom, value)}
            onSubmit={() => void connectManual()}
          />
          <Row gap="xs">
            <Button size="sm" variant="solid" disabled={busy || !manualUrl.trim()} onPress={() => void connectManual()}>
              Connect
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onPress={() => void discover()}>
              Auto-discover
            </Button>
            {snapshot.status === 'connected' ? (
              <Button size="sm" variant="ghost" disabled={busy} onPress={() => void disconnect()}>
                Disconnect
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Collapsible>

      <Separator />

      {snapshot.annotations.length === 0 ? (
        snapshot.draft ? null : (
          <EmptyState
            icon="layers"
            title="No annotations yet"
            description="With the app running in debug, connect, click Annotate widget and tap a widget on screen."
          />
        )
      ) : (
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>Annotations</Heading>
            <Badge tone="neutral">{snapshot.annotations.length}</Badge>
          </Row>

          {effectiveAnnotations.map((item, index) => (
            <AnnotationCard
              key={item.id}
              item={item}
              index={index}
              workspacePath={snapshot.workspacePath}
            />
          ))}

          <Separator />

          <Stack gap="sm">
            {snapshot.targets.length > 0 ? (
              <Select
                label="Send to agent terminal"
                value={selectedTarget}
                options={snapshot.targets.map((target) => ({
                  value: target.terminalId,
                  label: target.label
                }))}
                onChange={(value) => set(selectedTargetAtom, value)}
              />
            ) : (
              <Text muted size="xs">
                No open agent terminals found — click Copy Markdown and paste into your agent chat (Cmd+V).
              </Text>
            )}

            <Row gap="xs" wrap>
              {snapshot.targets.length > 0 ? (
                <Button
                  variant="solid"
                  tone="accent"
                  icon="agent"
                  disabled={busy}
                  onPress={() => void sendToAgent()}
                >
                  Send to agent
                </Button>
              ) : null}
              <Button
                variant={snapshot.targets.length > 0 ? 'outline' : 'solid'}
                tone={snapshot.targets.length > 0 ? 'neutral' : 'accent'}
                icon="copy"
                disabled={busy}
                onPress={() => void copyMarkdown()}
              >
                Copy Markdown
              </Button>
              <Button variant="ghost" size="sm" tone="danger" disabled={busy} onPress={() => void clearAnnotations()}>
                Clear
              </Button>
            </Row>

            <Collapsible title="Markdown preview">
              <Code block>{markdown}</Code>
            </Collapsible>
          </Stack>
        </Stack>
      )}
    </Stack>
  )
}
