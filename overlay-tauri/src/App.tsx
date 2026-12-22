import { HugeiconsIcon } from '@hugeicons/react'
import {
  Alert02Icon,
  BotIcon,
  CheckmarkCircle02Icon,
  Loading03Icon,
  Notification01Icon,
  NotificationOff01Icon,
} from '@hugeicons/core-free-icons'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ContextMenu } from '@/components/ContextMenu'
import { PopoverPanel } from '@/components/PopoverPanel'
import { GlassButton } from '@/components/liquid-glass'
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
} from '@/components/liquid-glass/glass-popover'
import {
  GlassToast,
  GlassToastAction,
  GlassToastDescription,
  GlassToastTitle,
  GlassToaster,
  toast,
} from '@/components/liquid-glass/glass-toast'
import { useBridgeConnection } from '@/hooks/useBridgeConnection'
import { reportDraggingState, useHitRectReporter } from '@/hooks/useHitRectReporter'
import {
  DRAG_THRESHOLD_PX,
  clampCapsulePosition,
  computePopoverPlacement,
  defaultTopRightLayout,
  loadCapsuleLayout,
  resolveEffectiveOrientation,
  saveCapsuleLayout,
} from '@/lib/layout'
import { NIPPON_COLORS, isIdleMicroDot, resolveCapsuleTone } from '@/lib/nippon-colors'
import type { CapsuleLayoutState, OrientationLock, ToastEventPayload } from '@/types'

