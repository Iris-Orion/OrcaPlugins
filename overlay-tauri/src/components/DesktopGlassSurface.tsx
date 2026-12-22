import {
  useEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  LightweightGlassGL,
  getLatestBackdrop,
  hexToRgb01,
  subscribeBackdrop,
  type BackdropFrame,
} from '@/lib/desktop-liquid-glass'

export interface DesktopGlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode
  /** Corner radius in CSS px (use 999 for pill). */
  radius?: number
  /** Width of the refractive bezel rim in CSS px. */
  bezel?: number
  /** Refraction bend distance in CSS px. */
  refract?: number
  /** Chromatic dispersion strength (0..1). */
  dispersion?: number
  /** Frost blur strength (0..0.04 in UV units). */
  blur?: number
  /** Base hex tint color. */
  tintHex?: string
  /** Base tint opacity on dark desktop (0..1); scales up slightly on bright desktops for contrast. */
  tintAlpha?: number
  /** Enable jelly spring hover/press elasticity. */
  interactive?: boolean
  className?: string
  style?: CSSProperties
}

export function DesktopGlassSurface({
  children,
  radius = 22,
  bezel = 16,
  refract = 14,
  dispersion = 0.65,
  blur = 0.012,
  tintHex = '#14161A',
  tintAlpha = 0.44,
  interactive = false,
  className = '',
  style,
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...rest
}: DesktopGlassSurfaceProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const glRef = useRef<LightweightGlassGL | null>(null)
  const rafRef = useRef<number | null>(null)

  const propsRef = useRef({
    radius,
    bezel,
    refract,
    dispersion,
    blur,
    tintHex,
    tintAlpha,
    interactive,
  })
  propsRef.current = {
    radius,
    bezel,
    refract,
    dispersion,
    blur,
    tintHex,
    tintAlpha,
    interactive,
  }

  // Spring physics state (scale + pointer light + press)
  const physRef = useRef({
    scale: 1,
    scaleV: 0,
    targetScale: 1,
    pointerX: 0.35,
    pointerY: 0.25,
    pointerOn: 0,
    targetPointerOn: 0,
    press: 0,
    targetPress: 0,
    lastTime: 0,
  })

  const scheduleDrawRef = useRef<() => void>(() => {})

  useEffect(() => {
    const canvas = canvasRef.current
    const host = hostRef.current
    if (!canvas || !host) return

    const renderer = new LightweightGlassGL(canvas)
    if (!renderer.isReady()) return
    glRef.current = renderer

    const renderFrame = (ts: number) => {
      rafRef.current = null
      const hostEl = hostRef.current
      const gl = glRef.current
      if (!hostEl || !gl) return

      const rect = hostEl.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) return

      const p = physRef.current
      const dt = p.lastTime > 0 ? Math.min(0.05, (ts - p.lastTime) / 1000) : 0.016
      p.lastTime = ts

      // Damped harmonic spring for jelly scale
      const stiffness = 360
      const damping = 18
      const force = (p.targetScale - p.scale) * stiffness - p.scaleV * damping
      p.scaleV += force * dt
      p.scale += p.scaleV * dt

      // Smooth pointer light & press interpolation
      const lerpRate = Math.min(1, dt * 14)
      p.pointerOn += (p.targetPointerOn - p.pointerOn) * lerpRate
      p.press += (p.targetPress - p.press) * lerpRate

      if (propsRef.current.interactive) {
        if (Math.abs(p.scale - 1) > 0.001) {
          hostEl.style.transform = `scale(${p.scale.toFixed(4)})`
        } else {
          hostEl.style.transform = ''
        }
      }

      const backdrop: BackdropFrame | null = getLatestBackdrop()
      gl.uploadBackdrop(backdrop)

      const winW = Math.max(1, window.innerWidth)
      const winH = Math.max(1, window.innerHeight)
      const cfg = propsRef.current
      const rgb = hexToRgb01(cfg.tintHex)
      // Adapt tint opacity slightly on bright light-mode backgrounds so white text stays razor-sharp
      const luma = backdrop ? backdrop.luminance : 0.3
      const adaptiveTint = Math.min(0.78, cfg.tintAlpha + Math.max(0, luma - 0.45) * 0.42)

      gl.draw({
        width: rect.width,
        height: rect.height,
        winRect: [rect.left / winW, rect.top / winH, rect.width / winW, rect.height / winH],
        radius: cfg.radius,
        bezel: cfg.bezel,
        refract: cfg.refract,
        dispersion: cfg.dispersion,
        blur: cfg.blur,
        tintColor: rgb,
        tintAlpha: adaptiveTint,
        pointerX: p.pointerX,
        pointerY: p.pointerY,
        pointerOn: p.pointerOn,
        press: p.press,
      })

      const settled =
        Math.abs(p.targetScale - p.scale) < 0.001 &&
        Math.abs(p.scaleV) < 0.002 &&
        Math.abs(p.targetPointerOn - p.pointerOn) < 0.005 &&
        Math.abs(p.targetPress - p.press) < 0.005

      if (!settled) {
        rafRef.current = window.requestAnimationFrame(renderFrame)
      } else {
        p.lastTime = 0
      }
    }

    const schedule = () => {
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(renderFrame)
      }
    }
    scheduleDrawRef.current = schedule

    const unsubBackdrop = subscribeBackdrop(() => {
      schedule()
    })
    const ro = new ResizeObserver(() => schedule())
    ro.observe(host)
    schedule()

    return () => {
      unsubBackdrop()
      ro.disconnect()
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      renderer.destroy()
      glRef.current = null
    }
  }, [])

  // Redraw when visual props change (e.g. status color tint)
  useEffect(() => {
    scheduleDrawRef.current()
  }, [radius, bezel, refract, dispersion, blur, tintHex, tintAlpha])

  const updatePointer = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const el = hostRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      physRef.current.pointerX = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width))
      physRef.current.pointerY = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))
    }
  }

  const handleEnter = (ev: ReactPointerEvent<HTMLDivElement>) => {
    updatePointer(ev)
    physRef.current.targetPointerOn = 1
    if (interactive) physRef.current.targetScale = 1.035
    scheduleDrawRef.current()
    onPointerEnter?.(ev)
  }

  const handleMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    updatePointer(ev)
    physRef.current.targetPointerOn = 1
    scheduleDrawRef.current()
    onPointerMove?.(ev)
  }

  const handleLeave = (ev: ReactPointerEvent<HTMLDivElement>) => {
    physRef.current.targetPointerOn = 0
    physRef.current.targetPress = 0
    if (interactive) physRef.current.targetScale = 1
    scheduleDrawRef.current()
    onPointerLeave?.(ev)
  }

  const handleDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    updatePointer(ev)
    physRef.current.targetPointerOn = 1
    physRef.current.targetPress = 1
    if (interactive) physRef.current.targetScale = 0.93
    scheduleDrawRef.current()
    onPointerDown?.(ev)
  }

  const handleUp = (ev: ReactPointerEvent<HTMLDivElement>) => {
    physRef.current.targetPress = 0
    if (interactive) physRef.current.targetScale = physRef.current.targetPointerOn > 0.5 ? 1.035 : 1
    scheduleDrawRef.current()
    onPointerUp?.(ev)
  }

  return (
    <div
      ref={hostRef}
      className={`relative isolate overflow-hidden ${className}`}
      style={{
        borderRadius: radius >= 999 ? '9999px' : `${radius}px`,
        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28), 0 2px 6px rgba(0, 0, 0, 0.16)',
        ...style,
      }}
      onPointerEnter={handleEnter}
      onPointerMove={handleMove}
      onPointerLeave={handleLeave}
      onPointerDown={handleDown}
      onPointerUp={handleUp}
      onPointerCancel={(ev) => {
        handleUp(ev)
        onPointerCancel?.(ev)
      }}
      {...rest}
    >
      <canvas
        ref={canvasRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10 h-full w-full"
      />
      {children}
    </div>
  )
}
