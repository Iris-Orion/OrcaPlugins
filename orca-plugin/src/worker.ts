import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { Disposable, OrcaWorkerApi, PluginEvents } from 'orca/worker'
import type {
  AgentDisplayState,
  AgentItem,
  AutomationRunSummary,
  BotNeedsYouItem,
  BridgeConnectionFile,
  BridgeSnapshot,
  ToastEventPayload,
  WorkspaceSummary,
} from './types.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_PORT = 47831
const MAX_PORT_ATTEMPTS = 10
const SUCCESS_TINT_MS = 8000
const HANDSHAKE_TIMEOUT_MS = 4000
const WORKSPACE_POLL_INTERVAL_MS = 6_000
const BOT_POLL_INTERVAL_MS = 10_000
const AUTOMATION_POLL_INTERVAL_MS = 15_000
const SSE_KEEPALIVE_MS = 20_000
const STATUS_BAR_ITEM_ID = 'liquid-notify-status'
const DEFAULT_OVERLAY_EXE =
  'C:\\dev\\orca-liquid-notify\\overlay-tauri\\src-tauri\\target\\release\\orca-liquid-overlay.exe'

export type OverlayLifecycleState = 'off' | 'starting' | 'on' | 'failed'

export interface SpawnedOverlayHandle {
  pid?: number
  readonly exitCode: number | null
  readonly killed: boolean
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export interface WorkerRuntimeOverrides {
  port?: number
  writeBridgeFile?: boolean
  enablePolling?: boolean
  handshakeTimeoutMs?: number
  now?: () => number
  runOrcaCli?: (args: string[]) => Promise<string>
  spawnOverlayProcess?: (
    exePath: string,
    env: NodeJS.ProcessEnv
  ) => SpawnedOverlayHandle | null
}

interface ActiveSession {
  orca: OrcaWorkerApi
  server: http.Server | null
  port: number
  token: string
  bridgeFilePath: string
  wroteBridgeFile: boolean
  sseClients: Set<http.ServerResponse>
  disposables: Disposable[]
  timers: NodeJS.Timeout[]
  overlayState: OverlayLifecycleState
  overlayChild: SpawnedOverlayHandle | null
  handshakeTimer: NodeJS.Timeout | null
  handshakeTimeoutMs: number
  cleanCloseRequested: boolean
  muted: boolean
  showRemote: boolean
  recentSuccessUntil: number
  workspaces: Map<string, WorkspaceSummary>
  agents: Map<string, AgentItem>
  botItems: BotNeedsYouItem[]
  seenNeedsYouKeys: Set<string>
  botBaselineReady: boolean
  reachableEnvironments: Set<string>
  runningAutomations: AutomationRunSummary[]
  failedAutomations: AutomationRunSummary[]
  seenFailedRunIds: Set<string>
  automationBaselineReady: boolean
  activeWorkspaceId: string | null
  now: () => number
  runOrcaCli: (args: string[]) => Promise<string>
  spawnOverlayProcess: (
    exePath: string,
    env: NodeJS.ProcessEnv
  ) => SpawnedOverlayHandle | null
  disposed: boolean
}

let testOverrides: WorkerRuntimeOverrides | null = null
let activeSession: ActiveSession | null = null

export function configureWorkerTestOverrides(overrides: WorkerRuntimeOverrides | null): void {
  testOverrides = overrides
}

export function getActiveBridgeInfo(): { port: number; token: string } | null {
  if (!activeSession || activeSession.port <= 0) return null
  return { port: activeSession.port, token: activeSession.token }
}

export function getActiveSnapshot(): BridgeSnapshot | null {
  if (!activeSession) return null
  return buildSnapshot(activeSession)
}

export function getActiveOverlayState(): OverlayLifecycleState | null {
  return activeSession ? activeSession.overlayState : null
}

export interface ResolveOrcaCliOptions {
  env?: NodeJS.ProcessEnv
  execPath?: string
  platform?: NodeJS.Platform
  existsSync?: (target: string) => boolean
}

/**
 * Resolves the real Orca CLI executable instead of Electron's Orca.exe when running
 * inside a trusted-worker with ELECTRON_RUN_AS_NODE=1.
 */
export function resolveOrcaCliPath(options?: ResolveOrcaCliOptions): string {
  const env = options?.env ?? process.env
  const execPath = options?.execPath ?? process.execPath
  const platform = options?.platform ?? process.platform
  const exists = options?.existsSync ?? fs.existsSync

  const configured = env.ORCA_CLI_COMMAND?.trim()
  if (configured && exists(configured)) {
    return configured
  }

  const binName = platform === 'win32' ? 'orca.exe' : 'orca'
  const bundledCli = path.join(path.dirname(execPath), 'resources', 'bin', binName)
  if (exists(bundledCli)) {
    return bundledCli
  }

  return 'orca'
}

/**
 * Clones process.env and strips ELECTRON_RUN_AS_NODE so spawned Orca CLI commands
 * never boot Electron in Node mode.
 */
export function buildCleanCliEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue
    if (value !== undefined) {
      cleaned[key] = value
    }
  }
  return cleaned
}

function getBridgeFilePath(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(localAppData, 'orca-liquid-notify', 'bridge.json')
}

function getSettingsFilePath(): string {
  return path.join(path.dirname(getBridgeFilePath()), 'settings.json')
}

function loadPersistedShowRemote(): boolean {
  try {
    const raw = fs.readFileSync(getSettingsFilePath(), 'utf8')
    const parsed = parseJsonSafe(raw)
    if (typeof parsed?.showRemote === 'boolean') {
      return parsed.showRemote
    }
  } catch {
    // Default to true when no settings file exists yet.
  }
  return true
}

