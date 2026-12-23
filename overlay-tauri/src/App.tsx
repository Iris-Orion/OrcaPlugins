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
import { DesktopGlassSurface } from '@/components/DesktopGlassSurface'
import { PopoverPanel } from '@/components/PopoverPanel'
import { GlassButton } from '@/components/liquid-glass'
import { requestBackdropCapture } from '@/lib/desktop-liquid-glass'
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
  peekSavedAnchor,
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

type SurfaceKind = 'none' | 'popover' | 'context'
const SURFACE_EXIT_MS = 145

export function App() {
  const [smokeTestMode, setSmokeTestMode] = useState<boolean | null>(null)
  const [workArea, setWorkArea] = useState<WorkArea>(FALLBACK_WORK_AREA)
  const [layout, setLayout] = useState<CapsuleLayoutState>(() =>
    loadCapsuleLayout(FALLBACK_WORK_AREA)
  )
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [renderedSurface, setRenderedSurface] = useState<SurfaceKind>('none')
  const [surfaceClosing, setSurfaceClosing] = useState(false)
  const [activeToasts, setActiveToasts] = useState<ActiveToastEntry[]>([])
  const [now, setNow] = useState(() => Date.now())
  const [windowShown, setWindowShown] = useState(false)
  const [orcaForeground, setOrcaForeground] = useState(false)

  const workAreaRef = useRef(workArea)
  workAreaRef.current = workArea
  const lastBoundsKeyRef = useRef('')
  const latestBoundsRef = useRef<LogicalBounds | null>(null)
  const boundsInFlightRef = useRef(false)
  const pendingBoundsRef = useRef<LogicalBounds | null>(null)
  const boundsRafRef = useRef<number | null>(null)
  const surfaceExitTimerRef = useRef<number | null>(null)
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
    answerBotItem: (
      itemNumber: number,
      selectedOption: string,
      environment?: string | null
    ) => Promise<void>
    toggleMute: () => Promise<void>
    toggleRemote: () => Promise<void>
  }>({
    focusAgent: async () => {},
    answerBotItem: async () => {},
    toggleMute: async () => {},
    toggleRemote: async () => {},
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
      if (isSmoke) {
        setSmokeTestMode(true)
        // Hidden offline smoke test: signal Rust immediately without showing a window.
        await invoke('frontend_ready').catch(() => {})
        return
      }

      const saved = peekSavedAnchor()
      const wa = await invoke<WorkArea>(
        'get_work_area',
        saved ? { x: saved.x, y: saved.y } : {}
      ).catch(() => FALLBACK_WORK_AREA)
      if (cancelled) return
      setWorkArea(wa)
      setLayout(loadCapsuleLayout(wa))
      setSmokeTestMode(false)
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
    const applyReset = (wa: WorkArea) => {
      setWorkArea(wa)
      workAreaRef.current = wa
      const reset = defaultTopRightLayout(wa, 'auto')
      setLayout(reset)
      saveCapsuleLayout(reset)
      setPopoverOpen(false)
      setContextMenuOpen(false)
    }
    if (isTauriRuntime()) {
      void invoke<WorkArea>('get_work_area')
        .then(applyReset)
        .catch(() => applyReset(workAreaRef.current))
      return
    }
    applyReset(workAreaRef.current)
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

  const {
    snapshot,
    connected,
    focusAgent,
    answerBotItem,
    toggleMute,
    toggleRemote,
    hardExitOverlay,
  } = useBridgeConnection({
      enabled: smokeTestMode === false,
      onToast: handleIncomingToast,
      onResetPosition: handleResetPosition,
      onHandshakeReady: handleHandshakeReady,
    })

  actionsRef.current = { focusAgent, answerBotItem, toggleMute, toggleRemote }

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
      const u2b = await listen('tray-toggle-remote', () => {
        void actionsRef.current.toggleRemote()
      })
      const u3 = await listen('tray-reset-position', () => {
        handleResetPosition()
      })
      const u4 = await listen('outside-click', () => {
        setPopoverOpen(false)
        setContextMenuOpen(false)
      })
      if (!active) {
        u1()
        u2()
        u2b()
        u3()
        u4()
      } else {
        unlisteners.push(u1, u2, u2b, u3, u4)
      }
    })()

    return () => {
      active = false
      for (const fn of unlisteners) fn()
    }
  }, [smokeTestMode, handleResetPosition])

  const desiredSurface: SurfaceKind = popoverOpen
    ? 'popover'
    : contextMenuOpen
      ? 'context'
      : 'none'

  useEffect(() => {
    if (surfaceExitTimerRef.current !== null) {
      window.clearTimeout(surfaceExitTimerRef.current)
      surfaceExitTimerRef.current = null
    }

    if (desiredSurface !== 'none') {
      setRenderedSurface(desiredSurface)
      setSurfaceClosing(false)
      return
    }

    if (renderedSurface !== 'none') {
      setSurfaceClosing(true)
      surfaceExitTimerRef.current = window.setTimeout(() => {
        surfaceExitTimerRef.current = null
        setRenderedSurface('none')
        setSurfaceClosing(false)
      }, SURFACE_EXIT_MS)
    }

    return () => {
      if (surfaceExitTimerRef.current !== null) {
        window.clearTimeout(surfaceExitTimerRef.current)
        surfaceExitTimerRef.current = null
      }
    }
  }, [desiredSurface, renderedSurface])

  // Check if Orca is the foreground window whenever a completion tint is active,
  // so interacting with an agent directly inside Orca never flashes green.
  const hasSuccessWindow = now <= snapshot.recentSuccessUntil
  useEffect(() => {
    if (!isTauriRuntime() || !windowShown || smokeTestMode !== false) return
    if (!hasSuccessWindow) {
      setOrcaForeground(false)
      return
    }
    let cancelled = false
    const check = () => {
      void invoke<boolean>('is_orca_foreground')
        .then((fg) => {
          if (!cancelled) setOrcaForeground(fg)
        })
        .catch(() => {})
    }
    check()
    const id = window.setInterval(check, 500)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [hasSuccessWindow, snapshot.recentSuccessUntil, windowShown, smokeTestMode])

  const effectiveSnapshot = useMemo(
    () =>
      orcaForeground && snapshot.recentSuccessUntil > 0
        ? { ...snapshot, recentSuccessUntil: 0 }
        : snapshot,
    [snapshot, orcaForeground]
  )

  const microDot = isIdleMicroDot(
    effectiveSnapshot,
    now,
    renderedSurface === 'popover',
    renderedSurface === 'context',
    activeToasts.length
  )
  const toneKey = resolveCapsuleTone(effectiveSnapshot, now)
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

  const isVertical = !microDot && orientation === 'vertical'

  const targetWindowSize = useMemo(() => {
    if (renderedSurface === 'popover') {
      return isVertical ? WINDOW_SIZES.popoverBeside : WINDOW_SIZES.popoverOpen
    }
    if (renderedSurface === 'context') {
      return isVertical ? WINDOW_SIZES.contextMenuBeside : WINDOW_SIZES.contextMenu
    }
    if (activeToasts.length > 0) {
      const hasOptions = activeToasts.some((t) => t.hasOptions)
      return hasOptions ? WINDOW_SIZES.toastNeedsYou : WINDOW_SIZES.toastNormal
    }
    return capsuleSize
  }, [renderedSurface, isVertical, activeToasts, capsuleSize])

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

  // Single-flight coalesced OS bounds sync so rapid clicks never flood the Tauri IPC queue.
  useEffect(() => {
    if (!isTauriRuntime() || !windowShown || smokeTestMode !== false) return
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
    if (key === lastBoundsKeyRef.current) return
    lastBoundsKeyRef.current = key
    pendingBoundsRef.current = bounds

    const flush = () => {
      if (boundsInFlightRef.current) return
      const next = pendingBoundsRef.current
      if (!next) return
      pendingBoundsRef.current = null
      boundsInFlightRef.current = true
      void invoke('set_window_bounds', {
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
      })
        .catch(() => {})
        .finally(() => {
          boundsInFlightRef.current = false
          void requestBackdropCapture()
          if (pendingBoundsRef.current) {
            flush()
          }
        })
    }

    if (boundsRafRef.current === null) {
      boundsRafRef.current = window.requestAnimationFrame(() => {
        boundsRafRef.current = null
        flush()
      })
    }
  }, [bounds, windowShown, smokeTestMode])

  // Notify Rust when a surface is open so clicks anywhere outside the HWND collapse it.
  useEffect(() => {
    if (!isTauriRuntime() || !windowShown || smokeTestMode !== false) return
    const open = popoverOpen || contextMenuOpen
    void invoke('set_surface_open', { open }).catch(() => {})
    return () => {
      if (open) {
        void invoke('set_surface_open', { open: false }).catch(() => {})
      }
    }
  }, [popoverOpen, contextMenuOpen, windowShown, smokeTestMode])

  // Refresh real desktop backdrop texture behind the window while active/open.
  useEffect(() => {
    if (!isTauriRuntime() || !windowShown || smokeTestMode !== false) return
    void requestBackdropCapture()
    if (microDot && renderedSurface === 'none' && activeToasts.length === 0) return
    const timer = window.setInterval(() => {
      void requestBackdropCapture()
    }, 300)
    return () => window.clearInterval(timer)
  }, [windowShown, smokeTestMode, microDot, renderedSurface, activeToasts.length])

  useEffect(() => {
    return () => {
      if (boundsRafRef.current !== null) {
        window.cancelAnimationFrame(boundsRafRef.current)
        boundsRafRef.current = null
      }
      if (rafMoveRef.current !== null) {
        window.cancelAnimationFrame(rafMoveRef.current)
        rafMoveRef.current = null
      }
    }
  }, [])

  const handlePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    ev.stopPropagation()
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
  }

  const handlePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || !drag.active || drag.pointerId !== ev.pointerId) return
    const dx = ev.screenX - drag.startScreenX
    const dy = ev.screenY - drag.startScreenY
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      drag.moved = true
      suppressNextClickRef.current = true

      if (isTauriRuntime()) {
        // Hand off to native Win32 120Hz global cursor polling so WS_EX_NOACTIVATE
        // drags smoothly across all monitors without losing capture.
        drag.active = false
        dragStateRef.current = null
        void invoke<{ bounds: LogicalBounds; workArea: WorkArea } | null>('start_capsule_drag')
          .then((result) => {
            if (result) {
              setWorkArea(result.workArea)
              workAreaRef.current = result.workArea
              const clamped = clampAnchorToWorkArea(
                result.bounds.x,
                result.bounds.y,
                capsuleSize.width,
                capsuleSize.height,
                result.workArea
              )
              setLayout((prev) => {
                const updated: CapsuleLayoutState = {
                  ...prev,
                  anchorX: clamped.anchorX,
                  anchorY: clamped.anchorY,
                }
                saveCapsuleLayout(updated)
                return updated
              })
            }
          })
          .catch(() => {})
          .finally(() => {
            void requestBackdropCapture()
            window.setTimeout(() => {
              suppressNextClickRef.current = false
            }, 160)
          })
        return
      }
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
    try {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId)
      }
    } catch {
      // Ignore already-released pointer IDs.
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

  // Keep the DOM empty until Rust confirms frontend_ready and shows the window,
  // so WebGL2 shader compilation in GlassLayer never blocks the startup handshake.
  if (smokeTestMode !== false || !windowShown) {
    return null
  }

  const showSuccessTick =
    !microDot &&
    !orcaForeground &&
    snapshot.counts.failures === 0 &&
    snapshot.counts.waiting === 0 &&
    snapshot.counts.working === 0 &&
    now <= snapshot.recentSuccessUntil

  const flexDirection = isVertical
    ? growLeft
      ? 'flex-row-reverse'
      : 'flex-row'
    : growUp
      ? 'flex-col-reverse'
      : 'flex-col'
  const alignItems = isVertical
    ? growUp
      ? 'items-end'
      : 'items-start'
    : growLeft
      ? 'items-end'
      : 'items-start'
  const surfaceMotionStyle: CSSProperties = {
    transformOrigin: `${growLeft ? 'right' : 'left'} ${growUp ? 'bottom' : 'top'}`,
    '--overlay-enter-y': isVertical ? '0px' : growUp ? '6px' : '-6px',
  } as CSSProperties
  const surfaceAnimClass = surfaceClosing ? 'overlay-surface-exit' : 'overlay-surface-enter'

  return (
    <div
      className={`relative flex h-screen w-screen overflow-hidden bg-transparent p-1.5 ${flexDirection} ${alignItems} gap-2`}
      onPointerDown={() => {
        if (popoverOpen || contextMenuOpen) {
          setPopoverOpen(false)
          setContextMenuOpen(false)
        }
      }}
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
        <DesktopGlassSurface
          interactive={true}
          radius={999}
          bezel={microDot ? 6 : 8}
          refract={microDot ? 4 : 8}
          dispersion={microDot ? 0.25 : 0.68}
          blur={microDot ? 0.004 : 0.008}
          tintHex={toneKey === 'idle' ? '#16181D' : tone.hex}
          tintAlpha={microDot ? 0.45 : toneKey === 'idle' ? 0.34 : 0.30}
          style={{
            boxShadow: microDot
              ? '0 2px 8px rgba(0, 0, 0, 0.28)'
              : `0 4px 14px ${tone.glow}, 0 1px 4px rgba(0, 0, 0, 0.28)`,
          }}
          className={
            microDot
              ? 'h-[14px] w-[14px] opacity-40 transition-opacity duration-200 hover:opacity-90'
              : isVertical
                ? 'h-[59px] w-[18px]'
                : 'h-[18px] min-w-[59px]'
          }
        >
          <button
            type="button"
            aria-label="Orca 通知胶囊"
            onClick={handleCapsuleClick}
            className={
              microDot
                ? 'flex h-full w-full cursor-pointer items-center justify-center border-0 bg-transparent p-0 outline-none'
                : isVertical
                  ? 'flex h-full w-full cursor-pointer flex-col items-center justify-center gap-0.5 border-0 bg-transparent px-0.5 py-1 text-[10px] leading-none font-semibold text-white outline-none select-none'
                  : 'flex h-full w-full cursor-pointer flex-row items-center justify-center gap-1 border-0 bg-transparent px-1.5 text-[10px] leading-none font-semibold text-white outline-none select-none'
            }
          >
            {microDot ? (
              <span aria-hidden className="block size-full rounded-full" />
            ) : (
              <span
                className={`inline-flex items-center justify-center drop-shadow-[0_1px_2px_rgba(0,0,0,0.45)] ${
                  isVertical ? 'flex-col gap-0.5' : 'flex-row gap-1'
                }`}
              >
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: tone.hex,
                    boxShadow: `0 0 6px ${tone.hex}`,
                  }}
                />
                {snapshot.counts.failures > 0 && (
                  <span className="inline-flex items-center gap-0.5 font-semibold text-[#FEF2F2]">
                    <HugeiconsIcon icon={Alert02Icon} className="size-2.5 text-[#EF4444]" />
                    <span>{snapshot.counts.failures}</span>
                  </span>
                )}
                {snapshot.counts.waiting > 0 && (
                  <span className="inline-flex items-center gap-0.5 font-semibold text-[#EFF6FF]">
                    <HugeiconsIcon icon={Notification01Icon} className="size-2.5 text-[#3B82F6]" />
                    <span>{snapshot.counts.waiting}</span>
                  </span>
                )}
                {snapshot.counts.working > 0 && (
                  <span className="inline-flex items-center gap-0.5 font-semibold text-[#FFF7E6]">
                    <HugeiconsIcon
                      icon={Loading03Icon}
                      className="size-2.5 animate-spin text-[#F59E0B]"
                    />
                    <span>{snapshot.counts.working}</span>
                  </span>
                )}
                {showSuccessTick && (
                  <span className="inline-flex items-center gap-0.5 font-medium text-[#ECFDF3]">
                    <HugeiconsIcon
                      icon={CheckmarkCircle02Icon}
                      className="size-2.5 text-[#22C55E]"
                    />
                    {!isVertical && <span>完成</span>}
                  </span>
                )}
                {snapshot.muted && (
                  <HugeiconsIcon icon={NotificationOff01Icon} className="size-2.5 opacity-75" />
                )}
              </span>
            )}
          </button>
        </DesktopGlassSurface>
      </div>

      {/* Inward-unfolded Liquid Glass notification popover */}
      {renderedSurface === 'popover' && (
        <div
          key="surface-popover"
          className={`shrink-0 ${surfaceAnimClass}`}
          style={surfaceMotionStyle}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <PopoverPanel
            snapshot={snapshot}
            connected={connected}
            now={now}
            onFocusAgent={focusAgent}
            onAnswerBotItem={answerBotItem}
            onToggleMute={() => toggleMute()}
            onToggleRemote={() => toggleRemote()}
            onClose={() => setPopoverOpen(false)}
          />
        </div>
      )}

      {/* Inward-unfolded right-click context menu */}
      {renderedSurface === 'context' && (
        <div
          key="surface-context"
          className={`shrink-0 ${surfaceAnimClass}`}
          style={surfaceMotionStyle}
        >
          <ContextMenu
            open={true}
            orientationLock={layout.orientationLock}
            muted={snapshot.muted}
            showRemote={snapshot.showRemote}
            onSelectOrientation={handleSelectOrientation}
            onToggleMute={() => {
              void toggleMute()
            }}
            onToggleRemote={() => {
              void toggleRemote()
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
                          className="h-7 bg-[#3B82F6]/85 px-2.5 text-xs text-white"
                          onClick={async () => {
                            await actionsRef.current.answerBotItem(
                              payload.itemNumber as number,
                              option,
                              payload.environment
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
