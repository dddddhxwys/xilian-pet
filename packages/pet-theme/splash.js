/**
 * 昔涟 DSH 伴生主题 · 亮色开屏动画编排器（纯 ESM，零外部依赖）
 *
 * 架构（借鉴成熟 Electron 应用的 OffscreenCanvas + Web Worker 方案）：
 *  - 优先路径：主线程调用 canvas.transferControlToOffscreen() 将画布控制权移交给
 *    splash-worker.js，在独立 Worker 线程完成 fetch + createImageBitmap 解码、
 *    离屏烘焙与 60fps requestAnimationFrame 渲染，彻底不受 DSH 启动期主线程阻塞影响；
 *  - 自动兜底：若当前环境不支持 OffscreenCanvas / Worker 或 Worker 启动失败，
 *    自动替换为新 <canvas> 并回退到同引擎（splash-engine.js）的主线程稳帧渲染；
 *  - 仅在亮色模式、未开启 prefers-reduced-motion、且当前窗口首次启动时自动播放一次；
 *  - 支持点击画面 / 按 Esc 或 Space / 点击右下角「跳过 · Esc」随时平滑跳过，零残留销毁。
 */
import {
  SPLASH_DURATION_SEC,
  SPLASH_STORAGE_KEY,
  SPLASH_PORTRAIT_FILE,
  SPLASH_COVER_FILES,
  runSplashEngine,
} from './splash-engine.js'
import {
  SPLASH_DARK_DURATION_SEC,
  runDarkSplashEngine,
} from './splash-dark-engine.js'

export {
  SPLASH_DURATION_SEC,
  SPLASH_STORAGE_KEY,
  SPLASH_PORTRAIT_FILE,
} from './splash-engine.js'
export { SPLASH_DARK_DURATION_SEC } from './splash-dark-engine.js'

/**
 * 判断当前是否应该自动播放双模开屏动画（亮色 6.4s 羽尖手书 / 暗色 4.1s δ-me13 终端→如我所书）。
 */
export function shouldPlayStartupSplash(opts = {}) {
  if (opts.force === true) return true
  if (opts.enableSplash === false || opts.enableMotion === false) return false
  if (opts.reducedMotion === true) return false
  if (opts.mode !== 'light' && opts.mode !== 'dark') return false
  if (opts.win && opts.win.__XILIAN_THEME_SPLASH_PLAYED__ === true) return false
  if (opts.win && opts.win.__XILIAN_THEME_SPLASH__ && opts.win.__XILIAN_THEME_SPLASH__.active) return false
  try {
    const store = opts.storage || opts.win?.sessionStorage
    if (store && typeof store.getItem === 'function' && store.getItem(SPLASH_STORAGE_KEY) === '1') {
      return false
    }
  } catch { /* ignore storage restrictions */ }
  return true
}

const INERT_SPLASH = Object.freeze({
  el: null,
  active: false,
  diag: Object.freeze({ status: 'inert', reason: 'no-dom', mode: 'none' }),
  skip() {},
  dispose() {},
})

/**
 * 挂载并播放亮色开屏动画；返回可提前 skip / dispose 的控制句柄。
 */