function savePersistedShowRemote(showRemote: boolean): void {
  try {
    const filePath = getSettingsFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const existing = fs.existsSync(filePath)
      ? (parseJsonSafe(fs.readFileSync(filePath, 'utf8')) ?? {})
      : {}
    const next = { ...existing, showRemote }
    const tmp = `${filePath}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch {
    // Ignore settings write errors.
  }
}

function isRemoteAgent(agent: AgentItem): boolean {
  return Boolean(agent.hostLabel) || Boolean(agent.hostId && agent.hostId !== 'local')
}

function isRemoteEnv(env: string | null | undefined): boolean {
  return Boolean(env && env !== 'local')
}

async function defaultRunOrcaCli(args: string[]): Promise<string> {
  const cliPath = resolveOrcaCliPath()
  const { stdout } = await execFileAsync(cliPath, args, {
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
    env: buildCleanCliEnv(process.env),
  })
  return stdout
}

function defaultSpawnOverlayProcess(
  exePath: string,
  env: NodeJS.ProcessEnv
): SpawnedOverlayHandle | null {
  if (!fs.existsSync(exePath)) {
    return null
  }
  const child: ChildProcess = spawn(exePath, [], {
    windowsHide: true,
    detached: false,
    stdio: 'ignore',
    env,
  })
  child.unref()
  return child
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function buildSnapshot(session: ActiveSession): BridgeSnapshot {
  const now = session.now()
  const allAgents = Array.from(session.agents.values()).sort((a, b) => b.updatedAt - a.updatedAt)
  const agents = session.showRemote ? allAgents : allAgents.filter((a) => !isRemoteAgent(a))
  const botItems = session.showRemote
    ? session.botItems
    : session.botItems.filter((item) => !isRemoteEnv(item.environment))
  const runningAutomations = session.showRemote
    ? session.runningAutomations
    : session.runningAutomations.filter((run) => !isRemoteEnv(run.environment))
  const failedAutomations = session.showRemote
    ? session.failedAutomations
    : session.failedAutomations.filter((run) => !isRemoteEnv(run.environment))

  let working = 0
  let waiting = 0
  let failures = 0

  for (const agent of agents) {
    if (agent.state === 'working') working += 1
    else if (agent.state === 'waiting' || agent.state === 'blocked') waiting += 1
    else if (agent.state === 'failure') failures += 1
  }

  waiting += botItems.length
  working += runningAutomations.length
  failures += failedAutomations.length

  return {
    muted: session.muted,
    showRemote: session.showRemote,
    recentSuccessUntil: session.recentSuccessUntil,
    counts: {
      working,
      waiting,
      failures,
      runningAutomations: runningAutomations.length,
    },
    agents,
    botItems,
    runningAutomations,
    failedAutomations,
    updatedAt: now,
  }
}

function broadcastSse(session: ActiveSession, eventName: string, payload: unknown): void {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
  for (const res of session.sseClients) {
    if (!res.writableEnded) {
      try {
        res.write(chunk)
      } catch {
        session.sseClients.delete(res)
      }
    } else {
      session.sseClients.delete(res)
    }
  }
}

function broadcastSnapshot(session: ActiveSession): void {
  broadcastSse(session, 'snapshot', buildSnapshot(session))
}

function emitToast(session: ActiveSession, payload: ToastEventPayload): void {
  if (session.muted) return
  if (!session.showRemote && (Boolean(payload.hostLabel) || isRemoteEnv(payload.environment))) {
    return
  }
  broadcastSse(session, 'toast', payload)
}

async function updateStatusBar(
  session: ActiveSession,
  text: string,
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
): Promise<void> {
  if (session.disposed) return
  try {
    await session.orca.host.call('statusBar.update', {
      id: STATUS_BAR_ITEM_ID,
      text,
      tone,
    })
  } catch (err) {
    session.orca.log(`statusBar.update failed: ${String(err)}`)
  }
}

function formatOnStatusText(muted: boolean): string {
  return muted ? 'Liquid Notify: On (Muted)' : 'Liquid Notify: On'
}

function clearHandshakeTimer(session: ActiveSession): void {
  if (session.handshakeTimer) {
    clearTimeout(session.handshakeTimer)
    session.handshakeTimer = null
  }
}

async function terminateOverlayChild(child: SpawnedOverlayHandle | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })
  const waitGraceful = new Promise<void>((resolve) => setTimeout(resolve, 350))
  await Promise.race([exited, waitGraceful])

  if (child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore if already exited.
    }
  }

  const waitForce = new Promise<void>((resolve) => setTimeout(resolve, 900))
  await Promise.race([exited, waitForce])

  if (child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore if already exited.
    }
  }
}

async function failOverlayLaunch(session: ActiveSession, reason: string): Promise<void> {
  if (session.disposed) return
  clearHandshakeTimer(session)
  const child = session.overlayChild
  session.overlayChild = null
  session.overlayState = 'failed'
  session.orca.log(`Overlay launch failed (${reason}); circuit breaker open (no auto-restart)`)
  if (child && child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore if already exited.
    }
  }
  await updateStatusBar(session, 'Liquid Notify: Failed (Click to Retry)', 'danger')
}

async function startOverlayOnDemand(session: ActiveSession): Promise<string> {
  clearHandshakeTimer(session)
  session.cleanCloseRequested = false
  session.overlayState = 'starting'
  await updateStatusBar(session, 'Liquid Notify: Starting...', 'accent')

  const exePath = process.env.ORCA_LIQUID_OVERLAY_EXE || DEFAULT_OVERLAY_EXE
  const childEnv: NodeJS.ProcessEnv = {
    ...buildCleanCliEnv(process.env),
    ORCA_LIQUID_BRIDGE_PORT: String(session.port),
    ORCA_LIQUID_BRIDGE_TOKEN: session.token,
    ORCA_LIQUID_BRIDGE_FILE: session.bridgeFilePath,
  }

  let child: SpawnedOverlayHandle | null = null
  try {
    child = session.spawnOverlayProcess(exePath, childEnv)
  } catch (err) {
    await failOverlayLaunch(session, `spawn threw: ${String(err)}`)
    return 'Liquid Notify: Failed (Click to Retry)'
  }

  if (!child) {
    await failOverlayLaunch(session, `binary not found at ${exePath}`)
    return 'Liquid Notify: Failed (Click to Retry)'
  }

  session.overlayChild = child
  session.orca.log(`Started overlay child (pid ${child.pid ?? 'unknown'}); awaiting handshake`)

  child.once('exit', (code) => {
    if (session.overlayChild !== child) {
      return
    }
    session.overlayChild = null
    clearHandshakeTimer(session)
    if (session.disposed) return

    if (session.overlayState === 'starting') {
      void failOverlayLaunch(session, `exited before handshake (code=${code ?? 'null'})`)
      return
    }

    if (session.cleanCloseRequested || session.overlayState === 'off' || code === 0) {
      session.cleanCloseRequested = false
      session.overlayState = 'off'
      void updateStatusBar(session, 'Liquid Notify: Off', 'neutral')
      return
    }

    session.overlayState = 'failed'
    session.orca.log(`Overlay exited unexpectedly (code=${code ?? 'null'}); not respawning`)
    void updateStatusBar(session, 'Liquid Notify: Stopped (Click to Launch)', 'warning')
  })

  session.handshakeTimer = setTimeout(() => {
    if (session.overlayState === 'starting') {
      void failOverlayLaunch(session, `handshake timed out after ${session.handshakeTimeoutMs}ms`)
    }
  }, session.handshakeTimeoutMs)
  if (typeof session.handshakeTimer.unref === 'function') {
    session.handshakeTimer.unref()
  }

  return 'Liquid Notify: Starting...'
}

async function stopOverlay(session: ActiveSession): Promise<string> {
  clearHandshakeTimer(session)
  session.cleanCloseRequested = true
  session.overlayState = 'off'
  broadcastSse(session, 'shutdown', { reason: 'toggle-off', at: session.now() })
  const child = session.overlayChild
  session.overlayChild = null
  await terminateOverlayChild(child)
  await updateStatusBar(session, 'Liquid Notify: Off', 'neutral')
  return 'Liquid Notify: Off'
}

async function toggleOverlay(session: ActiveSession): Promise<string> {
  if (session.overlayState === 'on' || session.overlayState === 'starting') {
    return stopOverlay(session)
  }
  return startOverlayOnDemand(session)
}

async function handleHandshakeReady(session: ActiveSession): Promise<void> {
  clearHandshakeTimer(session)
  session.cleanCloseRequested = false
  session.overlayState = 'on'
  await updateStatusBar(
    session,
    formatOnStatusText(session.muted),
    session.muted ? 'warning' : 'success'
  )
  broadcastSnapshot(session)
}

async function handleOverlayClosed(session: ActiveSession): Promise<void> {
  clearHandshakeTimer(session)
  session.cleanCloseRequested = true
  session.overlayState = 'off'
  await updateStatusBar(session, 'Liquid Notify: Off', 'neutral')
}

function resolveWorkspace(
  session: ActiveSession,
  workspaceId: string | null | undefined,
  workspaceListId?: string | null
): WorkspaceSummary | null {
  if (workspaceListId && session.workspaces.has(workspaceListId)) {
    return session.workspaces.get(workspaceListId) ?? null
  }
  if (workspaceId && session.workspaces.has(workspaceId)) {
    return session.workspaces.get(workspaceId) ?? null
  }
  return null
}

function sanitizeTerminalLines(lines: string[]): string[] {
  const cleaned = lines
    .map((line) => line.replace(/\r/g, '').trimEnd())
    .filter((line) => line.trim().length > 0)
  return cleaned.slice(-3)
}

async function readTerminalSummary(
  orca: OrcaWorkerApi,
  terminalId: string | null | undefined
): Promise<string[]> {
  if (!terminalId) return []
  try {
    const res = await orca.host.call('terminal.read', { terminalId, maxLines: 3 })
    return sanitizeTerminalLines(res.lines ?? [])
  } catch (err) {
    orca.log(`terminal.read failed for ${terminalId}: ${String(err)}`)
    return []
  }
}

function formatHostLabel(hostId: string | null | undefined): string | null {
  if (!hostId || hostId === 'local') return null
  if (hostId.startsWith('ssh:')) return `SSH:${hostId.slice(4)}`
  if (hostId.startsWith('runtime:')) return hostId.slice(8)
  return hostId
}

async function syncWorkspacesAndAgents(session: ActiveSession): Promise<void> {
  if (session.disposed) return
  const activeWsStatus = new Map<
    string,
    { state: 'working' | 'waiting'; lastActivityAt: number | null; ws: WorkspaceSummary }
  >()

  try {
    const wsResult = await session.orca.host.call('workspace.list', { includeStatus: true })
    session.workspaces.clear()
    for (const ws of wsResult.workspaces ?? []) {
      const summary: WorkspaceSummary = {
        id: ws.id,
        name: ws.name,
        branch: ws.branch ?? null,
        path: ws.path,
        kind: ws.kind,
        hostId: ws.hostId ?? null,
      }
      session.workspaces.set(ws.id, summary)

      const st = ws.status?.state
      if (st === 'working' || st === 'permission') {
        activeWsStatus.set(ws.id, {
          state: st === 'permission' ? 'waiting' : 'working',
          lastActivityAt: ws.status?.lastActivityAt ?? null,
          ws: summary,
        })
      }
    }
  } catch (err) {
    session.orca.log(`workspace.list failed: ${String(err)}`)
  }

  const now = session.now()
  const recordAgentEntries = (
    entries: {
      terminalId: string | null
      title: string | null
      agent: string | null
      state: 'working' | 'blocked' | 'waiting' | 'done'
      stateStartedAt: number
      task?: { title: string } | null
    }[],
    wsOverride: WorkspaceSummary | null
  ): boolean => {
    let sawActive = false
    for (const entry of entries) {
      const key =
        entry.terminalId ??
        `agent:${wsOverride?.id ?? 'focused'}:${entry.title ?? entry.agent ?? 'unknown'}`
      const existing = session.agents.get(key)
      const nextState: AgentDisplayState =
        entry.state === 'done' && existing?.state === 'failure' ? 'failure' : entry.state
      if (nextState === 'working' || nextState === 'waiting' || nextState === 'blocked') {
        sawActive = true
      }

      const hostId = wsOverride?.hostId ?? existing?.hostId ?? null
      session.agents.set(key, {
        key,
        workspaceId: wsOverride?.id ?? existing?.workspaceId ?? session.activeWorkspaceId,
        workspaceName: wsOverride?.name ?? existing?.workspaceName ?? 'Workspace',
        branch: wsOverride?.branch ?? existing?.branch ?? null,
        hostId,
        hostLabel: formatHostLabel(hostId),
        terminalId: entry.terminalId,
        title: entry.title ?? entry.task?.title ?? entry.agent ?? 'Agent',
        agent: entry.agent,
        state: nextState,
        stateStartedAt: entry.stateStartedAt || existing?.stateStartedAt || now,
        updatedAt: existing?.updatedAt ?? now,
        terminalPreview: existing?.terminalPreview ?? [],
      })
    }
    return sawActive
  }

  // 1. Focused workspace agents
  try {
    const agentResult = await session.orca.host.call('agents.list')
    const focusedWs = resolveWorkspace(session, session.activeWorkspaceId)
    recordAgentEntries(agentResult.agents ?? [], focusedWs)
  } catch (err) {
    session.orca.log(`agents.list failed: ${String(err)}`)
  }

  // 2. Non-focused and remote workspaces reported as active/permission by workspace.list
  for (const [wsId, info] of activeWsStatus) {
    if (session.disposed) return
    let sawActiveAgent = false
    try {
      const wsAgents = await session.orca.host.call('agents.list', { workspaceId: wsId })
      sawActiveAgent = recordAgentEntries(wsAgents.agents ?? [], info.ws)
    } catch {
      // Older Orca hosts or unreachable remote workspaces may reject workspaceId queries.
    }

    const syntheticKey = `ws:${wsId}`
    if (!sawActiveAgent) {
      const existing = session.agents.get(syntheticKey)
      session.agents.set(syntheticKey, {
        key: syntheticKey,
        workspaceId: wsId,
        workspaceName: info.ws.name,
        branch: info.ws.branch,
        hostId: info.ws.hostId ?? null,
        hostLabel: formatHostLabel(info.ws.hostId),
        terminalId: null,
        title: info.state === 'waiting' ? '等待确认 / 输入' : '远程工作区运行中',
        agent: null,
        state: info.state,
        stateStartedAt: existing?.stateStartedAt ?? info.lastActivityAt ?? now,
        updatedAt: now,
        terminalPreview: existing?.terminalPreview ?? [],
      })
    } else {
      session.agents.delete(syntheticKey)
    }
  }

  // Prune synthetic workspace entries that are no longer active
  for (const key of Array.from(session.agents.keys())) {
    if (key.startsWith('ws:')) {
      const wsId = key.slice(3)
      if (!activeWsStatus.has(wsId)) {
        session.agents.delete(key)
      }
    }
  }

  broadcastSnapshot(session)
}

async function handleAgentStatusChanged(
  session: ActiveSession,
  payload: PluginEvents['agent.status.changed']
): Promise<void> {
  if (session.disposed) return

  const key = payload.terminalId || payload.paneKey
  const existing = session.agents.get(key)
  const resolvedWs = resolveWorkspace(session, payload.workspaceId, payload.workspaceListId)
  const effectiveWorkspaceId =
    payload.workspaceListId ?? payload.workspaceId ?? existing?.workspaceId ?? null
  const workspaceName = resolvedWs?.name ?? existing?.workspaceName ?? 'Workspace'
  const branch = resolvedWs?.branch ?? existing?.branch ?? null
  const now = payload.receivedAt || session.now()

  const outcome = payload.mainAgent?.outcome
  let nextState: AgentDisplayState
  if (payload.state === 'done') {
    nextState = outcome === 'failure' ? 'failure' : 'done'
  } else {
    nextState = payload.state
  }

  const prevState = existing?.state
  let terminalPreview = existing?.terminalPreview ?? []

  if (nextState === 'waiting' || nextState === 'blocked' || nextState === 'failure') {
    if (payload.terminalId) {
      terminalPreview = await readTerminalSummary(session.orca, payload.terminalId)
    }
  } else if (nextState === 'working') {
    terminalPreview = []
  }

  const hostId = resolvedWs?.hostId ?? existing?.hostId ?? null
  const record: AgentItem = {
    key,
    workspaceId: effectiveWorkspaceId,
    workspaceName,
    branch,
    hostId,
    hostLabel: formatHostLabel(hostId),
    terminalId: payload.terminalId ?? existing?.terminalId ?? null,
    title: payload.title ?? existing?.title ?? 'Coding Agent',
    agent: existing?.agent ?? null,
    state: nextState,
    stateStartedAt: payload.mainAgent?.stateStartedAt ?? now,
    updatedAt: now,
    terminalPreview,
  }
  session.agents.set(key, record)

  if (nextState === 'done') {
    session.recentSuccessUntil = session.now() + SUCCESS_TINT_MS
    broadcastSnapshot(session)
    return
  }

  broadcastSnapshot(session)

  if (
    (nextState === 'waiting' || nextState === 'blocked' || nextState === 'failure') &&
    prevState !== nextState
  ) {
    const subtitle = branch ? `${workspaceName} · ${branch}` : workspaceName
    emitToast(session, {
      id: `agent-${key}-${nextState}-${now}`,
      kind: nextState,
      title: record.title,
      subtitle,
      workspaceId: record.workspaceId,
      workspaceName: record.workspaceName,
      branch: record.branch,
      terminalId: record.terminalId,
      terminalPreview: record.terminalPreview,
      at: now,
    })
  }
}

interface RawBotListEntry {
  name?: string
  server?: { name?: string; on?: string } | null
  chats?: { home?: boolean }
}

interface RawBotItemLink {
  kind?: string
  ref?: string
  title?: string
  state?: string
  agent?: string | null
  startedAt?: number | null
}

interface RawBotItem {
  uid?: string
  number?: number
  title?: string
  status?: string
  updatedAt?: number
  version?: number
  links?: RawBotItemLink[]
  question?: {
    ask?: string
    options?: unknown
  } | null
}

function resolveBotEnvironment(bot: RawBotListEntry): string {
  if (bot.server && typeof bot.server === 'object') {
    const serverName = bot.server.name || bot.server.on
    if (typeof serverName === 'string' && serverName.trim().length > 0) {
      return serverName.trim()
    }
  }
  return 'local'
}

function extractNeedsYouItems(
  items: RawBotItem[],
  botName: string,
  environment: string
): BotNeedsYouItem[] {
  const result: BotNeedsYouItem[] = []
  for (const item of items) {
    if (item.status !== 'needs-you' && item.status !== 'needs_you') continue
    if (typeof item.number !== 'number') continue
    const rawOptions = Array.isArray(item.question?.options) ? item.question?.options : []
    const options = rawOptions
      .map((opt) => {
        if (typeof opt === 'string') return opt
        if (
          opt &&
          typeof opt === 'object' &&
          'label' in opt &&
          typeof (opt as { label?: unknown }).label === 'string'
        ) {
          return (opt as { label: string }).label
        }
        return ''
      })
      .filter((opt) => opt.length > 0)

    result.push({
      uid: item.uid || `${environment}-item-${item.number}`,
      number: item.number,
      botName,
      environment,
      title: item.title || `Item #${item.number}`,
      ask: typeof item.question?.ask === 'string' ? item.question.ask : null,
      options,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    })
  }
  return result
}

