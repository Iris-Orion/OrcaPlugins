import * as http from 'node:http'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { BridgeSnapshot, ToastEventPayload } from './types.ts'
import * as worker from './worker.ts'

interface SseEvent {
  event: string
  data: unknown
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
  test('syncs workspaces and agents on startup', async () => {
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      spawnOverlay: false,
      enablePolling: false,
      now: () => 1_700_000_000_000,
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
    assert.ok(host.callsOf('workspace.list').length >= 1)
    assert.ok(host.callsOf('agents.list').length >= 1)

    const snapshot = worker.getActiveSnapshot()
    assert.ok(snapshot)
    assert.equal(snapshot.counts.working, 1)
    assert.equal(snapshot.counts.waiting, 0)
    assert.equal(snapshot.counts.failures, 0)
    assert.equal(snapshot.agents.length, 1)
    assert.equal(snapshot.agents[0].terminalId, 'term-1')

    await w.deactivate()
  })

  test('emits toast with 3-line terminal summary on waiting and failure', async () => {
    let clock = 1_700_000_100_000
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      spawnOverlay: false,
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

    // Clear recorded events and verify failure also emits a toast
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
      spawnOverlay: false,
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

  test('toggles mute, updates status bar, and suppresses toasts while muted', async () => {
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      spawnOverlay: false,
      enablePolling: false,
      now: () => 1_700_000_300_000,
    })

    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'terminal.read': { lines: ['Waiting for approval'], truncated: false },
        'statusBar.update': { ok: true },
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)
    const sse = await connectSse(bridge.port, bridge.token)
    await sse.waitForEvent('snapshot')
    sse.events.length = 0

    const muteResult = await w.command('liquidNotify.toggleMute')
    assert.equal(muteResult, 'Liquid Notify muted')
    assert.equal(worker.getActiveSnapshot()?.muted, true)

    const statusCalls = host.callsOf('statusBar.update') as Array<{
      id: string
      text?: string
      tone?: string
    }>
    assert.equal(statusCalls.length, 1)
    assert.equal(statusCalls[0].id, 'liquid-notify-status')
    assert.equal(statusCalls[0].text, 'Liquid Notify (Muted)')

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-muted',
      terminalId: 'term-muted',
      title: 'Agent',
      state: 'waiting',
      receivedAt: 1_700_000_301_000,
    })

    assert.equal(
      sse.events.filter((e) => e.event === 'toast').length,
      0,
      'muted worker must suppress toasts'
    )

    const unmuteResult = await w.command('liquidNotify.toggleMute')
    assert.equal(unmuteResult, 'Liquid Notify unmuted')
    assert.equal(worker.getActiveSnapshot()?.muted, false)

    sse.close()
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('broadcasts reset-position event when resetPosition command runs', async () => {
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      spawnOverlay: false,
      enablePolling: false,
      now: () => 1_700_000_400_000,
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

    const cmdResult = await w.command('liquidNotify.resetPosition')
    assert.equal(cmdResult, 'Liquid Notify capsule position reset')

    const resetEv = await sse.waitForEvent('reset-position')
    assert.deepEqual(resetEv.data, { at: 1_700_000_400_000 })

    sse.close()
    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })

  test('handles POST /action/focus and POST /action/answer-item with auth token', async () => {
    const cliCalls: string[][] = []
    worker.configureWorkerTestOverrides({
      port: 0,
      writeBridgeFile: false,
      spawnOverlay: false,
      enablePolling: false,
      now: () => 1_700_000_500_000,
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
      },
    })

    const w = await mountWorker(worker, { host })
    const bridge = worker.getActiveBridgeInfo()
    assert.ok(bridge)

    const postJson = (urlPath: string, body: unknown, token = bridge.token) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const data = JSON.stringify(body)
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: bridge.port,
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

    const unauth = await postJson('/action/focus', { workspaceId: 'ws-1' }, 'wrong-token')
    assert.equal(unauth.status, 401)

    const focusRes = await postJson('/action/focus', {
      workspaceId: 'ws-1',
      terminalId: 'term-9',
    })
    assert.equal(focusRes.status, 200)
    assert.equal(focusRes.json.focused, true)
    assert.equal(host.callsOf('workspace.open').length, 1)
    assert.equal(host.callsOf('terminal.focus').length, 1)

    const answerRes = await postJson('/action/answer-item', {
      number: 12,
      selectedOption: 'Option A',
    })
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

    assert.equal(w.refusals.length, 0)
    await w.deactivate()
  })
})