export function App() {
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth || 1920,
    height: window.innerHeight || 1080,
  }))
  const [layout, setLayout] = useState<CapsuleLayoutState>(() =>
    loadCapsuleLayout(window.innerWidth || 1920, window.innerHeight || 1080)
  )
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ open: boolean; x: number; y: number }>({
    open: false,
    x: 0,
    y: 0,
  })
  const [dragging, setDragging] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  const capsuleRef = useRef<HTMLDivElement>(null)
  const dragStateRef = useRef<{
    active: boolean
    moved: boolean
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
  } | null>(null)
  const suppressNextClickRef = useRef(false)
  const actionsRef = useRef<{
    focusAgent: (workspaceId: string | null, terminalId: string | null) => Promise<void>
    answerBotItem: (itemNumber: number, selectedOption: string) => Promise<void>
  }>({
    focusAgent: async () => {},
    answerBotItem: async () => {},
  })

  // Periodic clock for relative timestamps & 8s bamboo-green decay.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  // Keep viewport metrics fresh on monitor/work-area resize.
  useEffect(() => {
    const onResize = () => {
      const width = window.innerWidth || 1920
      const height = window.innerHeight || 1080
      setViewport({ width, height })
      setLayout((prev) => {
        const clamped = clampCapsulePosition(prev.x, prev.y, 48, 48, width, height)
        return { ...prev, x: clamped.x, y: clamped.y }
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const handleIncomingToast = useCallback((payload: ToastEventPayload) => {
    if (
      payload.kind !== 'waiting' &&
      payload.kind !== 'blocked' &&
      payload.kind !== 'needs-you' &&
      payload.kind !== 'failure'
    ) {
      return
    }

    const previewLine =
      payload.terminalPreview && payload.terminalPreview.length > 0
        ? payload.terminalPreview[payload.terminalPreview.length - 1]
        : payload.questionAsk || ''
    const description = previewLine
      ? `${payload.subtitle} — ${previewLine}`
      : payload.subtitle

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
    })
  }, [])

  const handleResetPosition = useCallback(() => {
    const reset = defaultTopRightLayout(window.innerWidth || 1920, 'auto')
    setLayout(reset)
    saveCapsuleLayout(reset)
    setPopoverOpen(false)
  }, [])

  const { snapshot, connected, focusAgent, answerBotItem, toggleMute } = useBridgeConnection({
    onToast: handleIncomingToast,
    onResetPosition: handleResetPosition,
  })

  actionsRef.current = { focusAgent, answerBotItem }

  const microDot = isIdleMicroDot(snapshot, now, popoverOpen, contextMenu.open)
  const toneKey = resolveCapsuleTone(snapshot, now)
  const tone = NIPPON_COLORS[toneKey]

  const capsuleRectWidth = microDot
    ? 14
    : capsuleRef.current?.offsetWidth || (layout.orientationLock === 'vertical' ? 40 : 148)
  const capsuleRectHeight = microDot
    ? 14
    : capsuleRef.current?.offsetHeight || (layout.orientationLock === 'vertical' ? 112 : 40)

  const orientation = useMemo(
    () =>
      resolveEffectiveOrientation(
        layout.x,
        capsuleRectWidth,
        viewport.width,
        layout.orientationLock
      ),
    [layout.x, capsuleRectWidth, viewport.width, layout.orientationLock]
  )

  const placement = useMemo(
    () =>
      computePopoverPlacement(
        layout.x,
        layout.y,
        capsuleRectWidth,
        capsuleRectHeight,
        viewport.width,
        viewport.height
      ),
    [layout.x, layout.y, capsuleRectWidth, capsuleRectHeight, viewport.width, viewport.height]
  )

  useHitRectReporter(dragging, [
    layout.x,
    layout.y,
    orientation,
    microDot,
    popoverOpen,
    contextMenu.open,
    snapshot.updatedAt,
  ])

  const handlePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0 || popoverOpen) return
    dragStateRef.current = {
      active: true,
      moved: false,
      pointerId: ev.pointerId,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      originX: layout.x,
      originY: layout.y,
    }
    ev.currentTarget.setPointerCapture(ev.pointerId)
  }

  const handlePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || !drag.active || drag.pointerId !== ev.pointerId) return
    const dx = ev.clientX - drag.startClientX
    const dy = ev.clientY - drag.startClientY
    const dist = Math.hypot(dx, dy)

    if (!drag.moved && dist > DRAG_THRESHOLD_PX) {
      drag.moved = true
      setDragging(true)
      reportDraggingState(true)
      setContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev))
    }

    if (drag.moved) {
      const box = capsuleRef.current?.getBoundingClientRect()
      const w = box?.width || 44
      const h = box?.height || 44
      const next = clampCapsulePosition(
        drag.originX + dx,
        drag.originY + dy,
        w,
        h,
        viewport.width,
        viewport.height
      )
      setLayout((prev) => ({ ...prev, x: next.x, y: next.y }))
    }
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
      setDragging(false)
      reportDraggingState(false)
      setLayout((current) => {
        saveCapsuleLayout(current)
        return current
      })
      window.setTimeout(() => {
        suppressNextClickRef.current = false
      }, 140)
    }
  }

  const handleClickCapture = (ev: MouseEvent<HTMLDivElement>) => {
    if (suppressNextClickRef.current) {
      ev.preventDefault()
      ev.stopPropagation()
    }
  }

  const handleContextMenu = (ev: MouseEvent<HTMLDivElement>) => {
    ev.preventDefault()
    ev.stopPropagation()
    setPopoverOpen(false)
    setContextMenu({
      open: true,
      x: ev.clientX,
      y: ev.clientY,
    })
  }

  const handleSelectOrientation = (nextLock: OrientationLock) => {
    setLayout((prev) => {
      const updated: CapsuleLayoutState = { ...prev, orientationLock: nextLock }
      saveCapsuleLayout(updated)
      return updated
    })
  }

  const triggerStyle: CSSProperties = {
    '--glass-tint': tone.hex,
    backgroundColor: microDot ? `${NIPPON_COLORS.idle.hex}B3` : `${tone.hex}47`,
    borderColor: microDot ? 'rgba(255,255,255,0.22)' : `${tone.hex}99`,
    boxShadow: microDot
      ? '0 2px 10px rgba(0, 0, 0, 0.22)'
      : `0 8px 26px ${tone.glow}, inset 0 1px 0 rgba(255, 255, 255, 0.22)`,
  } as CSSProperties

  const isVertical = !microDot && orientation === 'vertical'
  const showSuccessTick =
    !microDot &&
    snapshot.counts.failures === 0 &&
    snapshot.counts.waiting === 0 &&
    snapshot.counts.working === 0 &&
    now <= snapshot.recentSuccessUntil

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden bg-transparent">
      <div
        ref={capsuleRef}
        data-overlay-hit="true"
        className="pointer-events-auto fixed z-[150]"
        style={{
          left: layout.x,
          top: layout.y,
          touchAction: 'none',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onClickCapture={handleClickCapture}
        onContextMenu={handleContextMenu}
      >
        <GlassPopover
          open={popoverOpen}
          onOpenChange={(nextOpen) => {
            if (suppressNextClickRef.current) return
            setPopoverOpen(nextOpen)
            if (nextOpen) {
              setContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev))
            }
          }}
          from={placement.from}
          modal={false}
        >
          <GlassPopoverTrigger
            aria-label="Orca 通知胶囊"
            style={triggerStyle}
            className={
              microDot
                ? '!h-[14px] !w-[14px] !min-h-0 !min-w-0 !gap-0 !rounded-full !p-0 opacity-25 transition-all duration-300 hover:opacity-70'
                : isVertical
                  ? '!h-auto !w-[38px] !flex-col !gap-1.5 !rounded-full !px-1.5 !py-2.5 text-xs text-white transition-all duration-300'
                  : '!h-[38px] !gap-2 !rounded-full !px-3.5 text-xs text-white transition-all duration-300'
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
                  <HugeiconsIcon
                    icon={NotificationOff01Icon}
                    className="size-3.5 opacity-75"
                  />
                )}
              </span>
            )}
          </GlassPopoverTrigger>

          <GlassPopoverContent
            over="edge"
            side={placement.side}
            align={placement.align}
            className="w-[348px] max-w-[calc(100vw-24px)] border border-white/15 bg-neutral-950/65 text-white"
          >
            <PopoverPanel
              snapshot={snapshot}
              connected={connected}
              now={now}
              onFocusAgent={focusAgent}
              onAnswerBotItem={answerBotItem}
              onToggleMute={() => toggleMute()}
            />
          </GlassPopoverContent>
        </GlassPopover>
      </div>

      <ContextMenu
        open={contextMenu.open}
        anchorX={contextMenu.x}
        anchorY={contextMenu.y}
        viewportWidth={viewport.width}
        viewportHeight={viewport.height}
        orientationLock={layout.orientationLock}
        muted={snapshot.muted}
        onSelectOrientation={handleSelectOrientation}
        onToggleMute={() => {
          void toggleMute()
        }}
        onResetPosition={handleResetPosition}
        onClose={() => setContextMenu((prev) => ({ ...prev, open: false }))}
      />

      <GlassToaster
        gather={false}
        side="top"
        align="end"
        offset={16}
        title="Orca 通知"
        labels={{ less: '收起', clear: '清空' }}
        aria-label="Orca 通知"
        shortcut={null}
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