function extractRemoteDispatchAgents(
  items: RawBotItem[],
  botName: string,
  environment: string,
  now: number
): AgentItem[] {
  if (environment === 'local') return []
  const agents: AgentItem[] = []
  for (const item of items) {
    if (item.status !== 'in_progress' && item.status !== 'needs-you' && item.status !== 'needs_you') {
      continue
    }
    const links = Array.isArray(item.links) ? item.links : []
    for (const link of links) {
      if (link.kind !== 'dispatch') continue
      const st = (link.state || '').toLowerCase()
      let displayState: AgentDisplayState | null = null
      if (st === 'working' || st === 'running' || st === 'in_progress') displayState = 'working'
      else if (st === 'waiting' || st === 'blocked' || st === 'needs-you') displayState = 'waiting'
      else if (st === 'failed' || st === 'failure' || st === 'error') displayState = 'failure'
      if (!displayState) continue

      const refId = link.ref || `${item.number ?? 'x'}-${link.title ?? 'dispatch'}`
      agents.push({
        key: `remote-dispatch:${environment}:${botName}:${refId}`,
        workspaceId: null,
        workspaceName: botName,
        branch: typeof item.number === 'number' ? `#${item.number}` : null,
        hostId: `runtime:${environment}`,
        hostLabel: environment,
        terminalId: null,
        title: link.title || item.title || 'Remote Dispatch',
        agent: link.agent ?? null,
        state: displayState,
        stateStartedAt: typeof link.startedAt === 'number' ? link.startedAt : item.updatedAt ?? now,
        updatedAt: item.updatedAt ?? now,
        terminalPreview: [],
      })
    }
  }
  return agents
}

