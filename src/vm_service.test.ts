import { assert, test } from 'orca/testing'
import { formatFlutterFeedbackMarkdown, shortenFilePath } from './markdown'
import {
  extractVmServiceUriFromTerminal,
  normalizeVmServiceUri,
  VmServiceInspectorClient,
  type SelectedWidgetInfo,
  type WebSocketLike
} from './vm_service'

class FakeVmSocket implements WebSocketLike {
  readyState = 0
  sent: Array<{ id: string; method: string; params: Record<string, unknown> }> = []
  private listeners = new Map<string, Set<(event: unknown) => void>>()
  private readonly onRpc: (method: string, params: Record<string, unknown>) => unknown

  constructor(onRpc: (method: string, params: Record<string, unknown>) => unknown) {
    this.onRpc = onRpc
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
    this.sent.push(req)
    const result = this.onRpc(req.method, req.params)
    queueMicrotask(() => {
      this.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result })
      })
    })
  }

  close(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  pushStreamEvent(streamId: string, event: Record<string, unknown>): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'streamNotify',
        params: { streamId, event }
      })
    })
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }
}

test('normalizeVmServiceUri handles http, ws and DevTools URLs', () => {
  assert.equal(
    normalizeVmServiceUri('http://127.0.0.1:54321/abcDEF123=/'),
    'ws://127.0.0.1:54321/abcDEF123=/ws'
  )
  assert.equal(
    normalizeVmServiceUri('http://127.0.0.1:9100/?uri=http://127.0.0.1:54321/tok=/'),
    'ws://127.0.0.1:54321/tok=/ws'
  )
  assert.equal(
    normalizeVmServiceUri('ws://127.0.0.1:54321/tok=/ws'),
    'ws://127.0.0.1:54321/tok=/ws'
  )
  assert.equal(normalizeVmServiceUri('not-a-url'), null)
  assert.equal(normalizeVmServiceUri('http://127.0.0.1:<port>/token=/'), null)
})

test('normalizeVmServiceUri accepts only this machine', () => {
  assert.equal(normalizeVmServiceUri('http://localhost:54321/t=/'), 'ws://localhost:54321/t=/ws')
  assert.equal(normalizeVmServiceUri('http://[::1]:54321/t=/'), 'ws://[::1]:54321/t=/ws')
  for (const url of [
    'http://192.168.0.10:54321/t=/',
    'ws://example.com:54321/t=/ws',
    'http://0.0.0.0:54321/t=/',
    'http://127.0.0.1.example.com:54321/t=/',
    'http://localhost.example.com:54321/t=/',
    'http://127.0.0.1@example.com:54321/t=/',
    'http://[::ffff:192.168.0.10]:54321/t=/',
    'http://127.0.0.1:9100/?uri=http://example.com:54321/t=/'
  ]) {
    assert.equal(normalizeVmServiceUri(url), null, url)
  }
})

test('VmServiceInspectorClient refuses a remote URL before opening a socket', async () => {
  let opened = 0
  const client = new VmServiceInspectorClient({}, () => {
    opened++
    return new FakeVmSocket(() => ({}))
  })
  await assert.rejects(client.connect('ws://example.com:54321/t=/ws'))
  assert.equal(opened, 0)
})

