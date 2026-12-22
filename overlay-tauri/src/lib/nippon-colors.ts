import type { BridgeSnapshot } from '@/types'

/**
 * Low-saturation NIPPON COLORS palette for the Liquid Glass overlay.
 */
export const NIPPON_COLORS = {
  idle: {
    name: '消炭',
    hex: '#524E4D',
    glow: 'rgba(82, 78, 77, 0.35)',
    badgeBg: 'rgba(82, 78, 77, 0.28)',
    text: '#E6E2E1',
  },
  working: {
    name: '橙',
    hex: '#F59E0B',
    glow: 'rgba(245, 158, 11, 0.44)',
    badgeBg: 'rgba(245, 158, 11, 0.24)',
    text: '#FFF7E6',
  },
  waiting: {
    name: '露草蓝',
    hex: '#3B82F6',
    glow: 'rgba(59, 130, 246, 0.46)',
    badgeBg: 'rgba(59, 130, 246, 0.24)',
    text: '#EFF6FF',
  },
  success: {
    name: '翠绿',
    hex: '#22C55E',
    glow: 'rgba(34, 197, 94, 0.42)',
    badgeBg: 'rgba(34, 197, 94, 0.24)',
    text: '#ECFDF3',
  },
  failure: {
    name: '朱红',
    hex: '#EF4444',
    glow: 'rgba(239, 68, 68, 0.46)',
    badgeBg: 'rgba(239, 68, 68, 0.26)',
    text: '#FEF2F2',
  },
} as const

export type CapsuleToneKey = keyof typeof NIPPON_COLORS

export function resolveCapsuleTone(snapshot: BridgeSnapshot, now: number): CapsuleToneKey {
  if (snapshot.counts.failures > 0) return 'failure'
  if (snapshot.counts.waiting > 0) return 'waiting'
  if (snapshot.counts.working > 0) return 'working'
  if (now <= snapshot.recentSuccessUntil) return 'success'
  return 'idle'
}

export function isIdleMicroDot(
  snapshot: BridgeSnapshot,
  now: number,
  popoverOpen: boolean,
  contextMenuOpen: boolean,
  activeToastCount: number
): boolean {
  if (popoverOpen || contextMenuOpen || activeToastCount > 0) return false
  return (
    snapshot.counts.working === 0 &&
    snapshot.counts.waiting === 0 &&
    snapshot.counts.failures === 0 &&
    now > snapshot.recentSuccessUntil
  )
}