async function pollBotItems(session: ActiveSession): Promise<void> {
  if (session.disposed) return
  const collected: BotNeedsYouItem[] = []
  const seenKeys = new Set<string>()
  const activeRemoteDispatches = new Map<string, AgentItem>()
  const nextReachableEnvs = new Set<string>(['local'])
  const now = session.now()

  try {
    const botListRaw = await session.runOrcaCli(['bot', 'list', '--json'])
    const botListJson = parseJsonSafe(botListRaw)
    const botResult = botListJson?.result as { bots?: RawBotListEntry[] } | undefined
    const allBots = (botResult?.bots ?? []).filter(
      (b) => typeof b.name === 'string' && b.name.length > 0
    )

    if (allBots.length > 0) {
      for (const bot of allBots) {
        const botName = bot.name as string
        const envName = resolveBotEnvironment(bot)
        nextReachableEnvs.add(envName)
        if (!session.showRemote && isRemoteEnv(envName)) {
          continue
        }
        try {
          const itemRaw = await session.runOrcaCli([
            'bot',
            'item',
            'list',
            '--environment',
            envName,
            '--bot',
            botName,
            '--json',
          ])
          const itemJson = parseJsonSafe(itemRaw)
          const itemResult = itemJson?.result as { items?: RawBotItem[] } | undefined
          const rawItems = itemResult?.items ?? []

          for (const parsed of extractNeedsYouItems(rawItems, botName, envName)) {
            const dedupeKey = `${envName}:${parsed.number}`
            if (!seenKeys.has(dedupeKey)) {
              seenKeys.add(dedupeKey)
              collected.push(parsed)
            }
          }

          for (const dispatchAgent of extractRemoteDispatchAgents(rawItems, botName, envName, now)) {
            activeRemoteDispatches.set(dispatchAgent.key, dispatchAgent)
          }
        } catch {
          // Skip individual bot failures without blocking others.
        }
      }
    } else {
      const directRaw = await session.runOrcaCli([
        'bot',
        'item',
        'list',
        '--environment',
        'local',
        '--json',
      ])
      const directJson = parseJsonSafe(directRaw)
      const directResult = directJson?.result as { botName?: string; items?: RawBotItem[] } | undefined
      for (const parsed of extractNeedsYouItems(
        directResult?.items ?? [],
        directResult?.botName || 'Bot',
        'local'
      )) {
        const dedupeKey = `local:${parsed.number}`
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey)
          collected.push(parsed)
        }
      }
    }
  } catch (err) {
    session.orca.log(`bot item poll failed: ${String(err)}`)
    return
  }

  session.reachableEnvironments = nextReachableEnvs

  // Merge active remote bot dispatches into session.agents and prune finished ones
  for (const key of Array.from(session.agents.keys())) {
    if (key.startsWith('remote-dispatch:') && !activeRemoteDispatches.has(key)) {
      session.agents.delete(key)
    }
  }
  for (const [key, agent] of activeRemoteDispatches) {
    session.agents.set(key, agent)
  }

  collected.sort((a, b) => b.updatedAt - a.updatedAt)
  session.botItems = collected

  const newToasts: BotNeedsYouItem[] = []
  for (const item of collected) {
    const key = `${item.environment ?? 'local'}:${item.number}:${item.ask ?? ''}:${item.options.join('|')}`
    if (!session.seenNeedsYouKeys.has(key)) {
      session.seenNeedsYouKeys.add(key)
      newToasts.push(item)
    }
  }
  session.botBaselineReady = true

  broadcastSnapshot(session)

  for (const item of newToasts) {
    const envPrefix =
      item.environment && item.environment !== 'local' ? `${item.environment} · ` : ''
    emitToast(session, {
      id: `bot-item-${item.environment ?? 'local'}-${item.number}-${session.now()}`,
      kind: 'needs-you',
      title: item.title,
      subtitle: `${envPrefix}${item.botName} · #${item.number}`,
      itemNumber: item.number,
      botName: item.botName,
      environment: item.environment ?? 'local',
      hostLabel: item.environment && item.environment !== 'local' ? item.environment : null,
      questionAsk: item.ask,
      questionOptions: item.options,
      at: item.updatedAt,
    })
  }
}

