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
const BOT_POLL_INTERVAL_MS = 10_000
const AUTOMATION_POLL_INTERVAL_MS = 15_000
const SSE_KEEPALIVE_MS = 20_000
const DEFAULT_OVERLAY_EXE =
  'C:\\dev\\orca-liquid-notify\\overlay-tauri\\src-tauri\\target\\release\\orca-liquid-overlay.exe'

export interface WorkerRuntimeOverrides {
  port?: number
  writeBridgeFile?: boolean
  spawnOverlay?: boolean
  enablePolling?: boolean
  now?: () => number
  runOrcaCli?: (args: string[]) => Promise<string>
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
  overlayChild: ChildProcess | null
  muted: boolean
  recentSuccessUntil: number
  workspaces: Map<string, WorkspaceSummary>
  agents: Map<string, AgentItem>
  botItems: BotNeedsYouItem[]
  seenNeedsYouKeys: Set<string>
  botBaselineReady: boolean
  runningAutomations: AutomationRunSummary[]
  failedAutomations: AutomationRunSummary[]
  seenFailedRunIds: Set<string>
  automationBaselineReady: boolean
  activeWorkspaceId: string | null
  now: () => number
  runOrcaCli: (args: string[]) => Promise<string>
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

function getBridgeFilePath(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(localAppData, 'orca-liquid-notify', 'bridge.json')
}

async function defaultRunOrcaCli(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('orca', args, {
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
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
  const agents = Array.from(session.agents.values()).sort((a, b) => b.updatedAt - a.updatedAt)

  let working = 0
  let waiting = 0
  let failures = 0

  for (const agent of agents) {
    if (agent.state === 'working') working += 1
    else if (agent.state === 'waiting' || agent.state === 'blocked') waiting += 1
    else if (agent.state === 'failure') failures += 1
  }

  waiting += session.botItems.length
  working += session.runningAutomations.length
  failures += session.failedAutomations.length

  return {
    muted: session.muted,
    recentSuccessUntil: session.recentSuccessUntil,
    counts: {
      working,
      waiting,
      failures,
      runningAutomations: session.runningAutomations.length,
    },
    agents,
    botItems: session.botItems,
    runningAutomations: session.runningAutomations,
    failedAutomations: session.failedAutomations,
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
  broadcastSse(session, 'toast', payload)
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

async function syncWorkspacesAndAgents(session: ActiveSession): Promise<void> {
  if (session.disposed) return
  try {
    const wsResult = await session.orca.host.call('workspace.list', { includeStatus: true })
    session.workspaces.clear()
    for (const ws of wsResult.workspaces ?? []) {
      session.workspaces.set(ws.id, {
        id: ws.id,
        name: ws.name,
        branch: ws.branch ?? null,
        path: ws.path,
        kind: ws.kind,
      })
    }
  } catch (err) {
    session.orca.log(`workspace.list failed: ${String(err)}`)
  }

  try {
    const agentResult = await session.orca.host.call('agents.list')
    const now = session.now()
    const focusedWs = resolveWorkspace(session, session.activeWorkspaceId)
    for (const entry of agentResult.agents ?? []) {
      const key = entry.terminalId ?? `agent:${entry.title ?? entry.agent ?? 'unknown'}`
      const existing = session.agents.get(key)
      const nextState: AgentDisplayState =
        entry.state === 'done' && existing?.state === 'failure' ? 'failure' : entry.state

      session.agents.set(key, {
        key,
        workspaceId: existing?.workspaceId ?? focusedWs?.id ?? session.activeWorkspaceId,
        workspaceName: existing?.workspaceName ?? focusedWs?.name ?? 'Workspace',
        branch: existing?.branch ?? focusedWs?.branch ?? null,
        terminalId: entry.terminalId,
        title: entry.title ?? entry.task?.title ?? entry.agent ?? 'Agent',
        agent: entry.agent,
        state: nextState,
        stateStartedAt: entry.stateStartedAt || existing?.stateStartedAt || now,
        updatedAt: existing?.updatedAt ?? now,
        terminalPreview: existing?.terminalPreview ?? [],
      })
    }
  } catch (err) {
    session.orca.log(`agents.list failed: ${String(err)}`)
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

  const record: AgentItem = {
    key,
    workspaceId: effectiveWorkspaceId,
    workspaceName,
    branch,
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
  server?: unknown
  chats?: { home?: boolean }
}

interface RawBotItem {
  uid?: string
  number?: number
  title?: string
  status?: string
  updatedAt?: number
  version?: number
  question?: {
    ask?: string
    options?: unknown
  } | null
}

function extractNeedsYouItems(items: RawBotItem[], botName: string): BotNeedsYouItem[] {
  const result: BotNeedsYouItem[] = []
  for (const item of items) {
    if (item.status !== 'needs-you' && item.status !== 'needs_you') continue
    if (typeof item.number !== 'number') continue
    const rawOptions = Array.isArray(item.question?.options) ? item.question?.options : []
    const options = rawOptions
      .map((opt) => {
        if (typeof opt === 'string') return opt
        if (opt && typeof opt === 'object' && 'label' in opt && typeof (opt as { label?: unknown }).label === 'string') {
          return (opt as { label: string }).label
        }
        return ''
      })
      .filter((opt) => opt.length > 0)

    result.push({
      uid: item.uid || `item-${item.number}`,
      number: item.number,
      botName,
      title: item.title || `Item #${item.number}`,
      ask: typeof item.question?.ask === 'string' ? item.question.ask : null,
      options,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    })
  }
  return result
}

async function pollBotItems(session: ActiveSession): Promise<void> {
  if (session.disposed) return
  const collected: BotNeedsYouItem[] = []
  const seenNumbers = new Set<number>()

  try {
    const botListRaw = await session.runOrcaCli(['bot', 'list', '--environment', 'local', '--json'])
    const botListJson = parseJsonSafe(botListRaw)
    const botResult = botListJson?.result as { bots?: RawBotListEntry[] } | undefined
    const localBots = (botResult?.bots ?? []).filter(
      (b) => typeof b.name === 'string' && b.name.length > 0 && (!b.server || b.chats?.home === true)
    )

    if (localBots.length > 0) {
      for (const bot of localBots) {
        const botName = bot.name as string
        try {
          const itemRaw = await session.runOrcaCli([
            'bot',
            'item',
            'list',
            '--environment',
            'local',
            '--bot',
            botName,
            '--json',
          ])
          const itemJson = parseJsonSafe(itemRaw)
          const itemResult = itemJson?.result as { items?: RawBotItem[] } | undefined
          for (const parsed of extractNeedsYouItems(itemResult?.items ?? [], botName)) {
            if (!seenNumbers.has(parsed.number)) {
              seenNumbers.add(parsed.number)
              collected.push(parsed)
            }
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
        directResult?.botName || 'Bot'
      )) {
        if (!seenNumbers.has(parsed.number)) {
          seenNumbers.add(parsed.number)
          collected.push(parsed)
        }
      }
    }
  } catch (err) {
    session.orca.log(`bot item poll failed: ${String(err)}`)
    return
  }

  collected.sort((a, b) => b.updatedAt - a.updatedAt)
  session.botItems = collected

  const newToasts: BotNeedsYouItem[] = []
  for (const item of collected) {
    const key = `${item.number}:${item.ask ?? ''}:${item.options.join('|')}`
    if (!session.seenNeedsYouKeys.has(key)) {
      session.seenNeedsYouKeys.add(key)
      newToasts.push(item)
    }
  }
  session.botBaselineReady = true

  broadcastSnapshot(session)

  for (const item of newToasts) {
    emitToast(session, {
      id: `bot-item-${item.number}-${session.now()}`,
      kind: 'needs-you',
      title: item.title,
      subtitle: `${item.botName} · #${item.number}`,
      itemNumber: item.number,
      botName: item.botName,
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
  try {
    const raw = await session.runOrcaCli([
      'automations',
      'runs',
      '--environment',
      'local',
      '--limit',
      '30',
      '--json',
    ])
    const parsed = parseJsonSafe(raw)
    const result = parsed?.result as { runs?: RawAutomationRun[] } | undefined
    const runs = result?.runs ?? []

    const running: AutomationRunSummary[] = []
    const failed: AutomationRunSummary[] = []
    const newlyFailed: AutomationRunSummary[] = []

    for (const run of runs) {
      const id = run.id || run.runId || `${run.automationId ?? 'auto'}-${run.startedAt ?? 0}`
      const status = (run.status || '').toLowerCase()
      const outcome = (run.outcome || '').toLowerCase()
      const summary: AutomationRunSummary = {
        id,
        automationId: run.automationId ?? null,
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

    session.automationBaselineReady = true
    session.runningAutomations = running
    session.failedAutomations = failed.slice(0, 5)
    broadcastSnapshot(session)

    for (const run of newlyFailed) {
      emitToast(session, {
        id: `auto-fail-${run.id}`,
        kind: 'failure',
        title: run.name,
        subtitle: run.error ? `Automation failed: ${run.error}` : 'Automation run failed',
        at: run.finishedAt ?? session.now(),
      })
    }
  } catch (err) {
    session.orca.log(`automations poll failed: ${String(err)}`)
  }
}

async function setMuted(session: ActiveSession, nextMuted: boolean): Promise<boolean> {
  session.muted = nextMuted
  try {
    await session.orca.host.call('statusBar.update', {
      id: 'liquid-notify-status',
      text: session.muted ? 'Liquid Notify (Muted)' : 'Liquid Notify',
      tone: session.muted ? 'warning' : 'neutral',
    })
  } catch (err) {
    session.orca.log(`statusBar.update failed: ${String(err)}`)
  }
  broadcastSnapshot(session)
  return session.muted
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
      sendJson(res, 200, { ok: true, pid: process.pid, port: session.port })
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
            'local',
            '--text',
            selectedOption,
            '--json',
          ])
          await pollBotItems(session)
          sendJson(res, 200, { ok: true, number: itemNumber, selectedOption })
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

function spawnOverlayIfPresent(session: ActiveSession): void {
  if (session.sseClients.size > 0 || session.overlayChild) return
  const exePath = process.env.ORCA_LIQUID_OVERLAY_EXE || DEFAULT_OVERLAY_EXE
  if (!fs.existsSync(exePath)) {
    session.orca.log(`Overlay binary not found at ${exePath}; waiting for manual launch`)
    return
  }
  try {
    const child = spawn(exePath, [], {
      windowsHide: true,
      detached: false,
      stdio: 'ignore',
      env: {
        ...process.env,
        ORCA_LIQUID_BRIDGE_PORT: String(session.port),
        ORCA_LIQUID_BRIDGE_TOKEN: session.token,
        ORCA_LIQUID_BRIDGE_FILE: session.bridgeFilePath,
      },
    })
    child.unref()
    child.once('exit', () => {
      if (session.overlayChild === child) {
        session.overlayChild = null
      }
    })
    session.overlayChild = child
    session.orca.log(`Spawned Liquid Glass overlay (pid ${child.pid ?? 'unknown'})`)
  } catch (err) {
    session.orca.log(`Failed to spawn overlay: ${String(err)}`)
  }
}

async function terminateOverlayChild(child: ChildProcess | null): Promise<void> {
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
    overlayChild: null,
    muted: false,
    recentSuccessUntil: 0,
    workspaces: new Map(),
    agents: new Map(),
    botItems: [],
    seenNeedsYouKeys: new Set(),
    botBaselineReady: false,
    runningAutomations: [],
    failedAutomations: [],
    seenFailedRunIds: new Set(),
    automationBaselineReady: false,
    activeWorkspaceId: null,
    now: overrides?.now ?? (() => Date.now()),
    runOrcaCli: overrides?.runOrcaCli ?? defaultRunOrcaCli,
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
    orca.commands.register('liquidNotify.toggleMute', async () => {
      const next = await setMuted(session, !session.muted)
      return next ? 'Liquid Notify muted' : 'Liquid Notify unmuted'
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

    session.timers.push(botTimer, autoTimer, keepaliveTimer)
  }

  const shouldSpawn = overrides?.spawnOverlay ?? true
  if (shouldSpawn) {
    spawnOverlayIfPresent(session)
  }

  orca.log(`Liquid Glass Notify bridge listening on 127.0.0.1:${session.port}`)
}

export async function deactivate(): Promise<void> {
  const session = activeSession
  if (!session) return
  activeSession = null
  session.disposed = true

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
