/**
 * Pure zero-DOM Canvas2D splash rendering engine.
 * Runs identically in a Web Worker (OffscreenCanvas) or main thread (HTMLCanvasElement).
 */
export const SPLASH_DURATION_SEC = 6.4
export const SPLASH_STORAGE_KEY = 'xilian-theme:splash-played'
export const SPLASH_PORTRAIT_FILE = 'letter-portrait.webp'

export const SPLASH_COVER_FILES = Object.freeze([
  'cover-base.png',
  'sun-flames.png',
  'big-crescent.png',
  'small-crescent.png',
  'star6.png',
])

const SPLASH_STRANDS = [
  [[1402, 294, 1451, 325, 1513, 363, 1563, 310], 14, 0.27, 0.018, 0.24, 0.91],
  [[1427, 306, 1481, 345, 1522, 353, 1584, 303], 3.6, 0.34, 0.057, 0.29, 0.69],
  [[1430, 312, 1477, 348, 1543, 382, 1571, 320], 1.65, 0.24, 0.026, 0.35, 0.54],
  [[1465, 380, 1538, 426, 1553, 499, 1640, 516, 1698, 532, 1727, 627, 1726, 687], 9, 0.067, 0.034, 0.53, 0.65],
  [[1457, 375, 1553, 412, 1554, 470, 1630, 497, 1685, 517, 1737, 568, 1742, 638], 2.9, 0.078, 0.063, 0.61, 0.61],
  [[1422, 429, 1448, 487, 1415, 546, 1371, 574], 3.3, 0.135, 0.13, 0.26, 0.78],
  [[1379, 391, 1373, 471, 1351, 532, 1276, 539], 6.6, 0.161, 0.138, 0.27, 0.78],
  [[1375, 436, 1368, 495, 1335, 560, 1261, 536], 1.65, 0.195, 0.168, 0.29, 0.58],
  [[1338, 329, 1325, 371, 1340, 432, 1302, 506], 2.4, 0.061, 0.129, 0.25, 0.75],
  [[1162, 267, 1204, 353, 1209, 417, 1140, 482], 3.3, 0.061, 0.162, 0.32, 0.61],
  [[1184, 332, 1190, 405, 1189, 449, 1158, 472], 1.55, 0.076, 0.20, 0.29, 0.63],
  [[998, 368, 975, 472, 1033, 568, 1113, 559], 2.3, 0.05, 0.17, 0.36, 0.55],
  [[869, 342, 848, 410, 795, 448, 743, 432], 13, 0.36, 0.199, 0.33, 0.96],
  [[855, 361, 827, 407, 776, 469, 708, 420], 3.8, 0.465, 0.23, 0.39, 0.76],
  [[844, 373, 831, 397, 761, 455, 729, 435], 1.6, 0.295, 0.26, 0.24, 0.62],
  [[864, 366, 837, 450, 768, 437, 719, 515, 706, 531, 702, 541, 702, 559], 5, 0.227, 0.254, 0.44, 0.75],
  [[839, 383, 800, 475, 713, 433, 688, 543], 1.8, 0.283, 0.26, 0.42, 0.65],
  [[852, 406, 814, 507, 692, 535, 627, 582, 570, 623, 539, 702, 448, 698], 13, 0.164, 0.219, 0.68, 0.84],
  [[814, 442, 745, 565, 600, 518, 497, 660, 467, 694, 395, 699, 351, 707], 3.2, 0.157, 0.294, 0.69, 0.70],
  [[827, 424, 795, 542, 632, 514, 562, 630, 504, 733, 432, 666, 361, 714], 1.4, 0.184, 0.28, 0.69, 0.62],
  [[697, 562, 565, 603, 619, 697, 463, 687, 394, 682, 342, 715, 304, 742], 5.7, 0.094, 0.34, 0.62, 0.74],
  [[663, 598, 607, 697, 531, 682, 456, 702, 410, 714, 365, 719, 334, 741], 2, 0.107, 0.389, 0.52, 0.7],
]

const SPLASH_KEYFRAMES = [
  [0, 0, 0], [0.19, 0.060, 0.66], [0.41, 0.279, 1.23], [0.62, 0.534, 1.25],
  [0.81, 0.813, 1.63], [0.94, 0.976, 0.68], [1, 1, 0],
]

// 最新手书精修稿（startup-animation/src/quill-nib.part）：褐紫羽尖墨水「嗨，好久不见！」
export const QUILL_NIB = Object.freeze({ ink: '#614350', scale: 1, weight: 1 })

const QUILL_LINE_OF_INK = [
  [252, 215, 1.03, -0.055, -0.168, 0.0, 0.258, [
    ['M2 39 Q5 35 6 43 L8 62 Q9 67 10 65', '25363'],
    ['M6 41 C13 39 25 33 24 40 Q23 50 20 58', '233762'],
    ['M8 61 Q17 57 25 57', '242'],
    ['M34 11 C36 11 43 16 42 20 Q42 21 38 21', '2672'],
    ['M29 32 C33 32 39 36 37 39 L34 39', '2571'],
    ['M30 62 Q35 62 34 72 Q37 54 48 36', '47621'],
    ['M63 4 Q65 13 45 32', '4731'],
    ['M55 22 Q62 22 76 18 Q91 14 98 15', '24342'],
    ['M58 34 C57 43 52 54 49 67 Q48 71 56 69 Q81 64 97 65', '3664332'],
    ['M55 38 C67 35 88 26 88 34 Q88 58 83 79 Q82 88 78 87 Q73 84 68 78', '2346757821'],
    ['M67 38 Q74 40 73 45', '365'],
    ['M40 56 Q51 55 78 51 Q100 47 108 49', '23432'],
    ['M64 56 Q71 58 70 63', '364'],
  ]],
  [378, 219, 1, -0.02, -0.12, 0.265, 0.302, [
    ['M7 72 C3 72 4 66 8 67 C15 69 10 81 -2 86', '4868841'],
  ]],
  [436, 216, 1.005, -0.043, -0.18, 0.362, 0.533, [
    ['M34 6 C38 1 37 13 31 24 Q23 42 16 53 C13 57 38 63 43 75', '2576543452'],
    ['M0 43 Q4 46 14 43 Q39 34 53 33', '25332'],
    ['M43 34 C42 55 24 78 1 88 Q-5 90 -4 88', '4764211'],
    ['M50 22 Q55 24 65 20 C80 14 92 10 89 17 Q84 27 66 36', '24324732'],
    ['M61 31 C71 35 79 55 74 77 C70 96 62 90 51 78', '245667821'],
    ['M39 55 Q46 56 62 52 Q94 45 108 48', '25332'],
  ]],
  [561, 216, 0.957, -0.073, -0.14, 0.54, 0.644, [
    ['M43 7 Q46 12 38 22 Q23 42 11 48', '37642'],
    ['M34 30 Q42 30 55 25 C68 20 73 19 67 31 C49 64 17 85 -1 89', '2324865421'],
    ['M49 48 C66 58 80 81 98 80 Q105 80 113 76', '234567421'],
  ]],
  [682, 210, 0.918, 0.019, -0.205, 0.651, 0.748, [
    ['M4 22 C14 26 68 9 93 13', '25342'],
    ['M57 17 C56 31 19 62 0 68', '37642'],
    ['M47 37 Q50 44 49 57 L47 85 Q46 93 45 88', '2676431'],
    ['M62 40 Q86 47 94 59 Q96 64 91 62', '236751'],
  ]],
  [781, 207, 1.056, -0.036, -0.158, 0.754, 0.909, [
    ['M21 18 Q25 22 22 51 L21 60', '36642'],
    ['M23 22 C36 20 76 5 75 16 Q75 38 69 58', '23467653'],
    ['M48 30 C52 56 30 82 3 91 Q-8 95 -8 92', '47654321'],
    ['M54 49 C56 59 48 77 57 82 C73 92 122 79 130 66 Q134 58 124 62 Q120 63 118 66', '35567765432211'],
  ]],
  [948, 206, 1, 0.026, -0.164, 0.917, 0.967, [
    ['M12 8 Q14 10 12 23 Q8 43 8 61', '5865432'],
  ]],
  [948, 206, 1, 0.026, -0.164, 0.977, 1, [
    ['M7 76 C5 76 3 82 6 82 Q10 82 9 76 Q8 75 7 78', '687875'],
  ]],
]