interface RawAutomationRun {
  id?: string
  runId?: string
  automationId?: string
  automationName?: string
  name?: string
  title?: string
  status?: string
  outcome?: string
  startedAt?: number
  finishedAt?: number
  error?: string
}

async function pollAutomations(session: ActiveSession): Promise<void> {
  if (session.disposed) return
  const envs = session.showRemote ? Array.from(session.reachableEnvironments) : ['local']
  if (envs.length === 0) envs.push('local')

  const running: AutomationRunSummary[] = []
  const failed: AutomationRunSummary[] = []
  const newlyFailed: AutomationRunSummary[] = []

  for (const envName of envs) {
    if (session.disposed) return
    try {
      const raw = await session.runOrcaCli([
        'automations',
        'runs',
        '--environment',
        envName,
        '--limit',
        '30',
        '--json',
      ])
      const parsed = parseJsonSafe(raw)
      const result = parsed?.result as { runs?: RawAutomationRun[] } | undefined
      const runs = result?.runs ?? []

      for (const run of runs) {
        const rawId = run.id || run.runId || `${run.automationId ?? 'auto'}-${run.startedAt ?? 0}`
        const id = envName === 'local' ? rawId : `${envName}:${rawId}`
        const status = (run.status || '').toLowerCase()
        const outcome = (run.outcome || '').toLowerCase()
        const summary: AutomationRunSummary = {
          id,
          automationId: run.automationId ?? null,
          environment: envName,
          name: run.automationName || run.name || run.title || 'Automation',
          status: run.status || 'unknown',
          startedAt: typeof run.startedAt === 'number' ? run.startedAt : null,
          finishedAt: typeof run.finishedAt === 'number' ? run.finishedAt : null,
          error: typeof run.error === 'string' ? run.error : null,
        }

        if (status === 'running' || status === 'in_progress' || status === 'queued') {
          running.push(summary)
        } else if (status === 'failed' || status === 'error' || outcome === 'failure') {
          failed.push(summary)
          if (!session.seenFailedRunIds.has(id)) {
            session.seenFailedRunIds.add(id)
            if (session.automationBaselineReady) {
              newlyFailed.push(summary)
            }
          }
        }
      }
    } catch (err) {
      session.orca.log(`automations poll failed (${envName}): ${String(err)}`)
    }
  }

  session.automationBaselineReady = true
  session.runningAutomations = running
  session.failedAutomations = failed.slice(0, 5)
  broadcastSnapshot(session)

  for (const run of newlyFailed) {
    const envPrefix =
      run.environment && run.environment !== 'local' ? `[${run.environment}] ` : ''
    emitToast(session, {
      id: `auto-fail-${run.id}`,
      kind: 'failure',
      title: run.name,
      subtitle: run.error
        ? `${envPrefix}Automation failed: ${run.error}`
        : `${envPrefix}Automation run failed`,
      environment: run.environment ?? 'local',
      hostLabel: run.environment && run.environment !== 'local' ? run.environment : null,
      at: run.finishedAt ?? session.now(),
    })
  }
}

