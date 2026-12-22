import type {
  CapsuleLayoutState,
  EffectiveOrientation,
  LogicalBounds,
  OrientationLock,
  WorkArea,
} from '@/types'

export const EDGE_SNAP_THRESHOLD_PX = 32
export const DRAG_THRESHOLD_PX = 5
export const MAX_LOGICAL_WIDTH = 400
export const MAX_LOGICAL_HEIGHT = 480
export const CAPSULE_STORAGE_KEY = 'orca-liquid-notify:capsule-layout:v2'

export const WINDOW_SIZES = {
  microDot: { width: 28, height: 28 },
  capsuleHorizontal: { width: 72, height: 30 },
  capsuleVertical: { width: 30, height: 72 },
  contextMenu: { width: 204, height: 274 },
  contextMenuBeside: { width: 230, height: 244 },
  toastNormal: { width: 348, height: 200 },
  toastNeedsYou: { width: 348, height: 280 },
  popoverOpen: { width: 368, height: 424 },
  popoverBeside: { width: 382, height: 400 },
} as const

export const FALLBACK_WORK_AREA: WorkArea = {
  x: 0,
  y: 0,
  width: 1920,
  height: 1040,
  scaleFactor: 1,
}

export function clampAnchorToWorkArea(
  anchorX: number,
  anchorY: number,
  capsuleW: number,
  capsuleH: number,
  wa: WorkArea
): { anchorX: number; anchorY: number } {
  const minX = wa.x + 4
  const maxX = Math.max(minX, wa.x + wa.width - capsuleW - 4)
  const minY = wa.y + 4
  const maxY = Math.max(minY, wa.y + wa.height - capsuleH - 4)
  return {
    anchorX: Math.round(Math.min(Math.max(minX, anchorX), maxX)),
    anchorY: Math.round(Math.min(Math.max(minY, anchorY), maxY)),
  }
}

export function defaultTopRightLayout(
  wa: WorkArea,
  orientationLock: OrientationLock = 'auto'
): CapsuleLayoutState {
  const defaultW = WINDOW_SIZES.capsuleHorizontal.width
  return {
    anchorX: Math.max(wa.x + 12, Math.round(wa.x + wa.width - defaultW - 24)),
    anchorY: Math.round(wa.y + 18),
    orientationLock,
  }
}

export function peekSavedAnchor(): { x: number; y: number } | null {
  try {
    const raw = window.localStorage.getItem(CAPSULE_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CapsuleLayoutState> & { x?: number; y?: number }
    const x =
      typeof parsed.anchorX === 'number' && Number.isFinite(parsed.anchorX)
        ? parsed.anchorX
        : typeof parsed.x === 'number' && Number.isFinite(parsed.x)
          ? parsed.x
          : null
    const y =
      typeof parsed.anchorY === 'number' && Number.isFinite(parsed.anchorY)
        ? parsed.anchorY
        : typeof parsed.y === 'number' && Number.isFinite(parsed.y)
          ? parsed.y
          : null
    if (x === null || y === null) return null
    return { x, y }
  } catch {
    return null
  }
}

export function loadCapsuleLayout(wa: WorkArea): CapsuleLayoutState {
  try {
    const raw = window.localStorage.getItem(CAPSULE_STORAGE_KEY)
    if (!raw) return defaultTopRightLayout(wa)
    const parsed = JSON.parse(raw) as Partial<CapsuleLayoutState> & { x?: number; y?: number }
    const lock: OrientationLock =
      parsed.orientationLock === 'horizontal' ||
      parsed.orientationLock === 'vertical' ||
      parsed.orientationLock === 'auto'
        ? parsed.orientationLock
        : 'auto'
    const rawX =
      typeof parsed.anchorX === 'number' && Number.isFinite(parsed.anchorX)
        ? parsed.anchorX
        : typeof parsed.x === 'number' && Number.isFinite(parsed.x)
          ? parsed.x
          : defaultTopRightLayout(wa).anchorX
    const rawY =
      typeof parsed.anchorY === 'number' && Number.isFinite(parsed.anchorY)
        ? parsed.anchorY
        : typeof parsed.y === 'number' && Number.isFinite(parsed.y)
          ? parsed.y
          : defaultTopRightLayout(wa).anchorY
    const clamped = clampAnchorToWorkArea(rawX, rawY, 44, 44, wa)
    return { anchorX: clamped.anchorX, anchorY: clamped.anchorY, orientationLock: lock }
  } catch {
    return defaultTopRightLayout(wa)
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
  anchorX: number,
  capsuleWidth: number,
  wa: WorkArea,
  lock: OrientationLock
): EffectiveOrientation {
  if (lock === 'horizontal') return 'horizontal'
  if (lock === 'vertical') return 'vertical'
  const distLeft = Math.max(0, anchorX - wa.x)
  const distRight = Math.max(0, wa.x + wa.width - (anchorX + capsuleWidth))
  if (distLeft <= EDGE_SNAP_THRESHOLD_PX || distRight <= EDGE_SNAP_THRESHOLD_PX) {
    return 'vertical'
  }
  return 'horizontal'
}

export interface InwardWindowResult {
  bounds: LogicalBounds
  growLeft: boolean
  growUp: boolean
}

export function computeInwardWindowBounds(
  anchorX: number,
  anchorY: number,
  capsuleW: number,
  capsuleH: number,
  targetW: number,
  targetH: number,
  wa: WorkArea
): InwardWindowResult {
  const winW = Math.min(Math.max(16, targetW), MAX_LOGICAL_WIDTH, wa.width)
  const winH = Math.min(Math.max(16, targetH), MAX_LOGICAL_HEIGHT, wa.height)

  const centerX = anchorX + capsuleW / 2
  const centerY = anchorY + capsuleH / 2

  const growLeft = centerX >= wa.x + wa.width / 2
  const growUp = centerY >= wa.y + wa.height / 2

  const rawX = growLeft ? anchorX + capsuleW - winW : anchorX
  const rawY = growUp ? anchorY + capsuleH - winH : anchorY

  const maxX = Math.max(wa.x, wa.x + wa.width - winW)
  const maxY = Math.max(wa.y, wa.y + wa.height - winH)

  return {
    bounds: {
      x: Math.round(Math.min(Math.max(wa.x, rawX), maxX)),
      y: Math.round(Math.min(Math.max(wa.y, rawY), maxY)),
      width: Math.round(winW),
      height: Math.round(winH),
    },
    growLeft,
    growUp,
  }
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
