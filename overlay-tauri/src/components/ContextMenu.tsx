import { HugeiconsIcon } from '@hugeicons/react'
import {
  LayoutLeftIcon,
  LayoutTopIcon,
  NotificationOff01Icon,
  RotateIcon,
  SparklesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useEffect, useRef } from 'react'
import { GlassCard } from '@/components/liquid-glass'
import type { OrientationLock } from '@/types'

interface ContextMenuProps {
  open: boolean
  anchorX: number
  anchorY: number
  viewportWidth: number
  viewportHeight: number
  orientationLock: OrientationLock
  muted: boolean
  onSelectOrientation: (lock: OrientationLock) => void
  onToggleMute: () => void
  onResetPosition: () => void
  onClose: () => void
}

export function ContextMenu({
  open,
  anchorX,
  anchorY,
  viewportWidth,
  viewportHeight,
  orientationLock,
  muted,
  onSelectOrientation,
  onToggleMute,
  onResetPosition,
  onClose,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (ev: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  const menuWidth = 176
  const menuHeight = 204
  const left = Math.max(12, Math.min(anchorX, viewportWidth - menuWidth - 12))
  const top = Math.max(12, Math.min(anchorY, viewportHeight - menuHeight - 12))

  const items: Array<{
    key: string
    label: string
    icon: typeof SparklesIcon
    active: boolean
    action: () => void
  }> = [
    {
      key: 'auto',
      label: '自动横竖',
      icon: SparklesIcon,
      active: orientationLock === 'auto',
      action: () => {
        onSelectOrientation('auto')
        onClose()
      },
    },
    {
      key: 'horizontal',
      label: '锁定横向',
      icon: LayoutTopIcon,
      active: orientationLock === 'horizontal',
      action: () => {
        onSelectOrientation('horizontal')
        onClose()
      },
    },
    {
      key: 'vertical',
      label: '锁定竖向',
      icon: LayoutLeftIcon,
      active: orientationLock === 'vertical',
      action: () => {
        onSelectOrientation('vertical')
        onClose()
      },
    },
    {
      key: 'mute',
      label: '静音弹窗',
      icon: NotificationOff01Icon,
      active: muted,
      action: () => {
        onToggleMute()
        onClose()
      },
    },
    {
      key: 'reset',
      label: '重置回右上角',
      icon: RotateIcon,
      active: false,
      action: () => {
        onResetPosition()
        onClose()
      },
    },
  ]

  return (
    <div
      ref={menuRef}
      data-overlay-hit="true"
      className="fixed z-[220]"
      style={{ left, top, width: menuWidth }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <GlassCard
        tint={0.72}
        blur={14}
        className="rounded-2xl border border-white/15 bg-neutral-950/75 p-1.5 text-white shadow-2xl"
      >
        <div className="flex flex-col gap-0.5">
          {items.map((item, idx) => (
            <div key={item.key}>
              {idx === 3 && <div className="my-1 h-px bg-white/10" />}
              <button
                type="button"
                onClick={item.action}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] font-medium text-white/90 transition-colors hover:bg-white/14 active:bg-white/20"
              >
                <span className="flex items-center gap-2">
                  <HugeiconsIcon icon={item.icon} className="size-3.5 opacity-80" />
                  <span>{item.label}</span>
                </span>
                {item.active && (
                  <HugeiconsIcon icon={Tick02Icon} className="size-3.5 text-[#7EBEAB]" />
                )}
              </button>
            </div>
          ))}
        </div>
      </GlassCard>
    </div>
  )
}