export function mountStartupSplash(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null)
  const win = options.window || (typeof window !== 'undefined' ? window : null)
  if (!doc || !win || !doc.body || typeof doc.createElement !== 'function') {
    return INERT_SPLASH
  }

  // Chromium/Electron 中直接把原生 setTimeout/clearTimeout 赋作对象属性并以 clocks.setTimeout()
  // 调用会因 this !== window 抛出 `TypeError: Illegal invocation`！必须始终用箭头函数包装。
  const rawSched = options.scheduler
  const clocks = {
    setTimeout: rawSched && typeof rawSched.setTimeout === 'function'
      ? (fn, ms) => rawSched.setTimeout(fn, ms)
      : (fn, ms) => setTimeout(fn, ms),
    clearTimeout: rawSched && typeof rawSched.clearTimeout === 'function'
      ? (id) => rawSched.clearTimeout(id)
      : (id) => clearTimeout(id),
  }

  const base = String(options.assetBase || '/xilian-theme/assets').replace(/\/+$/, '')
  const workerUrl = options.workerUrl
    || `${base.replace(/\/assets$/, '')}/splash-worker.js`

  const markSplashPlayed = () => {
    try { win.__XILIAN_THEME_SPLASH_PLAYED__ = true } catch { /* ignore */ }
    try {
      const store = options.storage || win.sessionStorage
      if (store && typeof store.setItem === 'function') store.setItem(SPLASH_STORAGE_KEY, '1')
    } catch { /* ignore */ }
  }

  const getViewportMetrics = () => {
    const vpW = Math.max(320, Number(win.innerWidth) || 1200)
    const vpH = Math.max(240, Number(win.innerHeight) || 640)
    // 开屏动画按 1:1 CSS 像素（最高 1920×1200 封顶）提交，比 1.25× 少 36% GPU 像素填充压力
    const capDpr = Math.min(1, 1920 / vpW, 1200 / vpH)
    const renderScale = Math.max(0.75, Math.min(1, capDpr))
    return { vpW, vpH, renderScale }
  }
  const initMetrics = getViewportMetrics()
  const makeCanvasEl = () => {
    const m = getViewportMetrics()
    const cv = doc.createElement('canvas')
    cv.className = 'xl-splash-canvas'
    cv.width = Math.round(m.vpW * m.renderScale)
    cv.height = Math.round(m.vpH * m.renderScale)
    return cv
  }

  const isDarkDetected = !!(doc.body && typeof doc.body.hasAttribute === 'function' && doc.body.hasAttribute('data-ds-dark-theme'))
    || !!(doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.dsThemeSource === 'dark')
  const theme = options.mode === 'dark' || options.mode === 'light'
    ? options.mode
    : (isDarkDetected ? 'dark' : 'light')
  const durationSec = theme === 'dark' ? SPLASH_DARK_DURATION_SEC : SPLASH_DURATION_SEC

  const overlay = doc.createElement('div')
  overlay.className = theme === 'dark' ? 'xl-splash-overlay xl-splash-dark' : 'xl-splash-overlay'
  overlay.dataset.xilianTheme = 'splash'
  overlay.dataset.xilianSplashMode = theme
  overlay.setAttribute('aria-hidden', 'true')

  let view = makeCanvasEl()

  const skipBtn = doc.createElement('button')
  skipBtn.type = 'button'
  skipBtn.className = 'xl-splash-skip'
  skipBtn.textContent = '跳过 · Esc'

  overlay.appendChild(view)
  overlay.appendChild(skipBtn)

  let mounted = false
  let active = true
  let disposed = false
  let leaving = false
  let worker = null
  let mainEngine = null
  let lockedTarget = null
  let targetProbeActive = false
  const timers = new Set()
  const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
  const startedAt = nowMs()
  const diag = {
    status: 'loading',
    theme,
    mode: 'pending',
    targetLocked: false,
    handoff: '',
    reason: '',
    error: '',
    loadMs: 0,
    settleMs: 0,
    frames: 0,
    avgFrameMs: 0,
    maxFrameMs: 0,
    maxRafGapMs: 0,
    jankFrames: 0,
    assetBase: base,
  }

  const probeBookTarget = () => {
    if (typeof doc.querySelector !== 'function') return null
    const card = doc.querySelector('[data-xilian-theme="book-host"][data-xl-visible="1"] .xl-book-card')
      || doc.querySelector('.xl-book-host[data-xl-visible="1"] .xl-book-card')
    if (!card || typeof card.getBoundingClientRect !== 'function') return null
    const rect = card.getBoundingClientRect()
    if (!rect || !(rect.width > 40) || !(rect.height > 40)) return null
    return {
      cx: rect.left + rect.width * 0.5,
      cy: rect.top + rect.height * 0.5,
      w: rect.width,
      h: rect.height,
    }
  }

  const pushTarget = (target) => {
    if (!target) return
    lockedTarget = target
    diag.targetLocked = true
    if (worker) {
      try { worker.postMessage({ type: 'target', target }) } catch { /* ignore */ }
    }
    if (mainEngine && typeof mainEngine.setTarget === 'function') {
      mainEngine.setTarget(target)
    }
  }

  const startTargetProbe = () => {
    if (targetProbeActive || disposed || leaving) return
    targetProbeActive = true
    const poll = () => {
      if (disposed || leaving) return
      const found = probeBookTarget()
      if (found) {
        pushTarget(found)
        return
      }
      later(poll, 220)
    }
    poll()
  }

  const onWindowResize = () => {
    if (disposed || leaving) return
    const m = getViewportMetrics()
    if (worker) {
      try { worker.postMessage({ type: 'resize', vpW: m.vpW, vpH: m.vpH, renderScale: m.renderScale }) } catch { /* ignore */ }
    } else if (mainEngine && typeof mainEngine.resize === 'function') {
      mainEngine.resize(m.vpW, m.vpH, m.renderScale)
    }
    // 窗口尺寸变化后重新对齐真实书本坐标
    const updated = probeBookTarget()
    if (updated) pushTarget(updated)
  }

  const triggerWorkspaceReveal = () => {
    try {
      if (!doc.documentElement || !doc.documentElement.classList) return
      doc.documentElement.classList.add('xl-splash-revealing')
      // 独立定时清理（不随开屏 cleanupDomAndMemory 提前移除，保证 620ms 错峰揭幕播完）
      clocks.setTimeout(() => {
        try { doc.documentElement && doc.documentElement.classList.remove('xl-splash-revealing') } catch { /* ignore */ }
      }, 650)
    } catch { /* ignore */ }
  }

  const clearBootCurtain = () => {
    try {
      if (typeof win.__XILIAN_THEME_CLEAR_BOOT_CURTAIN__ === 'function') {
        win.__XILIAN_THEME_CLEAR_BOOT_CURTAIN__()
      }
    } catch { /* ignore */ }
    try {
      if (doc.documentElement && doc.documentElement.classList) {
        doc.documentElement.classList.remove('xl-splash-booting')
      }
    } catch { /* ignore */ }
  }

  const setSplashActiveClass = (on) => {
    try {
      if (!doc.documentElement || !doc.documentElement.classList) return
      if (on) doc.documentElement.classList.add('xl-splash-active')
      else doc.documentElement.classList.remove('xl-splash-active')
      // 轻触 body.style 触发 DSH preload 的 MutationObserver，让 mainWindow.setTitleBarOverlay 立即同步全透明/恢复原色
      if (doc.body && doc.body.style && typeof doc.body.style.setProperty === 'function') {
        doc.body.style.setProperty('--xl-caption-sync', on ? '1' : '0')
      }
    } catch { /* ignore */ }
  }

  const mountOverlay = () => {
    if (mounted || disposed) return
    mounted = true
    setSplashActiveClass(true)
    doc.body.appendChild(overlay)
    clearBootCurtain()
  }

  const later = (fn, delay) => {
    const id = clocks.setTimeout(() => {
      timers.delete(id)
      if (!disposed) fn()
    }, Math.max(0, delay))
    timers.add(id)
    return id
  }

  const stopWorker = () => {
    if (!worker) return
    const w = worker
    worker = null
    try { w.postMessage({ type: 'stop' }) } catch { /* ignore */ }
    try { w.terminate() } catch { /* ignore */ }
  }

  let handle = null
  const cleanupDomAndMemory = (reason) => {
    if (disposed) return
    disposed = true
    active = false
    stopWorker()
    if (mainEngine) {
      try { mainEngine.stop() } catch { /* ignore */ }
      mainEngine = null
    }
    for (const id of timers) {
      try { clocks.clearTimeout(id) } catch { /* ignore */ }
    }
    timers.clear()
    if (typeof doc.removeEventListener === 'function') {
      try { doc.removeEventListener('keydown', onKeyDown, true) } catch { /* ignore */ }
    }
    if (typeof win.removeEventListener === 'function') {
      try { win.removeEventListener('resize', onWindowResize) } catch { /* ignore */ }
    }
    if (reason === 'dispose') {
      try { doc.documentElement && doc.documentElement.classList.remove('xl-splash-revealing') } catch { /* ignore */ }
    }
    if (typeof overlay.removeEventListener === 'function') {
      try { overlay.removeEventListener('click', onOverlayClick) } catch { /* ignore */ }
    }
    if (typeof skipBtn.removeEventListener === 'function') {
      try { skipBtn.removeEventListener('click', onSkipClick) } catch { /* ignore */ }
    }
    try { view.width = 0; view.height = 0 } catch { /* ignore */ }
    if (typeof overlay.remove === 'function') overlay.remove()
    else if (overlay.parentNode && typeof overlay.parentNode.removeChild === 'function') {
      overlay.parentNode.removeChild(overlay)
    }
    if (reason === 'complete' || reason === 'skip') {
      // 只有真正播完或用户主动跳过时才写入「已播放」，避免启动期热替换/重挂载
      // 在加载中 dispose 掉前一个实例后把下一实例的开屏永久锁死。
      markSplashPlayed()
    }
    try {
      if (win.__XILIAN_THEME_SPLASH__ === handle) delete win.__XILIAN_THEME_SPLASH__
    } catch { /* ignore */ }
    clearBootCurtain()
    setSplashActiveClass(false)
    diag.status = 'done'
    diag.reason = reason || ''
    if (typeof options.onDone === 'function') {
      try { options.onDone(reason, { ...diag }) } catch { /* ignore */ }
    }
  }

  const fadeOutAndCleanup = (reason, fadeMs) => {
    if (disposed || leaving) return
    leaving = true
    stopWorker()
    if (mainEngine) {
      try { mainEngine.stop() } catch { /* ignore */ }
      mainEngine = null
    }
    if (!mounted) {
      cleanupDomAndMemory(reason)
      return
    }
    if (reason === 'complete' || reason === 'skip') {
      setSplashActiveClass(false)
      triggerWorkspaceReveal()
    }
    if (overlay.classList && typeof overlay.classList.add === 'function') {
      overlay.classList.add('xl-splash-leaving')
    } else {
      overlay.className = `${overlay.className} xl-splash-leaving`.trim()
    }
    later(() => cleanupDomAndMemory(reason), fadeMs)
  }

  const onSkipClick = (ev) => {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
    fadeOutAndCleanup('skip', 280)
  }
  const onOverlayClick = () => {
    fadeOutAndCleanup('skip', 280)
  }
  const onKeyDown = (ev) => {
    if (!ev) return
    if (ev.key === 'Escape' || ev.key === ' ' || ev.key === 'Enter') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault()
      fadeOutAndCleanup('skip', 280)
    }
  }
  if (typeof skipBtn.addEventListener === 'function') skipBtn.addEventListener('click', onSkipClick)
  if (typeof overlay.addEventListener === 'function') overlay.addEventListener('click', onOverlayClick)
  if (typeof doc.addEventListener === 'function') doc.addEventListener('keydown', onKeyDown, true)
  if (typeof win.addEventListener === 'function') win.addEventListener('resize', onWindowResize)

  handle = {
    el: overlay,
    get active() { return active },
    get diag() { return { ...diag } },
    skip() { fadeOutAndCleanup('skip', 280) },
    dispose() { cleanupDomAndMemory('dispose') },
  }

  const armWatchdog = () => {
    later(() => {
      if (!disposed && !leaving) fadeOutAndCleanup('watchdog', 320)
    }, Math.round((durationSec + 3.1) * 1000))
  }

  const mergeDiag = (patch) => {
    if (!patch || typeof patch !== 'object') return
    if (typeof patch.handoff === 'string' && patch.handoff) diag.handoff = patch.handoff
    if (Number.isFinite(patch.loadMs)) diag.loadMs = patch.loadMs
    if (Number.isFinite(patch.settleMs)) diag.settleMs = patch.settleMs
    if (Number.isFinite(patch.frames)) diag.frames = patch.frames
    if (Number.isFinite(patch.avgFrameMs)) diag.avgFrameMs = patch.avgFrameMs
    if (Number.isFinite(patch.maxFrameMs)) diag.maxFrameMs = patch.maxFrameMs
    if (Number.isFinite(patch.maxRafGapMs)) diag.maxRafGapMs = patch.maxRafGapMs
    if (Number.isFinite(patch.jankFrames)) diag.jankFrames = patch.jankFrames
  }

  const finishSplashComplete = (patch) => {
    mergeDiag(patch)
    const hasWelcomeBook = !!(lockedTarget || probeBookTarget())
    if (!hasWelcomeBook) {
      // 打开后不是欢迎页（直接进了旧会话/设置页）：在视口中央直接接 3D 翻书开场转场
      diag.handoff = 'open-book'
      let handedOff = false
      try {
        const inst = win.__XILIAN_THEME_INSTANCE__
        if (inst && typeof inst.triggerTransition === 'function') {
          handedOff = inst.triggerTransition(null, 'splash') === true
        }
      } catch { /* ignore */ }
      fadeOutAndCleanup('complete', handedOff ? 180 : 360)
      return
    }
    diag.handoff = 'welcome'
    fadeOutAndCleanup('complete', 380)
  }

  // 主线程兜底渲染路径（环境不支持 OffscreenCanvas/Worker 或 Worker 启动失败时启用）
  const startMainThread = (replaceCanvas = false) => {
    if (disposed || leaving) return
    diag.mode = 'main'
    if (replaceCanvas) {
      const fresh = makeCanvasEl()
      if (typeof overlay.replaceChild === 'function') {
        try { overlay.replaceChild(fresh, view) } catch { /* ignore */ }
      } else {
        try {
          if (typeof view.remove === 'function') view.remove()
          overlay.appendChild(fresh)
        } catch { /* ignore */ }
      }
      view = fresh
    }
    const ctx = typeof view.getContext === 'function' ? view.getContext('2d') : null
    const ImageCtor = typeof win.Image === 'function' ? win.Image : (typeof Image === 'function' ? Image : null)
    if (!ctx || !ImageCtor) {
      // 非浏览器/极简 mock 环境：仅测试显式传入 scheduler 时保留句柄，真实环境绝不挂空白白屏。
      if (options.scheduler) {
        try { win.__XILIAN_THEME_SPLASH__ = handle } catch { /* ignore */ }
        mountOverlay()
        return
      }
      diag.error = !ctx ? 'no-2d-context' : 'no-image-ctor'
      cleanupDomAndMemory('unsupported')
      return
    }

    const assetUrls = theme === 'dark'
      ? SPLASH_COVER_FILES.map((name) => `${base}/${name}`)
      : [
          ...SPLASH_COVER_FILES.map((name) => `${base}/${name}`),
          `${base}/${SPLASH_PORTRAIT_FILE}`,
        ]
    const loadImage = (url) => new Promise((resolve, reject) => {
      const img = new ImageCtor()
      img.onload = () => {
        if (typeof img.naturalWidth === 'number' && img.naturalWidth <= 0) {
          reject(new Error(`splash asset empty: ${url}`))
          return
        }
        resolve(img)
      }
      img.onerror = () => reject(new Error(`splash asset failed: ${url}`))
      img.src = url
    })

    const loadGuardTimer = later(() => {
      if (!disposed && !leaving) {
        diag.error = 'asset-load-timeout'
        fadeOutAndCleanup('timeout', 0)
      }
    }, 4000)

    Promise.all(assetUrls.map(loadImage)).then((loaded) => {
      if (disposed || leaving) return
      try { clocks.clearTimeout(loadGuardTimer); timers.delete(loadGuardTimer) } catch { /* ignore */ }
      const runEngine = theme === 'dark' ? runDarkSplashEngine : runSplashEngine
      const m = getViewportMetrics()
      mainEngine = runEngine({
        canvas: view,
        createCanvas: (w, h) => {
          const cv = doc.createElement('canvas')
          cv.width = w
          cv.height = h
          return cv
        },
        Path2DCtor: typeof win.Path2D === 'function' ? win.Path2D : (typeof Path2D === 'function' ? Path2D : null),
        images: loaded,
        renderScale: m.renderScale,
        vpW: m.vpW,
        vpH: m.vpH,
        target: lockedTarget || probeBookTarget(),
        startedAt,
        settleGate: true,
        requestFrame: typeof win.requestAnimationFrame === 'function' ? (cb) => win.requestAnimationFrame(cb) : null,
        cancelFrame: typeof win.cancelAnimationFrame === 'function' ? (id) => win.cancelAnimationFrame(id) : null,
        nowMs,
        setTimer: clocks.setTimeout,
        clearTimer: clocks.clearTimeout,
        onFirstFrame: (d) => {
          mergeDiag(d)
          diag.status = 'playing'
          mountOverlay()
          startTargetProbe()
          armWatchdog()
        },
        onComplete: (d) => {
          finishSplashComplete(d)
        },
        onError: (errMsg, d) => {
          mergeDiag(d)
          diag.error = errMsg
          fadeOutAndCleanup('error', 200)
        },
      })
    }).catch((err) => {
      try { clocks.clearTimeout(loadGuardTimer); timers.delete(loadGuardTimer) } catch { /* ignore */ }
      diag.error = 'load:' + String(err && err.message || err)
      fadeOutAndCleanup('error', 0)
    })
  }

  // 优先路径：OffscreenCanvas + Web Worker 离主线程渲染（彻底隔离 DSH 启动主线程阻塞）
  const canUseWorker = !options.forceMainThread
    && !options.scheduler
    && typeof win.Worker === 'function'
    && typeof view.transferControlToOffscreen === 'function'

  if (canUseWorker) {
    try { win.__XILIAN_THEME_SPLASH__ = handle } catch { /* ignore */ }
    let fellBack = false
    const fallbackToMain = (reason) => {
      if (fellBack || disposed || leaving) return
      fellBack = true
      stopWorker()
      try { clocks.clearTimeout(workerGuardTimer); timers.delete(workerGuardTimer) } catch { /* ignore */ }
      if (!mounted) {
        diag.error = reason || ''
        startMainThread(true)
      } else {
        diag.error = reason || 'worker-error'
        fadeOutAndCleanup('error', 200)
      }
    }

    const workerGuardTimer = later(() => {
      if (!disposed && !leaving && !mounted) fallbackToMain('worker-timeout')
    }, 3500)

    try {
      const offscreen = view.transferControlToOffscreen()
      const assetBaseUrl = win.location && win.location.href
        ? new URL(base, win.location.href).href
        : base
      const w = new win.Worker(workerUrl, { type: 'module' })
      worker = w
      diag.mode = 'worker'
      w.onmessage = (ev) => {
        const msg = ev && ev.data
        if (!msg || disposed || leaving) return
        if (msg.type === 'ready') {
          try { clocks.clearTimeout(workerGuardTimer); timers.delete(workerGuardTimer) } catch { /* ignore */ }
          mergeDiag(msg.diag)
          diag.status = 'playing'
          mountOverlay()
          startTargetProbe()
          armWatchdog()
        } else if (msg.type === 'complete') {
          finishSplashComplete(msg.diag)
        } else if (msg.type === 'error') {
          fallbackToMain(msg.error || 'worker-error')
        }
      }
      w.onerror = (ev) => {
        fallbackToMain('worker-onerror:' + String((ev && ev.message) || 'unknown'))
      }
      const initialTarget = probeBookTarget()
      if (initialTarget) { lockedTarget = initialTarget; diag.targetLocked = true }
      w.postMessage({
        type: 'init',
        theme,
        canvas: offscreen,
        assetBaseUrl,
        renderScale: initMetrics.renderScale,
        vpW: initMetrics.vpW,
        vpH: initMetrics.vpH,
        target: initialTarget,
      }, [offscreen])
      return handle
    } catch (err) {
      fallbackToMain('worker-init:' + String(err && err.message || err))
      return handle
    }
  }

  try { win.__XILIAN_THEME_SPLASH__ = handle } catch { /* ignore */ }
  startMainThread(false)
  return disposed ? INERT_SPLASH : handle
}
