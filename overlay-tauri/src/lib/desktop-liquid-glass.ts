import { invoke } from '@tauri-apps/api/core'

export interface BackdropFrame {
  width: number
  height: number
  pixels: Uint8Array
  luminance: number
  version: number
}

type BackdropListener = (frame: BackdropFrame) => void

let latestFrame: BackdropFrame | null = null
let frameVersion = 0
let captureInFlight = false
const listeners = new Set<BackdropListener>()

function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

function estimateLuminance(rgba: Uint8Array, w: number, h: number): number {
  if (w <= 0 || h <= 0 || rgba.length < 4) return 0.25
  const stepsX = 4
  const stepsY = 4
  let sum = 0
  let count = 0
  for (let sy = 0; sy < stepsY; sy++) {
    const y = Math.min(h - 1, Math.floor(((sy + 0.5) / stepsY) * h))
    for (let sx = 0; sx < stepsX; sx++) {
      const x = Math.min(w - 1, Math.floor(((sx + 0.5) / stepsX) * w))
      const idx = (y * w + x) * 4
      const r = rgba[idx] / 255
      const g = rgba[idx + 1] / 255
      const b = rgba[idx + 2] / 255
      sum += 0.2126 * r + 0.7152 * g + 0.0722 * b
      count++
    }
  }
  return count > 0 ? sum / count : 0.25
}

export function getLatestBackdrop(): BackdropFrame | null {
  return latestFrame
}

export function subscribeBackdrop(listener: BackdropListener): () => void {
  listeners.add(listener)
  if (latestFrame) {
    listener(latestFrame)
  }
  return () => {
    listeners.delete(listener)
  }
}

export async function requestBackdropCapture(): Promise<BackdropFrame | null> {
  if (!isTauriEnv() || captureInFlight) return latestFrame
  captureInFlight = true
  try {
    const raw = await invoke<ArrayBuffer>('capture_backdrop')
    if (!raw || raw.byteLength <= 8) return latestFrame
    const view = new DataView(raw)
    const width = view.getUint32(0, true)
    const height = view.getUint32(4, true)
    const expected = width * height * 4
    if (width === 0 || height === 0 || raw.byteLength < 8 + expected) {
      return latestFrame
    }
    const pixels = new Uint8Array(raw, 8, expected)
    const frame: BackdropFrame = {
      width,
      height,
      pixels,
      luminance: estimateLuminance(pixels, width, height),
      version: ++frameVersion,
    }
    latestFrame = frame
    for (const fn of listeners) {
      fn(frame)
    }
    return frame
  } catch {
    return latestFrame
  } finally {
    captureInFlight = false
  }
}

// ---------- Lightweight WebGL2 Liquid Glass Renderer ----------

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  v_uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_backdrop;
uniform float u_hasBackdrop;
uniform vec2 u_size;          // element size in CSS px
uniform vec4 u_winRect;       // element (x, y, w, h) normalized [0..1] within window
uniform float u_radius;       // corner radius in CSS px
uniform float u_bezel;        // refractive bezel width in CSS px
uniform float u_refract;      // refraction pull in CSS px
uniform float u_dispersion;   // chromatic aberration strength (0..1)
uniform float u_blur;         // frost blur radius in UV units
uniform vec3 u_tintColor;     // RGB 0..1
uniform float u_tintAlpha;    // tint opacity 0..1
uniform vec2 u_pointer;       // pointer in element local UV (0..1, top-down)
uniform float u_pointerOn;    // 0..1 hover/press light strength
uniform float u_press;        // 0..1 press glow boost

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

vec2 calcNormal(vec2 p, vec2 b, float r) {
  const float e = 0.75;
  float dx = sdRoundedBox(p + vec2(e, 0.0), b, r) - sdRoundedBox(p - vec2(e, 0.0), b, r);
  float dy = sdRoundedBox(p + vec2(0.0, e), b, r) - sdRoundedBox(p - vec2(0.0, e), b, r);
  vec2 g = vec2(dx, dy);
  float len = length(g);
  return len > 1e-4 ? g / len : vec2(0.0, -1.0);
}

