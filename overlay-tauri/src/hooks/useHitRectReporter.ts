import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef } from 'react'
import { isTauriRuntime } from '@/hooks/useBridgeConnection'
import type { HitRect } from '@/types'

const HIT_SELECTOR = [
  '[data-overlay-hit="true"]',
  '[data-glass-popup]',
  '[data-glass-toast]',
  '[data-slot="toast-region"] [data-glass-host]',
].join(', ')

function collectHitRects(): HitRect[] {
  const nodes = document.querySelectorAll<HTMLElement>(HIT_SELECTOR)
  const rects: HitRect[] = []

  nodes.forEach((el) => {
    if (el.closest('[inert]')) return
    const style = window.getComputedStyle(el)
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.pointerEvents === 'none' ||
      Number(style.opacity) === 0
    ) {
      return
    }
    const box = el.getBoundingClientRect()
    if (box.width < 2 || box.height < 2) return
    rects.push({
      x: Math.round(box.left),
      y: Math.round(box.top),
      width: Math.round(box.width),
      height: Math.round(box.height),
    })
  })

  return rects
}

export function useHitRectReporter(dragging: boolean, deps: unknown[]): void {
  const lastSerializedRef = useRef<string>('')
  const draggingRef = useRef(dragging)
  draggingRef.current = dragging

  useEffect(() => {
    if (!isTauriRuntime()) return

    const push = () => {
      const rects = collectHitRects()
      const serialized = JSON.stringify({ rects, dragging: draggingRef.current })
      if (serialized === lastSerializedRef.current) return
      lastSerializedRef.current = serialized
      void invoke('update_hit_rects', {
        rects,
        dragging: draggingRef.current,
      }).catch(() => {})
    }

    push()

    const observer = new MutationObserver(() => {
      requestAnimationFrame(push)
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'data-state', 'data-ending-style', 'inert'],
    })

    const interval = window.setInterval(push, 120)
    window.addEventListener('resize', push)

    return () => {
      observer.disconnect()
      window.clearInterval(interval)
      window.removeEventListener('resize', push)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging, ...deps])
}

export function reportDraggingState(dragging: boolean): void {
  if (!isTauriRuntime()) return
  void invoke('set_dragging', { dragging }).catch(() => {})
}