async function setMuted(session: ActiveSession, nextMuted: boolean): Promise<boolean> {
  session.muted = nextMuted
  if (session.overlayState === 'on') {
    await updateStatusBar(
      session,
      formatOnStatusText(session.muted),
      session.muted ? 'warning' : 'success'
    )
  } else if (session.overlayState === 'off') {
    await updateStatusBar(
      session,
      session.muted ? 'Liquid Notify: Off (Muted)' : 'Liquid Notify: Off',
      session.muted ? 'warning' : 'neutral'
    )
  }
  broadcastSnapshot(session)
  return session.muted
}

async function setShowRemote(session: ActiveSession, nextShowRemote: boolean): Promise<boolean> {
  session.showRemote = nextShowRemote
  if (session.wroteBridgeFile) {
    savePersistedShowRemote(nextShowRemote)
  }
  broadcastSnapshot(session)
  if (nextShowRemote && !session.disposed) {
    void syncWorkspacesAndAgents(session)
    void pollBotItems(session)
    void pollAutomations(session)
  }
  return session.showRemote
}

function isAuthorized(req: http.IncomingMessage, token: string): boolean {
  const authHeader = req.headers.authorization
  if (authHeader === `Bearer ${token}`) return true
  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://127.0.0.1')
      if (parsed.searchParams.get('token') === token) return true
    } catch {
      return false
    }
  }
  return false
}