vec3 sampleBlurred(vec2 uv, float blurR) {
  if (u_hasBackdrop < 0.5) {
    return vec3(0.09, 0.10, 0.12);
  }
  vec2 c = clamp(uv, vec2(0.002), vec2(0.998));
  if (blurR <= 0.0005) {
    return texture(u_backdrop, c).rgb;
  }
  vec3 acc = texture(u_backdrop, c).rgb * 0.24;
  acc += texture(u_backdrop, clamp(c + vec2( blurR,  0.0), vec2(0.002), vec2(0.998))).rgb * 0.11;
  acc += texture(u_backdrop, clamp(c + vec2(-blurR,  0.0), vec2(0.002), vec2(0.998))).rgb * 0.11;
  acc += texture(u_backdrop, clamp(c + vec2( 0.0,  blurR), vec2(0.002), vec2(0.998))).rgb * 0.11;
  acc += texture(u_backdrop, clamp(c + vec2( 0.0, -blurR), vec2(0.002), vec2(0.998))).rgb * 0.11;
  float d = blurR * 0.7071;
  acc += texture(u_backdrop, clamp(c + vec2( d,  d), vec2(0.002), vec2(0.998))).rgb * 0.08;
  acc += texture(u_backdrop, clamp(c + vec2(-d,  d), vec2(0.002), vec2(0.998))).rgb * 0.08;
  acc += texture(u_backdrop, clamp(c + vec2( d, -d), vec2(0.002), vec2(0.998))).rgb * 0.08;
  acc += texture(u_backdrop, clamp(c + vec2(-d, -d), vec2(0.002), vec2(0.998))).rgb * 0.08;
  return acc;
}

vec3 boostSaturation(vec3 col, float sat) {
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  return mix(vec3(luma), col, sat);
}