/**
 * 纯数学 SVG 路径弧长均匀采样（支持绝对 M / L / H / V / Q / C，零 DOM/SVG 依赖，
 * 可在 Web Worker / OffscreenCanvas 与 Node 单测中无损运行）。
 */
export function sampleSvgPath(d, step = 0.79) {
  const tokens = String(d || '').match(/[MLHVQC]|-?\d*\.?\d+/g) || []
  const raw = []
  let i = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  const pushPt = (x, y) => {
    if (!raw.length || Math.hypot(x - raw[raw.length - 1].x, y - raw[raw.length - 1].y) > 1e-6) {
      raw.push({ x, y })
    }
  }
  const pushLine = (x1, y1) => {
    const segs = Math.max(2, Math.ceil(Math.hypot(x1 - cx, y1 - cy) / 2))
    for (let k = 1; k <= segs; k++) {
      const u = k / segs
      pushPt(cx + (x1 - cx) * u, cy + (y1 - cy) * u)
    }
    cx = x1; cy = y1
  }
  while (i < tokens.length) {
    if (/^[MLHVQC]$/.test(tokens[i])) {
      cmd = tokens[i++]
      continue
    }
    if (cmd === 'M') {
      cx = parseFloat(tokens[i++])
      cy = parseFloat(tokens[i++])
      pushPt(cx, cy)
      cmd = 'L'
    } else if (cmd === 'L') {
      pushLine(parseFloat(tokens[i++]), parseFloat(tokens[i++]))
    } else if (cmd === 'H') {
      pushLine(parseFloat(tokens[i++]), cy)
    } else if (cmd === 'V') {
      pushLine(cx, parseFloat(tokens[i++]))
    } else if (cmd === 'Q') {
      const x1 = parseFloat(tokens[i++]), y1 = parseFloat(tokens[i++])
      const x2 = parseFloat(tokens[i++]), y2 = parseFloat(tokens[i++])
      const approx = Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x2 - x1, y2 - y1)
      const segs = Math.max(8, Math.ceil(approx / 1.5))
      for (let k = 1; k <= segs; k++) {
        const u = k / segs, v = 1 - u
        pushPt(v * v * cx + 2 * v * u * x1 + u * u * x2, v * v * cy + 2 * v * u * y1 + u * u * y2)
      }
      cx = x2; cy = y2
    } else if (cmd === 'C') {
      const x1 = parseFloat(tokens[i++]), y1 = parseFloat(tokens[i++])
      const x2 = parseFloat(tokens[i++]), y2 = parseFloat(tokens[i++])
      const x3 = parseFloat(tokens[i++]), y3 = parseFloat(tokens[i++])
      const approx = Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2)
      const segs = Math.max(12, Math.ceil(approx / 1.5))
      for (let k = 1; k <= segs; k++) {
        const u = k / segs, v = 1 - u
        pushPt(
          v * v * v * cx + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * x3,
          v * v * v * cy + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * y3,
        )
      }
      cx = x3; cy = y3
    } else {
      i++
    }
  }
  if (raw.length < 2) return { points: raw.length ? raw : [{ x: 0, y: 0 }], length: 0 }
  const cum = [0]
  for (let k = 1; k < raw.length; k++) {
    cum.push(cum[k - 1] + Math.hypot(raw[k].x - raw[k - 1].x, raw[k].y - raw[k - 1].y))
  }
  const total = cum[cum.length - 1]
  const n = Math.max(1, Math.ceil(total / step))
  const points = []
  let seg = 1
  for (let k = 0; k <= n; k++) {
    const target = (k * total) / n
    while (seg < cum.length - 1 && cum[seg] < target) seg++
    const d0 = cum[seg - 1], d1 = cum[seg]
    const f = d1 > d0 ? (target - d0) / (d1 - d0) : 0
    points.push({
      x: raw[seg - 1].x + (raw[seg].x - raw[seg - 1].x) * f,
      y: raw[seg - 1].y + (raw[seg].y - raw[seg - 1].y) * f,
    })
  }
  return { points, length: total }
}

export function computeStageTransform(vpW, vpH, stageW = 1200, stageH = 640) {
  const w = Math.max(320, Number(vpW) || stageW)
  const h = Math.max(240, Number(vpH) || stageH)
  const scale = Math.min(w / stageW, h / stageH)
  const offsetX = (w - stageW * scale) * 0.5
  const offsetY = (h - stageH * scale) * 0.5
  return { vpW: w, vpH: h, scale, offsetX, offsetY }
}

export function mapTargetToStage(target, stage) {
  if (!target || !stage || !(stage.scale > 0)) return null
  if (!Number.isFinite(target.cx) || !Number.isFinite(target.cy) || !(target.w > 20) || !(target.h > 20)) return null
  return {
    x: (target.cx - stage.offsetX) / stage.scale,
    y: (target.cy - stage.offsetY) / stage.scale,
    w: target.w / stage.scale,
    h: target.h / stage.scale,
  }
}

