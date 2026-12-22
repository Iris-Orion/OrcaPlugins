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
    name: '露草',
    hex: '#38A1DB',
    glow: 'rgba(56, 161, 219, 0.38)',
    badgeBg: 'rgba(56, 161, 219, 0.24)',
    text: '#ECF7FD',
  },
  waiting: {
    name: '浅缃',
    hex: '#E9B36D',
    glow: 'rgba(233, 179, 109, 0.42)',
    badgeBg: 'rgba(233, 179, 109, 0.26)',
    text: '#FFF7EB',
  },
  success: {
    name: '青竹绿',
    hex: '#7EBEAB',
    glow: 'rgba(126, 190, 171, 0.40)',
    badgeBg: 'rgba(126, 190, 171, 0.25)',
    text: '#EFFAF6',
  },
  failure: {
    name: '茜灰红',
    hex: '#C96A6A',
    glow: 'rgba(201, 106, 106, 0.44)',
    badgeBg: 'rgba(201, 106, 106, 0.26)',
    text: '#FDF0F0',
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
