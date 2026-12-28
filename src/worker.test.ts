import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { AnnotatorSnapshot } from './protocol'
import type { WebSocketLike } from './vm_service'
import { createWorkerActivator } from './worker'

class StubVmSocket implements WebSocketLike {
  readyState = 0
  private listeners = new Map<string, Set<(event: unknown) => void>>()

  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []

  /** `withFlutterRun`: announces the services an attached `flutter run` registers in the VM Service. */
  constructor(private readonly withFlutterRun = false) {
    queueMicrotask(() => {
      this.readyState = 1
      this.emit('open', {})
    })
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string): void {
    const req = JSON.parse(data) as { id: string; method: string; params: Record<string, unknown> }
    this.sent.push({ method: req.method, params: req.params })
    if (this.withFlutterRun && req.method === 'streamListen' && req.params.streamId === 'Service') {
      for (const service of ['reloadSources', 'hotRestart']) {
        const event = { kind: 'ServiceRegistered', service, method: `s0.${service}`, alias: 'Flutter Tools' }
        queueMicrotask(() => {
          this.emit('message', {
            data: JSON.stringify({ jsonrpc: '2.0', method: 'streamNotify', params: { streamId: 'Service', event } })
          })
        })
      }
    }
    let result: unknown = { type: 'Success' }
    if (req.method === 'getVM') {
      result = { isolates: [{ id: 'isolates/main', name: 'main' }] }
    } else if (req.method === 'getIsolate') {
      result = { id: 'isolates/main', name: 'main', extensionRPCs: ['ext.flutter.inspector.show'] }
    } else if (req.method === 'ext.flutter.inspector.getSelectedSummaryWidget') {
      result = {
        result: {
          description: 'ServiceRow',
          widgetRuntimeType: 'ServiceRow',
          valueId: 'v1',
          createdByLocalProject: true,
          creationLocation: {
            file: 'file:///repo/lib/features/services/service_row.dart',
            line: 25,
            column: 10
          }
        }
      }
    } else if (req.method === 'ext.flutter.inspector.getSelectedWidget') {
      result = { result: { description: 'Text', textPreview: 'Haircut', valueId: 'v2' } }
    } else if (req.method === 'ext.flutter.inspector.getParentChain') {
      result = {
        result: [
          {
            node: {
              description: 'ServicesPage',
              createdByLocalProject: true,
              creationLocation: {
                file: 'file:///repo/lib/features/services/services_page.dart',
                line: 14,
                column: 6
              }
            }
          },
          {
            node: {
              description: 'ServiceRow',
              createdByLocalProject: true,
              creationLocation: {
                file: 'file:///repo/lib/features/services/service_row.dart',
                line: 25,
                column: 10
              }
            }
          }
        ]
      }
    }
    queueMicrotask(() => {
      this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) })
    })
  }

  close(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }
}

