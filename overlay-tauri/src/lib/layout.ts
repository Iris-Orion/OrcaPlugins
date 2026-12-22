import type { CapsuleLayoutState, EffectiveOrientation, OrientationLock } from '@/types'

export const EDGE_SNAP_THRESHOLD_PX = 32
export const DRAG_THRESHOLD_PX = 5
export const CAPSULE_STORAGE_KEY = 'orca-liquid-notify:capsule-layout:v1'

export function clampCapsulePosition(
  x: number,
  y: number,
  capsuleWidth: number,
  capsuleHeight: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  const margin = 8
  const maxX = Math.max(margin, viewportWidth - capsuleWidth - margin)
  const maxY = Math.max(margin, viewportHeight - capsuleHeight - margin)
  return {
    x: Math.round(Math.min(Math.max(margin, x), maxX)),
    y: Math.round(Math.min(Math.max(margin, y), maxY)),
  }
}

export function defaultTopRightLayout(
  viewportWidth: number,
  orientationLock: OrientationLock = 'auto'
): CapsuleLayoutState {
  const defaultWidth = 152
  return {
    x: Math.max(16, Math.round(viewportWidth - defaultWidth - 40)),
    y: 18,
    orientationLock,
  }
}

export function loadCapsuleLayout(
  viewportWidth: number,
  viewportHeight: number
): CapsuleLayoutState {
  try {
    const raw = window.localStorage.getItem(CAPSULE_STORAGE_KEY)
    if (!raw) return defaultTopRightLayout(viewportWidth)
    const parsed = JSON.parse(raw) as Partial<CapsuleLayoutState>
    const lock: OrientationLock =
      parsed.orientationLock === 'horizontal' ||
      parsed.orientationLock === 'vertical' ||
      parsed.orientationLock === 'auto'
        ? parsed.orientationLock
        : 'auto'
    const rawX = typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? parsed.x : viewportWidth - 192
    const rawY = typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? parsed.y : 18
    const clamped = clampCapsulePosition(rawX, rawY, 48, 48, viewportWidth, viewportHeight)
    return { x: clamped.x, y: clamped.y, orientationLock: lock }
  } catch {
    return defaultTopRightLayout(viewportWidth)
  }
}

export function saveCapsuleLayout(layout: CapsuleLayoutState): void {
  try {
    window.localStorage.setItem(CAPSULE_STORAGE_KEY, JSON.stringify(layout))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function resolveEffectiveOrientation(
  x: number,
  capsuleWidth: number,
  viewportWidth: number,
  lock: OrientationLock
): EffectiveOrientation {
  if (lock === 'horizontal') return 'horizontal'
  if (lock === 'vertical') return 'vertical'
  const distLeft = Math.max(0, x)
  const distRight = Math.max(0, viewportWidth - (x + capsuleWidth))
  if (distLeft <= EDGE_SNAP_THRESHOLD_PX || distRight <= EDGE_SNAP_THRESHOLD_PX) {
    return 'vertical'
  }
  return 'horizontal'
}

export interface PopoverPlacement {
  side: 'top' | 'bottom'
  align: 'start' | 'center' | 'end'
  from: 'top' | 'bottom'
}

export function computePopoverPlacement(
  capsuleX: number,
  capsuleY: number,
  capsuleWidth: number,
  capsuleHeight: number,
  viewportWidth: number,
  viewportHeight: number
): PopoverPlacement {
  const cx = capsuleX + capsuleWidth / 2
  const cy = capsuleY + capsuleHeight / 2

  const isTopHalf = cy < viewportHeight * 0.55
  const side: 'top' | 'bottom' = isTopHalf ? 'bottom' : 'top'
  const from: 'top' | 'bottom' = isTopHalf ? 'top' : 'bottom'

  let align: 'start' | 'center' | 'end' = 'center'
  if (cx < viewportWidth * 0.35) {
    align = 'start'
  } else if (cx > viewportWidth * 0.65) {
    align = 'end'
  }

  return { side, align, from }
}

export function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 10) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  return `${Math.floor(diffHr / 24)} 天前`
}