export function runSplashEngine(opts = {}) {
  const canvas = opts.canvas
  const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
  if (!ctx) {
    if (typeof opts.onError === 'function') opts.onError('no-2d-context', { status: 'done', error: 'no-2d-context' })
    return { stop() {}, setTarget() {}, resize() {} }
  }
  const images = Array.isArray(opts.images) ? opts.images : []
  const files = images.slice(0, 5)
  const portrait = images[5]
  const Path2DCtor = opts.Path2DCtor || (typeof Path2D === 'function' ? Path2D : null)
  let dpr = Math.min(1.25, Math.max(1, Number(opts.renderScale) || 1))
  let stage = computeStageTransform(opts.vpW || 1200, opts.vpH || 640, 1200, 640)
  let landingTarget = opts.target || null
  const nowMs = typeof opts.nowMs === 'function'
    ? opts.nowMs
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
  const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : nowMs()
  const requestFrame = typeof opts.requestFrame === 'function' ? opts.requestFrame : null
  const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame : null
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : (fn, ms) => setTimeout(fn, ms)
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : (id) => clearTimeout(id)
  const offscreenCanvases = []
  const timers = new Set()
  let stopped = false
  let rafId = 0
  const diag = {
    status: 'playing',
    reason: '',
    error: '',
    loadMs: 0,
    settleMs: 0,
    frames: 0,
    avgFrameMs: 0,
    maxFrameMs: 0,
    maxRafGapMs: 0,
    jankFrames: 0,
  }
  const later = (fn, delay) => {
    const id = setTimer(() => { timers.delete(id); if (!stopped) fn() }, Math.max(0, delay))
    timers.add(id)
    return id
  }
  const design = (w, h) => {
    const a = opts.createCanvas(w, h)
    offscreenCanvases.push(a)
    return a
  }
  const sheet = design(1800, 960)
  const book = design(556, 750)
  const b = book.getContext('2d')
  const sc = sheet.getContext('2d')
  // 256x256 轻量平铺纸纹（原 900x480 + 16000 次独立 stroke 会在启动首帧卡顿 ~120ms）
  const rag = design(256, 256)
  const shadow = design(820, 480)
  const lining = design(778, 1050)
  const plainLining = design(778, 1050)
  const binding = design(556, 750)

  const { PI, sin, cos, pow, abs, exp } = Math
  const T = PI * 2
  const cap = (x) => Math.min(1, Math.max(0, x))
  const s = (x) => { const v = cap(x); return v * v * (3 - 2 * v) }
  const mix = (a, z, f) => a + (z - a) * f
  const duration = SPLASH_DURATION_SEC
  const stats = { speed: 1, breeze: 1 }
  const air = { x: -1, y: -0.30 }

  let t = 0
  let last = 0
  let c = ctx
  let counter = 2102
  const r = () => (((counter = Math.imul(1664525, counter) + 1013904223 >>> 0)) / 4294967296)
  const ease = (a, z) => s((t - a) / (z - a))

  function layer(alpha, draw) {
    if (!(alpha > 0)) return
    c.save()
    c.globalAlpha *= cap(alpha)
    draw()
    c.restore()
  }
  function fill(x, y, w, h, color) { c.fillStyle = color; c.fillRect(x, y, w, h) }
  // 零 shadowBlur 柔和投影（Chromium Skia 下每帧 shadowBlur=45..70 会触发昂贵高斯模糊导致掉帧）
  function softShadowRect(x, y, w, h, ox, oy, blur, rgb, alpha) {
    if (!(alpha > 0.002) || w <= 0 || h <= 0) return
    const b0 = Math.max(2, blur * 0.45)
    const b1 = Math.max(4, blur * 0.85)
    c.fillStyle = `rgba(${rgb},${(alpha * 0.42).toFixed(3)})`
    c.fillRect(x + ox - b1 * 0.35, y + oy - b1 * 0.25, w + b1 * 0.7, h + b1 * 0.65)
    c.fillStyle = `rgba(${rgb},${(alpha * 0.62).toFixed(3)})`
    c.fillRect(x + ox - b0 * 0.28, y + oy - b0 * 0.2, w + b0 * 0.56, h + b0 * 0.5)
  }
  let ragPattern = null
  let sheetHasContent = false
  let sheetFinalized = false
  function gl(x, y, w, h, col) {
    c.save()
    c.translate(x, y)
    c.scale(w, h)
    const g = c.createRadialGradient(0, 0, 0, 0, 0, 1)
    g.addColorStop(0, col)
    g.addColorStop(1, col.slice(0, 7) + '00')
    fill(-1, -1, 2, 2, g)
    c.restore()
  }
  function oval(x, y, w, h, col, line = 0) {
    c.beginPath()
    c.ellipse(x, y, w, h, 0, 0, T)
    if (line) { c.strokeStyle = col; c.lineWidth = line; c.stroke() }
    else { c.fillStyle = col; c.fill() }
  }
  function spark(x, y, a, col) {
    c.save()
    c.translate(x, y)
    c.scale(a * 0.82, a)
    c.fillStyle = col
    c.beginPath()
    c.moveTo(0, -1)
    for (let i = 0; i < 4; i++) { c.quadraticCurveTo(0.13, -0.13, 1, 0); c.rotate(PI / 2) }
    c.fill()
    c.restore()
  }
  function grad(x, y, u, v, ...cols) {
    const g = c.createLinearGradient(x, y, u, v)
    cols.forEach((k, i) => g.addColorStop(i / (cols.length - 1), k))
    return g
  }

  let quillRuns = null
  function traceQuill([d, profile], index) {
    const { points, length } = sampleSvgPath(d, 0.79)
    const n = points.length - 1
    const edge = points.map(({ x, y }, i) => {
      const a = points[Math.max(i - 1, 0)]
      const bPt = points[Math.min(n, i + 1)]
      const angle = Math.atan2(bPt.y - a.y, bPt.x - a.x)
      const dx = -sin(angle)
      const dy = cos(angle)
      const u = n > 0 ? i / n : 0
      const h = u * (profile.length - 1)
      const k = Math.min(Math.floor(h), profile.length - 2)
      const load = mix(+profile[k], +profile[k + 1], s(h - k))
      const wobble = 0.13 * sin(i * 0.29 + index) + 0.18 * sin(i * 0.083 + index * 3)
      const radius = (0.42 + 0.305 * load) * (0.83 + 0.21 * abs(cos(angle + 0.7))) + 0.047 * sin(i * 1.31 + index)
      return [x + wobble * dx, y + wobble * dy, radius * dx, radius * dy]
    })
    return { edge, cost: 10 + pow(length, 0.91), index }
  }
  function lettering() {
    let serial = 0
    quillRuns = QUILL_LINE_OF_INK.map(([x, y, k, angle, shear, from, to, curves]) => {
      const strokes = curves.map((pair) => traceQuill(pair, serial++))
      return { x, y, k, angle, shear, from, to, strokes, total: strokes.reduce((sum, st) => sum + st.cost + 6, 0) - 6 }
    })
  }
  function drawInk({ edge, index }, portion) {
    if (portion <= 0) return
    const n = edge.length - 1
    const m = Math.min(n, Math.ceil(portion * n))
    const w = QUILL_NIB.weight
    const tip = edge[m]
    const start = edge[0]
    const [x0, y0] = start
    const [x1, y1] = edge[n]
    const gradient = c.createLinearGradient(x0, y0, x1, y1)
    const ink = QUILL_NIB.ink
    gradient.addColorStop(0, ink + 'fb')
    gradient.addColorStop(0.26, ink + 'ec')
    gradient.addColorStop(0.72, ink + (index % 3 === 0 ? 'c5' : 'dc'))
    gradient.addColorStop(1, ink + 'ee')
    c.beginPath()
    for (let i = 0; i <= m; i++) { const [x, y, dx, dy] = edge[i]; c.lineTo(x + dx * w, y + dy * w) }
    for (let i = m; i >= 0; i--) { const [x, y, dx, dy] = edge[i]; c.lineTo(x - dx * w, y - dy * w) }
    c.closePath()
    c.fillStyle = gradient
    c.fill()
    c.lineWidth = 0.52 * w
    c.strokeStyle = ink + '70'
    c.lineJoin = 'round'
    c.stroke()
    const pool = (point, f) => {
      const [px, py, dx, dy] = point
      const rad = Math.hypot(dx, dy) * f * w
      oval(px, py, rad, rad * 0.93, ink + 'cc')
    }
    pool(start, 0.79)
    pool(tip, m === n ? 0.8 : 1.07)
  }

  function surface() {
    counter = 921
    c = rag.getContext('2d')
    const rw = rag.width
    const rh = rag.height
    const im = c.createImageData(rw, rh)
    for (let i = 0; i < im.data.length; i += 4) {
      const v = 122 + 85 * (r() + r() + r() - 1.5)
      im.data[i] = im.data[i + 1] = im.data[i + 2] = v
      im.data[i + 3] = 255
    }
    c.putImageData(im, 0, 0)
    c.lineWidth = 0.5
    for (const [style, count] of [['#fffef987', 1100], ['#35292165', 1100]]) {
      c.beginPath()
      for (let i = 0; i < count; i++) {
        const x = r() * rw
        const y = r() * rh
        c.moveTo(x, y)
        c.lineTo(x + 6 * r() - 3, y + 5 * r() - 2.5)
      }
      c.strokeStyle = style
      c.stroke()
    }
    c = shadow.getContext('2d')
    function twig(x, y, a, len, depth) {
      const X = x + len * cos(a)
      const Y = y + len * sin(a)
      c.beginPath()
      c.moveTo(x, y)
      c.quadraticCurveTo((x + X) / 2 + 6, (y + Y) / 2 + 13, X, Y)
      c.lineWidth = depth * 2.5
      c.strokeStyle = '#382e35'
      c.stroke()
      if (depth > 1) {
        twig(X, Y, a - 0.08 + r() * 0.35, len * 0.78, depth - 1)
        twig(X, Y, a + 0.48 + r() * 0.32, len * 0.62, depth - 1)
        twig(X, Y, a - 0.56 - r() * 0.24, len * 0.65, depth - 1)
      } else {
        for (let i = 0; i < 4; i++) {
          c.save()
          c.translate(X, Y)
          c.rotate(a - 1.6 + i * 0.9 + r() * 0.4)
          c.scale(0.4 + r() * 0.8, 0.55 + r() * 0.75)
          c.beginPath()
          c.moveTo(0, 0)
          c.bezierCurveTo(30, -17, 50, -14, 75, 5)
          c.quadraticCurveTo(42, 22, 0, 0)
          c.fillStyle = '#382e35'
          c.fill()
          c.restore()
        }
      }
    }
    twig(866, -86, 2.6, 156, 4)
    twig(875, 205, 3.39, 94, 3)
    twig(535, -100, 2.21, 62, 3)
    const tmp = design(820, 480)
    const u = tmp.getContext('2d')
    u.filter = 'blur(9px)'
    u.drawImage(shadow, 0, 0)
    c.clearRect(0, 0, 820, 480)
    c.drawImage(tmp, 0, 0)
    c = ctx
  }

  function flyleaf() {
    c = lining.getContext('2d')
    c.scale(1.4, 1.4)
    fill(0, 0, 556, 750, '#3b3952')
    fill(5, 5, 551, 740, '#ab865c')
    fill(7, 7, 549, 736, '#575069')
    fill(13, 14, 550, 722, grad(0, 30, 556, 0, '#e7d9c7', '#fffaf1', '#f5eee3', '#e8dfd4', '#b7a69a'))
    fill(468, 14, 88, 722, grad(468, 0, 556, 0, '#fffdf000', '#fffdf15e', '#54433732', '#26152661'))
    layer(0.076, () => { c.fillStyle = c.createPattern(rag, 'repeat'); c.fillRect(13, 14, 550, 722) })
    plainLining.getContext('2d').drawImage(lining, 0, 0)
    const gilt = grad(49, 45, 466, 709, '#a68454', '#dfc49a', '#b89463', '#e7cb8c', '#a98462')
    c.strokeStyle = gilt
    c.lineWidth = 1
    c.strokeRect(35, 39, 473, 672)
    c.lineWidth = 0.6
    c.strokeRect(41, 45, 461, 660)
    for (const x of [41, 502]) {
      for (const y of [45, 705]) {
        c.save()
        c.translate(x, y)
        c.scale(x === 41 ? 1 : -1, y === 45 ? 1 : -1)
        c.beginPath()
        c.arc(0, 0, 32, 0, PI / 2)
        c.strokeStyle = '#bd995d'
        c.stroke()
        spark(13, 13, 9, '#b8915c')
        c.restore()
      }
    }
    c.save()
    c.translate(271, 375)
    const gold = grad(-120, 0, 120, 0, '#997446', '#c9a269', '#b69058', '#f1ce81', '#a87c46')
    for (const rad of [76, 81, 100]) oval(0, 0, rad, rad, gold, 1.2)
    for (let i = 0; i < 12; i++) {
      c.rotate(PI / 6)
      oval(0, 90, 2, 2, gold)
      spark(0, 100, i % 3 === 0 ? 13 : 6, '#b48d53')
      c.beginPath()
      c.moveTo(0, -79)
      c.bezierCurveTo(-22, -52, -18, -14, 0, 0)
      c.bezierCurveTo(18, -14, 22, -52, 0, -79)
      c.strokeStyle = gold
      c.lineWidth = 1
      c.stroke()
    }
    spark(0, 0, 74, '#fffbf0')
    spark(0, 0, 57, '#b38b4e')
    spark(0, 0, 31, '#f8edcc')
    for (const dir of [-1, 1]) {
      fill(-0.6, dir * 123, 1.2, dir * 37, '#cfaf73')
      spark(0, dir * 176, 8, '#bc9863')
    }
    c.restore()
    c = ctx
  }

  function bindCover() {
    const g = binding.getContext('2d')
    const cloth = g.createLinearGradient(0, 0, 556, 0)
    for (const [p, v] of [[0, '#494258'], [0.018, '#898190'], [0.045, '#615b6c'], [0.3, '#89847c'], [0.77, '#777274'], [0.98, '#6e6674'], [1, '#4e495e']]) {
      cloth.addColorStop(p, v)
    }
    g.fillStyle = cloth
    g.fillRect(0, 0, 556, 750)
    const foil = g.createLinearGradient(0, 0, 556, 0)
    for (const [p, v] of [[0, '#73644f'], [0.24, '#ded1a9'], [0.57, '#ae9f7f'], [0.85, '#f1e3bb'], [1, '#84745d']]) {
      foil.addColorStop(p, v)
    }
    g.fillStyle = foil
    for (const y of [4, 10, 737, 745]) g.fillRect(3, y, 550, 1.7)
    g.drawImage(files[0], 0, 0, 556, 750)
  }

  function front() {
    b.drawImage(binding, 0, 0)
    function item(j, x, y, n, period) {
      b.save()
      b.translate(x, y)
      b.rotate(t * duration * T / period)
      b.drawImage(files[j], -n / 2, -n / 2, n, n)
      b.restore()
    }
    item(1, 277, 375, 304, 18)
    item(2, 277, 375, 248, 26)
    item(3, 182, 265, 120, 68)
    item(4, 362, 439, 120, -12)
    for (let i = 0; i < 54; i++) {
      const a = i * T / 54 + t * duration * T / 42
      b.fillStyle = '#eefaff'
      b.beginPath()
      b.arc(277 + 139 * cos(a), 375 + 139 * sin(a), i % 3 ? 1.38 : 2.75, 0, T)
      b.fill()
    }
  }

  function pageImage() {
    const p = cap((t - 0.338) / 0.188)
    if (p <= 0 || !quillRuns) return
    if (p >= 1 && sheetFinalized) return
    c = sc
    c.setTransform(1.5, 0, 0, 1.5, 0, 0)
    c.clearRect(0, 0, 1200, 640)
    c.save()
    c.translate(590, 264)
    c.rotate(-0.023)
    c.scale(QUILL_NIB.scale, QUILL_NIB.scale)
    c.translate(-592, -256)
    for (const run of quillRuns) {
      if (p <= run.from) break
      c.save()
      c.translate(run.x, run.y)
      c.rotate(run.angle)
      c.transform(run.k, 0, run.shear * run.k, run.k, 0, 0)
      let left = cap((p - run.from) / (run.to - run.from)) * run.total
      for (const stroke of run.strokes) {
        const f = cap(left / stroke.cost)
        drawInk(stroke, 0.59 * f + 0.41 * s(f))
        left -= stroke.cost + 6
        if (left <= 0) break
      }
      c.restore()
    }
    c.restore()
    if (p >= 1) sheetFinalized = true
    sheetHasContent = true
    c = ctx
  }

  const locks = SPLASH_STRANDS.map(([pts, width, amount, delay, travel, opacity], j) => {
    const rest = []
    const segSamples = 12
    const n = segSamples * (pts.length - 2) / 6
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i / segSamples) * 6
      const u = (i % segSamples + 0.5) / segSamples
      const v = 1 - u
      const d = (k) => 3 * (v * v * (pts[k + 2] - pts[k]) + 2 * v * u * (pts[k + 4] - pts[k + 2]) + u * u * (pts[k + 6] - pts[k + 4])) / segSamples
      const x = d(a)
      const y = d(a + 1)
      const fraction = (i + 0.5) / n
      const z = Math.hypot(x, y) * (0.36 + 0.12 * sin(5 * fraction + j * 0.61))
      rest.push({ x, y, z, len: Math.hypot(x, y, z) })
    }
    return { pts, width, amount, delay, travel, opacity, rest, j }
  })

  function gustTime(q) { return s(q / 0.57) * (1 - s((q - 0.57) / 0.87)) }
  function hairShape(lock, timeSec) {
    const { pts, amount, delay, travel, rest, j, width } = lock
    let x = pts[0]
    let y = pts[1]
    const path = []
    const n = rest.length
    for (let i = 0; i <= n; i++) {
      const u = i / n
      const seg = rest[Math.min(i, n - 1)]
      const q = timeSec - delay - travel * 0.76 * u
      const gust = gustTime(q)
      const load = amount * stats.breeze * s(u * 1.72) * gust * (1.22 + 0.11 * cos(5 * u + 0.23 * j))
      const along = (seg.x * air.x + seg.y * air.y) / seg.len
      const k = 1 - load * along
      const dx = k * seg.x + load * seg.len * air.x
      const dy = k * seg.y + load * seg.len * air.y
      const scale = seg.len / Math.hypot(dx, dy, k * seg.z)
      const angle = Math.atan2(dy, dx)
      const breadth = width * pow(Math.max(0, sin(PI * pow(u, 0.97))), 0.86) * 0.52 * (1 - 0.24 * u)
      path.push({ x, y, dx: -sin(angle) * breadth, dy: cos(angle) * breadth })
      x += dx * scale
      y += dy * scale
    }
    return path
  }

  function breeze(q) {
    const fade = 1 - s((q - 1.77) / 0.68)
    if (fade <= 0 || stats.breeze === 0 || !Path2DCtor) return
    for (const lock of locks) {
      const p = hairShape(lock, q)
      const end = p[p.length - 1]
      const start = p[0]
      const path = new Path2DCtor()
      for (const v of p) path.lineTo(v.x + v.dx, v.y + v.dy)
      for (let i = p.length - 1; i >= 0; i--) { const v = p[i]; path.lineTo(v.x - v.dx, v.y - v.dy) }
      path.closePath()
      layer(fade * lock.opacity, () => {
        c.fillStyle = grad(start.x, start.y, end.x, end.y, '#d5939554', '#e6a7aa', '#f4babb', '#efb2af', '#f6b4aa')
        c.fill(path)
        c.strokeStyle = grad(start.x, start.y, end.x, end.y, '#904d4b00', '#9d5f5e96', '#ac6668bf', '#a15857ad')
        c.lineWidth = lock.width > 4 ? 0.85 : 0.56
        c.stroke(path)
        if (lock.width > 3) {
          c.beginPath()
          for (const v of p) c.lineTo(v.x - v.dx * 0.55, v.y - v.dy * 0.55)
          c.strokeStyle = '#fff2df9c'
          c.lineWidth = 0.79
          c.stroke()
        }
      })
    }
  }

  function blinkAt(q) { return s((q - 0.625) / 0.105) * (1 - s((q - 0.776) / 0.184)) }
  function eyelid(x, y, a, k, f) {
    if (!Path2DCtor) return
    layer(1, () => {
      c.translate(x, y)
      c.rotate(a)
      c.scale(k, 1)
      const top = new Path2DCtor('M-51 7 Q-45 -28 0 -28 Q38 -28 65 -6 Q50 2 32 16 Q5 24 -27 16Z')
      const center = mix(-24, 20, f)
      const line = new Path2DCtor()
      line.moveTo(-48, 5)
      line.bezierCurveTo(-30, center, 21, center + 6, 56, -3)
      layer(1, () => {
        c.clip(top)
        const skin = new Path2DCtor(line)
        skin.lineTo(65, -33)
        skin.lineTo(-58, -33)
        skin.closePath()
        c.fillStyle = grad(-49, 0, 60, 0, '#efc4b870', '#f9dfce', '#fbe2d4', '#f9dac8', '#efc5b7d5', '#e9bca98a')
        c.globalAlpha = cap(f * 5)
        c.fill(skin)
        if (ragPattern) layer(0.05, () => { c.clip(skin); c.fillStyle = ragPattern; c.fillRect(-55, -40, 132, 70) })
        layer(f, () => {
          c.lineWidth = 0.85
          c.strokeStyle = '#bf857774'
          c.beginPath()
          c.moveTo(-34, -6)
          c.quadraticCurveTo(4, -23, 34, -9)
          c.stroke()
        })
      })
      layer(cap(f * 5), () => {
        c.strokeStyle = '#d5947c47'
        c.lineWidth = 7
        c.stroke(line)
        c.fillStyle = grad(-48, 0, 59, 0, '#9c675a22', '#965e50', '#704749', '#754d4d', '#82514d', '#a26d5d85')
        line.bezierCurveTo(24, center + 15, -26, center + 4, -48, 5)
        c.fill(line)
        c.lineWidth = 0.92
        c.strokeStyle = '#744047a4'
        c.stroke(line)
        for (let i = 0; i < 3; i++) {
          const ly = mix(-11, 10, f) - i * 2
          c.beginPath()
          c.moveTo(36 + i * 4, ly)
          c.quadraticCurveTo(44 + i * 5, ly + 1, 49 + i * 5, ly - 3)
          c.stroke()
        }
      })
    })
  }

  const seed = (value) => () => (((value = Math.imul(1664525, value) + 1013904223 >>> 0)) / 4294967296)
  function photo() {
    const q = t * duration
    layer(1, () => {
      c.translate(590, 139)
      c.rotate(-0.062 * ease(0.17, 0.373))
      c.scale(0.732, 0.732)
      c.translate(-600, -300)
      softShadowRect(-32, -32, 1264, 690, 0, 13, 19, '71,39,50', 0.34)
      fill(-32, -32, 1264, 690, '#fffdf7')
      layer(1, () => {
        c.beginPath()
        c.rect(0, 0, 1200, 600)
        c.clip()
        c.scale(1200 / 1774, 1200 / 1774)
        c.drawImage(portrait, 0, 0, 1774, 887)
        const blink = blinkAt(q)
        if (blink > 0) {
          eyelid(1086, 504, -0.323, -1, blink)
          eyelid(1260, 444, -0.323, 1.02, blink)
        }
        breeze(q)
        const wind = cap(q / 3.75)
        layer(1 - ease(0.31, 0.56), () => {
          c.translate(2270 - 3100 * wind, 0)
          fill(-750, 0, 1500, 887, grad(-750, 0, 510, 540, '#fff2d800', '#fff2d810', '#fff8e947', '#fff3d514', '#ffefcc00'))
        })
        layer(0.13 * (1 - ease(0.10, 0.37)), () => {
          c.save()
          c.translate(590 - 160 * wind, 290 - 34 * wind)
          c.scale(-1.3, 1.25)
          c.drawImage(shadow, 0, 0)
          c.restore()
        })
        layer(1 - ease(0.27, 0.48), () => {
          const next = seed(118)
          for (let i = 0; i < 9; i++) {
            const startX = next() * 970 + 42
            const speed = 24 + next() * 27
            const drift = stats.breeze * speed * (0.3 * q + 0.86 * s((q - 0.18) / 1.24))
            const x = startX + air.x * drift
            const y = next() * 810 + 40 + air.y * drift + sin(i + q * 1.1) * 3
            const size = 1 + next() * 2.6
            layer(0.5 + 0.45 * sin(i + q * 2.5), () => {
              gl(x, y, 5 * size, 4 * size, '#fff4cd96')
              oval(x, y, size, size * 0.92, '#fffdf3')
            })
          }
        })
      })
      for (const k of [0, 1]) {
        layer(ease(0.204, 0.32), () => {
          c.translate(k ? 1142 : 51, k ? 594 : -4)
          c.rotate(-0.77)
          fill(-151, -36, 302, 72, '#e6d6b5b5')
          for (let j = -149; j < 150; j += 5) fill(j, -36, 0.9, 72, '#fffbee46')
        })
      }
    })
  }

  function pageBlock(w, h, zoom, closed, occluded) {
    const board = w * 0.019
    const depth = zoom * mix(12, w * 0.025, closed)
    const W = w - board
    softShadowRect(0, -h / 2, w, h + depth, 9 * zoom * (1 - closed), zoom * (18 - 5 * closed), zoom * (45 - 6 * closed), '48,36,63', 0.28)
    fill(0, -h / 2, w, h + depth, '#38324b')
    fill(0, h / 2 - board, w, depth + board, grad(0, h / 2, 0, h / 2 + depth + 0.1, '#6b6170', '#5a5365', '#534b61'))
    const bottom = h / 2 + depth * 0.73
    fill(w * 0.009, h / 2 - board, W, bottom - h / 2 + board, grad(0, h / 2 - board, 0, bottom, '#c3a680', '#efdbb6', '#b9a085', '#f6ebcf', '#c8ad81', '#ead8b4', '#ab916f'))
    if (occluded) return
    fill(0, -h / 2 + board, W, h - board * 2, grad(0, 0, W, 0, '#d6c8b9', '#faf6f0', '#fffdf8', '#f9f5ee', '#f5efe6'))
    fill(0, -h / 2 + board, W * 0.16, h - board * 2, grad(0, 0, W * 0.16, 0, '#291a2b77', '#9a837e44', '#fffef894', '#fffbf700'))
    fill(W - 6, -h / 2 + board, 6, h - 2 * board, grad(W - 6, 0, W, 0, '#a68e6233', '#fff7de', '#b4a276'))
    layer(1, () => {
      c.beginPath()
      c.rect(0, -h / 2 + board, W, h - 2 * board)
      c.clip()
      c.scale(w / 1200, w / 1200)
      c.translate(0, -320)
      if (ragPattern) layer(0.087, () => { c.fillStyle = ragPattern; c.fillRect(0, -512, 1200, 1675) })
      layer(0.097, () => { c.translate(465 + 18 * sin(t * 4.2), -33 + 8 * cos(t * 5.3) - zoom * 543); c.rotate(0.046 * sin(5.5 * t)); c.drawImage(shadow, 0, 0) })
      layer(0.09, () => { c.translate(462, 710 + zoom * 456); c.rotate(PI - 0.06 * cos(t * 7)); c.drawImage(shadow, 0, 0, 588, 390) })
      photo()
      if (sheetHasContent) c.drawImage(sheet, 0, 267, 1200, 640)
      for (const j of [0, 1]) {
        const y = j ? 988 : -365
        fill(524, y, 52, 1.3, '#b89765')
        fill(624, y, 52, 1.3, '#b89765')
        spark(600, y, 12, '#bb976b')
      }
    })
  }

  function swing(u) {
    if (u <= 0) return 0
    if (u >= 1) return 1
    let i = 1
    while (SPLASH_KEYFRAMES[i][0] < u) i++
    const [a, v0, s0] = SPLASH_KEYFRAMES[i - 1]
    const [x, v1, s1] = SPLASH_KEYFRAMES[i]
    const dt = x - a
    const q = (u - a) / dt
    return v0 + (v1 - v0) * q * q * (3 - 2 * q) + dt * q * (1 - q) * (s0 * (1 - q) - s1 * q)
  }

  function pathQuad(a, p2) {
    c.beginPath()
    c.moveTo(a.x, a.top)
    c.lineTo(p2.x, p2.top)
    c.lineTo(p2.x, p2.low)
    c.lineTo(a.x, a.low)
    c.closePath()
  }

  function leaf(w, h, theta, bend, order, pitch) {
    const m = 22
    const steps = []
    const len = w / m
    let x = 0
    let z = 0
    for (let i = 0; i <= m; i++) {
      const u = i / m
      if (i) {
        const v = u - 0.5 / m
        const ang = theta + bend * (1.8 * v - 0.78 + 0.15 * sin(PI * v))
        x += len * cos(ang)
        z += len * sin(ang)
      }
      const ratio = 1 / (1 - z / 2990)
      const dy = -z * pitch * ratio + order * 1.2 * sin(theta) * u
      steps.push({ x: x * ratio, top: dy - h * ratio / 2, low: dy + h * ratio / 2, z, u })
    }
    return steps
  }

  function paperLeaf(points, order, theta) {
    const end = points[points.length - 1]
    const depth = sin(theta)
    const edgeColor = ['#826248', '#927059', '#a48265'][order]
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]
      const p2 = points[i]
      const k = (a.u + p2.u) * 0.5
      const side = p2.x > a.x ? 1 : -1
      const width = p2.x - a.x
      if (abs(width) < 0.005) continue
      const shade = cap(0.08 + 0.17 * depth + 0.29 * exp(-k * 9) + 0.17 * (1 + sin(PI * (k * 1.7 + 0.3 * order) + theta * 1.3)) - 0.08 * side)
      const lit = cap(0.11 + shade * 0.62)
      const tone = (d) => Math.round(255 - (255 - d) * lit)
      const d = { x: p2.x + 0.5 * side, top: p2.top, low: p2.low }
      pathQuad(a, d)
      c.fillStyle = `rgb(${tone(225)},${tone(204)},${tone(177)})`
      c.fill()
      if (order === 2 && side < 0) {
        const src = lining.width * 0.976
        const slices = Math.min(4, Math.max(1, Math.ceil(abs(width) / 6)))
        for (let j = 0; j < slices; j++) {
          const u = (j + 0.5) / slices
          const left = (1 - mix(a.u, p2.u, (j + 1) / slices)) * src + lining.width * 0.024
          c.drawImage(lining, left, 19, src * (p2.u - a.u) / slices, 1012, a.x + width * (j + 1) / slices, mix(a.top, p2.top, u), -width / slices + 0.35, mix(a.low - a.top, p2.low - p2.top, u))
        }
        c.fillStyle = `rgba(64,39,56,${0.115 * depth * (0.68 + 0.32 * sin(k * PI))})`
        c.fill()
      }
    }
    for (const edge of ['top', 'low']) {
      c.beginPath()
      for (const p of points) c.lineTo(p.x, p[edge])
      c.strokeStyle = edge === 'low' ? edgeColor : '#f8eddd'
      c.lineWidth = 1.1
      c.stroke()
    }
    c.beginPath()
    c.moveTo(end.x, end.top)
    c.lineTo(end.x, end.low)
    c.lineWidth = 1.7
    c.strokeStyle = edgeColor
    c.stroke()
    c.translate(0.7, 0)
    c.lineWidth = 0.8
    c.strokeStyle = '#fffbed'
    c.stroke()
  }

  function cast(w, h, points, strength) {
    const end = points[points.length - 1]
    const x = end.x
    const z = end.z
    const far = Math.min(w * 1.75, Math.max(0, x + 0.37 * z))
    if (far < 0.2 || strength <= 0) return
    layer(strength, () => {
      c.beginPath()
      c.rect(0, -h / 2, w, h)
      c.clip()
      const reach = Math.max(2, 0.18 * z + 6)
      fill(0, -h / 2, far + reach, h, grad(0, 0, far + reach, 0, '#251d365e', '#35203a41', '#35203a37', '#30183227', '#351f3600'))
      fill(far - reach, -h / 2, reach * 2, h, grad(far - reach, 0, far + reach, 0, '#2a1d3800', '#2a1d3815', '#2a1d3830', '#2a1d3812', '#2a1d3800'))
    })
  }

  function boardFace(w, h, angle, pitch) {
    const a = sin(angle)
    const inside = angle > PI * 0.5
    const scale = 1 / (1 - w * a / 2990)
    const tip = w * cos(angle) * scale
    const dy = -w * a * pitch * scale
    const top = dy - h * scale / 2
    const low = dy + h * scale / 2
    const depth = 7.8 * a * w / 355
    const A = { x: 0, top: -h / 2, low: h / 2 }
    const B = { x: tip, top, low }
    if (inside && tip < 0) {
      softShadowRect(tip * 0.99, -h / 2, -tip * 0.99, h, 12 * a, 12 + 22 * a, 20 + 50 * a, '35,23,46', 0.2 - 0.105 * a)
      fill(tip * 0.99, -h / 2, -tip * 0.99, h, '#61516a')
    }
    const face = inside ? plainLining : book
    if (!inside) front()
    if (abs(tip) > 0.12) {
      layer(1, () => {
        const flat = 1 - s((a - 0.042) / 0.08)
        if (flat > 0) {
          layer(1, () => {
            c.transform(1, dy / tip, 0, 1 + (scale - 1) * 0.5, 0, 0)
            c.drawImage(face, inside ? tip : 0, -h / 2, abs(tip), h)
          })
        }
        if (flat === 1) return
        c.globalAlpha *= 1 - flat
        pathQuad(A, B)
        c.clip()
        const n = Math.min(48, Math.max(2, Math.ceil(abs(tip) / 5)))
        const dx = abs(tip) / n
        for (let i = 0; i < n; i++) {
          const f = i / n
          const g = (i + 1) / n
          const mid = (f + g) * 0.5
          const u = f / (scale - (scale - 1) * f)
          const v = g / (scale - (scale - 1) * g)
          const height = h * mix(1, scale, mid)
          c.drawImage(face, (inside ? 1 - v : u) * face.width, 0, (v - u) * face.width, face.height, inside ? tip * g : tip * f, dy * mid - height * 0.5, dx + 0.38, height)
        }
        const start = inside ? tip : 0
        const span = abs(tip)
        layer(a, () => {
          fill(start, top, span, low - top, grad(start, top, start + span, top + 40, '#2516325e', '#45344f20', '#2616304d'))
          const lx = start + span * (1.15 - 0.95 * a)
          fill(start, top, span, low - top, grad(lx - 0.32 * span, top, lx + 0.18 * span, low, '#fff3d600', '#fff5db18', '#fff7d654', '#fff4dc00'))
        })
      })
    }
    if (depth > 0.01) {
      pathQuad({ x: tip - depth, top: top + depth * 0.2, low: low + depth * 0.2 }, B)
      c.fillStyle = grad(tip - depth, 0, tip, 0, '#292444', '#9a784e', '#f6e2ae', '#987240', '#332c4f')
      c.fill()
    }
  }

  function fold(w, h, u, settled, pitch) {
    const sw = swing(u)
    const rebound = cap((u - 1) / 0.175)
    const theta = PI * (1 - sw) + 0.036 * pow(sin(PI * rebound), 2) * (1 - 0.55 * rebound)
    if (u <= 0 || u >= 1) {
      boardFace(w, h, theta, pitch)
      if (u <= 0) c.drawImage(lining, -w, -h / 2, w, h)
      return
    }
    const loose = []
    for (let i = 0; i < 3; i++) {
      const lag = [0.018, 0.05, 0.078][i]
      const lead = [0.065, 0.161, 0.307][i]
      const p = cap((u - lag) / (1 - lag - 0.026 * i))
      const tension = pow(sin(PI * p), 1.1)
      const gap = (lead + 0.055 * sin(p * PI)) * tension
      const phase = Math.max(0, theta - gap)
      const bend = Math.min(phase * 0.68, gap * 1.1) * (1.04 - 0.19 * cos(T * p))
      const curve = leaf(w * (0.978 - i * 0.004), h * (0.965 - i * 0.004), phase, bend, i, pitch)
      loose.push({ curve, phase, opacity: 1 - s((u - 0.924) / 0.073) })
    }
    cast(w, h, loose[2].curve, 0.55 * sin(PI * sw))
    cast(w, h, leaf(w, h, theta, 0, 0, pitch), 0.94 * s(u / 0.22))
    const pages = () => {
      for (const i of (theta >= PI / 2 ? [0, 1, 2] : [2, 1, 0])) {
        const { curve, phase, opacity } = loose[i]
        layer(opacity, () => paperLeaf(curve, i, phase))
      }
    }
    if (theta >= PI / 2) {
      boardFace(w, h, theta, pitch)
      pages()
    } else {
      pages()
      boardFace(w, h, theta, pitch)
    }
  }

  let glideT = 0
  let gliding = false
  function renderPaper() {
    const zoom = ease(0.564, 0.736)
    const pull = ease(0.162, 0.374)
    const u = (t - 0.687) / 0.213
    const turn = swing(u)
    const rise = sin(PI * turn)
    const contact = Math.max(0, (t - 0.900) * duration)
    const settle = ease(0.842, 0.997)
    const flt = ease(0.908, 0.996)
    const follow = 0.64 * ease(0.737, 0.862) + 0.36 * ease(0.774, 0.907)
    const width = mix(1850 - 36 * ease(0, 0.205), 942, pull)
    const drift = ease(0.668, 0.937)
    const baseW = width * pow(376 / 942, zoom) - 24 * drift - 95 * settle
    const baseH = 750 * baseW / 556
    const land = exp(-contact * 12) * sin(26 * contact)
    const baseY = mix(320 - 86 * pull + 181 * width / 1200, 320, zoom) - 20 * settle + 8 * rise + 5.5 * land
    // 两段式落位：前 6.4s 书先稳稳落定在视口正中央；若检测到欢迎页，再顺滑移向真实欢迎页书本位置。
    const stageTarget = gliding ? mapTargetToStage(landingTarget, stage) : null
    const handoff = stageTarget ? s(glideT) : 0
    const w = stageTarget ? mix(baseW, stageTarget.w, handoff) : baseW
    const h = stageTarget ? mix(baseH, stageTarget.h, handoff) : baseH
    const bookCenterX = stageTarget ? mix(600, stageTarget.x, handoff) : 600
    const y = stageTarget ? mix(baseY, stageTarget.y, handoff) : baseY
    const spine = mix(600 - width * 590 / 1200, bookCenterX, zoom) - w * 0.5 * follow
    const angle = (0.019 * pull * (1 - zoom) - 0.024 * zoom * (1 - settle) + 0.039 * rise + 0.006 * land) * (1 - handoff)
    const pitch = (0.058 + 0.031 * rise) * (1 - handoff * 0.65)
    // 100% 满屏视口底色与柔光（彻底消除 1200×640 矩形截断边界）
    c.setTransform(dpr, 0, 0, dpr, 0, 0)
    fill(0, 0, stage.vpW, stage.vpH, '#fcfbfe')
    gl(stage.vpW * 0.88, stage.vpH * 0.08, stage.vpW * 0.46, stage.vpH * 0.38, '#f0a2be38')
    gl(stage.vpW * 0.64, stage.vpH * 0.22, stage.vpW * 0.36, stage.vpH * 0.35, '#8ec8f633')
    gl(stage.vpW * 0.24, stage.vpH * 0.92, stage.vpW * 0.40, stage.vpH * 0.34, '#a98bd829')
    // 前景逻辑舞台居中适配
    c.setTransform(dpr * stage.scale, 0, 0, dpr * stage.scale, dpr * stage.offsetX, dpr * stage.offsetY)
    layer(0.09 * (1 - settle), () => { c.translate(670 + 21 * sin(t * 4.2), -98); c.rotate(0.04 * sin(5 * t)); c.drawImage(shadow, 0, 0) })
    layer(settle, () => gl(bookCenterX, y + h * 0.52 + 22, w * 0.56, 15, '#61478345'))
    c.save()
    c.translate(bookCenterX, y)
    c.rotate(angle)
    c.transform(1, -0.011 * rise, 0.034 * rise, 1 - 0.051 * rise - 0.010 * land, 0, 0)
    c.translate(spine - bookCenterX, 0)
    if (u < 1) {
      if (t >= 0.33) ensureLettering()
      pageImage()
    }
    pageBlock(w, h, zoom, flt, u >= 1 && spine > -24)
    if (spine > -24) {
      ensureCover()
      fold(w, h, u, flt, pitch)
    }
    c.restore()
  }

  let letteringReady = false
  let coverReady = false
  const ensureLettering = () => {
    if (letteringReady) return
    letteringReady = true
    lettering()
  }
  const ensureCover = () => {
    if (coverReady) return
    coverReady = true
    flyleaf()
    bindCover()
  }

  surface()
  try { ragPattern = ctx.createPattern(rag, 'repeat') } catch { ragPattern = null }
  diag.loadMs = Math.max(0, Math.round((nowMs() - startedAt) * 10) / 10)
  c = ctx
  renderPaper()
  diag.frames = 1
  if (typeof opts.onFirstFrame === 'function') opts.onFirstFrame({ ...diag })

  later(() => { if (!stopped) ensureLettering() }, 700)
  later(() => { if (!stopped) ensureCover() }, 1200)

  const settleStart = nowMs()
  const settleMaxMs = Number.isFinite(opts.settleMaxMs) ? opts.settleMaxMs : 650
  let settled = opts.settleGate === false
  let prevRafAt = null
  let smoothStreak = 0
  last = null
  let lastSubmitAt = null
  let frameCostSum = 0
  const stop = () => {
    if (stopped) return
    stopped = true
    if (rafId && cancelFrame) { try { cancelFrame(rafId) } catch { /* ignore */ } rafId = 0 }
    for (const id of timers) { try { clearTimer(id) } catch { /* ignore */ } }
    timers.clear()
    for (const cv of offscreenCanvases) { try { cv.width = 0; cv.height = 0 } catch { /* ignore */ } }
    offscreenCanvases.length = 0
  }
  const tick = (now) => {
    rafId = 0
    if (stopped) return
    try {
      const cur = Number.isFinite(now) ? now : nowMs()
      if (!settled) {
        if (prevRafAt !== null) {
          const gap = cur - prevRafAt
          smoothStreak = gap <= 34 ? smoothStreak + 1 : 0
        }
        prevRafAt = cur
        const waited = cur - settleStart
        if (smoothStreak >= 2 || waited >= settleMaxMs) {
          settled = true
          diag.settleMs = Math.max(0, Math.round(waited))
          last = cur
          lastSubmitAt = cur
        } else {
          if (requestFrame) rafId = requestFrame(tick)
          return
        }
      }
      // 120Hz/144Hz 高刷屏下锁 60fps 节奏（>=13.5ms），避免冷启动期间向 GPU 队列灌入双倍帧导致抖动
      if (lastSubmitAt !== null && cur - lastSubmitAt < 13.5) {
        if (requestFrame) rafId = requestFrame(tick)
        return
      }
      if (last === null) last = cur
      const rawGap = Math.max(0, cur - last)
      if (rawGap > 0) {
        const roundedGap = Math.round(rawGap * 10) / 10
        if (roundedGap > diag.maxRafGapMs) diag.maxRafGapMs = roundedGap
        if (rawGap > 36) diag.jankFrames += 1
      }
      const dtMs = Math.max(0, Math.min(48, rawGap))
      last = cur
      lastSubmitAt = cur
      if (!gliding) {
        t = cap(t + dtMs * stats.speed / (duration * 1000))
      } else {
        glideT = cap(glideT + dtMs / 560)
      }
      if (t >= 0.30) ensureLettering()
      if (t >= 0.24) ensureCover()
      const frameStart = nowMs()
      c = ctx
      renderPaper()
      const frameCost = Math.max(0, nowMs() - frameStart)
      frameCostSum += frameCost
      diag.frames += 1
      diag.maxFrameMs = Math.max(diag.maxFrameMs, Math.round(frameCost * 10) / 10)
      diag.avgFrameMs = Math.round((frameCostSum / diag.frames) * 10) / 10
      if (!gliding && t >= 1) {
        if (mapTargetToStage(landingTarget, stage)) {
          gliding = true
          glideT = 0
          if (requestFrame) rafId = requestFrame(tick)
          return
        }
        later(() => {
          if (stopped) return
          diag.status = 'done'
          diag.reason = 'complete'
          diag.handoff = 'open-book'
          stop()
          if (typeof opts.onComplete === 'function') opts.onComplete({ ...diag })
        }, 120)
        return
      }
      if (gliding && glideT >= 1) {
        later(() => {
          if (stopped) return
          diag.status = 'done'
          diag.reason = 'complete'
          diag.handoff = 'welcome'
          stop()
          if (typeof opts.onComplete === 'function') opts.onComplete({ ...diag })
        }, 80)
        return
      }
      if (requestFrame) rafId = requestFrame(tick)
    } catch (err) {
      const msg = 'tick:' + String(err && err.message || err)
      diag.error = msg
      diag.status = 'done'
      diag.reason = 'error'
      stop()
      if (typeof opts.onError === 'function') opts.onError(msg, { ...diag })
    }
  }
  const setTarget = (target) => {
    if (target && Number.isFinite(target.cx) && Number.isFinite(target.cy) && target.w > 20 && target.h > 20) {
      landingTarget = { cx: target.cx, cy: target.cy, w: target.w, h: target.h }
    }
  }
  const resize = (vpW, vpH, nextDpr) => {
    if (stopped) return
    if (Number.isFinite(nextDpr) && nextDpr > 0) dpr = Math.min(1.25, Math.max(1, nextDpr))
    stage = computeStageTransform(vpW, vpH, 1200, 640)
    try {
      canvas.width = Math.round(stage.vpW * dpr)
      canvas.height = Math.round(stage.vpH * dpr)
    } catch { /* ignore */ }
  }
  if (requestFrame) rafId = requestFrame(tick)
  return { stop, setTarget, resize }
}
