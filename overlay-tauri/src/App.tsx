import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Alert02Icon,
  BotIcon,
  CheckmarkCircle02Icon,
  Loading03Icon,
  Notification01Icon,
  NotificationOff01Icon,
} from '@hugeicons/core-free-icons'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ContextMenu } from '@/components/ContextMenu'
import { PopoverPanel } from '@/components/PopoverPanel'
import { GlassButton } from '@/components/liquid-glass'
import {
  GlassToast,
  GlassToastAction,
  GlassToastDescription,
  GlassToastTitle,
  GlassToaster,
  toast,
} from '@/components/liquid-glass/glass-toast'
import { isTauriRuntime, useBridgeConnection } from '@/hooks/useBridgeConnection'
import {
  DRAG_THRESHOLD_PX,
  FALLBACK_WORK_AREA,
  WINDOW_SIZES,
  clampAnchorToWorkArea,
  computeInwardWindowBounds,
  defaultTopRightLayout,
  loadCapsuleLayout,
  resolveEffectiveOrientation,
  saveCapsuleLayout,
} from '@/lib/layout'
import { NIPPON_COLORS, isIdleMicroDot, resolveCapsuleTone } from '@/lib/nippon-colors'
import type {
  CapsuleLayoutState,
  LogicalBounds,
  OrientationLock,
  ToastEventPayload,
  WorkArea,
} from '@/types'

interface ActiveToastEntry {
  id: string
  hasOptions: boolean
}