test('worker puts selected widget into draft, allows switching parent, committing and sending', async () => {
  let copiedText = ''
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'my-flutter-app',
        terminals: [
          { id: 'term-flutter', title: 'flutter run' },
          { id: 'term-agent', title: 'Claude Code' }
        ]
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'my-flutter-app',
            path: '/repo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-agent',
            title: 'Claude Code',
            agent: 'claude',
            state: 'waiting',
            stateStartedAt: 1
          }
        ]
      },
      'terminal.read': {
        lines: [
          'Launching lib/main.dart on iPhone 16 Pro in debug mode...',
          'A Dart VM Service on iPhone 16 Pro is available at: http://127.0.0.1:54321/secret=/'
        ],
        truncated: false
      },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket(),
    copyToClipboard: (text) => {
      copiedText = text
      return true
    }
  })

  const worker = await mountWorker({ default: activator }, { host })

  const discovered = (await worker.request('annotator.discover')) as AnnotatorSnapshot
  assert.equal(discovered.status, 'connected')

  await worker.request('annotator.setInspect', { enabled: true })

  // Capturing puts the widget into the draft rather than the annotations list.
  const captured = (await worker.request('annotator.captureCurrent')) as AnnotatorSnapshot
  assert.equal(captured.annotations.length, 0)
  assert.equal(captured.draft?.widgetName, 'ServiceRow')
  assert.deepEqual(
    captured.draft?.candidates.map((c) => c.widgetName),
    ['ServiceRow', 'ServicesPage']
  )

  // Type feedback and switch to parent widget ServicesPage — feedback is preserved.
  await worker.request('annotator.updateDraft', { feedback: 'Reduce price font size' })
  const switched = (await worker.request('annotator.updateDraft', {
    selectedCandidateIndex: 1
  })) as AnnotatorSnapshot
  assert.equal(switched.draft?.widgetName, 'ServicesPage')
  assert.equal(switched.draft?.location?.line, 14)
  assert.equal(switched.draft?.feedback, 'Reduce price font size')

  // Commit draft -> moves to annotations list, clears draft.
  const committed = (await worker.request('annotator.commitDraft')) as AnnotatorSnapshot
  assert.equal(committed.draft, null)
  assert.equal(committed.annotations.length, 1)
  assert.equal(committed.annotations[0].widgetName, 'ServicesPage')

  const copied = (await worker.request('annotator.copyMarkdown')) as { markdown: string; copied: boolean }
  assert.equal(copied.copied, true)
  assert.equal(copiedText.includes('lib/features/services/services_page.dart:14:6'), true)
  assert.equal(copiedText.includes('Reduce price font size'), true)

  const sent = (await worker.request('annotator.sendToAgent', {
    terminalId: 'term-agent',
    clearAfterSend: true
  })) as { sent: boolean; snapshot: AnnotatorSnapshot }
  assert.equal(sent.sent, true)
  assert.equal(sent.snapshot.annotations.length, 0)

  // Direct send from draft without committing to the list.
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.updateDraft', { feedback: 'Quick fix' })
  const sentDraft = (await worker.request('annotator.sendDraft', {
    terminalId: 'term-agent'
  })) as { sent: boolean; snapshot: AnnotatorSnapshot }
  assert.equal(sentDraft.sent, true)
  assert.equal(sentDraft.snapshot.draft, null)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('worker restores saved annotations from storage on annotator.state', async () => {
  const host = mockHost({
    storage: {
      vmServiceUrl: 'ws://127.0.0.1:54321/abc=/ws',
      annotations: [
        {
          id: 'ann_saved',
          widgetName: 'FilledButton',
          location: { file: 'file:///repo/lib/home.dart', line: 10, column: 4 },
          textPreview: 'Book now',
          widgetPath: ['HomePage', 'FilledButton'],
          intent: 'change',
          feedback: 'Test tweak',
          createdAt: 1
        }
      ]
    }
  })

  const worker = await mountWorker(
    {
      default: createWorkerActivator()
    },
    { host }
  )
  const state = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(state.annotations.length, 1)
  assert.equal(state.annotations[0].widgetName, 'FilledButton')
  assert.equal(state.vmServiceUrl, 'ws://127.0.0.1:54321/abc=/ws')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker maintains completely isolated context per worktree', async () => {
  let activeWorkspaceId: 'ws-a' | 'ws-b' = 'ws-a'

  const host = mockHost({
    results: {
      'workspace.readContext': () =>
        activeWorkspaceId === 'ws-a'
          ? {
              workspaceId: 'ws-a',
              branch: 'feature-a',
              displayName: 'app-a',
              terminals: [
                { id: 'term-flutter-a', title: 'flutter run (iPhone A)' },
                { id: 'term-agent-a', title: 'Claude A' }
              ]
            }
          : {
              workspaceId: 'ws-b',
              branch: 'feature-b',
              displayName: 'app-b',
              terminals: [{ id: 'term-agent-b', title: 'Codex B' }]
            },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-a',
            kind: 'worktree',
            name: 'app-a',
            path: '/repo-a',
            branch: 'feature-a',
            hostId: 'local'
          },
          {
            id: 'ws-b',
            kind: 'worktree',
            name: 'app-b',
            path: '/repo-b',
            branch: 'feature-b',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': (params?: { workspaceId?: string }) =>
        params?.workspaceId === 'ws-b'
          ? {
              agents: [
                {
                  terminalId: 'term-agent-b',
                  title: 'Codex B',
                  agent: 'codex',
                  state: 'waiting',
                  stateStartedAt: 1
                }
              ]
            }
          : {
              agents: [
                {
                  terminalId: 'term-agent-a',
                  title: 'Claude A',
                  agent: 'claude',
                  state: 'waiting',
                  stateStartedAt: 1
                }
              ]
            },
      'terminal.read': (params: { terminalId: string }) =>
        params.terminalId === 'term-flutter-a'
          ? {
              lines: ['A Dart VM Service on iPhone A is available at: http://127.0.0.1:51001/a=/'],
              truncated: false
            }
          : { lines: [], truncated: false },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket()
  })

  const worker = await mountWorker({ default: activator }, { host })

  // Worktree A: discover, connect, capture draft, commit annotation, capture another draft.
  const stateA1 = (await worker.request('annotator.discover')) as AnnotatorSnapshot
  assert.equal(stateA1.workspaceId, 'ws-a')
  assert.equal(stateA1.status, 'connected')
  assert.equal(stateA1.vmServiceUrl, 'ws://127.0.0.1:51001/a=/ws')
  assert.equal(stateA1.flutterTerminalId, 'term-flutter-a')

  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.commitDraft', { feedback: 'Fix padding in A' })
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.updateDraft', { feedback: 'Unsaved draft in A' })

  // Switch to Worktree B: starts completely clean and disconnected.
  activeWorkspaceId = 'ws-b'
  const stateB = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateB.workspaceId, 'ws-b')
  assert.equal(stateB.workspacePath, '/repo-b')
  assert.equal(stateB.status, 'disconnected')
  assert.equal(stateB.vmServiceUrl, '')
  assert.equal(stateB.flutterTerminalId, null)
  assert.equal(stateB.draft, null)
  assert.equal(stateB.annotations.length, 0)
  assert.deepEqual(
    stateB.targets.map((t) => t.terminalId),
    ['term-agent-b']
  )

  // Connect Worktree B to its own VM Service and save its own annotation.
  const stateBConnected = (await worker.request('annotator.connect', {
    url: 'http://127.0.0.1:52002/b=/'
  })) as AnnotatorSnapshot
  assert.equal(stateBConnected.status, 'connected')
  assert.equal(stateBConnected.vmServiceUrl, 'ws://127.0.0.1:52002/b=/ws')
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.commitDraft', { feedback: 'Fix color in B' })

  // A late debounced draft edit explicitly tagged with ws-a updates ws-a without touching ws-b.
  await worker.request('annotator.updateDraft', {
    feedback: 'Updated late draft in A',
    workspaceId: 'ws-a'
  })
  const stateBAfterLateEdit = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateBAfterLateEdit.draft, null)
  assert.equal(stateBAfterLateEdit.annotations.length, 1)
  assert.equal(stateBAfterLateEdit.annotations[0].feedback, 'Fix color in B')

  // Switch back to Worktree A: connection, draft, annotations and terminal are intact.
  activeWorkspaceId = 'ws-a'
  const stateA2 = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateA2.workspaceId, 'ws-a')
  assert.equal(stateA2.status, 'connected')
  assert.equal(stateA2.vmServiceUrl, 'ws://127.0.0.1:51001/a=/ws')
  assert.equal(stateA2.flutterTerminalId, 'term-flutter-a')
  assert.equal(stateA2.annotations.length, 1)
  assert.equal(stateA2.annotations[0].feedback, 'Fix padding in A')
  assert.equal(stateA2.draft?.feedback, 'Updated late draft in A')
  assert.deepEqual(
    stateA2.targets.map((t) => t.terminalId),
    ['term-agent-a']
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

interface HostCalls {
  sentText: Array<{ terminalId: string; text: string; enter?: boolean }>
}

function sessionHost(options: {
  terminals: Array<{ id: string; title: string }>
  agentTerminalIds?: string[]
  lines?: string[]
}) {
  const calls: HostCalls = { sentText: [] }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'app', terminals: options.terminals },
      'workspace.list': {
        workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'app', path: '/repo', branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'agents.list': {
        agents: (options.agentTerminalIds ?? []).map((terminalId) => ({
          terminalId,
          title: null,
          agent: 'claude',
          state: 'waiting' as const,
          stateStartedAt: 1
        }))
      },
      'terminal.read': { lines: options.lines ?? [], truncated: false },
      'terminal.sendText': (params: { terminalId: string; text: string; enter?: boolean }) => {
        calls.sentText.push(params)
        return { accepted: true }
      },
      'statusBar.update': { ok: true }
    }
  })
  return { host, calls }
}

