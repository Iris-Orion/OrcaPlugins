import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BridgeConfig, BridgeSnapshot, ToastEventPayload } from '@/types'

const EMPTY_SNAPSHOT: BridgeSnapshot = {
  muted: false,
  showRemote: true,
  recentSuccessUntil: 0,
  counts: {
    working: 0,
    waiting: 0,
    failures: 0,
    runningAutomations: 0,
  },
  agents: [],
  botItems: [],
  runningAutomations: [],
  failedAutomations: [],
  updatedAt: 0,
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

async function readBridgeConfig(): Promise<BridgeConfig | null> {
  if (!isTauriRuntime()) return null
  try {
    return await invoke<BridgeConfig | null>('read_bridge_config')
  } catch {
    return null
  }
}

export interface UseBridgeConnectionOptions {
  enabled: boolean
  onToast: (payload: ToastEventPayload) => void
  onResetPosition: () => void
  onHandshakeReady: () => void
}

export function useBridgeConnection({
  enabled,
  onToast,
  onResetPosition,
  onHandshakeReady,
}: UseBridgeConnectionOptions) {
  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(EMPTY_SNAPSHOT)
  const [connected, setConnected] = useState(false)
  const configRef = useRef<BridgeConfig | null>(null)
  const handshakeSentRef = useRef(false)
  const onToastRef = useRef(onToast)
  const onResetRef = useRef(onResetPosition)
  const onHandshakeRef = useRef(onHandshakeReady)

  onToastRef.current = onToast
  onResetRef.current = onResetPosition
  onHandshakeRef.current = onHandshakeReady

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let source: EventSource | null = null
    let retryTimer: number | null = null

    const closeSource = () => {
      if (source) {
        source.close()
        source = null
      }
    }

    const scheduleReconnect = () => {
      if (cancelled) return
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(() => {
        void connect()
      }, 1500)
    }

    const sendHandshake = async (cfg: BridgeConfig) => {
      if (handshakeSentRef.current || cancelled) return
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}/action/handshake-ready`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        })
        if (res.ok && !cancelled) {
          handshakeSentRef.current = true
          onHandshakeRef.current()
        }
      } catch {
        // Retry on next connection tick; Rust 3.5s watchdog guards startup.
      }
    }

    const connect = async () => {
      if (cancelled) return
      closeSource()
      const cfg = await readBridgeConfig()
      if (cancelled) return
      if (!cfg) {
        setConnected(false)
        scheduleReconnect()
        return
      }
      configRef.current = cfg
      const url = `http://127.0.0.1:${cfg.port}/events?token=${encodeURIComponent(cfg.token)}`
      const es = new EventSource(url)
      source = es

      es.addEventListener('open', () => {
        if (!cancelled) {
          setConnected(true)
          void sendHandshake(cfg)
        }
      })

      es.addEventListener('snapshot', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent<string>).data) as BridgeSnapshot
          setSnapshot(data)
          setConnected(true)
          void sendHandshake(cfg)
        } catch {
          // Ignore malformed snapshot frame.
        }
      })

      es.addEventListener('toast', (ev) => {
        try {
          const payload = JSON.parse((ev as MessageEvent<string>).data) as ToastEventPayload
          onToastRef.current(payload)
        } catch {
          // Ignore malformed toast frame.
        }
      })

      es.addEventListener('reset-position', () => {
        onResetRef.current()
      })

      es.addEventListener('shutdown', () => {
        closeSource()
        if (isTauriRuntime()) {
          void invoke('shutdown_overlay').catch(() => {})
        }
      })

      es.addEventListener('error', () => {
        setConnected(false)
        closeSource()
        scheduleReconnect()
      })
    }

    void connect()

    return () => {
      cancelled = true
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      closeSource()
    }
  }, [enabled])

  const postAction = useCallback(async (path: string, body: Record<string, unknown>) => {
    const cfg = configRef.current ?? (await readBridgeConfig())
    if (!cfg) {
      throw new Error('Bridge not connected')
    }
    configRef.current = cfg
    const res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      throw new Error(`Bridge action ${path} failed (${res.status})`)
    }
    return (await res.json()) as Record<string, unknown>
  }, [])

  const focusAgent = useCallback(
    async (workspaceId: string | null, terminalId: string | null) => {
      await postAction('/action/focus', { workspaceId, terminalId })
      if (isTauriRuntime()) {
        await invoke('focus_orca_window').catch(() => {})
      }
    },
    [postAction]
  )

  const answerBotItem = useCallback(
    async (itemNumber: number, selectedOption: string, environment?: string | null) => {
      await postAction('/action/answer-item', {
        number: itemNumber,
        selectedOption,
        ...(environment ? { environment } : {}),
      })
    },
    [postAction]
  )

  const toggleMute = useCallback(
    async (muted?: boolean) => {
      const payload = typeof muted === 'boolean' ? { muted } : {}
      const res = await postAction('/action/toggle-mute', payload)
      if (typeof res.muted === 'boolean') {
        setSnapshot((prev) => ({ ...prev, muted: res.muted as boolean }))
      }
    },
    [postAction]
  )

  const toggleRemote = useCallback(
    async (showRemote?: boolean) => {
      const payload = typeof showRemote === 'boolean' ? { showRemote } : {}
      const res = await postAction('/action/toggle-remote', payload)
      if (typeof res.showRemote === 'boolean') {
        setSnapshot((prev) => ({ ...prev, showRemote: res.showRemote as boolean }))
      }
    },
    [postAction]
  )

  const hardExitOverlay = useCallback(() => {
    if (isTauriRuntime()) {
      void invoke('hard_exit_overlay').catch(() => {})
    }
  }, [])

  return {
    snapshot,
    connected,
    focusAgent,
    answerBotItem,
    toggleMute,
    toggleRemote,
    hardExitOverlay,
  }
}
