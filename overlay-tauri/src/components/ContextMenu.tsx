import { HugeiconsIcon } from '@hugeicons/react'
import {
  Cancel01Icon,
  LayoutLeftIcon,
  LayoutTopIcon,
  NotificationOff01Icon,
  RotateIcon,
  SparklesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useEffect } from 'react'
import { GlassCard } from '@/components/liquid-glass'
import type { OrientationLock } from '@/types'

interface ContextMenuProps {
  open: boolean
  orientationLock: OrientationLock
  muted: boolean
  onSelectOrientation: (lock: OrientationLock) => void
  onToggleMute: () => void
  onResetPosition: () => void
  onHardExit: () => void
  onClose: () => void
}

export function ContextMenu({
  open,
  orientationLock,
  muted,
  onSelectOrientation,
  onToggleMute,
  onResetPosition,
  onHardExit,
  onClose,
}: ContextMenuProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const items: Array<{
    key: string
    label: string
    icon: typeof SparklesIcon
    active: boolean
    danger?: boolean
    dividerBefore?: boolean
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
      dividerBefore: true,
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
    {
      key: 'exit',
      label: '立即退出悬浮窗',
      icon: Cancel01Icon,
      active: false,
      danger: true,
      dividerBefore: true,
      action: () => {
        onHardExit()
      },
    },
  ]

  return (
    <div
      className="w-[184px]"
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <GlassCard
        tint={0.76}
        blur={14}
        className="rounded-2xl border border-white/15 bg-neutral-950/82 p-1.5 text-white shadow-2xl"
      >
        <div className="flex flex-col gap-0.5">
          {items.map((item) => (
            <div key={item.key}>
              {item.dividerBefore && <div className="my-1 h-px bg-white/10" />}
              <button
                type="button"
                onClick={item.action}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] font-medium transition-colors ${
                  item.danger
                    ? 'text-[#F6B4B4] hover:bg-[#C96A6A]/25 active:bg-[#C96A6A]/35'
                    : 'text-white/90 hover:bg-white/14 active:bg-white/20'
                }`}
              >
                <span className="flex items-center gap-2">
                  <HugeiconsIcon icon={item.icon} className="size-3.5 opacity-85" />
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