test('worker never opens a socket to a VM Service outside this machine', async () => {
  const { host } = sessionHost({
    terminals: [{ id: 'term-1', title: 'zsh' }],
    lines: ['A Dart VM Service on iPhone is available at: http://203.0.113.7:54321/tok=/']
  })
  const opened: string[] = []
  const activator = createWorkerActivator({
    createSocket: (url) => {
      opened.push(url)
      return new StubVmSocket()
    }
  })
  const worker = await mountWorker({ default: activator }, { host })

  const pasted = (await worker.request('annotator.connect', {
    url: 'http://203.0.113.7:54321/tok=/'
  })) as AnnotatorSnapshot
  assert.equal(pasted.status, 'error')
  assert.equal(pasted.vmServiceUrl, '')

  const discovered = (await worker.request('annotator.discover')) as AnnotatorSnapshot
  assert.equal(discovered.status, 'disconnected')
  assert.deepEqual(opened, [])
  await worker.deactivate()
})

test('worker sends Markdown only to a terminal that runs an agent', async () => {
  const { host, calls } = sessionHost({
    terminals: [
      { id: 'term-shell', title: 'zsh' },
      { id: 'term-agent', title: 'Claude' }
    ],
    agentTerminalIds: ['term-agent']
  })
  const worker = await mountWorker(
    { default: createWorkerActivator({ createSocket: () => new StubVmSocket() }) },
    { host }
  )
  const state = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.deepEqual(state.targets.map((t) => t.terminalId), ['term-agent'])

  await worker.request('annotator.connect', { url: 'http://127.0.0.1:54321/tok=/' })
  await worker.request('annotator.captureCurrent')
  const draft = (await worker.request('annotator.sendDraft', { terminalId: 'term-shell' })) as {
    sent: boolean
    snapshot: AnnotatorSnapshot
  }
  assert.equal(draft.sent, false)
  assert.equal(draft.snapshot.draft?.widgetName, 'ServiceRow')

  await worker.request('annotator.commitDraft')
  const list = (await worker.request('annotator.sendToAgent', { terminalId: 'term-shell' })) as {
    sent: boolean
    snapshot: AnnotatorSnapshot
  }
  assert.equal(list.sent, false)
  assert.equal(list.snapshot.annotations.length, 1)
  assert.equal(calls.sentText.length, 0)

  await worker.request('annotator.sendToAgent', { terminalId: 'term-agent' })
  assert.deepEqual(calls.sentText.map((c) => [c.terminalId, c.enter]), [['term-agent', true]])
  await worker.deactivate()
})