function setCorsHeaders(res: http.ServerResponse, origin: string | undefined): void {
  const allowedOrigin =
    origin &&
    (origin.startsWith('http://tauri.localhost') ||
      origin.startsWith('https://tauri.localhost') ||
      origin.startsWith('tauri://localhost') ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:'))
      ? origin
      : '*'
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 256 * 1024) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return parseJsonSafe(text) ?? {}
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function startBridgeServer(
  session: ActiveSession,
  preferredPort: number
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    setCorsHeaders(res, req.headers.origin)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (!isAuthorized(req, session.token)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = urlObj.pathname

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        port: session.port,
        overlayState: session.overlayState,
      })
      return
    }

    if (req.method === 'GET' && pathname === '/state') {
      sendJson(res, 200, buildSnapshot(session))
      return
    }

    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      session.sseClients.add(res)
      res.write(`event: snapshot\ndata: ${JSON.stringify(buildSnapshot(session))}\n\n`)
      req.on('close', () => {
        session.sseClients.delete(res)
      })
      return
    }

    if (req.method === 'POST' && pathname === '/action/handshake-ready') {
      void (async () => {
        try {
          await readJsonBody(req)
          await handleHandshakeReady(session)
          sendJson(res, 200, { ok: true, state: session.overlayState })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    if (req.method === 'POST' && pathname === '/action/overlay-closed') {
      void (async () => {
        try {
          await readJsonBody(req)
          await handleOverlayClosed(session)
          sendJson(res, 200, { ok: true, state: session.overlayState })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    if (req.method === 'POST' && pathname === '/action/focus') {
      void (async () => {
        try {
          const body = await readJsonBody(req)
          const workspaceId =
            typeof body.workspaceId === 'string' && body.workspaceId.length > 0
              ? body.workspaceId
              : null
          const terminalId =
            typeof body.terminalId === 'string' && body.terminalId.length > 0
              ? body.terminalId
              : null

          if (workspaceId) {
            await session.orca.host.call('workspace.open', { workspaceId })
          }
          let focused = false
          if (terminalId) {
            const focusRes = await session.orca.host.call('terminal.focus', { terminalId })
            focused = focusRes.focused
          }
          sendJson(res, 200, { ok: true, workspaceId, terminalId, focused })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    if (req.method === 'POST' && pathname === '/action/answer-item') {
      void (async () => {
        try {
          const body = await readJsonBody(req)
          const itemNumber = typeof body.number === 'number' ? body.number : Number(body.number)
          const selectedOption =
            typeof body.selectedOption === 'string' ? body.selectedOption.trim() : ''
          const environment =
            typeof body.environment === 'string' && body.environment.trim().length > 0
              ? body.environment.trim()
              : 'local'
          if (!Number.isFinite(itemNumber) || !selectedOption) {
            sendJson(res, 400, { ok: false, error: 'number and selectedOption are required' })
            return
          }
          await session.runOrcaCli([
            'bot',
            'item',
            'comment',
            String(itemNumber),
            '--environment',
            environment,
            '--text',
            selectedOption,
            '--json',
          ])
          await pollBotItems(session)
          sendJson(res, 200, { ok: true, number: itemNumber, selectedOption, environment })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    if (req.method === 'POST' && pathname === '/action/toggle-mute') {
      void (async () => {
        try {
          const body = await readJsonBody(req)
          const nextMuted = typeof body.muted === 'boolean' ? body.muted : !session.muted
          const muted = await setMuted(session, nextMuted)
          sendJson(res, 200, { ok: true, muted })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    if (req.method === 'POST' && pathname === '/action/toggle-remote') {
      void (async () => {
        try {
          const body = await readJsonBody(req)
          const nextShowRemote =
            typeof body.showRemote === 'boolean' ? body.showRemote : !session.showRemote
          const showRemote = await setShowRemote(session, nextShowRemote)
          sendJson(res, 200, { ok: true, showRemote })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err) })
        }
      })()
      return
    }

    sendJson(res, 404, { ok: false, error: 'not_found' })
  })

  const tryListen = (portToTry: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        const address = server.address()
        if (address && typeof address === 'object') {
          resolve(address.port)
        } else {
          resolve(portToTry)
        }
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(portToTry, '127.0.0.1')
    })

  if (preferredPort === 0) {
    const boundPort = await tryListen(0)
    return { server, port: boundPort }
  }

  for (let offset = 0; offset < MAX_PORT_ATTEMPTS; offset += 1) {
    try {
      const boundPort = await tryListen(preferredPort + offset)
      return { server, port: boundPort }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE' || offset === MAX_PORT_ATTEMPTS - 1) {
        if (code === 'EADDRINUSE') {
          const boundPort = await tryListen(0)
          return { server, port: boundPort }
        }
        throw err
      }
    }
  }

  const fallbackPort = await tryListen(0)
  return { server, port: fallbackPort }
}

function writeBridgeConnectionFile(filePath: string, payload: BridgeConnectionFile): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

function removeBridgeConnectionFile(filePath: string, expectedToken: string): void {
  try {
    if (!fs.existsSync(filePath)) return
    const current = parseJsonSafe(fs.readFileSync(filePath, 'utf8'))
    if (current?.token === expectedToken) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // Ignore cleanup errors on shutdown.
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeSession) {
    await deactivate()
  }

  const overrides = testOverrides
  const envPort = process.env.ORCA_LIQUID_NOTIFY_PORT
    ? Number(process.env.ORCA_LIQUID_NOTIFY_PORT)
    : undefined
  const preferredPort =
    overrides?.port ?? (Number.isFinite(envPort) ? (envPort as number) : DEFAULT_PORT)

  const session: ActiveSession = {
    orca,
    server: null,
    port: 0,
    token: randomBytes(24).toString('hex'),
    bridgeFilePath: getBridgeFilePath(),
    wroteBridgeFile: false,
    sseClients: new Set(),
    disposables: [],
    timers: [],
    overlayState: 'off',
    overlayChild: null,
    handshakeTimer: null,
    handshakeTimeoutMs: overrides?.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    cleanCloseRequested: false,
    muted: false,
    showRemote: overrides?.writeBridgeFile === false ? true : loadPersistedShowRemote(),
    recentSuccessUntil: 0,
    workspaces: new Map(),
    agents: new Map(),
    botItems: [],
    seenNeedsYouKeys: new Set(),
    botBaselineReady: false,
    reachableEnvironments: new Set(['local']),
    runningAutomations: [],
    failedAutomations: [],
    seenFailedRunIds: new Set(),
    automationBaselineReady: false,
    activeWorkspaceId: null,
    now: overrides?.now ?? (() => Date.now()),
    runOrcaCli: overrides?.runOrcaCli ?? defaultRunOrcaCli,
    spawnOverlayProcess: overrides?.spawnOverlayProcess ?? defaultSpawnOverlayProcess,
    disposed: false,
  }
  activeSession = session

  const { server, port } = await startBridgeServer(session, preferredPort)
  session.server = server
  session.port = port

  const shouldWriteBridgeFile = overrides?.writeBridgeFile ?? true
  if (shouldWriteBridgeFile) {
    writeBridgeConnectionFile(session.bridgeFilePath, {
      port: session.port,
      token: session.token,
      pid: process.pid,
    })
    session.wroteBridgeFile = true
  }

  session.disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      await handleAgentStatusChanged(session, payload)
    }),
    orca.events.on('workspace.changed', async (payload) => {
      session.activeWorkspaceId = payload.context?.workspaceId ?? null
      await syncWorkspacesAndAgents(session)
    }),
    orca.events.on('workspace.created', async () => {
      await syncWorkspacesAndAgents(session)
    }),
    orca.events.on('workspace.removed', async () => {
      await syncWorkspacesAndAgents(session)
    }),
    orca.commands.register('liquidNotify.toggleOverlay', async () => {
      return toggleOverlay(session)
    }),
    orca.commands.register('liquidNotify.toggleMute', async () => {
      const next = await setMuted(session, !session.muted)
      return next ? 'Liquid Notify muted' : 'Liquid Notify unmuted'
    }),
    orca.commands.register('liquidNotify.toggleRemote', async () => {
      const next = await setShowRemote(session, !session.showRemote)
      return next ? 'Liquid Notify: Remote servers shown' : 'Liquid Notify: Remote servers hidden'
    }),
    orca.commands.register('liquidNotify.resetPosition', () => {
      broadcastSse(session, 'reset-position', { at: session.now() })
      return 'Liquid Notify capsule position reset'
    })
  )

  await syncWorkspacesAndAgents(session)

  const shouldPoll = overrides?.enablePolling ?? true
  if (shouldPoll) {
    void pollBotItems(session)
    void pollAutomations(session)

    const wsTimer = setInterval(() => {
      void syncWorkspacesAndAgents(session)
    }, WORKSPACE_POLL_INTERVAL_MS)
    wsTimer.unref()

    const botTimer = setInterval(() => {
      void pollBotItems(session)
    }, BOT_POLL_INTERVAL_MS)
    botTimer.unref()

    const autoTimer = setInterval(() => {
      void pollAutomations(session)
    }, AUTOMATION_POLL_INTERVAL_MS)
    autoTimer.unref()

    const keepaliveTimer = setInterval(() => {
      for (const res of session.sseClients) {
        if (!res.writableEnded) {
          try {
            res.write(': ping\n\n')
          } catch {
            session.sseClients.delete(res)
          }
        }
      }
    }, SSE_KEEPALIVE_MS)
    keepaliveTimer.unref()

    session.timers.push(wsTimer, botTimer, autoTimer, keepaliveTimer)
  }

  // Default Off on startup: never auto-spawn overlay until user clicks the status bar toggle.
  orca.log(`Liquid Glass Notify bridge standby on 127.0.0.1:${session.port} (overlay default Off)`)
}

export async function deactivate(): Promise<void> {
  const session = activeSession
  if (!session) return
  activeSession = null
  session.disposed = true

  clearHandshakeTimer(session)

  for (const timer of session.timers) {
    clearInterval(timer)
  }
  session.timers = []

  for (const disposable of session.disposables) {
    try {
      disposable.dispose()
    } catch {
      // Ignore disposal errors.
    }
  }
  session.disposables = []

  session.cleanCloseRequested = true
  broadcastSse(session, 'shutdown', { reason: 'deactivate', at: session.now() })

  for (const res of session.sseClients) {
    try {
      res.end()
    } catch {
      // Ignore closed stream errors.
    }
  }
  session.sseClients.clear()

  if (session.server) {
    const srv = session.server
    session.server = null
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections()
      }
    })
  }

  await terminateOverlayChild(session.overlayChild)
  session.overlayChild = null

  if (session.wroteBridgeFile) {
    removeBridgeConnectionFile(session.bridgeFilePath, session.token)
  }
}
