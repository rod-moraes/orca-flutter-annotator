// Shared IPC contract between the sidebar panel (src/panel.tsx) and the Node worker (src/worker.ts).

export type AnnotationIntent = 'change' | 'question'

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface WidgetLocation {
  file: string
  line: number
  column: number
}

export interface ParentWidgetCandidate {
  widgetName: string
  location?: WidgetLocation
  createdByLocalProject: boolean
  widgetPath: string[]
}

export interface WidgetDraft {
  widgetName: string
  runtimeType?: string
  location?: WidgetLocation
  textPreview?: string
  widgetPath: string[]
  candidates: ParentWidgetCandidate[]
  selectedCandidateIndex: number
  intent: AnnotationIntent
  feedback: string
}

export interface WidgetAnnotation {
  id: string
  widgetName: string
  runtimeType?: string
  location?: WidgetLocation
  textPreview?: string
  widgetPath: string[]
  intent: AnnotationIntent
  feedback: string
  createdAt: number
}

export interface AgentTarget {
  terminalId: string
  label: string
  agent: string | null
  state: string
}

export interface AnnotatorSnapshot {
  status: ConnectionStatus
  vmServiceUrl: string
  isolateName: string | null
  inspecting: boolean
  canHotReload: boolean
  canHotRestart: boolean
  flutterTerminalId: string | null
  lastError: string | null
  draft: WidgetDraft | null
  annotations: WidgetAnnotation[]
  targets: AgentTarget[]
  workspaceId: string | null
  workspacePath: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'annotator.state': { output: AnnotatorSnapshot }
    'annotator.flutterControl': {
      input: { action: 'reload' | 'restart' }
      output: AnnotatorSnapshot
    }
    'annotator.discover': { output: AnnotatorSnapshot }
    'annotator.connect': { input: { url: string }; output: AnnotatorSnapshot }
    'annotator.disconnect': { output: AnnotatorSnapshot }
    'annotator.setInspect': { input: { enabled: boolean }; output: AnnotatorSnapshot }
    'annotator.captureCurrent': { output: AnnotatorSnapshot }
    'annotator.updateDraft': {
      input: {
        intent?: AnnotationIntent
        feedback?: string
        selectedCandidateIndex?: number
        workspaceId?: string
      }
      output: AnnotatorSnapshot
    }
    'annotator.commitDraft': {
      input?: { intent?: AnnotationIntent; feedback?: string }
      output: AnnotatorSnapshot
    }
    'annotator.discardDraft': { output: AnnotatorSnapshot }
    'annotator.copyDraft': {
      input?: { intent?: AnnotationIntent; feedback?: string }
      output: { markdown: string; copied: boolean }
    }
    'annotator.sendDraft': {
      input: { terminalId: string; intent?: AnnotationIntent; feedback?: string }
      output: { sent: boolean; markdown: string; snapshot: AnnotatorSnapshot }
    }
    'annotator.update': {
      input: { id: string; intent?: AnnotationIntent; feedback?: string; workspaceId?: string }
      output: AnnotatorSnapshot
    }
    'annotator.remove': { input: { id: string }; output: AnnotatorSnapshot }
    'annotator.clear': { output: AnnotatorSnapshot }
    'annotator.copyMarkdown': { output: { markdown: string; copied: boolean } }
    'annotator.sendToAgent': {
      input: { terminalId: string; clearAfterSend?: boolean }
      output: { sent: boolean; markdown: string; snapshot: AnnotatorSnapshot }
    }
  }

  interface PluginPanelEvents {
    'annotator.changed': AnnotatorSnapshot
  }
}
