/**
 * 昔涟 DSH 伴生主题 · 开屏动画独立渲染 Worker（OffscreenCanvas + Web Worker）
 *
 * 借鉴成熟 Electron 应用（如 VS Code / Discord 等）的离主线程架构：
 *  - 主线程通过 canvas.transferControlToOffscreen() 将画布控制权移交给本 Worker；
 *  - 所有 6 张素材通过 fetch + createImageBitmap 在后台线程并行解码；
 *  - 全部离屏烘焙与 60fps requestAnimationFrame 渲染循环在本 Worker 线程独立运行，
 *    与 DSH 主线程的 React 挂载与插件加载彻底隔离，主线程再卡也不会导致开屏掉帧。
 */
import {
  SPLASH_COVER_FILES,
  SPLASH_PORTRAIT_FILE,
  runSplashEngine,
} from './splash-engine.js'
import { runDarkSplashEngine } from './splash-dark-engine.js'

let activeEngine = null
let loadedBitmaps = []
let stopped = false
let pendingTarget = null
let pendingSize = null

function cleanupBitmaps() {
  for (const bmp of loadedBitmaps) {
    try {
      if (bmp && typeof bmp.close === 'function') bmp.close()
    } catch { /* ignore */ }
  }
  loadedBitmaps = []
}

async function loadBitmap(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`splash asset HTTP ${res.status}: ${url}`)
  const blob = await res.blob()
  return createImageBitmap(blob)
}

self.onmessage = async (event) => {
  const msg = event && event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'stop') {
    stopped = true
    pendingTarget = null
    pendingSize = null
    if (activeEngine) {
      try { activeEngine.stop() } catch { /* ignore */ }
      activeEngine = null
    }
    cleanupBitmaps()
    return
  }

  if (msg.type === 'target') {
    pendingTarget = msg.target || null
    if (activeEngine && typeof activeEngine.setTarget === 'function') {
      activeEngine.setTarget(pendingTarget)
    }
    return
  }

  if (msg.type === 'resize') {
    pendingSize = { vpW: msg.vpW, vpH: msg.vpH, renderScale: msg.renderScale }
    if (activeEngine && typeof activeEngine.resize === 'function') {
      activeEngine.resize(msg.vpW, msg.vpH, msg.renderScale)
    }
    return
  }

  if (msg.type !== 'init') return
  stopped = false
  pendingTarget = msg.target || null
  pendingSize = null
  const startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()

  try {
    const canvas = msg.canvas
    const theme = msg.theme === 'dark' ? 'dark' : 'light'
    const base = String(msg.assetBaseUrl || '').replace(/\/+$/, '')
    const renderScale = Math.min(1.25, Math.max(1, Number(msg.renderScale) || 1))
    const urls = theme === 'dark'
      ? SPLASH_COVER_FILES.map((name) => `${base}/${name}`)
      : [
          ...SPLASH_COVER_FILES.map((name) => `${base}/${name}`),
          `${base}/${SPLASH_PORTRAIT_FILE}`,
        ]
    const bitmaps = await Promise.all(urls.map(loadBitmap))
    if (stopped) {
      for (const bmp of bitmaps) {
        try { bmp.close() } catch { /* ignore */ }
      }
      return
    }
    loadedBitmaps = bitmaps

    const runEngine = theme === 'dark' ? runDarkSplashEngine : runSplashEngine
    const initVpW = pendingSize ? pendingSize.vpW : (msg.vpW || 1200)
    const initVpH = pendingSize ? pendingSize.vpH : (msg.vpH || 640)
    const initScale = pendingSize ? pendingSize.renderScale : renderScale
    if (pendingSize) {
      try {
        canvas.width = Math.round(initVpW * initScale)
        canvas.height = Math.round(initVpH * initScale)
      } catch { /* ignore */ }
    }
    activeEngine = runEngine({
      canvas,
      createCanvas: (w, h) => new OffscreenCanvas(w, h),
      Path2DCtor: typeof Path2D === 'function' ? Path2D : null,
      images: bitmaps,
      renderScale: initScale,
      vpW: initVpW,
      vpH: initVpH,
      target: pendingTarget,
      startedAt,
      settleGate: true,
      settleMaxMs: 260,
      requestFrame: (cb) => self.requestAnimationFrame(cb),
      cancelFrame: (id) => self.cancelAnimationFrame(id),
      nowMs: () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (id) => clearTimeout(id),
      onFirstFrame: (diag) => {
        if (!stopped) self.postMessage({ type: 'ready', diag })
      },
      onComplete: (diag) => {
        cleanupBitmaps()
        activeEngine = null
        if (!stopped) self.postMessage({ type: 'complete', diag })
      },
      onError: (errMsg, diag) => {
        cleanupBitmaps()
        activeEngine = null
        if (!stopped) self.postMessage({ type: 'error', error: errMsg, diag })
      },
    })
  } catch (err) {
    cleanupBitmaps()
    if (!stopped) {
      self.postMessage({
        type: 'error',
        error: 'worker-load:' + String(err && err.message || err),
      })
    }
  }
}