export function App() {
  const [smokeTestMode, setSmokeTestMode] = useState<boolean | null>(null)
  const [workArea, setWorkArea] = useState<WorkArea>(FALLBACK_WORK_AREA)
  const [layout, setLayout] = useState<CapsuleLayoutState>(() =>
    loadCapsuleLayout(FALLBACK_WORK_AREA)
  )
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [activeToasts, setActiveToasts] = useState<ActiveToastEntry[]>([])
  const [now, setNow] = useState(() => Date.now())
  const [windowShown, setWindowShown] = useState(false)

  const workAreaRef = useRef(workArea)
  workAreaRef.current = workArea
  const lastBoundsKeyRef = useRef('')
  const latestBoundsRef = useRef<LogicalBounds | null>(null)
  const dragStateRef = useRef<{
    active: boolean
    moved: boolean
    pointerId: number
    startScreenX: number
    startScreenY: number
    originAnchorX: number
    originAnchorY: number
  } | null>(null)
  const suppressNextClickRef = useRef(false)
  const rafMoveRef = useRef<number | null>(null)
  const actionsRef = useRef<{
    focusAgent: (workspaceId: string | null, terminalId: string | null) => Promise<void>
    answerBotItem: (itemNumber: number, selectedOption: string) => Promise<void>
    toggleMute: () => Promise<void>
  }>({
    focusAgent: async () => {},
    answerBotItem: async () => {},
    toggleMute: async () => {},
  })

  // Detect --smoke-test mode and load primary monitor work area immediately on mount.
  useEffect(() => {
    let cancelled = false

    const init = async () => {
      if (!isTauriRuntime()) {
        setSmokeTestMode(false)
        setWindowShown(true)
        return
      }

      const isSmoke = await invoke<boolean>('is_smoke_test').catch(() => false)
      if (cancelled) return
      setSmokeTestMode(isSmoke)

      if (isSmoke) {
        // Hidden offline smoke test: signal Rust immediately without showing a window.
        await invoke('frontend_ready').catch(() => {})
        return
      }

      const wa = await invoke<WorkArea>('get_work_area').catch(() => FALLBACK_WORK_AREA)
      if (cancelled) return
      setWorkArea(wa)
      setLayout(loadCapsuleLayout(wa))
    }

    void init()
    return () => {
      cancelled = true
    }
  }, [])

  // Periodic clock for relative timestamps & 8s bamboo-green decay.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  // Escape closes popover or context menu cleanly.
  useEffect(() => {
    if (!popoverOpen && !contextMenuOpen) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setPopoverOpen(false)
        setContextMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [popoverOpen, contextMenuOpen])

  const removeActiveToast = useCallback((id: string) => {
    setActiveToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const handleIncomingToast = useCallback(
    (payload: ToastEventPayload) => {
      if (
        payload.kind !== 'waiting' &&
        payload.kind !== 'blocked' &&
        payload.kind !== 'needs-you' &&
        payload.kind !== 'failure'
      ) {
        return
      }

      const hasOptions = Boolean(
        payload.kind === 'needs-you' &&
          payload.questionOptions &&
          payload.questionOptions.length > 0
      )

      setActiveToasts((prev) => [
        ...prev.filter((item) => item.id !== payload.id),
        { id: payload.id, hasOptions },
      ])

      const previewLine =
        payload.terminalPreview && payload.terminalPreview.length > 0
          ? payload.terminalPreview[payload.terminalPreview.length - 1]
          : payload.questionAsk || ''
      const description = previewLine ? `${payload.subtitle} — ${previewLine}` : payload.subtitle

      const action =
        payload.kind !== 'needs-you' && (payload.workspaceId || payload.terminalId)
          ? {
              label: '前往终端',
              onAction: () =>
                actionsRef.current.focusAgent(
                  payload.workspaceId ?? null,
                  payload.terminalId ?? null
                ),
            }
          : undefined

      const toastType = payload.kind === 'failure' ? 'error' : 'warning'
      toast({
        id: payload.id,
        type: toastType,
        title: payload.title,
        description,
        duration: 5000,
        action,
        data: payload,
        onDismiss: () => {
          removeActiveToast(payload.id)
        },
      })
    },
    [removeActiveToast]
  )

  const handleResetPosition = useCallback(() => {
    const reset = defaultTopRightLayout(workAreaRef.current, 'auto')
    setLayout(reset)
    saveCapsuleLayout(reset)
    setPopoverOpen(false)
    setContextMenuOpen(false)
  }, [])

  const handleHandshakeReady = useCallback(() => {
    if (!isTauriRuntime()) {
      setWindowShown(true)
      return
    }
    const b = latestBoundsRef.current
    void invoke('frontend_ready', b ? { ...b } : {})
      .then(() => setWindowShown(true))
      .catch(() => {})
  }, [])

  const { snapshot, connected, focusAgent, answerBotItem, toggleMute, hardExitOverlay } =
    useBridgeConnection({
      enabled: smokeTestMode === false,
      onToast: handleIncomingToast,
      onResetPosition: handleResetPosition,
      onHandshakeReady: handleHandshakeReady,
    })

  actionsRef.current = { focusAgent, answerBotItem, toggleMute }

  // Subscribe to Windows system tray menu events.
  useEffect(() => {
    if (!isTauriRuntime() || smokeTestMode !== false) return
    const unlisteners: Array<() => void> = []
    let active = true

    void (async () => {
      const u1 = await listen('tray-toggle-panel', () => {
        setContextMenuOpen(false)
        setPopoverOpen((prev) => !prev)
      })
      const u2 = await listen('tray-toggle-mute', () => {
        void actionsRef.current.toggleMute()
      })
      const u3 = await listen('tray-reset-position', () => {
        handleResetPosition()
      })
      if (!active) {
        u1()
        u2()
        u3()
      } else {
        unlisteners.push(u1, u2, u3)
      }
    })()

    return () => {
      active = false
      for (const fn of unlisteners) fn()
    }
  }, [smokeTestMode, handleResetPosition])

  const microDot = isIdleMicroDot(
    snapshot,
    now,
    popoverOpen,
    contextMenuOpen,
    activeToasts.length
  )
  const toneKey = resolveCapsuleTone(snapshot, now)
  const tone = NIPPON_COLORS[toneKey]

  const orientation = useMemo(
    () =>
      resolveEffectiveOrientation(
        layout.anchorX,
        WINDOW_SIZES.capsuleHorizontal.width,
        workArea,
        layout.orientationLock
      ),
    [layout.anchorX, workArea, layout.orientationLock]
  )

  const capsuleSize = microDot
    ? WINDOW_SIZES.microDot
    : orientation === 'vertical'
      ? WINDOW_SIZES.capsuleVertical
      : WINDOW_SIZES.capsuleHorizontal

  const targetWindowSize = useMemo(() => {
    if (popoverOpen) return WINDOW_SIZES.popoverOpen
    if (contextMenuOpen) return WINDOW_SIZES.contextMenu
    if (activeToasts.length > 0) {
      const hasOptions = activeToasts.some((t) => t.hasOptions)
      return hasOptions ? WINDOW_SIZES.toastNeedsYou : WINDOW_SIZES.toastNormal
    }
    return capsuleSize
  }, [popoverOpen, contextMenuOpen, activeToasts, capsuleSize])

  const { bounds, growLeft, growUp } = useMemo(
    () =>
      computeInwardWindowBounds(
        layout.anchorX,
        layout.anchorY,
        capsuleSize.width,
        capsuleSize.height,
        targetWindowSize.width,
        targetWindowSize.height,
        workArea
      ),
    [
      layout.anchorX,
      layout.anchorY,
      capsuleSize.width,
      capsuleSize.height,
      targetWindowSize.width,
      targetWindowSize.height,
      workArea,
    ]
  )

  latestBoundsRef.current = bounds

  // Synchronize atomic single-window OS bounds whenever layout or UI state changes.
  useEffect(() => {
    if (!isTauriRuntime() || !windowShown || smokeTestMode !== false) return
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
    if (key === lastBoundsKeyRef.current) return
    lastBoundsKeyRef.current = key
    void invoke('set_window_bounds', {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    }).catch(() => {})
  }, [bounds, windowShown, smokeTestMode])

  const handlePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0 || popoverOpen || contextMenuOpen) return
    dragStateRef.current = {
      active: true,
      moved: false,
      pointerId: ev.pointerId,
      startScreenX: ev.screenX,
      startScreenY: ev.screenY,
      originAnchorX: layout.anchorX,
      originAnchorY: layout.anchorY,
    }
    ev.currentTarget.setPointerCapture(ev.pointerId)
  }

  const handlePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || !drag.active || drag.pointerId !== ev.pointerId) return
    const dx = ev.screenX - drag.startScreenX
    const dy = ev.screenY - drag.startScreenY
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      drag.moved = true
    }
    if (!drag.moved) return

    const clamped = clampAnchorToWorkArea(
      drag.originAnchorX + dx,
      drag.originAnchorY + dy,
      capsuleSize.width,
      capsuleSize.height,
      workAreaRef.current
    )

    if (rafMoveRef.current !== null) {
      window.cancelAnimationFrame(rafMoveRef.current)
    }
    rafMoveRef.current = window.requestAnimationFrame(() => {
      rafMoveRef.current = null
      setLayout((prev) => ({
        ...prev,
        anchorX: clamped.anchorX,
        anchorY: clamped.anchorY,
      }))
    })
  }

  const finishDrag = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== ev.pointerId) return
    dragStateRef.current = null
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId)
    }

    if (drag.moved) {
      suppressNextClickRef.current = true
      setLayout((current) => {
        saveCapsuleLayout(current)
        return current
      })
      window.setTimeout(() => {
        suppressNextClickRef.current = false
      }, 140)
    }
  }

  const handleCapsuleClick = () => {
    if (suppressNextClickRef.current) return
    setContextMenuOpen(false)
    setPopoverOpen((prev) => !prev)
  }

  const handleCapsuleContextMenu = (ev: MouseEvent<HTMLDivElement>) => {
    ev.preventDefault()
    ev.stopPropagation()
    setPopoverOpen(false)
    setContextMenuOpen((prev) => !prev)
  }

  const handleSelectOrientation = (nextLock: OrientationLock) => {
    setLayout((prev) => {
      const updated: CapsuleLayoutState = { ...prev, orientationLock: nextLock }
      saveCapsuleLayout(updated)
      return updated
    })
  }

  if (smokeTestMode !== false) {
    return null
  }

  const isVertical = !microDot && orientation === 'vertical'
  const showSuccessTick =
    !microDot &&
    snapshot.counts.failures === 0 &&
    snapshot.counts.waiting === 0 &&
    snapshot.counts.working === 0 &&
    now <= snapshot.recentSuccessUntil

  const capsuleStyle: CSSProperties = {
    '--glass-tint': tone.hex,
    backgroundColor: microDot ? `${NIPPON_COLORS.idle.hex}B3` : `${tone.hex}47`,
    borderColor: microDot ? 'rgba(255,255,255,0.22)' : `${tone.hex}99`,
    boxShadow: microDot
      ? '0 2px 8px rgba(0, 0, 0, 0.22)'
      : `0 6px 20px ${tone.glow}, inset 0 1px 0 rgba(255, 255, 255, 0.22)`,
  } as CSSProperties

  const flexDirection = growUp ? 'flex-col-reverse' : 'flex-col'
  const alignItems = growLeft ? 'items-end' : 'items-start'

  return (
    <div
      className={`relative flex h-screen w-screen overflow-hidden bg-transparent p-1.5 ${flexDirection} ${alignItems} gap-2`}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Outer-corner pinned capsule trigger (never shifts when window grows inward) */}
      <div
        className="shrink-0"
        style={{ touchAction: 'none' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onContextMenu={handleCapsuleContextMenu}
      >
        <GlassButton
          size="sm"
          pull={false}
          aria-label="Orca 通知胶囊"
          style={capsuleStyle}
          onClick={handleCapsuleClick}
          className={
            microDot
              ? '!h-[14px] !w-[14px] !min-h-0 !min-w-0 !gap-0 !rounded-full !p-0 opacity-25 transition-all duration-300 hover:opacity-75'
              : isVertical
                ? '!h-[118px] !w-[34px] !flex-col !gap-1.5 !rounded-full !px-1 !py-2 text-xs text-white transition-all duration-300'
                : '!h-[34px] !min-w-[118px] !gap-2 !rounded-full !px-3 text-xs text-white transition-all duration-300'
          }
        >
          {microDot ? (
            <span aria-hidden className="block size-full rounded-full" />
          ) : (
            <span
              className={`inline-flex items-center justify-center ${
                isVertical ? 'flex-col gap-1.5' : 'flex-row gap-2'
              }`}
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{
                  backgroundColor: tone.hex,
                  boxShadow: `0 0 8px ${tone.hex}`,
                }}
              />
              {snapshot.counts.failures > 0 && (
                <span className="inline-flex items-center gap-0.5 font-semibold text-[#FDF0F0]">
                  <HugeiconsIcon icon={Alert02Icon} className="size-3.5 text-[#C96A6A]" />
                  <span>{snapshot.counts.failures}</span>
                </span>
              )}
              {snapshot.counts.waiting > 0 && (
                <span className="inline-flex items-center gap-0.5 font-semibold text-[#FFF7EB]">
                  <HugeiconsIcon icon={Notification01Icon} className="size-3.5 text-[#E9B36D]" />
                  <span>{snapshot.counts.waiting}</span>
                </span>
              )}
              {snapshot.counts.working > 0 && (
                <span className="inline-flex items-center gap-0.5 font-semibold text-[#ECF7FD]">
                  <HugeiconsIcon
                    icon={Loading03Icon}
                    className="size-3.5 animate-spin text-[#38A1DB]"
                  />
                  <span>{snapshot.counts.working}</span>
                </span>
              )}
              {showSuccessTick && (
                <span className="inline-flex items-center gap-1 font-medium text-[#EFFAF6]">
                  <HugeiconsIcon
                    icon={CheckmarkCircle02Icon}
                    className="size-3.5 text-[#7EBEAB]"
                  />
                  {!isVertical && <span>完成</span>}
                </span>
              )}
              {snapshot.muted && (
                <HugeiconsIcon icon={NotificationOff01Icon} className="size-3.5 opacity-75" />
              )}
            </span>
          )}
        </GlassButton>
      </div>

      {/* Inward-unfolded Liquid Glass notification popover */}
      {popoverOpen && (
        <div className="shrink-0" onPointerDown={(e) => e.stopPropagation()}>
          <PopoverPanel
            snapshot={snapshot}
            connected={connected}
            now={now}
            onFocusAgent={focusAgent}
            onAnswerBotItem={answerBotItem}
            onToggleMute={() => toggleMute()}
            onClose={() => setPopoverOpen(false)}
          />
        </div>
      )}

      {/* Inward-unfolded right-click context menu */}
      {contextMenuOpen && (
        <div className="shrink-0">
          <ContextMenu
            open={contextMenuOpen}
            orientationLock={layout.orientationLock}
            muted={snapshot.muted}
            onSelectOrientation={handleSelectOrientation}
            onToggleMute={() => {
              void toggleMute()
            }}
            onResetPosition={handleResetPosition}
            onHardExit={hardExitOverlay}
            onClose={() => setContextMenuOpen(false)}
          />
        </div>
      )}

      {/* Critical event toasts (gather=false mandatory, positioned inward of capsule) */}
      <GlassToaster
        gather={false}
        side={growUp ? 'top' : 'bottom'}
        align={growLeft ? 'end' : 'start'}
        offset={8}
        title="Orca 通知"
        labels={{ less: '收起', clear: '清空' }}
        aria-label="Orca 通知"
        shortcut={null}
        className="w-[332px]"
      >
        {(item) => {
          const payload = item.data as ToastEventPayload | undefined
          const isFailure = payload?.kind === 'failure'
          const isNeedsYou = payload?.kind === 'needs-you'
          const accent = isFailure ? NIPPON_COLORS.failure.hex : NIPPON_COLORS.waiting.hex

          return (
            <GlassToast
              icon={
                <span
                  aria-hidden
                  className="grid size-8 shrink-0 place-items-center rounded-full"
                  style={{
                    backgroundColor: `${accent}33`,
                    border: `1px solid ${accent}66`,
                    color: accent,
                  }}
                >
                  <HugeiconsIcon
                    icon={isFailure ? Alert02Icon : isNeedsYou ? BotIcon : Notification01Icon}
                    className="size-4"
                  />
                </span>
              }
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <GlassToastTitle />
                <GlassToastDescription className="line-clamp-2 text-xs opacity-80" />
                {isNeedsYou &&
                  payload?.itemNumber !== undefined &&
                  payload.questionOptions &&
                  payload.questionOptions.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {payload.questionOptions.slice(0, 3).map((option) => (
                        <GlassButton
                          key={option}
                          size="sm"
                          material="tinted"
                          pull={false}
                          className="h-7 bg-[#E9B36D]/85 px-2.5 text-xs text-neutral-950"
                          onClick={async () => {
                            await actionsRef.current.answerBotItem(
                              payload.itemNumber as number,
                              option
                            )
                            toast.dismiss(item.id)
                          }}
                        >
                          {option}
                        </GlassButton>
                      ))}
                    </div>
                  )}
              </div>
              {item.action && <GlassToastAction />}
            </GlassToast>
          )
        }}
      </GlassToaster>
    </div>
  )
}

export default App
