import { EventEmitter } from 'node:events'
import * as http from 'node:http'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { BridgeSnapshot, ToastEventPayload } from './types.ts'
import * as worker from './worker.ts'
import type { SpawnedOverlayHandle } from './worker.ts'

interface SseEvent {
  event: string
  data: unknown
}

class FakeOverlayProcess extends EventEmitter implements SpawnedOverlayHandle {
  pid = 42424
  exitCode: number | null = null
  killed = false
  killCount = 0

  kill(): boolean {
    this.killCount += 1
    if (this.exitCode !== null) return false
    this.killed = true
    this.exitCode = 0
    this.emit('exit', 0, 'SIGTERM')
    return true
  }

  crash(code = 1): void {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

function postJson(
  port: number,
  urlPath: string,
  body: unknown,
  token: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          raw += chunk
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(raw || '{}') as Record<string, unknown>,
          })
        })
      }
    )
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

function connectSse(port: number, token: string): Promise<{
  events: SseEvent[]
  waitForEvent: (name: string, timeoutMs?: number) => Promise<SseEvent>
  close: () => void
}> {
  return new Promise((resolve, reject) => {
    const events: SseEvent[] = []
    const waiters: Array<{ name: string; resolve: (ev: SseEvent) => void }> = []

    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: `/events?token=${encodeURIComponent(token)}`,
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE failed with status ${res.statusCode}`))
          return
        }
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          buffer += chunk
          while (buffer.includes('\n\n')) {
            const idx = buffer.indexOf('\n\n')
            const block = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            let eventName = 'message'
            let dataStr = ''
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim()
              else if (line.startsWith('data:')) dataStr += line.slice(5).trim()
            }
            if (!dataStr) continue
            const parsed: SseEvent = {
              event: eventName,
              data: JSON.parse(dataStr),
            }
            events.push(parsed)
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              if (waiters[i].name === eventName) {
                const w = waiters.splice(i, 1)[0]
                w.resolve(parsed)
              }
            }
          }
        })

        resolve({
          events,
          waitForEvent: (name: string, timeoutMs = 2000) => {
            const existing = events.find((e) => e.event === name)
            if (existing) return Promise.resolve(existing)
            return new Promise<SseEvent>((resWait, rejWait) => {
              const timer = setTimeout(
                () => rejWait(new Error(`Timed out waiting for SSE event ${name}`)),
                timeoutMs
              )
              waiters.push({
                name,
                resolve: (ev) => {
                  clearTimeout(timer)
                  resWait(ev)
                },
              })
            })
          },
          close: () => {
            req.destroy()
          },
        })
      }
    )
    req.on('error', reject)
  })
}

afterEach(async () => {
  worker.configureWorkerTestOverrides(null)
  await worker.deactivate()
})

describe('liquid-notify worker', () => {
  test('defaults to Off on activate() with zero overlay spawns and syncs state', async () => {
    let spawnCount = 0
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      now: () => 1_700_000_000_000,
      spawnOverlayProcess: () => {
        spawnCount += 1
        return new FakeOverlayProcess()
      },
    })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'orca-liquid-notify',
              path: 'C:\\dev\\orca-liquid-notify',
              branch: 'main',
              hostId: 'local',
            },
          ],
          truncated: false,
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term-1',
              title: 'Claude Code',
              agent: 'claude',
              state: 'working',
              stateStartedAt: 1_700_000_000_000,
            },
          ],
        },
      },
    })

    const w = await mountWorker(worker, { host })
    assert.equal(w.refusals.length, 0)
    assert.equal(spawnCount, 0, 'activate() must NOT auto-spawn overlay')
    assert.equal(worker.getActiveOverlayState(), 'off')
    assert.ok(host.callsOf('workspace.list').length >= 1)
    assert.ok(host.callsOf('agents.list').length >= 1)

    const snapshot = worker.getActiveSnapshot()
    assert.ok(snapshot)
    assert.equal(snapshot.counts.working, 1)

    await w.deactivate()
  })

  test('toggleOverlay transitions Off -> Starting -> On on handshake-ready and On -> Off', async () => {
    const spawned: FakeOverlayProcess[] = []
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      handshakeTimeoutMs: 2000,
      now: () => 1_700_000_050_000,
      spawnOverlayProcess: (_exe, env) => {
        assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
        const fake = new FakeOverlayProcess()
        spawned.push(fake)
        return fake
      },
    })

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true },
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)

    const startRes = await w.command('liquidNotify.toggleOverlay')
    assert.equal(startRes, 'Liquid Notify: Starting...')
    assert.equal(worker.getActiveOverlayState(), 'starting')
    assert.equal(spawned.length, 1)

    const hs = await postJson(bridge.port, '/action/handshake-ready', {}, bridge.token)
    assert.equal(hs.status, 200)
    assert.equal(worker.getActiveOverlayState(), 'on')

    const stopRes = await w.command('liquidNotify.toggleOverlay')
    assert.equal(stopRes, 'Liquid Notify: Off')
    assert.equal(worker.getActiveOverlayState(), 'off')
    assert.equal(spawned[0].killCount, 1)
    assert.equal(spawned.length, 1, 'stopping must not respawn')

    const statusTexts = (
      host.callsOf('statusBar.update') as Array<{ id: string; text?: string }>
    ).map((c) => c.text)
    assert.deepEqual(statusTexts, [
      'Liquid Notify: Starting...',
      'Liquid Notify: On',
      'Liquid Notify: Off',
    ])
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('circuit breaker marks Failed with zero auto-restart on handshake timeout and early exit', async () => {
    const spawned: FakeOverlayProcess[] = []
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      handshakeTimeoutMs: 60,
      now: () => 1_700_000_060_000,
      spawnOverlayProcess: () => {
        const fake = new FakeOverlayProcess()
        spawned.push(fake)
        return fake
      },
    })

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true },
      },
    })

    const w = await mountWorker(worker, { host })

    // 1. Timeout before handshake
    await w.command('liquidNotify.toggleOverlay')
    assert.equal(worker.getActiveOverlayState(), 'starting')
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(worker.getActiveOverlayState(), 'failed')
    assert.equal(spawned.length, 1, 'timeout must NEVER auto-restart')
    assert.equal(spawned[0].killCount, 1)

    const callsAfterTimeout = host.callsOf('statusBar.update') as Array<{ text?: string }>
    assert.equal(
      callsAfterTimeout[callsAfterTimeout.length - 1]?.text,
      'Liquid Notify: Failed (Click to Retry)'
    )

    // 2. Manual retry -> immediate crash before handshake
    await w.command('liquidNotify.toggleOverlay')
    assert.equal(spawned.length, 2)
    spawned[1].crash(1)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(worker.getActiveOverlayState(), 'failed')
    assert.equal(spawned.length, 2, 'early exit must NEVER auto-restart')

    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('resolveOrcaCliPath prefers ORCA_CLI_COMMAND then resources/bin/orca.exe and strips ELECTRON_RUN_AS_NODE', () => {
    const fakeExec = 'C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\Orca.exe'
    const expectedBundled =
      'C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'

    assert.equal(
      worker.resolveOrcaCliPath({
        env: { ORCA_CLI_COMMAND: 'C:\\custom\\orca.exe' },
        execPath: fakeExec,
        platform: 'win32',
        existsSync: (p) => p === 'C:\\custom\\orca.exe' || p === expectedBundled,
      }),
      'C:\\custom\\orca.exe'
    )

    assert.equal(
      worker.resolveOrcaCliPath({
        env: {},
        execPath: fakeExec,
        platform: 'win32',
        existsSync: (p) => p === expectedBundled,
      }),
      expectedBundled
    )

    assert.equal(
      worker.resolveOrcaCliPath({
        env: {},
        execPath: fakeExec,
        platform: 'win32',
        existsSync: () => false,
      }),
      'orca'
    )

    const cleaned = worker.buildCleanCliEnv({
      PATH: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
      KEEP_ME: 'yes',
    })
    assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(cleaned.electron_run_as_node, undefined)
    assert.equal(cleaned.KEEP_ME, 'yes')
  })

  test('emits toast with 3-line terminal summary on waiting and failure', async () => {
    let clock = 1_700_000_100_000
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      now: () => clock,
    })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'firmware-foc',
              path: 'C:\\dev\\firmware-foc',
              branch: 'feat/pwm',
              hostId: 'local',
            },
          ],
          truncated: false,
        },
        'agents.list': { agents: [] },
        'terminal.read': {
          lines: ['line 1', 'line 2', 'Need confirmation to flash MCU?'],
          truncated: false,
        },
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)
    const sse = await connectSse(bridge.port, bridge.token)
    await sse.waitForEvent('snapshot')

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      workspaceListId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-42',
      title: 'Codex',
      state: 'waiting',
      receivedAt: clock,
    })

    const waitingToastEv = await sse.waitForEvent('toast')
    const waitingToast = waitingToastEv.data as ToastEventPayload
    assert.equal(waitingToast.kind, 'waiting')
    assert.equal(waitingToast.workspaceName, 'firmware-foc')
    assert.equal(waitingToast.branch, 'feat/pwm')
    assert.deepEqual(waitingToast.terminalPreview, [
      'line 1',
      'line 2',
      'Need confirmation to flash MCU?',
    ])
    assert.equal(host.callsOf('terminal.read').length, 1)

    sse.events.length = 0
    clock += 5000
    host.respond('terminal.read', {
      lines: ['error[E0308]: mismatched types', 'aborting due to 1 previous error', 'exit code 101'],
      truncated: false,
    })

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      workspaceListId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-42',
      title: 'Codex',
      state: 'done',
      receivedAt: clock,
      mainAgent: {
        state: 'done',
        outcome: 'failure',
        stateStartedAt: clock,
      },
    })

    const failToastEv = await sse.waitForEvent('toast')
    const failToast = failToastEv.data as ToastEventPayload
    assert.equal(failToast.kind, 'failure')
    assert.equal(failToast.terminalPreview?.length, 3)

    sse.close()
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('sets 8s bamboo-green recentSuccessUntil with zero toast on done(success)', async () => {
    const nowTs = 1_700_000_200_000
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      now: () => nowTs,
    })

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)
    const sse = await connectSse(bridge.port, bridge.token)
    await sse.waitForEvent('snapshot')
    sse.events.length = 0

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-ok',
      terminalId: 'term-ok',
      title: 'Claude',
      state: 'done',
      receivedAt: nowTs,
      mainAgent: {
        state: 'done',
        outcome: 'success',
        stateStartedAt: nowTs,
      },
    })

    const snapEv = await sse.waitForEvent('snapshot')
    const snap = snapEv.data as BridgeSnapshot
    assert.equal(snap.recentSuccessUntil, nowTs + 8000)
    assert.equal(
      sse.events.filter((e) => e.event === 'toast').length,
      0,
      'done(success) must never emit a toast'
    )
    assert.equal(host.callsOf('terminal.read').length, 0)

    sse.close()
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('handles overlay-closed, mute toggle, resetPosition, focus, and answer-item', async () => {
    const cliCalls: string[][] = []
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      enablePolling: false,
      now: () => 1_700_000_500_000,
      spawnOverlayProcess: () => new FakeOverlayProcess(),
      runOrcaCli: async (args) => {
        cliCalls.push(args)
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: { bots: [{ name: 'HelperBot', chats: { home: true } }] },
          })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return JSON.stringify({ ok: true, result: { items: [] } })
        }
        return JSON.stringify({ ok: true })
      },
    })

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'workspace.open': { opened: true },
        'terminal.focus': { focused: true },
        'statusBar.update': { ok: true },
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)
    const sse = await connectSse(bridge.port, bridge.token)
    await sse.waitForEvent('snapshot')

    // Bring overlay On via toggleOverlay + handshake-ready
    await w.command('liquidNotify.toggleOverlay')
    await postJson(bridge.port, '/action/handshake-ready', {}, bridge.token)
    assert.equal(worker.getActiveOverlayState(), 'on')

    // Mute toggle while On
    const muteRes = await w.command('liquidNotify.toggleMute')
    assert.equal(muteRes, 'Liquid Notify muted')
    const statusCalls = host.callsOf('statusBar.update') as Array<{ text?: string }>
    assert.equal(statusCalls[statusCalls.length - 1]?.text, 'Liquid Notify: On (Muted)')

    // Reset position SSE broadcast
    const resetRes = await w.command('liquidNotify.resetPosition')
    assert.equal(resetRes, 'Liquid Notify capsule position reset')
    const resetEv = await sse.waitForEvent('reset-position')
    assert.deepEqual(resetEv.data, { at: 1_700_000_500_000 })

    // Auth check + focus + answer-item
    const unauth = await postJson(bridge.port, '/action/focus', { workspaceId: 'ws-1' }, 'wrong')
    assert.equal(unauth.status, 401)
    const focusRes = await postJson(
      bridge.port,
      '/action/focus',
      { workspaceId: 'ws-1', terminalId: 'term-9' },
      bridge.token
    )
    assert.equal(focusRes.status, 200)
    assert.equal(focusRes.json.focused, true)

    const answerRes = await postJson(
      bridge.port,
      '/action/answer-item',
      { number: 12, selectedOption: 'Option A' },
      bridge.token
    )
    assert.equal(answerRes.status, 200)
    assert.ok(
      cliCalls.some(
        (args) =>
          args[0] === 'bot' &&
          args[1] === 'item' &&
          args[2] === 'comment' &&
          args[3] === '12' &&
          args.includes('Option A')
      )
    )

    // Overlay hard exit callback -> transitions to Off cleanly
    const closedRes = await postJson(bridge.port, '/action/overlay-closed', {}, bridge.token)
    assert.equal(closedRes.status, 200)
    assert.equal(worker.getActiveOverlayState(), 'off')

    sse.close()
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })
})
