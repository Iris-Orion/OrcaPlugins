export type AgentDisplayState = 'working' | 'waiting' | 'blocked' | 'failure' | 'done'

export interface AgentItem {
  key: string
  workspaceId: string | null
  workspaceName: string
  branch: string | null
  hostId?: string | null
  hostLabel?: string | null
  terminalId: string | null
  title: string
  agent: string | null
  state: AgentDisplayState
  stateStartedAt: number
  updatedAt: number
  terminalPreview: string[]
}

export interface BotNeedsYouItem {
  uid: string
  number: number
  botName: string
  environment?: string | null
  title: string
  ask: string | null
  options: string[]
  updatedAt: number
}

export interface AutomationRunSummary {
  id: string
  automationId: string | null
  environment?: string | null
  name: string
  status: string
  startedAt: number | null
  finishedAt: number | null
  error: string | null
}

export interface BridgeCounts {
  working: number
  waiting: number
  failures: number
  runningAutomations: number
}

export interface BridgeSnapshot {
  muted: boolean
  showRemote: boolean
  recentSuccessUntil: number
  counts: BridgeCounts
  agents: AgentItem[]
  botItems: BotNeedsYouItem[]
  runningAutomations: AutomationRunSummary[]
  failedAutomations: AutomationRunSummary[]
  updatedAt: number
}

export type ToastKind = 'waiting' | 'blocked' | 'needs-you' | 'failure'

export interface ToastEventPayload {
  id: string
  kind: ToastKind
  title: string
  subtitle: string
  workspaceId?: string | null
  workspaceName?: string
  branch?: string | null
  terminalId?: string | null
  terminalPreview?: string[]
  itemNumber?: number
  botName?: string
  environment?: string | null
  hostLabel?: string | null
  questionAsk?: string | null
  questionOptions?: string[]
  at: number
}

export interface BridgeConfig {
  port: number
  token: string
  pid?: number
}

export interface WorkArea {
  x: number
  y: number
  width: number
  height: number
  scaleFactor: number
}

export interface LogicalBounds {
  x: number
  y: number
  width: number
  height: number
}

export type OrientationLock = 'auto' | 'horizontal' | 'vertical'
export type EffectiveOrientation = 'horizontal' | 'vertical'

export interface CapsuleLayoutState {
  anchorX: number
  anchorY: number
  orientationLock: OrientationLock
}