test('VmServiceInspectorClient follows the new isolate after a hot restart', async () => {
  let socket!: FakeVmSocket
  let isolate = 'isolates/1'
  let inspectorReady = true
  const modes: boolean[] = []
  const client = new VmServiceInspectorClient({ onInspectModeChanged: (on) => modes.push(on) }, () => {
    socket = new FakeVmSocket((method) => {
      if (method === 'getVM') return { isolates: [{ id: isolate, name: 'main' }] }
      if (method === 'getIsolate') {
        return { id: isolate, extensionRPCs: inspectorReady ? ['ext.flutter.inspector.show'] : [] }
      }
      return {}
    })
    return socket
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
  await client.connect('ws://127.0.0.1:54321/t=/ws')
  await client.setInspectMode(true)

  isolate = 'isolates/2'
  inspectorReady = false
  socket.pushStreamEvent('Isolate', { kind: 'IsolateRunnable' })
  await settle()
  inspectorReady = true
  socket.pushStreamEvent('Isolate', { kind: 'ServiceExtensionAdded', extensionRPC: 'ext.flutter.inspector.show' })
  await settle()

  assert.equal(client.isInspecting, false)
  assert.deepEqual(modes, [false])
  await client.setInspectMode(true)
  assert.equal(socket.sent.at(-1)?.params.isolateId, 'isolates/2')
  client.disconnect(false)
})

test('formatFlutterFeedbackMarkdown drops terminal control characters', () => {
  const md = formatFlutterFeedbackMarkdown([
    { id: '1', widgetName: 'Text', widgetPath: [], intent: 'change', feedback: 'a\nb', textPreview: 'x\u001b[201~\r\u0003y', createdAt: 1 }
  ])
  assert.equal(md.includes('"x[201~y"'), true)
  assert.equal(md.includes('a\nb'), true)
})

test('extractVmServiceUriFromTerminal picks the latest flutter run URI with ANSI stripped', () => {
  const output = [
    '\u001b[32mA Dart VM Service on iPhone 15 is available at: http://127.0.0.1:50001/old=/\u001b[0m',
    'Application finished.',
    'A Dart VM Service on iPhone 16 Pro is available at: http://127.0.0.1:50002/newToken=/'
  ].join('\n')
  assert.equal(
    extractVmServiceUriFromTerminal(output),
    'ws://127.0.0.1:50002/newToken=/ws'
  )
})

test('VmServiceInspectorClient connects, enables inspect mode and deduplicates widget selection events', async () => {
  let socket!: FakeVmSocket
  const selected: SelectedWidgetInfo[] = []

  const client = new VmServiceInspectorClient(
    { onWidgetSelected: (info) => selected.push(info) },
    () => {
      socket = new FakeVmSocket((method) => {
        switch (method) {
          case 'getVM':
            return { isolates: [{ id: 'isolates/1', name: 'main' }] }
          case 'getIsolate':
            return {
              id: 'isolates/1',
              name: 'main',
              extensionRPCs: ['ext.flutter.inspector.show']
            }
          case 'ext.flutter.inspector.getSelectedSummaryWidget':
            return {
              result: {
                description: 'FilledButton',
                widgetRuntimeType: 'FilledButton',
                valueId: 'inspector-10',
                createdByLocalProject: true,
                creationLocation: {
                  file: 'file:///repo/lib/features/client_home/presentation/home_footer.dart',
                  line: 88,
                  column: 14
                }
              }
            }
          case 'ext.flutter.inspector.getSelectedWidget':
            return {
              result: {
                description: 'Text',
                textPreview: 'Book now',
                valueId: 'inspector-11'
              }
            }
          case 'ext.flutter.inspector.getParentChain':
            return {
              result: [
                {
                  node: {
                    description: 'ClientHomePage',
                    createdByLocalProject: true,
                    creationLocation: {
                      file: 'file:///repo/lib/features/client_home/presentation/client_home_page.dart',
                      line: 12,
                      column: 4
                    }
                  }
                },
                {
                  node: {
                    description: 'HomeFooter',
                    createdByLocalProject: true,
                    creationLocation: {
                      file: 'file:///repo/lib/features/client_home/presentation/home_footer.dart',
                      line: 40,
                      column: 8
                    }
                  }
                },
                {
                  node: {
                    description: 'FilledButton',
                    createdByLocalProject: true,
                    creationLocation: {
                      file: 'file:///repo/lib/features/client_home/presentation/home_footer.dart',
                      line: 88,
                      column: 14
                    }
                  }
                }
              ]
            }
          default:
            return { type: 'Success' }
        }
      })
      return socket
    }
  )

  await client.connect('http://127.0.0.1:54321/tok=/', { projectRoot: '/repo' })
  assert.equal(client.isConnected, true)
  assert.equal(client.currentIsolateName, 'main')

  await client.setInspectMode(true)
  assert.equal(client.isInspecting, true)

  // Simulate both events fired from a single user tap on the simulator.
  socket.pushStreamEvent('Debug', { kind: 'Inspect' })
  socket.pushStreamEvent('ToolEvent', {
    extensionKind: 'navigate',
    extensionData: {
      source: 'flutter.inspector',
      fileUri: 'file:///repo/lib/features/client_home/presentation/home_footer.dart',
      line: 88,
      column: 14
    }
  })

  await new Promise((resolve) => setTimeout(resolve, 160))

  assert.equal(selected.length, 1)
  assert.equal(selected[0].widgetName, 'FilledButton')
  assert.equal(selected[0].textPreview, 'Book now')
  assert.deepEqual(selected[0].widgetPath, ['ClientHomePage', 'HomeFooter', 'FilledButton'])
  assert.deepEqual(
    selected[0].candidates.map((c) => c.widgetName),
    ['FilledButton', 'HomeFooter', 'ClientHomePage']
  )
  assert.equal(selected[0].location?.line, 88)
  assert.equal(
    socket.sent.some((rpc) => rpc.method === 'ext.flutter.inspector.disposeGroup'),
    true
  )
  client.disconnect(false)
})

test('formatFlutterFeedbackMarkdown builds structured markdown with shortened paths', () => {
  assert.equal(
    shortenFilePath('file:///work/app/lib/features/home/page.dart', '/work/app'),
    'lib/features/home/page.dart'
  )

  const md = formatFlutterFeedbackMarkdown(
    [
      {
        id: '1',
        widgetName: 'FilledButton',
        location: { file: 'file:///work/app/lib/features/home/page.dart', line: 42, column: 8 },
        textPreview: 'Book now',
        widgetPath: ['HomePage', 'FilledButton'],
        intent: 'change',
        feedback: 'Make the button wider',
        createdAt: 1
      }
    ],
    '/work/app'
  )

  assert.equal(md.includes('## Flutter Design Feedback'), true)
  assert.equal(md.includes('### 1. FilledButton "Book now"'), true)
  assert.equal(md.includes('**Source:** `lib/features/home/page.dart:42:8`'), true)
  assert.equal(md.includes('**Feedback:** Make the button wider'), true)
})