test('worker reloads and restarts a pasted session through the services flutter run registered', async () => {
  const { host, calls } = sessionHost({ terminals: [] })
  let socket!: StubVmSocket
  const activator = createWorkerActivator({ createSocket: () => (socket = new StubVmSocket(true)) })
  const worker = await mountWorker({ default: activator }, { host })

  const connected = (await worker.request('annotator.connect', {
    url: 'ws://127.0.0.1:54321/tok=/ws'
  })) as AnnotatorSnapshot
  assert.equal(connected.canHotReload, true)
  assert.equal(connected.canHotRestart, true)

  await worker.request('annotator.flutterControl', { action: 'reload' })
  const restarted = (await worker.request('annotator.flutterControl', { action: 'restart' })) as AnnotatorSnapshot
  assert.equal(restarted.lastError, null)
  assert.deepEqual(socket.sent.filter((rpc) => rpc.method.startsWith('s0.')), [
    { method: 's0.reloadSources', params: { isolateId: 'isolates/main' } },
    { method: 's0.hotRestart', params: {} }
  ])
  assert.deepEqual(calls.sentText, [])
  await worker.deactivate()
})

test('worker falls back to r / R in the flutter run terminal, never in an agent terminal', async () => {
  const { host, calls } = sessionHost({
    terminals: [
      { id: 'term-agent', title: 'fix flutter run crash' },
      { id: 'term-flutter', title: 'flutter run' }
    ],
    agentTerminalIds: ['term-agent']
  })
  const worker = await mountWorker(
    { default: createWorkerActivator({ createSocket: () => new StubVmSocket() }) },
    { host }
  )
  await worker.request('annotator.flutterControl', { action: 'reload' })
  await worker.request('annotator.flutterControl', { action: 'restart' })
  assert.deepEqual(calls.sentText, [
    { terminalId: 'term-flutter', text: 'r', enter: false },
    { terminalId: 'term-flutter', text: 'R', enter: false }
  ])
  await worker.deactivate()
})

test('worker reports an error when nothing can reload the app', async () => {
  const { host } = sessionHost({ terminals: [] })
  const worker = await mountWorker(
    { default: createWorkerActivator({ createSocket: () => new StubVmSocket() }) },
    { host }
  )
  const connected = (await worker.request('annotator.connect', {
    url: 'ws://127.0.0.1:54321/tok=/ws'
  })) as AnnotatorSnapshot
  assert.equal(connected.canHotReload, false)
  const result = (await worker.request('annotator.flutterControl', { action: 'reload' })) as AnnotatorSnapshot
  assert.ok(result.lastError)
  await worker.deactivate()
})