void main() {
  // Top-down local UV matching DOM coordinates
  vec2 localUv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 halfSize = u_size * 0.5;
  vec2 p = (localUv - 0.5) * u_size;
  float r = min(u_radius, min(halfSize.x, halfSize.y));

  float dist = sdRoundedBox(p, halfSize, r);
  float alphaMask = 1.0 - smoothstep(-0.8, 0.8, dist);
  if (alphaMask <= 0.002) {
    discard;
  }

  float inside = max(0.0, -dist);
  float bezelW = max(2.0, min(u_bezel, min(halfSize.x, halfSize.y)));
  float edgeT = clamp(1.0 - inside / bezelW, 0.0, 1.0);
  // Smooth convex lens profile
  float lensCurve = edgeT * edgeT * (3.0 - 2.0 * edgeT);
  vec2 n = calcNormal(p, halfSize, r);

  // Window-space UV of this pixel
  vec2 winUv = u_winRect.xy + localUv * u_winRect.zw;
  vec2 pxToWinUv = u_winRect.zw / max(u_size, vec2(1.0));
  vec2 bendUv = -n * (lensCurve * u_refract) * pxToWinUv;

  // Chromatic dispersion at the glass rim
  float disp = u_dispersion * lensCurve * 0.35;
  vec3 colR = sampleBlurred(winUv + bendUv * (1.0 + disp), u_blur);
  vec3 colG = sampleBlurred(winUv + bendUv, u_blur);
  vec3 colB = sampleBlurred(winUv + bendUv * (1.0 - disp), u_blur);
  vec3 refracted = vec3(colR.r, colG.g, colB.b);

  // Vivid glass saturation + readability tint
  refracted = boostSaturation(refracted, 1.32);
  vec3 glassCol = mix(refracted, u_tintColor, u_tintAlpha);

  // Fresnel + top specular reflection + warm bottom echo
  float rimLine = exp(-abs(inside - 1.0) * 1.15);
  float fresnel = pow(edgeT, 2.4) * 0.28;
  float topLight = clamp(-n.y * 0.65 - n.x * 0.35, 0.0, 1.0);
  float bottomEcho = clamp(n.y * 0.55 + n.x * 0.45, 0.0, 1.0);

  // Cursor-tracking specular highlight
  vec2 toPtr = localUv - u_pointer;
  float ptrDist = length(toPtr * vec2(u_size.x / max(u_size.y, 1.0), 1.0));
  float ptrGlow = exp(-ptrDist * 2.8) * u_pointerOn;
  vec2 ptrDir = length(toPtr) > 1e-4 ? normalize(-toPtr) : vec2(0.0, -1.0);
  float ptrRim = max(0.0, dot(n, ptrDir)) * u_pointerOn;

  // Top glossy sheen inside the glass
  float topSheen = smoothstep(0.45, 0.0, localUv.y) * (0.09 + 0.06 * edgeT);

  vec3 spec = vec3(1.0) * (
    rimLine * (0.28 + 0.42 * topLight + 0.22 * bottomEcho + 0.48 * ptrRim) +
    fresnel * (0.35 + 0.45 * topLight) +
    topSheen +
    ptrGlow * (0.12 + 0.14 * u_press)
  );

  // Subtle dark outer hairline for separation on bright light-mode backgrounds
  float outerHairline = smoothstep(1.6, 0.2, inside) * 0.22;
  vec3 finalCol = glassCol * (1.0 - outerHairline) + spec;

  outColor = vec4(clamp(finalCol, 0.0, 1.0), alphaMask);
}
`

export interface LiquidGlassUniforms {
  width: number
  height: number
  winRect: [number, number, number, number]
  radius: number
  bezel: number
  refract: number
  dispersion: number
  blur: number
  tintColor: [number, number, number]
  tintAlpha: number
  pointerX: number
  pointerY: number
  pointerOn: number
  press: number
}

export class LightweightGlassGL {
  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private vao: WebGLVertexArrayObject | null = null
  private texture: WebGLTexture | null = null
  private uploadedVersion = -1
  private hasBackdrop = false
  private loc: Record<string, WebGLUniformLocation | null> = {}

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
    })
    if (!gl) return
    const vs = this.compile(gl, gl.VERTEX_SHADER, VERT_SRC)
    const fs = this.compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
    if (!vs || !fs) return
    const prog = gl.createProgram()
    if (!prog) return
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog)
      return
    }
    this.gl = gl
    this.program = prog
    this.vao = gl.createVertexArray()
    this.texture = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    const names = [
      'u_backdrop',
      'u_hasBackdrop',
      'u_size',
      'u_winRect',
      'u_radius',
      'u_bezel',
      'u_refract',
      'u_dispersion',
      'u_blur',
      'u_tintColor',
      'u_tintAlpha',
      'u_pointer',
      'u_pointerOn',
      'u_press',
    ]
    for (const n of names) {
      this.loc[n] = gl.getUniformLocation(prog, n)
    }
  }

  private compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const s = gl.createShader(type)
    if (!s) return null
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      gl.deleteShader(s)
      return null
    }
    return s
  }

  public isReady(): boolean {
    return this.gl !== null && this.program !== null
  }

  public uploadBackdrop(frame: BackdropFrame | null): void {
    const gl = this.gl
    if (!gl || !this.texture || !frame) return
    if (frame.version === this.uploadedVersion) return
    this.uploadedVersion = frame.version
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      frame.width,
      frame.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      frame.pixels
    )
    this.hasBackdrop = true
  }

  public draw(u: LiquidGlassUniforms): void {
    const gl = this.gl
    if (!gl || !this.program || !this.vao) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(1, Math.round(u.width * dpr))
    const ch = Math.max(1, Math.round(u.height * dpr))
    if (gl.canvas.width !== cw || gl.canvas.height !== ch) {
      gl.canvas.width = cw
      gl.canvas.height = ch
    }

    gl.viewport(0, 0, cw, ch)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.uniform1i(this.loc.u_backdrop, 0)
    gl.uniform1f(this.loc.u_hasBackdrop, this.hasBackdrop ? 1.0 : 0.0)
    gl.uniform2f(this.loc.u_size, u.width, u.height)
    gl.uniform4f(this.loc.u_winRect, u.winRect[0], u.winRect[1], u.winRect[2], u.winRect[3])
    gl.uniform1f(this.loc.u_radius, u.radius)
    gl.uniform1f(this.loc.u_bezel, u.bezel)
    gl.uniform1f(this.loc.u_refract, u.refract)
    gl.uniform1f(this.loc.u_dispersion, u.dispersion)
    gl.uniform1f(this.loc.u_blur, u.blur)
    gl.uniform3f(this.loc.u_tintColor, u.tintColor[0], u.tintColor[1], u.tintColor[2])
    gl.uniform1f(this.loc.u_tintAlpha, u.tintAlpha)
    gl.uniform2f(this.loc.u_pointer, u.pointerX, u.pointerY)
    gl.uniform1f(this.loc.u_pointerOn, u.pointerOn)
    gl.uniform1f(this.loc.u_press, u.press)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  public destroy(): void {
    const gl = this.gl
    if (!gl) return
    if (this.texture) gl.deleteTexture(this.texture)
    if (this.vao) gl.deleteVertexArray(this.vao)
    if (this.program) gl.deleteProgram(this.program)
    this.gl = null
    this.program = null
    this.vao = null
    this.texture = null
  }
}

export function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  if (clean.length !== 6) return [0.09, 0.1, 0.12]
  const n = Number.parseInt(clean, 16)
  if (!Number.isFinite(n)) return [0.09, 0.1, 0.12]
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}
