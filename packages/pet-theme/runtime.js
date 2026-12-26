/**
 * 昔涟 DSH 伴生主题 · 浏览器运行时模块（纯 ESM，零外部依赖）
 *
 * 导出（纯函数，自检直接断言行为）：
 *  - ASTROLABE_PERIODS        星盘五级转速周期（六角星 12s > 太阳 18s > 大新月 26s > 珠串 42s > 小新月 68s）
 *  - computeAstrolabeAngles   给定秒数 t，返回五个部位的精确旋转角（度/弧度）
 *  - buildAstrolabeTransforms 把旋转角变成四个分层 PNG 的 transform 字符串
 *  - detectThemeMode          根据 body[data-ds-dark-theme] 判定 'dark' | 'light'
 *  - buildDecoMarkup          右上角装饰层（亮色涟漪与星瞳 / 暗色蓝图星轨与微动效小方块）
 *  - buildBookStageTree       《如我所书》分层 DOM 描述树（5 张 PNG + 2 张画布）
 *  - computeBookPose          悬浮呼吸 + 阻尼 3D 鼠标视差 + 投影/高光参数
 *  - buildBookShadowFilter    亮/暗两模式的 drop-shadow 滤镜串
 *  - TRANSITION_TIMELINE      开书转场时间轴（亮色樱吹雪 / 暗色 δ-me13 蓝光矩阵）
 *  - computeTransitionFrame   转场任意时刻的画面状态（相位 / 迷雾不透明度 / 扫描线进度）
 *  - mountBookStage           把书页挂进任意容器（conversation.hero.frame 的宿主 / 转场浮层）
 *  - mountXilianThemeRuntime  装饰层 + 帷幕 + 转场画布 + 书页的统一生命周期
 */

import { shouldPlayStartupSplash, mountStartupSplash } from './splash.js'

export const ASTROLABE_PERIODS = Object.freeze({
  star6Sec: 12,        // 4:30 六角星（逆时针，最快）
  sunSec: 18,          // 中心太阳（顺时针）
  bigCrescentSec: 26,  // 大新月（顺时针公转）
  beadsSec: 42,        // 发散珠串（顺时针）
  smallCrescentSec: 68,// 10:30 小新月（顺时针，最慢）
})

/** 《如我所书》封面分层素材（与 Host 的 ALLOWED_ASSETS 一一对应） */
export const BOOK_ASSET_FILES = Object.freeze({
  base: 'cover-base.png',
  sun: 'sun-flames.png',
  bigCrescent: 'big-crescent.png',
  smallCrescent: 'small-crescent.png',
  star6: 'star6.png',
})

/** 悬浮 / 视差 / 投影的运动常量（自检按这些常量断言数值区间） */
export const BOOK_MOTION = Object.freeze({
  floatPeriodSec: 5.2,
  floatAmplitudePx: 6.5,
  floatRollDeg: 0.65,
  pointerYawDeg: 10.5,
  pointerPitchDeg: 8.0,
  pointerEase: 0.11,
  idleEase: 0.07,
  glareBaseDeg: 135,
  glareIdleOpacity: 0.38,
  glarePointerOpacity: 0.68,
})

/**
 * 开书转场时间轴（ms，相对 triggerTransition 被调用的那一刻）。
 *  - overlayStartMs：樱吹雪 / 蓝光矩阵开始扫过屏幕的时刻
 *  - swapAtMs：视图切换的「幕中」时刻（书页合回、迷雾最厚）
 *  - endMs：整段转场结束、帷幕撤走
 *  - durationMs：覆盖层（迷雾 / 扫描线）自身的时长，computeTransitionFrame 用它归一化
 */
export const TRANSITION_TIMELINE = Object.freeze({
  light: Object.freeze({
    mode: 'light',
    overlay: 'sakura',
    overlayStartMs: 100,
    swapAtMs: 920,
    endMs: 1950,
    durationMs: 1850,
  }),
  dark: Object.freeze({
    mode: 'dark',
    overlay: 'matrix',
    overlayStartMs: 220,
    swapAtMs: 740,
    // 覆盖层自身 1120ms：220 + 1120 = 1340，收尾不能晚于画布清屏，
    // 否则最后几十毫秒会只剩不透明帷幕（画面会"白/黑闪"一下）。
    endMs: 1340,
    durationMs: 1120,
  }),
})

function nz(v) {
  return Object.is(v, -0) ? 0 : v
}

/**
 * 计算星盘 5 个运动部位在 t 秒时的角度。
 * 严格保持：|ω_star6| > |ω_sun| > |ω_bigCrescent| > |ω_beads| > |ω_smallCrescent|
 */
export function computeAstrolabeAngles(tSec) {
  const t = Number.isFinite(tSec) ? tSec : 0
  return {
    star6Deg: nz(-(t * (360 / ASTROLABE_PERIODS.star6Sec)) % 360),
    sunDeg: nz((t * (360 / ASTROLABE_PERIODS.sunSec)) % 360),
    bigCrescentDeg: nz((t * (360 / ASTROLABE_PERIODS.bigCrescentSec)) % 360),
    beadsRad: nz(t * ((Math.PI * 2) / ASTROLABE_PERIODS.beadsSec)),
    smallCrescentDeg: nz((t * (360 / ASTROLABE_PERIODS.smallCrescentSec)) % 360),
  }
}

/** 四个分层 PNG 的 transform（保留 translate(-50%,-50%) 让旋转绕自身中心） */
export function buildAstrolabeTransforms(tSec) {
  const a = computeAstrolabeAngles(tSec)
  return {
    sun: `translate(-50%, -50%) rotate(${a.sunDeg.toFixed(3)}deg)`,
    bigCrescent: `translate(-50%, -50%) rotate(${a.bigCrescentDeg.toFixed(3)}deg)`,
    smallCrescent: `translate(-50%, -50%) rotate(${a.smallCrescentDeg.toFixed(3)}deg)`,
    star6: `translate(-50%, -50%) rotate(${a.star6Deg.toFixed(3)}deg)`,
  }
}

/** 根据 DSH DOM 约定（body[data-ds-dark-theme]）判定当前明暗模式 */
export function detectThemeMode(doc) {
  if (!doc || !doc.body || typeof doc.body.hasAttribute !== 'function') return 'light'
  return doc.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
}

/** 右上角装饰线稿：亮色为昔涟涟漪与星瞳，暗色为 δ-me13 蓝图星轨与微动效小方块 */
export function buildDecoMarkup() {
  return (
    '<svg class="xl-theme-deco-svg xl-theme-deco-light" viewBox="0 0 380 380" fill="none" aria-hidden="true">' +
      '<circle cx="315" cy="72" r="56" stroke="var(--xl-line-art)" stroke-width="1"/>' +
      '<circle cx="315" cy="72" r="96" stroke="var(--xl-line-art-2)" stroke-width="0.9" stroke-dasharray="5 6"/>' +
      '<circle cx="315" cy="72" r="142" stroke="var(--xl-line-art)" stroke-width="0.8"/>' +
      '<path d="M120 -10 C 195 95, 275 148, 390 175" stroke="var(--xl-line-art-2)" stroke-width="1.1"/>' +
      '<path d="M315 52 L320 67 L335 72 L320 77 L315 92 L310 77 L295 72 L310 67 Z" fill="var(--xl-line-art-2)"/>' +
      '<path d="M244 128 L246.5 135.5 L254 138 L246.5 140.5 L244 148 L241.5 140.5 L234 138 L241.5 135.5 Z" fill="var(--xl-line-art)"/>' +
    '</svg>' +
    '<svg class="xl-theme-deco-svg xl-theme-deco-dark" viewBox="0 0 380 380" fill="none" aria-hidden="true">' +
      '<circle cx="315" cy="72" r="56" stroke="rgba(124, 178, 242, 0.14)" stroke-width="1"/>' +
      '<circle cx="315" cy="72" r="98" stroke="rgba(124, 178, 242, 0.17)" stroke-width="0.9" stroke-dasharray="3 6"/>' +
      '<circle cx="315" cy="72" r="144" stroke="rgba(124, 178, 242, 0.10)" stroke-width="0.8"/>' +
      '<line x1="250" y1="72" x2="380" y2="72" stroke="rgba(124, 178, 242, 0.12)" stroke-width="0.8"/>' +
      '<line x1="315" y1="8" x2="315" y2="136" stroke="rgba(124, 178, 242, 0.12)" stroke-width="0.8"/>' +
      '<rect x="311.5" y="68.5" width="7" height="7" transform="rotate(45 315 72)" fill="rgba(140, 192, 250, 0.30)"/>' +
      '<rect class="xl-mb-flicker" x="242" y="135" width="4" height="4" fill="rgba(124, 178, 242, 0.75)"/>' +
      '<rect class="xl-mb-shift" x="342" y="168" width="16" height="4" fill="rgba(99, 158, 232, 0.65)"/>' +
      '<rect class="xl-mb-pulse" x="358" y="182" width="6" height="6" fill="rgba(64, 128, 242, 0.72)" style="animation-delay:1.4s"/>' +
      '<rect class="xl-mb-pulse" x="276" y="152" width="10" height="3" fill="rgba(140, 192, 250, 0.55)" style="animation-delay:2.8s"/>' +
      '<rect class="xl-mb-flicker" x="332" y="120" width="4" height="4" stroke="rgba(140, 192, 250, 0.75)" stroke-width="0.9" style="animation-delay:3.1s"/>' +
    '</svg>'
  )
}

const HEX_TAGS = ['δ-13', '0x4A', 'SYNC', '::01', 'MEM', '0x9F', 'SEC·7', 'LINK', '0xC2', 'OK']

function easeInOutCubic(u) {
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/**
 * 转场某时刻的画面状态。全部为纯计算，自检按关键帧断言（不改 DOM）。
 * @param {'light'|'dark'} mode 当前明暗模式
 * @param {number} elapsedMs 相对「覆盖层开始」的毫秒数
 */
export function computeTransitionFrame(mode, elapsedMs) {
  const tl = TRANSITION_TIMELINE[mode === 'dark' ? 'dark' : 'light']
  // 非有限值按「没有转场」处理，避免 NaN 被当成 0 而画出一帧半透明迷雾
  const ms = Number.isFinite(elapsedMs) ? elapsedMs : Number.NaN
  if (!Number.isFinite(ms) || ms < 0 || ms >= tl.durationMs) {
    return {
      mode: tl.mode,
      overlay: tl.overlay,
      phase: 'idle',
      done: true,
      mistOpacity: 0,
      scanline: null,
      strength: 0,
      sealed: false,
    }
  }
  if (tl.overlay === 'sakura') {
    const sec = ms / 1000
    let phase
    let mistOpacity
    if (sec < 0.78) {
      phase = 'fade-in'
      mistOpacity = Math.pow(sec / 0.78, 1.55) * 0.92
    } else if (sec < 1.02) {
      phase = 'hold'
      mistOpacity = 0.92
    } else {
      phase = 'fade-out'
      mistOpacity = (1 - Math.pow(Math.min(1, (sec - 1.02) / 0.73), 1.35)) * 0.92
    }
    return {
      mode: 'light',
      overlay: 'sakura',
      phase,
      done: false,
      mistOpacity,
      scanline: null,
      strength: 0,
      sealed: false,
    }
  }
  const sec = ms / 1000
  const w1Dur = 0.48
  const holdEnd = 0.58
  const w2End = 1.12
  if (sec <= w1Dur) {
    const p = easeInOutCubic(sec / w1Dur)
    return {
      mode: 'dark',
      overlay: 'matrix',
      phase: 'sealing',
      done: false,
      mistOpacity: 0,
      scanline: p,
      strength: Math.sin(clamp01(p) * Math.PI * 0.85 + 0.15),
      sealed: true,
    }
  }
  if (sec <= holdEnd) {
    return {
      mode: 'dark',
      overlay: 'matrix',
      phase: 'sealed',
      done: false,
      mistOpacity: 0,
      scanline: 1,
      strength: 0.35,
      sealed: true,
    }
  }
  const p = easeInOutCubic((sec - holdEnd) / (w2End - holdEnd))
  return {
    mode: 'dark',
    overlay: 'matrix',
    phase: 'revealing',
    done: false,
    mistOpacity: 0,
    scanline: p,
    strength: 0.9 * (1 - Math.pow(p, 2.2)),
    sealed: false,
  }
}

/**
 * 悬浮呼吸 + 阻尼 3D 鼠标视差 + 投影/高光参数（纯函数，无隐藏状态）。
 * @param {number} tSec 动画时钟（秒）
 * @param {{x:number,y:number}|null} pointer 归一化指针位置（-1..1），null 表示指针不在书页上
 * @param {{yaw:number,pitch:number}} previous 上一帧的 yaw/pitch（阻尼积分用）
 */
export function computeBookPose(tSec, pointer, previous) {
  const t = Number.isFinite(tSec) ? tSec : 0
  const prev = previous && Number.isFinite(previous.yaw) && Number.isFinite(previous.pitch)
    ? previous
    : { yaw: 0, pitch: 0 }
  const active = !!pointer && Number.isFinite(pointer.x) && Number.isFinite(pointer.y)
  const targetYaw = active ? clamp01(Math.abs(pointer.x)) * Math.sign(pointer.x) * BOOK_MOTION.pointerYawDeg : 0
  const targetPitch = active ? -clamp01(Math.abs(pointer.y)) * Math.sign(pointer.y) * BOOK_MOTION.pointerPitchDeg : 0
  const ease = active ? BOOK_MOTION.pointerEase : BOOK_MOTION.idleEase
  const yaw = nz(prev.yaw + (targetYaw - prev.yaw) * ease)
  const pitch = nz(prev.pitch + (targetPitch - prev.pitch) * ease)
  const phase = (Math.PI * 2) / BOOK_MOTION.floatPeriodSec
  const floatY = nz(-Math.sin(t * phase) * BOOK_MOTION.floatAmplitudePx)
  const floatRoll = nz(Math.sin(t * phase + 0.9) * BOOK_MOTION.floatRollDeg)
  const lift = floatY < 0 ? -floatY / BOOK_MOTION.floatAmplitudePx : 0
  return {
    floatY,
    floatRoll,
    yaw,
    pitch,
    lift,
    shadowX: nz(-yaw * 0.9),
    shadowY: nz(14 + lift * 6 + pitch * 0.6),
    shadowBlur: nz(22 + lift * 8),
    shadowScaleX: nz(1.04 - lift * 0.12),
    shadowOpacity: nz(0.85 - lift * 0.28),
    glareAngleDeg: nz(BOOK_MOTION.glareBaseDeg + yaw * 3.8 - pitch * 2.2),
    glareOpacity: active ? BOOK_MOTION.glarePointerOpacity : BOOK_MOTION.glareIdleOpacity,
  }
}

/** 亮 / 暗两种投影语言（亮色紫调柔光，暗色黑曜石 + 钢蓝内发光） */
export function buildBookShadowFilter(mode, pose) {
  const p = pose && Number.isFinite(pose.shadowX) ? pose : computeBookPose(0, null, null)
  const x = p.shadowX.toFixed(1)
  const y = p.shadowY.toFixed(1)
  if (mode === 'dark') {
    return `drop-shadow(${x}px ${y}px 26px rgba(0, 0, 0, 0.62)) drop-shadow(0 0 14px rgba(99, 158, 232, 0.16))`
  }
  return `drop-shadow(${x}px ${y}px ${p.shadowBlur.toFixed(1)}px rgba(72, 62, 116, 0.17)) drop-shadow(0 3px 8px rgba(72, 62, 116, 0.09))`
}

/**
 * 《如我所书》分层 DOM 描述树：封面底图 + 四张星盘 PNG + 珠串画布 + 星芒画布 +
 * 双层对开内页 + 镜面高光 + 地面投影。`role` 会被 renderDomTree 收进 refs。
 */
export function buildBookStageTree(assetBase) {
  const base = typeof assetBase === 'string' && assetBase.length > 0
    ? assetBase.replace(/\/+$/, '')
    : '/xilian-theme/assets'
  const src = (file) => `${base}/${file}`
  const img = (className, file, role) => ({
    tag: 'img',
    className,
    role,
    attrs: { src: src(file), alt: '', draggable: 'false', decoding: 'async' },
  })
  return {
    tag: 'div',
    className: 'xl-book-stage',
    role: 'stage',
    attrs: { 'data-xl-book': '', 'aria-hidden': 'true' },
    children: [
      {
        tag: 'div',
        className: 'xl-book-rig',
        role: 'rig',
        children: [
          {
            tag: 'div',
            className: 'xl-book-card',
            role: 'card',
            children: [
              {
                tag: 'div',
                className: 'xl-book-back-pages',
                attrs: { 'aria-hidden': 'true' },
                children: [
                  { tag: 'div', className: 'xl-page-inner-frame' },
                  { tag: 'div', className: 'xl-page-emblem', text: '✦' },
                  {
                    tag: 'div',
                    className: 'xl-page-lines',
                    children: [0, 1, 2, 3].map(() => ({ tag: 'span' })),
                  },
                  { tag: 'div', className: 'xl-page-spine-glow' },
                ],
              },
              {
                tag: 'div',
                className: 'xl-book-cover-hinge',
                role: 'hinge',
                children: [
                  {
                    tag: 'div',
                    className: 'xl-book-front-face',
                    children: [
                      {
                        tag: 'img',
                        className: 'xl-book-img',
                        role: 'img',
                        attrs: {
                          src: src(BOOK_ASSET_FILES.base),
                          alt: '如我所书',
                          draggable: 'false',
                          decoding: 'async',
                        },
                      },
                      {
                        tag: 'canvas',
                        className: 'xl-book-canvas xl-beads-canvas',
                        role: 'beads',
                      },
                      img('xl-astro-sun', BOOK_ASSET_FILES.sun, 'sun'),
                      img('xl-astro-big-cres', BOOK_ASSET_FILES.bigCrescent, 'bigCrescent'),
                      img('xl-astro-small xl-astro-cres', BOOK_ASSET_FILES.smallCrescent, 'smallCrescent'),
                      img('xl-astro-small xl-astro-star6', BOOK_ASSET_FILES.star6, 'star6'),
                      {
                        tag: 'div',
                        className: 'xl-book-glare',
                        role: 'glare',
                      },
                      {
                        tag: 'canvas',
                        className: 'xl-book-canvas xl-book-fx-canvas',
                        role: 'fx',
                      },
                    ],
                  },
                  {
                    tag: 'div',
                    className: 'xl-book-inner-face',
                    attrs: { 'aria-hidden': 'true' },
                    children: [
                      { tag: 'div', className: 'xl-inner-cover-frame' },
                      { tag: 'div', className: 'xl-inner-spine-glow' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        tag: 'div',
        className: 'xl-book-ground-shadow',
        role: 'shadow',
      },
    ],
  }
}

/** 把描述树实例化成真实 DOM，并把带 role 的节点收进 refs */
export function renderDomTree(doc, node, refs = {}) {
  if (!doc || typeof doc.createElement !== 'function' || !node || typeof node.tag !== 'string') return null
  const el = doc.createElement(node.tag)
  if (node.className) el.className = node.className
  if (node.text) el.textContent = node.text
  if (node.attrs) {
    for (const [name, value] of Object.entries(node.attrs)) {
      if (typeof el.setAttribute === 'function') el.setAttribute(name, String(value))
      else el[name] = value
    }
  }
  if (node.role) refs[node.role] = el
  for (const child of node.children ?? []) {
    const childEl = renderDomTree(doc, child, refs)
    if (childEl && typeof el.appendChild === 'function') el.appendChild(childEl)
  }
  return el
}

function setStyle(el, prop, value) {
  if (!el || !el.style) return
  if (typeof el.style.setProperty === 'function') el.style.setProperty(prop, value)
  else el.style[prop] = value
}

function clearStyle(el, prop) {
  if (!el || !el.style) return
  if (typeof el.style.removeProperty === 'function') {
    el.style.removeProperty(prop)
    return
  }
  if (el.style.props && typeof el.style.props === 'object') delete el.style.props[prop]
  try { delete el.style[prop] } catch { el.style[prop] = '' }
}

function addClass(el, cls) {
  if (!el) return
  if (el.classList && typeof el.classList.add === 'function') {
    el.classList.add(cls)
    return
  }
  const current = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean) : []
  if (!current.includes(cls)) current.push(cls)
  el.className = current.join(' ')
}

function removeClass(el, cls) {
  if (!el) return
  if (el.classList && typeof el.classList.remove === 'function') {
    el.classList.remove(cls)
    return
  }
  const current = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean) : []
  el.className = current.filter((c) => c !== cls).join(' ')
}

function prefersReducedMotion(win) {
  if (!win || typeof win.matchMedia !== 'function') return false
  try {
    return win.matchMedia('(prefers-reduced-motion: reduce)').matches === true
  } catch {
    return false
  }
}

function resolveAssetBase(options) {
  if (typeof options.assetBase === 'string' && options.assetBase.trim().length > 0) {
    return options.assetBase.trim().replace(/\/+$/, '')
  }
  if (typeof options.pathPrefix === 'string' && options.pathPrefix.trim().length > 0) {
    return `${options.pathPrefix.trim().replace(/\/+$/, '')}/assets`
  }
  return '/xilian-theme/assets'
}

/**
 * DSH 0.3.x 的浏览器面配置是 SyncedConfigRef 对象；把配置直接当 options 透传时，
 * `options.document` / `options.window` 可能拿到这种 ref。这里只接受真正的文档/窗口，
 * 否则回退到当前全局，避免「看起来提供了 document、实际没有 body」而静默退化成
 * INERT_RUNTIME，导致装饰层与书页永远不挂载。
 */
function isDocumentLike(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.createElement === 'function'
    && !!value.body
}

function isWindowLike(value) {
  return !!value
    && typeof value === 'object'
    && (typeof value.requestAnimationFrame === 'function'
      || typeof value.setTimeout === 'function'
      || typeof value.innerWidth === 'number')
}

function resolveDocument(options) {
  if (isDocumentLike(options?.document)) return options.document
  return typeof document !== 'undefined' && isDocumentLike(document) ? document : null
}

function resolveWindow(options) {
  if (isWindowLike(options?.window)) return options.window
  return typeof window !== 'undefined' && isWindowLike(window) ? window : null
}

const INERT_BOOK = Object.freeze({
  el: null,
  refs: Object.freeze({}),
  visible: false,
  setVisible() {},
  moveTo() {},
  playOpen() {},
  closeCover() {},
  dispose() {},
})

/**
 * 把《如我所书》挂进容器（conversation.hero.frame 的宿主 div，或转场浮层）。
 * 返回句柄始终可安全调用（容器不可用时为惰性空实现）。
 */
export function mountBookStage(container, options = {}) {
  const doc = resolveDocument(options)
  const win = resolveWindow(options)
  if (!doc || !container || typeof container.appendChild !== 'function') return INERT_BOOK

  const enableMotion = options.enableMotion !== false
  const assetBase = resolveAssetBase(options)
  const refs = {}
  const el = renderDomTree(doc, buildBookStageTree(assetBase), refs)
  if (!el) return INERT_BOOK
  container.appendChild(el)

  // 高光必须按封面轮廓裁切（与定稿预览一致），否则书页上会出现矩形反光块。
  const baseSrc = refs.img && typeof refs.img.getAttribute === 'function'
    ? refs.img.getAttribute('src')
    : ''
  if (refs.glare && baseSrc) {
    const mask = `url("${baseSrc}")`
    setStyle(refs.glare, '-webkit-mask-image', mask)
    setStyle(refs.glare, 'mask-image', mask)
  }

  const beadsCtx = typeof refs.beads?.getContext === 'function' ? refs.beads.getContext('2d') : null
  const fxCtx = typeof refs.fx?.getContext === 'function' ? refs.fx.getContext('2d') : null

  let disposed = false
  let rafId = 0
  let visible = false
  let pose = { yaw: 0, pitch: 0 }
  let pointer = null
  let opening = false
  let hasPaintedFrame = false
  let lastRectPublishMs = -Infinity

  const measureRect = () => {
    try {
      if (typeof el.getBoundingClientRect !== 'function') return null
      const r = el.getBoundingClientRect()
      if (!r) return null
      if (![r.left, r.top, r.width, r.height].every((v) => Number.isFinite(v))) return null
      if (!(r.width > 0) || !(r.height > 0)) return null
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    } catch {
      return null
    }
  }
  const publishRect = () => {
    if (typeof options.onRect !== 'function') return
    const rect = measureRect()
    if (rect) {
      try { options.onRect(rect) } catch { /* ignore */ }
    }
  }

  const goldenRays = []
  for (let i = 0; i < 9; i++) {
    const ray = {}
    resetRay(ray, 0, i < 4)
    if (i < 3) ray.startTime = -Math.random() * 2
    goldenRays.push(ray)
  }
  const cornerGlints = [
    makeSparkle({ x: 0.900, y: 0.905, minSize: 10, maxSize: 22, minDur: 1.4, maxDur: 3.0, minWait: 1.2, maxWait: 4.5, maxA: 0.96, color: '255, 224, 150', core: '255, 252, 240', diag: 0.44 }),
    makeSparkle({ x: 0.962, y: 0.955, minSize: 7, maxSize: 13, minDur: 1.1, maxDur: 2.3, minWait: 1.5, maxWait: 5.0, maxA: 0.85, color: '255, 220, 145', core: '255, 250, 235', diag: 0.34 }),
    makeSparkle({ x: 0.805, y: 0.968, minSize: 6, maxSize: 12, minDur: 1.0, maxDur: 2.2, minWait: 1.6, maxWait: 5.4, maxA: 0.78, color: '255, 226, 158', core: '255, 250, 236', diag: 0.30 }),
    makeSparkle({ x: 0.865, y: 0.068, minSize: 9, maxSize: 20, minDur: 1.3, maxDur: 2.8, minWait: 1.3, maxWait: 4.6, maxA: 0.92, color: '255, 224, 152', core: '255, 252, 242', diag: 0.42 }),
    makeSparkle({ x: 0.955, y: 0.048, minSize: 6, maxSize: 12, minDur: 1.1, maxDur: 2.2, minWait: 1.8, maxWait: 5.2, maxA: 0.80, color: '255, 220, 148', core: '255, 250, 235', diag: 0.32 }),
    makeSparkle({ x: 0.952, y: 0.145, minSize: 6, maxSize: 11, minDur: 1.0, maxDur: 2.1, minWait: 2.0, maxWait: 5.8, maxA: 0.75, color: '255, 226, 160', core: '255, 250, 238', diag: 0.28 }),
  ]
  const skyStars = [
    makeSparkle({ x: 0.175, y: 0.228, minSize: 3.0, maxSize: 7.5, minDur: 1.2, maxDur: 2.8, minWait: 1.0, maxWait: 4.0, maxA: 0.84, color: '180, 220, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.248, y: 0.182, minSize: 4.0, maxSize: 9.0, minDur: 1.4, maxDur: 3.1, minWait: 1.2, maxWait: 4.2, maxA: 0.90, color: '220, 235, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.312, y: 0.215, minSize: 2.8, maxSize: 6.2, minDur: 1.1, maxDur: 2.4, minWait: 1.1, maxWait: 4.4, maxA: 0.78, color: '195, 226, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.382, y: 0.138, minSize: 3.5, maxSize: 7.8, minDur: 1.3, maxDur: 2.8, minWait: 1.0, maxWait: 4.0, maxA: 0.84, color: '255, 234, 196', core: '255, 252, 242' }),
    makeSparkle({ x: 0.145, y: 0.302, minSize: 3.2, maxSize: 6.8, minDur: 1.2, maxDur: 2.6, minWait: 1.3, maxWait: 4.5, maxA: 0.76, color: '186, 218, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.138, y: 0.375, minSize: 3.0, maxSize: 6.5, minDur: 1.1, maxDur: 2.5, minWait: 1.4, maxWait: 4.8, maxA: 0.74, color: '215, 230, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.595, y: 0.142, minSize: 3.2, maxSize: 7.2, minDur: 1.3, maxDur: 2.7, minWait: 1.0, maxWait: 4.1, maxA: 0.82, color: '205, 232, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.668, y: 0.168, minSize: 4.0, maxSize: 9.2, minDur: 1.5, maxDur: 3.2, minWait: 1.1, maxWait: 4.0, maxA: 0.90, color: '195, 225, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.742, y: 0.205, minSize: 3.4, maxSize: 7.6, minDur: 1.2, maxDur: 2.8, minWait: 1.2, maxWait: 4.3, maxA: 0.84, color: '245, 222, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.818, y: 0.252, minSize: 3.5, maxSize: 8.0, minDur: 1.4, maxDur: 2.9, minWait: 1.3, maxWait: 4.4, maxA: 0.84, color: '255, 232, 195', core: '255, 252, 240' }),
    makeSparkle({ x: 0.775, y: 0.312, minSize: 3.0, maxSize: 6.4, minDur: 1.2, maxDur: 2.5, minWait: 1.4, maxWait: 4.6, maxA: 0.78, color: '185, 220, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.842, y: 0.348, minSize: 3.2, maxSize: 7.0, minDur: 1.3, maxDur: 2.7, minWait: 1.3, maxWait: 4.5, maxA: 0.80, color: '210, 232, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.128, y: 0.485, minSize: 3.0, maxSize: 6.6, minDur: 1.2, maxDur: 2.6, minWait: 1.5, maxWait: 4.8, maxA: 0.76, color: '192, 224, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.142, y: 0.625, minSize: 3.4, maxSize: 7.4, minDur: 1.3, maxDur: 2.8, minWait: 1.2, maxWait: 4.4, maxA: 0.80, color: '220, 234, 255', core: '255, 255, 255' }),
    makeSparkle({ x: 0.855, y: 0.515, minSize: 3.0, maxSize: 6.8, minDur: 1.2, maxDur: 2.7, minWait: 1.4, maxWait: 4.6, maxA: 0.78, color: '200, 228, 255', core: '255, 255, 255' }),
  ]

  function syncCanvas(canvasEl, refEl) {
    if (!canvasEl) return { w: 234, h: 316, dpr: 1 }
    const dpr = Math.min(win?.devicePixelRatio || 1, 2)
    const w = Math.max(1, refEl?.clientWidth || 234)
    const h = Math.max(1, refEl?.clientHeight || 316)
    const pw = Math.round(w * dpr)
    const ph = Math.round(h * dpr)
    if (canvasEl.width !== pw || canvasEl.height !== ph) {
      canvasEl.width = pw
      canvasEl.height = ph
    }
    return { w, h, dpr }
  }

  function applyPose(next) {
    const rigEl = refs.rig
    const cardEl = refs.card
    if (rigEl) setStyle(rigEl, 'transform', `translate3d(0, ${next.floatY.toFixed(2)}px, 0)`)
    if (cardEl && !opening) {
      // 常态才写 3D 姿态与 drop-shadow；进入 xl-is-opening 后由 CSS 3D 过渡接管，
      // 不再每帧重写 filter，避免在旋转层上反复重算高斯阴影。
      setStyle(
        cardEl,
        'transform',
        `rotateY(${next.yaw.toFixed(2)}deg) rotateX(${next.pitch.toFixed(2)}deg) rotateZ(${next.floatRoll.toFixed(2)}deg)`,
      )
      const mode = detectThemeMode(doc)
      setStyle(cardEl, 'filter', buildBookShadowFilter(mode, next))
    }
    if (refs.shadow) {
      setStyle(refs.shadow, 'transform', `translateX(${next.shadowX.toFixed(1)}px) scaleX(${next.shadowScaleX.toFixed(3)})`)
      setStyle(refs.shadow, 'opacity', next.shadowOpacity.toFixed(3))
    }
    if (refs.glare) {
      setStyle(refs.glare, '--ga', `${next.glareAngleDeg.toFixed(1)}deg`)
      setStyle(refs.glare, '--go', next.glareOpacity.toFixed(2))
    }
  }

  function drawFrameArt(t) {
    const transforms = buildAstrolabeTransforms(t)
    if (refs.sun) setStyle(refs.sun, 'transform', transforms.sun)
    if (refs.bigCrescent) setStyle(refs.bigCrescent, 'transform', transforms.bigCrescent)
    if (refs.smallCrescent) setStyle(refs.smallCrescent, 'transform', transforms.smallCrescent)
    if (refs.star6) setStyle(refs.star6, 'transform', transforms.star6)

    if (beadsCtx) {
      const dim = syncCanvas(refs.beads, refs.img)
      beadsCtx.save()
      if (typeof beadsCtx.setTransform === 'function') beadsCtx.setTransform(dim.dpr, 0, 0, dim.dpr, 0, 0)
      beadsCtx.clearRect(0, 0, dim.w, dim.h)
      drawBeadedSpokes(beadsCtx, dim.w, dim.h, t)
      beadsCtx.restore()
    }
    if (fxCtx) {
      const dim = syncCanvas(refs.fx, refs.img)
      fxCtx.save()
      if (typeof fxCtx.setTransform === 'function') fxCtx.setTransform(dim.dpr, 0, 0, dim.dpr, 0, 0)
      fxCtx.clearRect(0, 0, dim.w, dim.h)
      drawAstrolabeFX(fxCtx, dim.w, dim.h, t, goldenRays)
      fxCtx.globalCompositeOperation = 'lighter'
      const scale = dim.h / 316
      ensureMinActive(cornerGlints, t, 1)
      ensureMinActive(skyStars, t, 4)
      for (const sp of cornerGlints) {
        const f = advanceSparkle(sp, t)
        if (!f) continue
        drawOpticalSparkle(fxCtx, sp.x * dim.w, sp.y * dim.h, sp.curSize * scale * (0.22 + 0.88 * f.env), sp.color, sp.core, sp.curAlpha * f.env, sp.diag, sp.curRot0 + sp.curRotSpan * f.p)
      }
      for (const st of skyStars) {
        const f = advanceSparkle(st, t)
        if (!f) continue
        drawOpticalSparkle(fxCtx, st.x * dim.w, st.y * dim.h, st.curSize * scale * (0.30 + 0.80 * f.env), st.color, st.core, st.curAlpha * f.env, 0, 0)
      }
      fxCtx.restore()
    }
  }

  function frame(nowMs) {
    rafId = 0
    // opening 期间暂停书页自身 RAF：保留封面最后一帧纹理交给 GPU 做 3D 翻页，
    // 不再重画 beads/fx 画布，也不做 100ms 布局测量。
    if (disposed || !visible || opening) return
    // 开屏动画全屏遮罩期间暂停底层书页 2×画布与 drop-shadow 渲染，彻底消除与开屏抢占 GPU
    const splashCovering = !!(doc.documentElement && doc.documentElement.classList && doc.documentElement.classList.contains('xl-splash-active'))
    if (splashCovering) {
      if (typeof win?.requestAnimationFrame === 'function') rafId = win.requestAnimationFrame(frame)
      return
    }
    try {
      const t = nowMs * 0.001
      const still = prefersReducedMotion(win) || !enableMotion
      pose = computeBookPose(still ? 0 : t, still ? null : pointer, pose)
      applyPose(pose)
      drawFrameArt(still ? 0 : t)
      hasPaintedFrame = true
      if (Number.isFinite(nowMs) && nowMs - lastRectPublishMs >= 100) {
        lastRectPublishMs = nowMs
        publishRect()
      }
    } catch (err) {
      try { if (win) win.__XILIAN_THEME_LAST_ERROR__ = 'frame:' + String(err && err.stack || err) } catch { /* ignore */ }
    }
    if (typeof win?.requestAnimationFrame === 'function') rafId = win.requestAnimationFrame(frame)
  }

  function startLoop() {
    if (disposed || !visible || rafId || opening) return
    const still = prefersReducedMotion(win) || !enableMotion
    // 先同步画好首帧：即使窗口暂时被最小化/遮挡（rAF 被暂停），
    // 书页、星盘、画布也只有正确的初始尺寸与姿态，不会停在空白默认帧。
    try {
      const startSec = still || !win?.performance || typeof win.performance.now !== 'function'
        ? 0
        : win.performance.now() * 0.001
      pose = computeBookPose(startSec, null, pose)
      applyPose(pose)
      drawFrameArt(startSec)
      hasPaintedFrame = true
      publishRect()
    } catch (err) {
      try { if (win) win.__XILIAN_THEME_LAST_ERROR__ = 'startLoop:' + String(err && err.stack || err) } catch { /* ignore */ }
    }
    if (still) {
      // 尊重「减少动效」：只画一帧静态星盘，不启动 RAF 循环
      return
    }
    if (typeof win?.requestAnimationFrame !== 'function') return
    rafId = win.requestAnimationFrame(frame)
  }

  function stopLoop() {
    if (rafId && typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(rafId)
    rafId = 0
  }

  // 书页整体 pointer-events:none（绝不挡任何点击），所以视差不能靠元素自身的事件：
  // 在 document 上监听，并按书页矩形的「外扩 140px」判定指针是否在书页附近（窗口失焦/离开时回正）。
  let listenTarget = null
  const HOVER_MARGIN_PX = 140
  const onPointerLeave = () => {
    pointer = null
  }
  const onPointerMove = (event) => {
    if (!enableMotion || disposed) return
    const anchor = refs.img ?? el
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return
    if (!event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return
    const rect = anchor.getBoundingClientRect()
    if (!rect || !rect.width || !rect.height) return
    const inside = event.clientX >= rect.left - HOVER_MARGIN_PX
      && event.clientX <= rect.right + HOVER_MARGIN_PX
      && event.clientY >= rect.top - HOVER_MARGIN_PX
      && event.clientY <= rect.bottom + HOVER_MARGIN_PX
    if (!inside) {
      pointer = null
      return
    }
    pointer = {
      x: Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1)),
      y: Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1)),
    }
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('pointermove', onPointerMove)
    doc.addEventListener('pointerleave', onPointerLeave)
    listenTarget = doc
  }

  return {
    el,
    refs,
    get visible() {
      return visible
    },
    isOpening() {
      return opening
    },
    get hasPaintedFrame() {
      return hasPaintedFrame
    },
    // 转场起手专用：已有现成画布纹理时只显示并停掉 RAF，不重画 drawFrameArt / 不测布局。
    prepareOpening() {
      if (disposed || opening) return false
      if (!hasPaintedFrame) return false
      visible = true
      stopLoop()
      return true
    },
    measureRect,
    setVisible(next) {
      visible = next !== false
      if (visible) startLoop()
      else stopLoop()
    },
    moveTo(nextHost) {
      if (!nextHost || typeof nextHost.appendChild !== 'function') return
      if (el.parentNode === nextHost) return
      nextHost.appendChild(el)
    },
    playOpen() {
      opening = true
      addClass(refs.card, 'xl-is-opening')
      // 翻书期间停掉书页 RAF（含 drawFrameArt 与 publishRect 布局测量），
      // 静态封面纹理直接交给合成器做 3D 过渡。
      stopLoop()
    },
    closeCover() {
      opening = false
      removeClass(refs.card, 'xl-is-opening')
      // 不在这里自动重启；由调用方在合适的时机再次 setVisible(true) 恢复循环。
    },
    dispose() {
      if (disposed) return
      // 卸载前再量一次：Factory 重建时旧节点即将脱离，尽量把原位坐标留给转场使用。
      publishRect()
      disposed = true
      stopLoop()
      if (listenTarget && typeof listenTarget.removeEventListener === 'function') {
        listenTarget.removeEventListener('pointermove', onPointerMove)
        listenTarget.removeEventListener('pointerleave', onPointerLeave)
      }
      if (typeof el.remove === 'function') el.remove()
      else if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el)
      if (typeof options.onDispose === 'function') {
        try { options.onDispose() } catch { /* 清理回调不得影响卸载 */ }
      }
    },
  }
}

// ─────────────────────────────────────────────────────────────
// Canvas 光效绘制（与定稿预览逐参数对齐）

function resetRay(ray, nowSec, immediate) {
  ray.angle = Math.random() * Math.PI * 2
  ray.dur = 3.8 + Math.random() * 2.6
  ray.wait = immediate ? Math.random() * 0.9 : 0.5 + Math.random() * 2.4
  ray.startTime = nowSec + ray.wait
  ray.rEmerge = 0.30 + Math.random() * 0.14
  ray.rMax = 1.16 + Math.random() * 0.22
  ray.seg1 = 0.10 + Math.random() * 0.05
  ray.gap1 = 0.045 + Math.random() * 0.035
  ray.seg2 = 0.08 + Math.random() * 0.05
  ray.gap2 = 0.05 + Math.random() * 0.04
  ray.seg3 = 0.24 + Math.random() * 0.16
  ray.width = 0.55 + Math.random() * 0.45
  ray.maxA = 0.92 + Math.random() * 0.08
}

export const ASTRO_CENTER = Object.freeze({ cx: 0.4986, cy: 0.4999, rW: 0.3616 })

function drawBeadedSpokes(ctx, w, h, t) {
  const cx = ASTRO_CENTER.cx * w
  const cy = ASTRO_CENTER.cy * h
  const R = ASTRO_CENTER.rW * w
  const numSpokes = 12
  const beadsPerSpoke = 14
  const rInner = R * 0.43
  const rOuter = R * 0.935
  const span = rOuter - rInner
  const rotRad = t * ((Math.PI * 2) / ASTROLABE_PERIODS.beadsSec)
  const streamPhase = (t * 0.145) % 1
  ctx.save()
  for (let s = 0; s < numSpokes; s++) {
    const ang = rotRad + (s / numSpokes) * Math.PI * 2
    const cos = Math.cos(ang)
    const sin = Math.sin(ang)
    for (let b = 0; b < beadsPerSpoke; b++) {
      const u = ((b / beadsPerSpoke) + streamPhase) % 1
      const r = rInner + u * span
      const fadeIn = u < 0.08 ? u / 0.08 : 1
      const fadeOut = u > 0.72 ? Math.pow(Math.max(0, 1 - (u - 0.72) / 0.28), 1.45) : 1
      const alpha = 0.8 * fadeIn * fadeOut
      if (alpha < 0.02) continue
      const beadR = R * (0.018 - 0.0125 * Math.pow(u, 0.85))
      const px = cx + cos * r
      const py = cy + sin * r
      ctx.beginPath()
      ctx.arc(px, py, beadR * 1.45, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(198, 224, 255, ${(alpha * 0.76).toFixed(3)})`
      ctx.fill()
    }
  }
  ctx.restore()
}

function drawGoldSegment(ctx, x0, x1, halfW, isTip, alpha, scale) {
  if (x1 <= x0 + 0.5 || halfW < 0.08) return
  const gH = halfW * 1.25
  ctx.save()
  ctx.globalAlpha = Math.min(1, alpha)
  ctx.fillStyle = 'rgba(255, 240, 180, 0.95)'
  ctx.beginPath()
  if (isTip) {
    const taperStart = x0 + (x1 - x0) * 0.3
    ctx.moveTo(x0, -halfW)
    ctx.lineTo(taperStart, -halfW)
    ctx.lineTo(x1, 0)
    ctx.lineTo(taperStart, halfW)
    ctx.lineTo(x0, halfW)
  } else {
    ctx.moveTo(x0, -halfW)
    ctx.lineTo(x1, -halfW)
    ctx.lineTo(x1, halfW)
    ctx.lineTo(x0, halfW)
  }
  ctx.closePath()
  ctx.fill()
  void gH
  void scale
  ctx.restore()
}

function drawAstrolabeFX(ctx, w, h, t, rays) {
  const cx = ASTRO_CENTER.cx * w
  const cy = ASTRO_CENTER.cy * h
  const R = ASTRO_CENTER.rW * w
  const scale = h / 316
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  const breath = 0.5 + 0.5 * Math.sin(t * ((Math.PI * 2) / 5.2))
  const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.42)
  cg.addColorStop(0, `rgba(255, 248, 232, ${(0.05 + 0.07 * breath).toFixed(3)})`)
  cg.addColorStop(0.35, `rgba(182, 224, 255, ${(0.04 + 0.06 * breath).toFixed(3)})`)
  cg.addColorStop(0.78, `rgba(255, 222, 148, ${(0.01 + 0.02 * breath).toFixed(3)})`)
  cg.addColorStop(1, 'rgba(255, 222, 148, 0)')
  ctx.fillStyle = cg
  ctx.beginPath()
  ctx.arc(cx, cy, R * 0.42, 0, Math.PI * 2)
  ctx.fill()

  let activeCount = 0
  for (const ray of rays) if (t >= ray.startTime && t < ray.startTime + ray.dur) activeCount++
  if (activeCount < 3) {
    for (const ray of rays) {
      if (activeCount >= 3) break
      if (t < ray.startTime) {
        ray.startTime = t
        activeCount++
      }
    }
  }

  for (const ray of rays) {
    if (t >= ray.startTime + ray.dur) {
      resetRay(ray, t, false)
      continue
    }
    if (t < ray.startTime) continue
    const p = (t - ray.startTime) / ray.dur
    const headR = ray.rEmerge + p * (ray.rMax - ray.rEmerge)
    const s1End = headR
    const s1Start = s1End - ray.seg1
    const s2End = s1Start - ray.gap1
    const s2Start = s2End - ray.seg2
    const s3End = s2Start - ray.gap2
    const s3Start = s3End - ray.seg3
    const thinFactor = p < 0.34 ? 1 : Math.pow(Math.max(0, 1 - (p - 0.34) / 0.6), 1.35)
    const halfW = ray.width * scale * thinFactor
    const fadeOut = p < 0.5 ? 1 : Math.pow(Math.max(0, 1 - (p - 0.5) / 0.44), 1.3)
    const alpha = ray.maxA * fadeOut
    if (alpha < 0.02 || halfW < 0.08) continue
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(ray.angle)
    const segs = [
      { a: s1Start, b: s1End, tip: true },
      { a: s2Start, b: s2End, tip: false },
      { a: s3Start, b: s3End, tip: false },
    ]
    for (const seg of segs) {
      const ca = Math.max(ray.rEmerge, seg.a)
      const cb = Math.min(ray.rMax, seg.b)
      if (cb <= ca + 0.005) continue
      drawGoldSegment(ctx, ca * R, cb * R, halfW, seg.tip, alpha, scale)
    }
    ctx.restore()
  }
  ctx.restore()
}

function makeSparkle(cfg) {
  return Object.assign({}, cfg, {
    state: 'wait',
    nextTime: Math.random() * (cfg.maxWait * 0.55),
    dur: cfg.minDur,
    curSize: cfg.minSize,
    curAlpha: cfg.maxA,
    curRot0: 0,
    curRotSpan: 0,
  })
}

function advanceSparkle(s, t) {
  if (s.state === 'wait') {
    if (t < s.nextTime) return null
    s.state = 'flash'
    s.startTime = t
    s.dur = s.minDur + Math.random() * (s.maxDur - s.minDur)
    s.curSize = s.minSize + Math.random() * (s.maxSize - s.minSize)
    s.curAlpha = s.maxA * (0.68 + Math.random() * 0.32)
    s.curRot0 = (Math.random() - 0.5) * 0.22
    s.curRotSpan = (Math.random() < 0.5 ? 1 : -1) * (0.06 + Math.random() * 0.14)
  }
  const p = (t - s.startTime) / s.dur
  if (p >= 1) {
    s.state = 'wait'
    s.nextTime = t + s.minWait + Math.random() * (s.maxWait - s.minWait)
    return null
  }
  const env = Math.pow(Math.sin(p * Math.PI), 1.35)
  return { env, p }
}

function ensureMinActive(list, t, minActive) {
  let active = 0
  for (const item of list) if (item.state === 'flash' || t >= item.nextTime) active++
  while (active < minActive) {
    let best = null
    for (const item of list) {
      if (item.state === 'wait' && t < item.nextTime) {
        if (!best || item.nextTime < best.nextTime) best = item
      }
    }
    if (!best) break
    best.nextTime = t
    active++
  }
}

function drawOpticalSparkle(ctx, x, y, radius, colorRgb, coreRgb, alpha, diagRatio, rotRad) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius) || !Number.isFinite(alpha)) return
  if (alpha <= 0.015 || radius <= 0.5) return
  ctx.save()
  ctx.translate(x, y)
  if (rotRad) ctx.rotate(rotRad)
  const haloR = radius * 0.24
  const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloR)
  halo.addColorStop(0, `rgba(${coreRgb}, ${(alpha * 0.82).toFixed(3)})`)
  halo.addColorStop(0.45, `rgba(${colorRgb}, ${(alpha * 0.22).toFixed(3)})`)
  halo.addColorStop(1, `rgba(${colorRgb}, 0)`)
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(0, 0, haloR, 0, Math.PI * 2)
  ctx.fill()

  const spike = (len, halfW, angle, a) => {
    ctx.save()
    ctx.rotate(angle)
    ctx.fillStyle = `rgba(${coreRgb}, ${a.toFixed(3)})`
    ctx.beginPath()
    ctx.moveTo(-len, 0)
    ctx.quadraticCurveTo(0, -halfW, len, 0)
    ctx.quadraticCurveTo(0, halfW, -len, 0)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }
  const wMain = Math.max(0.85, radius * 0.055)
  spike(radius, wMain, 0, alpha)
  spike(radius, wMain, Math.PI / 2, alpha)
  if (diagRatio > 0) {
    const dLen = radius * diagRatio
    const wDiag = Math.max(0.6, radius * 0.036)
    spike(dLen, wDiag, Math.PI / 4, alpha * 0.6)
    spike(dLen, wDiag, -Math.PI / 4, alpha * 0.6)
  }
  ctx.fillStyle = `rgba(${coreRgb}, ${Math.min(1, alpha * 1.15).toFixed(3)})`
  ctx.beginPath()
  ctx.arc(0, 0, Math.max(0.9, radius * 0.068), 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
}

// ─────────────────────────────────────────────────────────────

const INERT_RUNTIME = Object.freeze({
  config: Object.freeze({}),
  triggerTransition() {
    return false
  },
  mountBook() {
    return INERT_BOOK
  },
  dispose() {},
})

/**
 * 挂载昔涟主题运行时（装饰层 + 转场引擎 + 《如我所书》书页宿主）。
 * 所有 DOM 节点、计时器、观察器与 RAF 循环都在返回的 dispose() 中一次性回收。
 */
export function mountXilianThemeRuntime(options = {}) {
  const doc = resolveDocument(options)
  const win = resolveWindow(options)
  if (!doc || !win || !doc.body) return INERT_RUNTIME

  const config = {
    assetBase: resolveAssetBase(options),
    pathPrefix: typeof options.pathPrefix === 'string' ? options.pathPrefix.replace(/\/+$/, '') : '/xilian-theme',
    enableMotion: options.enableMotion !== false,
    enableTransition: options.enableTransition !== false,
    enableDeco: options.enableDeco !== false,
    enableSplash: options.enableSplash !== false,
  }

  let disposed = false
  let splashHandle = null
  let lastSplashDiag = null
  let rafId = 0
  let transitionActive = false
  let transitionMode = 'light'
  let overlayStartMs = 0
  let stormPetals = []
  let gridCells = []
  let cobaltBlocks = []
  let bookStage = null
  // 欢迎页→旧会话 Factory 重建时的短时温热接力：旧舞台暂存 150ms，
  // 同帧/紧接着的新 mountBook(host) 直接复用（保留已解码图片与已分配画布）。
  let parkedStage = null
  let parkedStageHost = null
  let parkTimer = null
  const PARK_TTL_MS = 150
  let lastElapsedMs = 0
  let overlayStartCount = 0
  let frameCount = 0
  // 极轻量转场帧耗时诊断：仅 1 个 mode 字符串 + 5 个数字，随 lastClientDiag 上报。
  let lastTransitionPerf = null
  let perfTriggerAt = 0
  let perfRaf1At = 0
  let lastOverlayFrameAt = null
  let lastTriggerSource = ''
  let mountCount = 0
  let parkCount = 0
  let adoptCount = 0
  let bookHost = null
  // 最近一次在欢迎页可见时量到的书页视口坐标（Factory 卸载重建后仍可用于原位锚定）。
  let lastBookRect = null
  // 主对话区域（AppFrame centerCol 主内容卡片）的视口矩形与圆角；欢迎页可见期间持续缓存，
  // 转场时全部覆盖层只在它的矩形内绘制/裁切，绝不覆盖侧边栏与窗口标题栏。
  let lastPaneRect = null
  let lastPaneRadius = ''
  let transitionPaneRect = null
  // 转场期间被搬到浮层的书页：与插槽层当前舞台分开跟踪，避免 Factory 重建时互相覆盖/漏清理。
  let transitionStage = null
  let transitionStageHome = null
  const timers = new Set()

  const now = () =>
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()

  // 调度器可注入：默认走全局计时器；自检用假时钟逐帧驱动整条转场时间轴。
  const scheduler = options.scheduler ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  }
  const clocks = {
    setTimeout: typeof scheduler.setTimeout === 'function' ? scheduler.setTimeout : setTimeout,
    clearTimeout: typeof scheduler.clearTimeout === 'function' ? scheduler.clearTimeout : clearTimeout,
  }

  const later = (fn, delay) => {
    const id = clocks.setTimeout(() => {
      timers.delete(id)
      if (!disposed) fn()
    }, Math.max(0, delay))
    timers.add(id)
    return id
  }

  // 真实浏览器里 playOpen 用双 rAF 对齐 vsync；收尾/销毁时要取消尚未触发的回调。
  const openRafIds = new Set()
  const cancelPendingOpenRafs = () => {
    if (typeof win?.cancelAnimationFrame === 'function') {
      for (const id of openRafIds) {
        try { win.cancelAnimationFrame(id) } catch { /* ignore */ }
      }
    }
    openRafIds.clear()
  }

  // 1. Mount corner decoration layer (清理可能残留的旧装饰层，绝不叠多层导致暗纹变刺眼)
  let decoEl = null
  if (config.enableDeco) {
    if (typeof doc.querySelectorAll === 'function') {
      try {
        for (const stale of doc.querySelectorAll('[data-xilian-theme="deco"]')) stale.remove()
      } catch { /* ignore */ }
    }
    decoEl = doc.createElement('div')
    decoEl.className = 'xl-theme-deco-layer'
    decoEl.dataset.xilianTheme = 'deco'
    decoEl.setAttribute('aria-hidden', 'true')
    decoEl.innerHTML = buildDecoMarkup()
    doc.body.appendChild(decoEl)
  }

  // 2. Mount transition overlays inside one scoped, clipped container:
  //    scope -> veil -> bookHost(bookStage) -> mist -> canvas
  const transitionScope = doc.createElement('div')
  transitionScope.className = 'xl-transition-scope'
  transitionScope.dataset.xilianTheme = 'scope'
  transitionScope.setAttribute('aria-hidden', 'true')
  transitionScope.style.display = 'none'
  doc.body.appendChild(transitionScope)

  const veilEl = doc.createElement('div')
  veilEl.className = 'xl-transition-veil'
  veilEl.dataset.xilianTheme = 'veil'
  veilEl.setAttribute('aria-hidden', 'true')
  veilEl.style.opacity = '0'

  const mistEl = doc.createElement('div')
  mistEl.className = 'xl-transition-mist'
  mistEl.dataset.xilianTheme = 'mist'
  mistEl.setAttribute('aria-hidden', 'true')

  const canvasEl = doc.createElement('canvas')
  canvasEl.className = 'xl-transition-canvas'
  canvasEl.dataset.xilianTheme = 'canvas'
  canvasEl.setAttribute('aria-hidden', 'true')

  transitionScope.appendChild(veilEl)
  transitionScope.appendChild(mistEl)
  transitionScope.appendChild(canvasEl)

  let transitionBookHost = null
  const ensureTransitionBookHost = () => {
    if (transitionBookHost || disposed) return transitionBookHost
    transitionBookHost = doc.createElement('div')
    transitionBookHost.className = 'xl-transition-book-host'
    transitionBookHost.dataset.xilianTheme = 'transition-book'
    transitionBookHost.setAttribute('aria-hidden', 'true')
    transitionBookHost.style.display = 'none'
    transitionScope.appendChild(transitionBookHost)
    return transitionBookHost
  }

  const ANCHOR_STYLE_PROPS = ['left', 'top', 'width', 'height', 'right', 'bottom']
  const SCOPE_STYLE_PROPS = ['left', 'top', 'width', 'height', 'border-radius']

  const resetTransitionAnchor = (host) => {
    if (!host) return
    if (typeof host.removeAttribute === 'function') host.removeAttribute('data-xl-anchored')
    for (const prop of ANCHOR_STYLE_PROPS) clearStyle(host, prop)
  }

  // 相对 paneRect 的坐标换算：left = bookRect.left - paneRect.left，top 同理。
  const anchorTransitionBookHost = (host, rect, paneRect) => {
    if (!host) return
    if (rect && rect.width > 0 && rect.height > 0
      && [rect.left, rect.top, rect.width, rect.height].every((v) => Number.isFinite(v))) {
      const paneLeft = paneRect && Number.isFinite(paneRect.left) ? paneRect.left : 0
      const paneTop = paneRect && Number.isFinite(paneRect.top) ? paneRect.top : 0
      if (typeof host.setAttribute === 'function') host.setAttribute('data-xl-anchored', '1')
      setStyle(host, 'left', `${rect.left - paneLeft}px`)
      setStyle(host, 'top', `${rect.top - paneTop}px`)
      setStyle(host, 'width', `${rect.width}px`)
      setStyle(host, 'height', `${rect.height}px`)
      setStyle(host, 'right', 'auto')
      setStyle(host, 'bottom', 'auto')
    } else {
      resetTransitionAnchor(host)
    }
  }

  const findConversationPane = () => {
    try {
      if (!doc || typeof doc.querySelector !== 'function') return null
      const chat = doc.querySelector('[data-conversation-content][data-conversation-region="chat"]')
        || doc.querySelector('[data-conversation-region="chat"]')
      if (chat && typeof chat.closest === 'function') {
        const col = chat.closest('[class*="centerCol"]')
        if (col) return col
      }
      const col = doc.querySelector('[class*="centerCol"]')
      if (col) return col
      if (chat) return chat
      const root = doc.querySelector('[data-phase]')
      return root || null
    } catch {
      return null
    }
  }

  const paneRadiusOf = (pane) => {
    try {
      const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(pane) : null
      if (!cs) return ''
      if (typeof cs.borderRadius === 'string' && cs.borderRadius.trim()) return cs.borderRadius.trim()
      const parts = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]
      if (parts.every((v) => typeof v === 'string')) return parts.join(' ')
    } catch { /* ignore */ }
    return ''
  }

  const defaultPaneRect = () => ({
    left: 0,
    top: 0,
    width: Math.max(1, win.innerWidth || 1024),
    height: Math.max(1, win.innerHeight || 720),
  })

  // 转场画布尺寸统一按 paneRect + DPR 上限 1.5 计算；欢迎页可见期间提前分配好 backing store，
  // 避免在 overlayStartMs 翻书正酣时首次分配大纹理造成 GPU 抖动。
  const transitionCanvasDpr = () => Math.min(win.devicePixelRatio || 1, 1.5)
  const preallocateTransitionCanvas = (pane) => {
    if (!canvasEl || !pane) return null
    const dpr = transitionCanvasDpr()
    const w = Math.max(1, Math.round(pane.width))
    const h = Math.max(1, Math.round(pane.height))
    const pw = Math.round(w * dpr)
    const ph = Math.round(h * dpr)
    try {
      if (canvasEl.width !== pw || canvasEl.height !== ph) {
        canvasEl.width = pw
        canvasEl.height = ph
      }
    } catch { /* ignore */ }
    return { w, h, dpr }
  }

  const refreshPaneCache = () => {
    const pane = findConversationPane()
    if (!pane || typeof pane.getBoundingClientRect !== 'function') return null
    try {
      const b = pane.getBoundingClientRect()
      if (!b || ![b.left, b.top, b.width, b.height].every((v) => Number.isFinite(v))) return null
      if (!(b.width > 0) || !(b.height > 0)) return null
      lastPaneRect = { left: b.left, top: b.top, width: b.width, height: b.height }
      lastPaneRadius = paneRadiusOf(pane)
      if (!transitionActive) preallocateTransitionCanvas(lastPaneRect)
      return { rect: { ...lastPaneRect }, radius: lastPaneRadius }
    } catch {
      return null
    }
  }

  const resolveTransitionPane = () => {
    // 起手优先用欢迎页可见期间已缓存的 paneRect/radius：零 querySelector /
    // getBoundingClientRect / getComputedStyle 同步回流；仅缓存为空时才现场量一次。
    if (lastPaneRect) return { rect: { ...lastPaneRect }, radius: lastPaneRadius || '' }
    const fresh = refreshPaneCache()
    if (fresh) return fresh
    return { rect: defaultPaneRect(), radius: '' }
  }

  const showTransitionScope = (pane) => {
    const r = pane && pane.rect ? pane.rect : defaultPaneRect()
    setStyle(transitionScope, 'left', `${r.left}px`)
    setStyle(transitionScope, 'top', `${r.top}px`)
    setStyle(transitionScope, 'width', `${r.width}px`)
    setStyle(transitionScope, 'height', `${r.height}px`)
    setStyle(transitionScope, 'border-radius', pane && pane.radius ? pane.radius : '0px')
    transitionScope.style.display = 'block'
  }

  const resetTransitionScope = () => {
    for (const prop of SCOPE_STYLE_PROPS) clearStyle(transitionScope, prop)
    transitionScope.style.display = 'none'
  }

  const hostConnected = (host) => {
    if (!host) return false
    if (typeof host.isConnected === 'boolean') return host.isConnected
    try {
      if (typeof doc.contains === 'function') return doc.contains(host)
    } catch { /* ignore */ }
    // DOM mock / 无 isConnected 的环境：维持旧行为，由调用方 moveTo。
    return true
  }

  const forceReflow = (stage) => {
    const el = stage && stage.el
    if (!el) return
    try {
      if (typeof el.getBoundingClientRect === 'function') el.getBoundingClientRect()
      void el.offsetWidth
    } catch { /* ignore */ }
  }

  const clearTransitionHost = () => {
    if (!transitionBookHost) return
    const children = transitionBookHost.children ? Array.from(transitionBookHost.children) : []
    for (const child of children) {
      try {
        if (typeof transitionBookHost.removeChild === 'function') transitionBookHost.removeChild(child)
        else if (typeof child.remove === 'function') child.remove()
      } catch { /* ignore */ }
    }
    resetTransitionAnchor(transitionBookHost)
    transitionBookHost.style.display = 'none'
  }

  const hideTransitionBookAtSwap = () => {
    const stage = transitionStage || bookStage
    if (stage) {
      try { stage.closeCover() } catch { /* ignore */ }
      try { stage.setVisible(false) } catch { /* ignore */ }
    }
    if (transitionBookHost) transitionBookHost.style.display = 'none'
  }

  const ctx = typeof canvasEl.getContext === 'function' ? canvasEl.getContext('2d') : null

  function syncCanvas() {
    // 转场画布 DPR 上限 1.5：动态粒子/扫描线在 1.5x 与 2x 肉眼几乎无差，
    // 但像素填充量直降约 44%，避免与 3D 翻书/新会话挂载争抢 GPU。
    const pane = transitionPaneRect || lastPaneRect || defaultPaneRect()
    return preallocateTransitionCanvas(pane)
  }

  // 亮色樱吹雪：按 3 档色调一次性预绘离屏精灵，每帧只需 globalAlpha + 变换 + drawImage。
  const PETAL_SPRITE_BASE_SIZE = 18
  const PETAL_SPRITE_LOGICAL_SIZE = 48
  const PETAL_SPRITE_SCALE = 2
  const PETAL_TONE_STOPS = [
    [[0, '229, 130, 162', 0.96], [0.52, '246, 184, 206', 0.94], [1, '255, 242, 248', 0.9]],
    [[0, '238, 154, 184', 0.94], [0.55, '252, 208, 226', 0.92], [1, '255, 248, 251', 0.88]],
    [[0, '214, 152, 212', 0.9], [0.55, '244, 202, 232', 0.88], [1, '255, 246, 252', 0.86]],
  ]
  let petalSprites

  const drawPetalShape = (context, size, toneIndex, alpha) => {
    const stops = PETAL_TONE_STOPS[toneIndex] || PETAL_TONE_STOPS[0]
    context.beginPath()
    context.moveTo(0, size * 0.95)
    context.bezierCurveTo(-size * 0.8, size * 0.42, -size * 0.88, -size * 0.48, -size * 0.25, -0.96 * size)
    context.lineTo(0, -size * 0.66)
    context.lineTo(size * 0.25, -0.96 * size)
    context.bezierCurveTo(size * 0.88, -size * 0.48, size * 0.8, size * 0.42, 0, size * 0.95)
    context.closePath()
    // 花瓣用「深粉 → 浅粉 → 近白」的线性渐变 + 极细描边，纯色填充会像橡皮块
    const grad = context.createLinearGradient(0, size * 0.95, 0, -size * 0.96)
    for (const [at, rgb, baseAlpha] of stops) {
      grad.addColorStop(at, `rgba(${rgb}, ${(alpha * baseAlpha).toFixed(3)})`)
    }
    context.fillStyle = grad
    context.fill()
    context.strokeStyle = `rgba(224, 130, 164, ${(alpha * 0.3).toFixed(3)})`
    context.lineWidth = 0.7
    context.stroke()
  }

  const buildPetalSprite = (toneIndex) => {
    try {
      const canvas = doc.createElement('canvas')
      if (!canvas || typeof canvas.getContext !== 'function') return null
      canvas.width = PETAL_SPRITE_LOGICAL_SIZE * PETAL_SPRITE_SCALE
      canvas.height = PETAL_SPRITE_LOGICAL_SIZE * PETAL_SPRITE_SCALE
      const c = canvas.getContext('2d')
      if (!c || typeof c.scale !== 'function' || typeof c.translate !== 'function'
        || typeof c.createLinearGradient !== 'function' || typeof c.bezierCurveTo !== 'function'
        || typeof c.fill !== 'function' || typeof c.stroke !== 'function') return null
      c.scale(PETAL_SPRITE_SCALE, PETAL_SPRITE_SCALE)
      c.translate(PETAL_SPRITE_LOGICAL_SIZE / 2, PETAL_SPRITE_LOGICAL_SIZE / 2)
      drawPetalShape(c, PETAL_SPRITE_BASE_SIZE, toneIndex, 1)
      return canvas
    } catch {
      return null
    }
  }

  const ensurePetalSprites = () => {
    if (petalSprites !== undefined) return petalSprites
    const list = [0, 1, 2].map((toneIndex) => buildPetalSprite(toneIndex))
    petalSprites = list.every(Boolean) ? list : null
    return petalSprites
  }

  // 运行时挂载后空闲预热樱花精灵，保证转场第一帧零离屏 canvas 分配。
  let petalPrewarmHandle = null
  let petalPrewarmKind = null
  const cancelPetalPrewarm = () => {
    if (petalPrewarmHandle === null) return
    try {
      if (petalPrewarmKind === 'idle' && typeof win?.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(petalPrewarmHandle)
      } else if (petalPrewarmKind === 'timeout' && typeof win?.clearTimeout === 'function') {
        win.clearTimeout(petalPrewarmHandle)
      } else if (petalPrewarmKind === 'timer') {
        clocks.clearTimeout(petalPrewarmHandle)
      }
    } catch { /* ignore */ }
    petalPrewarmHandle = null
    petalPrewarmKind = null
  }
  const runPetalPrewarm = () => {
    petalPrewarmHandle = null
    petalPrewarmKind = null
    if (disposed || transitionActive) return
    ensurePetalSprites()
    if (lastPaneRect) preallocateTransitionCanvas(lastPaneRect)
  }
  const schedulePetalPrewarm = () => {
    if (disposed) return
    try {
      if (typeof win?.requestIdleCallback === 'function') {
        petalPrewarmKind = 'idle'
        petalPrewarmHandle = win.requestIdleCallback(runPetalPrewarm, { timeout: 1500 })
        return
      }
      if (typeof win?.setTimeout === 'function') {
        petalPrewarmKind = 'timeout'
        petalPrewarmHandle = win.setTimeout(runPetalPrewarm, 250)
        return
      }
      petalPrewarmKind = 'timer'
      petalPrewarmHandle = clocks.setTimeout(runPetalPrewarm, 250)
    } catch { /* ignore */ }
  }

  function spawnSakuraStorm(w, h) {
    stormPetals = []
    for (let i = 0; i < 120; i++) {
      const fromBook = i < 54
      stormPetals.push({
        delay: fromBook ? Math.random() * 0.28 : 0.14 + Math.random() * 0.52,
        life: 1.05 + Math.random() * 0.65,
        x: fromBook ? w * (0.46 + (Math.random() - 0.5) * 0.22) : w * (0.78 + Math.random() * 0.4),
        y: fromBook ? h * (0.46 + (Math.random() - 0.5) * 0.28) : h * (-0.16 + Math.random() * 0.9),
        vx: -(w * (0.55 + Math.random() * 0.6)),
        vy: fromBook ? (Math.random() - 0.42) * h * 0.65 : h * (0.22 + Math.random() * 0.38),
        size: 9 + Math.random() * 18,
        rot: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() < 0.5 ? -1 : 1) * (2.2 + Math.random() * 4.2),
        flip: Math.random() * Math.PI * 2,
        flipSpeed: 3.2 + Math.random() * 4.6,
        swirlAmp: 16 + Math.random() * 40,
        swirlFreq: 2.5 + Math.random() * 3.0,
        swirlPhase: Math.random() * Math.PI * 2,
        tone: Math.random(),
      })
    }
  }

  function spawnDarkMatrix(w, h) {
    gridCells = []
    const colW = 44
    const rowH = 22
    const cols = Math.ceil(w / colW)
    const rows = Math.ceil(h / rowH)
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const rnd = Math.random()
        if (rnd > 0.24) continue
        const spanC = rnd < 0.07 ? 2 : 1
        gridCells.push({
          x: c * colW,
          y: r * rowH,
          w: spanC * colW - 2,
          h: rowH - 2,
          kind: rnd < 0.1 ? 'glass' : rnd < 0.19 ? 'wire' : 'tag',
          tag: HEX_TAGS[Math.floor(Math.random() * HEX_TAGS.length)],
          intensity: 0.45 + Math.random() * 0.55,
        })
      }
    }
    cobaltBlocks = []
    for (let i = 0; i < 46; i++) {
      const isWide = Math.random() < 0.42
      cobaltBlocks.push({
        x: Math.random() * Math.max(10, w - 90),
        y: Math.random() * Math.max(10, h - 24),
        w: isWide ? 44 + Math.random() * 96 : 16 + Math.random() * 36,
        h: isWide ? 6 + Math.random() * 10 : 8 + Math.random() * 14,
        driftX: (Math.random() < 0.5 ? -1 : 1) * (14 + Math.random() * 34),
        tone: Math.random(),
        hasBorder: Math.random() < 0.35,
      })
    }
  }

  function renderTransitionFrame(nowMs) {
    rafId = 0
    if (disposed || !transitionActive) return
    // 以「第一帧自己的时间戳」为基线：RAF 时间戳与 performance.now() 在部分桌面/离屏
    // 合成环境里并不对齐，按定时器时刻相减会得到负值或几秒的跳变，进而被误判成 idle。
    if (!overlayStartMs) overlayStartMs = nowMs
    const elapsed = Math.max(0, nowMs - overlayStartMs)
    const frame = computeTransitionFrame(transitionMode, elapsed)
    lastElapsedMs = elapsed
    frameCount += 1
    if (lastTransitionPerf) {
      if (lastTransitionPerf.frames === 0) {
        lastTransitionPerf.firstOverlayMs = Math.max(0, Math.round((now() - perfTriggerAt) * 10) / 10)
      }
      if (lastOverlayFrameAt !== null && Number.isFinite(nowMs)) {
        const gap = Math.max(0, nowMs - lastOverlayFrameAt)
        if (gap > lastTransitionPerf.maxFrameGapMs) {
          lastTransitionPerf.maxFrameGapMs = Math.round(gap * 10) / 10
          lastTransitionPerf.maxFrameGapAtMs = Math.round(elapsed * 10) / 10
        }
      }
      lastOverlayFrameAt = Number.isFinite(nowMs) ? nowMs : null
      lastTransitionPerf.frames += 1
    }
    const dim = syncCanvas()
    if (ctx) {
      ctx.setTransform(dim.dpr, 0, 0, dim.dpr, 0, 0)
      ctx.clearRect(0, 0, dim.w, dim.h)
    }
    if (frame.overlay === 'sakura') {
      mistEl.style.opacity = frame.mistOpacity.toFixed(3)
      if (ctx) drawSakuraStorm(ctx, dim, elapsed)
    } else {
      mistEl.style.opacity = '0'
      if (ctx) drawMatrix(frame, dim)
    }
    if (frame.done) {
      finishTransition()
      return
    }
    if (typeof win.requestAnimationFrame === 'function') rafId = win.requestAnimationFrame(renderTransitionFrame)
  }

  function drawSakuraStorm(context, dim, elapsedMs) {
    const elapsed = elapsedMs / 1000
    const sprites = ensurePetalSprites()
    for (const p of stormPetals) {
      const lt = elapsed - p.delay
      if (lt <= 0 || lt >= p.life) continue
      const u = lt / p.life
      const alpha = Math.min(1, u / 0.14) * (u < 0.68 ? 1 : Math.pow(Math.max(0, 1 - (u - 0.68) / 0.32), 1.3))
      if (alpha < 0.02) continue
      const px = p.x + p.vx * lt + Math.sin(lt * p.swirlFreq + p.swirlPhase) * p.swirlAmp
      const py = p.y + p.vy * lt + Math.cos(lt * p.swirlFreq * 0.8 + p.swirlPhase) * (p.swirlAmp * 0.45)
      const sy = 0.22 + 0.78 * Math.abs(Math.cos(p.flip + p.flipSpeed * lt))
      const toneIndex = p.tone < 0.45 ? 0 : p.tone < 0.8 ? 1 : 2
      const sprite = sprites ? sprites[toneIndex] : null
      context.save()
      context.translate(px, py)
      context.rotate(p.rot + p.rotSpeed * lt)
      context.scale(1, sy)
      if (sprite) {
        // 离屏精灵路径：每帧仅 alpha + 变换 + drawImage，零渐变/路径重建。
        context.globalAlpha = alpha
        const scale = p.size / PETAL_SPRITE_BASE_SIZE
        const side = PETAL_SPRITE_LOGICAL_SIZE * scale
        context.drawImage(sprite, -side / 2, -side / 2, side, side)
      } else {
        // 离屏 canvas 不可用时优雅回退到原路径绘制。
        drawPetalShape(context, p.size, toneIndex, alpha)
      }
      context.restore()
    }
    void dim
  }

  function drawMatrix(frame, dim) {
    if (!ctx) return
    const scanY = frame.scanline * (dim.h + 24) - 12
    const strength = Math.max(0, Math.min(1, frame.strength || 0))
    const fillBand = (y0, y1) => {
      if (y1 <= y0) return
      // 封幕 -> 跃迁底色：深蓝黑渐变 + 4px 细扫描线（与暗色预览的终端帷幕一致）
      const bg = ctx.createLinearGradient(0, y0, 0, y1)
      bg.addColorStop(0, 'rgba(13, 18, 30, 0.96)')
      bg.addColorStop(0.5, 'rgba(17, 24, 42, 0.97)')
      bg.addColorStop(1, 'rgba(12, 16, 27, 0.96)')
      ctx.fillStyle = bg
      ctx.fillRect(0, y0, dim.w, y1 - y0)
      ctx.fillStyle = 'rgba(132, 178, 245, 0.035)'
      const startLine = Math.floor(y0 / 4) * 4
      for (let ly = startLine; ly < y1; ly += 4) ctx.fillRect(0, ly, dim.w, 1)
    }
    const drawWavefront = (y, s, label) => {
      if (s <= 0.01) return
      // 1) 柔性蓝紫能量尾迹（领先边缘上方）
      const wakeH = 92
      const wg = ctx.createLinearGradient(0, y - wakeH, 0, y + 18)
      wg.addColorStop(0, 'rgba(32, 74, 178, 0)')
      wg.addColorStop(0.55, `rgba(54, 114, 224, ${(0.16 * s).toFixed(3)})`)
      wg.addColorStop(0.84, `rgba(99, 158, 232, ${(0.34 * s).toFixed(3)})`)
      wg.addColorStop(0.92, `rgba(176, 214, 255, ${(0.62 * s).toFixed(3)})`)
      wg.addColorStop(1, 'rgba(99, 158, 232, 0)')
      ctx.fillStyle = wg
      ctx.fillRect(0, y - wakeH, dim.w, wakeH + 18)
      // 2) 光学细丝：左右两端收细
      const fg = ctx.createLinearGradient(0, 0, dim.w, 0)
      fg.addColorStop(0, 'rgba(140, 192, 250, 0)')
      fg.addColorStop(0.12, `rgba(140, 192, 250, ${(0.75 * s).toFixed(3)})`)
      fg.addColorStop(0.5, `rgba(218, 236, 255, ${(0.92 * s).toFixed(3)})`)
      fg.addColorStop(0.88, `rgba(140, 192, 250, ${(0.75 * s).toFixed(3)})`)
      fg.addColorStop(1, 'rgba(140, 192, 250, 0)')
      ctx.fillStyle = fg
      ctx.fillRect(0, y - 0.75, dim.w, 1.5)
      // 3) 建筑标尺刻度 + 终端状态字
      ctx.fillStyle = `rgba(176, 214, 255, ${(0.38 * s).toFixed(3)})`
      for (let x = 24; x < dim.w - 24; x += 44) ctx.fillRect(x, y - 4, 1, 4)
      if (label) {
        ctx.font = '10px Consolas, monospace'
        ctx.fillStyle = `rgba(176, 214, 255, ${(0.65 * s).toFixed(3)})`
        ctx.fillText(label, 18, y - 8)
      }
    }
    const drawWake = (y, s) => {
      if (s <= 0.01) return
      ctx.font = '9.5px Consolas, monospace'
      for (const cell of gridCells) {
        const cy = cell.y + cell.h * 0.5
        if (cy < y - 128 || cy > y + 26) continue
        const dist = cy <= y ? (y - cy) / 128 : (cy - y) / 26
        const env = Math.pow(Math.max(0, 1 - dist), 1.45) * s * cell.intensity
        if (env < 0.03) continue
        if (cell.kind === 'glass') {
          ctx.fillStyle = `rgba(54, 108, 216, ${(env * 0.24).toFixed(3)})`
          ctx.fillRect(cell.x, cell.y, cell.w, cell.h)
          ctx.fillStyle = `rgba(168, 212, 255, ${(env * 0.42).toFixed(3)})`
          ctx.fillRect(cell.x, cell.y, cell.w, 1)
        } else if (cell.kind === 'wire') {
          ctx.strokeStyle = `rgba(124, 178, 242, ${(env * 0.34).toFixed(3)})`
          ctx.lineWidth = 0.8
          ctx.strokeRect(cell.x + 0.5, cell.y + 0.5, cell.w - 1, cell.h - 1)
          ctx.fillStyle = `rgba(186, 222, 255, ${(env * 0.55).toFixed(3)})`
          ctx.fillRect(cell.x, cell.y, 2, 2)
        } else {
          ctx.fillStyle = `rgba(156, 202, 252, ${(env * 0.52).toFixed(3)})`
          ctx.fillText(cell.tag, cell.x + 4, cell.y + 13)
        }
      }
      // 钴蓝像素数据方块：先画一层极轻量外扩半透明同色柔光矩形（零 blur pass），
      // 再画数据块本体与细描边——彻底去掉每帧几十次 ctx.shadowBlur 高斯模糊。
      for (const b of cobaltBlocks) {
        const by = b.y + b.h * 0.5
        if (by < y - 150 || by > y + 54) continue
        const dist = by <= y ? (y - by) / 150 : (by - y) / 54
        const env = Math.pow(Math.max(0, 1 - dist), 1.25) * s
        if (env < 0.04) continue
        const bx = b.x + b.driftX * (1 - dist)
        let core
        let halo
        if (b.tone < 0.5) {
          core = `rgba(37, 84, 212, ${(env * 0.68).toFixed(3)})`
          halo = `rgba(56, 118, 255, ${(env * 0.24).toFixed(3)})`
        } else if (b.tone < 0.82) {
          core = `rgba(64, 128, 242, ${(env * 0.56).toFixed(3)})`
          halo = `rgba(99, 158, 232, ${(env * 0.22).toFixed(3)})`
        } else {
          core = `rgba(126, 194, 255, ${(env * 0.48).toFixed(3)})`
          halo = `rgba(140, 192, 250, ${(env * 0.22).toFixed(3)})`
        }
        const glow = 4.5
        ctx.fillStyle = halo
        ctx.fillRect(bx - glow, b.y - glow, b.w + glow * 2, b.h + glow * 2)
        ctx.fillStyle = core
        ctx.fillRect(bx, b.y, b.w, b.h)
        if (b.hasBorder) {
          ctx.strokeStyle = `rgba(186, 222, 255, ${(env * 0.52).toFixed(3)})`
          ctx.lineWidth = 0.8
          ctx.strokeRect(bx + 0.5, b.y + 0.5, b.w - 1, b.h - 1)
        }
      }
    }
    if (frame.phase === 'sealing') {
      fillBand(0, Math.min(dim.h, Math.max(0, scanY)))
      drawWake(scanY, strength)
      drawWavefront(scanY, Math.min(1, strength * 1.15), 'δ-me13 // SYNCING')
    } else if (frame.phase === 'sealed') {
      fillBand(0, dim.h)
      drawWake(dim.h, strength)
    } else if (frame.phase === 'revealing') {
      fillBand(Math.max(0, scanY), dim.h)
      drawWake(scanY, strength)
      drawWavefront(scanY, strength, 'δ-me13 // ONLINE')
    }
  }

  function finishTransition() {
    if (!transitionActive) return
    transitionActive = false
    cancelPendingOpenRafs()
    if (rafId && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId)
      rafId = 0
    }
    mistEl.style.opacity = '0'
    veilEl.style.opacity = '0'
    clearStyle(veilEl, 'transition')
    // 必须清掉画布上的最后一帧：收尾定时器与覆盖层时长可能正好重合，
    // 差一帧就会把上一场的花瓣/扫描线冻在屏幕上。
    if (ctx && typeof ctx.clearRect === 'function') {
      if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvasEl.width, canvasEl.height)
    }
    const stage = transitionStage || bookStage
    const hadTransitionStage = !!transitionStage
    const home = hadTransitionStage ? transitionStageHome : bookHost
    if (stage) {
      try { stage.closeCover() } catch { /* ignore */ }
      try { stage.setVisible(false) } catch { /* ignore */ }
    }
    // 若转场期间又有新的插槽层挂载，它的舞台也必须保持合上/隐藏。
    if (bookStage && bookStage !== stage) {
      try { bookStage.closeCover() } catch { /* ignore */ }
      try { bookStage.setVisible(false) } catch { /* ignore */ }
    }
    // 先把浮层彻底清空并隐藏，再把书页搬回宿主或销毁；这样无论真实 DOM
    // 还是测试 mock，都不会有节点以可见/翻开态留在固定定位浮层里。
    clearTransitionHost()
    transitionStage = null
    transitionStageHome = null
    if (stage) {
      const replacedByNewLayer = hadTransitionStage && bookStage && bookStage !== stage
      if (!replacedByNewLayer && hostConnected(home)) {
        try { stage.moveTo(home) } catch { /* ignore */ }
        // 兜底：意图提前起播后若用户取消导航（仍停在欢迎页），把书页重新亮起来。
        try {
          const stillHero = !!(doc && typeof doc.querySelector === 'function'
            && doc.querySelector('[data-conversation-content][data-content-phase="hero"]'))
          if (stillHero && stage === bookStage && typeof stage.setVisible === 'function') {
            stage.setVisible(true)
          }
        } catch { /* ignore */ }
      } else {
        // 原宿主已被 React Factory 卸载，或舞台已被新层替换：彻底销毁，绝不留在转场浮层。
        try { stage.dispose() } catch { /* ignore */ }
        if (bookStage === stage) {
          bookStage = null
          bookHost = null
        }
      }
    }
    for (const id of timers) clocks.clearTimeout(id)
    timers.clear()
    // 隐藏并清空 scoped 容器上的临时定位/圆角样式，等待下一场重新量 paneRect。
    resetTransitionScope()
    transitionPaneRect = null
    // 转场彻底结束后异步补报一次真实 perf（0ms 定时器，不阻塞收尾动画帧）。
    if (typeof options.onTransitionEnd === 'function' && lastTransitionPerf) {
      const perf = { ...lastTransitionPerf }
      let callbackTimer = null
      try {
        callbackTimer = clocks.setTimeout(() => {
          if (callbackTimer !== null) timers.delete(callbackTimer)
          if (disposed) return
          try { options.onTransitionEnd(perf) } catch { /* ignore */ }
        }, 0)
        if (callbackTimer !== undefined && callbackTimer !== null) timers.add(callbackTimer)
      } catch { /* ignore */ }
    }
  }

  function triggerTransition(onSwap, source) {
    if (disposed || !config.enableTransition || transitionActive) return false
    const reduced = prefersReducedMotion(win)
    if (reduced) {
      if (typeof onSwap === 'function') onSwap()
      return false
    }
    lastTriggerSource = source || 'hero'
    const mode = detectThemeMode(doc)
    const tl = TRANSITION_TIMELINE[mode]
    transitionMode = mode
    perfTriggerAt = now()
    perfRaf1At = 0
    lastOverlayFrameAt = null
    lastTransitionPerf = { mode, raf1Ms: 0, raf2Ms: 0, firstOverlayMs: 0, maxFrameGapMs: 0, maxFrameGapAtMs: 0, frames: 0 }
    // 把整场转场（帷幕/翻书/迷雾/樱吹雪/蓝光矩阵）收束到主对话区域主卡片内；
    // 优先直接使用欢迎页已缓存的 lastPaneRect/lastPaneRadius（零同步回流），
    // 只有缓存为空时才现场量一次，极简环境再无则退回全视口兜底。
    const isSplashHandoff = lastTriggerSource === 'splash'
    const pane = isSplashHandoff
      ? {
          rect: {
            left: 0,
            top: 0,
            width: Math.max(320, Number(win.innerWidth) || 1200),
            height: Math.max(240, Number(win.innerHeight) || 640),
          },
          radius: '0px',
        }
      : resolveTransitionPane()
    transitionPaneRect = { ...pane.rect }
    showTransitionScope({ rect: transitionPaneRect, radius: pane.radius })
    transitionActive = true
    mistEl.style.opacity = '0'
    // 0ms 立即落帷（不做 opacity 淡入），避免新会话 DOM 首帧从半透明帷幕下闪出。
    setStyle(veilEl, 'transition', 'none')
    veilEl.style.opacity = '1'
    let activeStage = bookStage
    let stageHome = bookHost
    if (isSplashHandoff && !activeStage) {
      // 直接打开旧会话时没有欢迎页舞台：临时建一座居中书页舞台播完翻书后在收尾自动销毁
      const tempHost = ensureTransitionBookHost()
      if (tempHost) {
        activeStage = mountBookStage(tempHost, {
          document: doc,
          window: win,
          assetBase: config.assetBase,
          enableMotion: config.enableMotion,
        })
        stageHome = null
      }
    }
    transitionStage = activeStage
    transitionStageHome = stageHome
    if (activeStage) {
      // 原位锚定优先用欢迎页可见期间缓存的 lastBookRect：欢迎页→旧会话时旧舞台已被
      // Factory 卸载，新舞台处于 active 布局/隐藏态，直接量新节点会得到错误位置。
      // 开屏接力（source='splash'）从视口正中央直接翻开，不套用旧欢迎页偏移。
      let anchorRect = isSplashHandoff ? null : lastBookRect
      if (!isSplashHandoff && !anchorRect && typeof activeStage.measureRect === 'function') {
        anchorRect = activeStage.measureRect()
      }
      const bookHostEl = ensureTransitionBookHost()
      if (bookHostEl) {
        // bookHost 在 scope 内绝对定位，left/top 必须换算成相对 paneRect 的坐标。
        anchorTransitionBookHost(bookHostEl, anchorRect, transitionPaneRect)
        bookHostEl.style.display = 'flex'
        // 清掉上一场可能遗留的子节点（保留当前书页），保证浮层是干净的。
        const stale = bookHostEl.children
          ? Array.from(bookHostEl.children).filter((child) => child !== activeStage.el)
          : []
        for (const child of stale) {
          try {
            if (typeof bookHostEl.removeChild === 'function') bookHostEl.removeChild(child)
            else if (typeof child.remove === 'function') child.remove()
          } catch { /* ignore */ }
        }
        // 确保封面先处于合上态、搬到 scoped 浮层；若温热舞台已有现成画布纹理，
        // prepareOpening() 只显示并停掉 RAF，绝不在此同步重画 drawFrameArt / publishRect。
        try { activeStage.closeCover() } catch { /* ignore */ }
        try { activeStage.moveTo(bookHostEl) } catch { /* ignore */ }
        let reusedPaintedFrame = false
        if (typeof activeStage.prepareOpening === 'function') {
          try { reusedPaintedFrame = activeStage.prepareOpening() === true } catch { reusedPaintedFrame = false }
        }
        if (!reusedPaintedFrame) {
          try { activeStage.setVisible(true) } catch { /* ignore */ }
        }
        const playOpenNow = () => {
          if (disposed || !transitionActive) return
          if (transitionStage !== activeStage) return
          try { activeStage.playOpen() } catch { /* ignore */ }
        }
        if (options.scheduler || typeof win.requestAnimationFrame !== 'function') {
          // 假时钟/极简测试环境保持原有 16ms 兼容；仅兜底路径需要 forceReflow。
          forceReflow(activeStage)
          later(playOpenNow, 16)
        } else {
          // 真实浏览器恢复双 rAF：让 React 提交并光栅化新/旧会话 DOM 的重帧先过去，
          // 再在干净的 vsync 帧推起 3D 翻书；双 rAF 已保证闭合态先绘制，不做 forceReflow。
          const firstId = win.requestAnimationFrame(() => {
            openRafIds.delete(firstId)
            if (disposed || !transitionActive || transitionStage !== activeStage) return
            if (lastTransitionPerf) {
              const t1 = now()
              perfRaf1At = t1
              lastTransitionPerf.raf1Ms = Math.max(0, Math.round((t1 - perfTriggerAt) * 10) / 10)
            }
            const secondId = win.requestAnimationFrame(() => {
              openRafIds.delete(secondId)
              if (disposed || !transitionActive || transitionStage !== activeStage) return
              if (lastTransitionPerf) {
                const t2 = now()
                lastTransitionPerf.raf2Ms = Math.max(0, Math.round((t2 - perfRaf1At) * 10) / 10)
              }
              playOpenNow()
            })
            if (secondId !== undefined && secondId !== null) openRafIds.add(secondId)
          })
          if (firstId !== undefined && firstId !== null) openRafIds.add(firstId)
        }
      }
    }
    later(() => {
      overlayStartMs = 0
      overlayStartCount += 1
      const dim = syncCanvas()
      if (mode === 'light') spawnSakuraStorm(dim.w, dim.h)
      else spawnDarkMatrix(dim.w, dim.h)
      if (typeof win.requestAnimationFrame === 'function') rafId = win.requestAnimationFrame(renderTransitionFrame)
    }, tl.overlayStartMs)
    // 封幕完成的那一刻立刻收书并隐藏转场浮层：之后樱吹雪/第二波扫描线揭幕时，
    // 新/旧会话画面上绝不会再残留一本翻开的书。
    later(() => {
      hideTransitionBookAtSwap()
      if (typeof onSwap === 'function') onSwap()
      // 封幕完成后让 veil 在剩余时间里平滑淡出，与迷雾/第二波揭幕同步；
      // 预留 80ms 余量，确保 endMs 前完全透明，揭幕时对话页内容柔和浮现不硬切。
      const fadeMs = Math.max(160, tl.endMs - tl.swapAtMs - 80)
      setStyle(veilEl, 'transition', `opacity ${fadeMs}ms cubic-bezier(0.22, 0.61, 0.36, 1)`)
      try {
        if (typeof veilEl.getBoundingClientRect === 'function') veilEl.getBoundingClientRect()
      } catch { /* ignore */ }
      veilEl.style.opacity = '0'
    }, tl.swapAtMs)
    later(() => finishTransition(), tl.endMs)
    return true
  }

  const clearParkTimer = () => {
    if (parkTimer !== null) {
      try { clocks.clearTimeout(parkTimer) } catch { /* ignore */ }
      parkTimer = null
    }
  }

  const disposeParkedStage = () => {
    clearParkTimer()
    const stage = parkedStage
    parkedStage = null
    parkedStageHost = null
    if (stage) {
      try { stage.dispose() } catch { /* ignore */ }
    }
  }

  const parkStage = (stage) => {
    if (!stage) return false
    if (transitionStage === stage) {
      // 早期 intent 转场已接管该舞台：旧层卸载只释放插槽引用，不销毁也不暂存，
      // 由 finishTransition 按原宿主是否还连接/是否被新层替换决定搬回或销毁。
      if (bookStage === stage) {
        bookStage = null
        bookHost = null
      }
      return true
    }
    if (disposed || stage !== bookStage) {
      try { stage.dispose() } catch { /* ignore */ }
      return false
    }
    if (parkedStage && parkedStage !== stage) disposeParkedStage()
    const home = bookHost
    bookStage = null
    bookHost = null
    parkedStage = stage
    parkedStageHost = home
    // 停止书页 RAF 但保留 DOM/图片/画布与最后姿态，供紧接着的新宿主直接接管。
    try { stage.setVisible(false) } catch { /* ignore */ }
    clearParkTimer()
    parkTimer = clocks.setTimeout(() => {
      parkTimer = null
      const parked = parkedStage
      parkedStage = null
      parkedStageHost = null
      if (parked) {
        try { parked.dispose() } catch { /* ignore */ }
      }
    }, PARK_TTL_MS)
    parkCount += 1
    return true
  }

  const adoptParkedStage = (container) => {
    if (!parkedStage) return null
    clearParkTimer()
    const stage = parkedStage
    parkedStage = null
    parkedStageHost = null
    try {
      if (typeof stage.moveTo === 'function') stage.moveTo(container)
      else if (stage.el && typeof container.appendChild === 'function') container.appendChild(stage.el)
    } catch { /* ignore */ }
    if (bookStage && bookStage !== stage) {
      const stale = bookStage
      bookStage = null
      bookHost = null
      try { stale.dispose() } catch { /* ignore */ }
    }
    bookStage = stage
    bookHost = container
    adoptCount += 1
    return stage
  }

  function mountBook(container) {
    if (disposed || !container) return INERT_BOOK
    const warmed = adoptParkedStage(container)
    if (warmed) return warmed
    if (bookStage) {
      const previous = bookStage
      const isTransitionBook = transitionActive
        && transitionStage === previous
        && transitionBookHost
        && previous.el
        && previous.el.parentNode === transitionBookHost
      if (isTransitionBook) {
        // 新挂载的 XilianBookLayer(hero=false) 不能抢走/销毁正在转场的书；
        // 旧舞台继续由 transitionStage 管理并在收尾时清理。
      } else {
        bookStage = null
        bookHost = null
        try { previous.dispose() } catch { /* ignore */ }
      }
    }
    const stage = mountBookStage(container, {
      document: doc,
      window: win,
      assetBase: config.assetBase,
      enableMotion: config.enableMotion,
      onRect: (rect) => {
        lastBookRect = rect
        // 欢迎页可见期间书页每帧上报时同步缓存主对话区域矩形/圆角，作为 Factory
        // 卸载旧节点后 triggerTransition() 的兜底。
        refreshPaneCache()
      },
      onDispose: () => {
        if (bookStage === stage) {
          bookStage = null
          bookHost = null
        }
        if (transitionStage === stage) {
          transitionStage = null
          transitionStageHome = null
        }
        if (parkedStage === stage) {
          clearParkTimer()
          parkedStage = null
          parkedStageHost = null
        }
      },
    })
    if (!stage || stage === INERT_BOOK) return stage || INERT_BOOK
    bookStage = stage
    bookHost = container
    mountCount += 1
    // 插槽层卸载可见欢迎页舞台时调用 park() 做 150ms 温热暂存。
    stage.park = () => parkStage(stage)
    return stage
  }

  function playSplash(playOpts = {}) {
    if (disposed) return false
    const force = playOpts && playOpts.force === true
    const mode = playOpts && (playOpts.mode === 'dark' || playOpts.mode === 'light')
      ? playOpts.mode
      : detectThemeMode(doc)
    const ok = shouldPlayStartupSplash({
      mode,
      enableSplash: config.enableSplash,
      enableMotion: config.enableMotion,
      reducedMotion: prefersReducedMotion(win),
      win,
      storage: playOpts.storage,
      force,
    })
    if (!ok) return false
    if (splashHandle) {
      try { splashHandle.dispose() } catch { /* ignore */ }
      splashHandle = null
    }
    const handle = mountStartupSplash({
      mode,
      document: doc,
      window: win,
      assetBase: config.assetBase,
      scheduler: playOpts.scheduler || options.scheduler,
      storage: playOpts.storage,
      onDone: (reason, diag) => {
        if (splashHandle === handle) splashHandle = null
        if (diag) lastSplashDiag = { ...diag }
        if (typeof options.onSplashDone === 'function' && diag) {
          try { options.onSplashDone({ ...diag }) } catch { /* ignore */ }
        }
        if (typeof playOpts.onDone === 'function') {
          try { playOpts.onDone(reason, diag) } catch { /* ignore */ }
        }
      },
    })
    if (!handle || !handle.el) return false
    splashHandle = handle
    return true
  }

  function dispose() {
    if (disposed) return
    disposed = true
    transitionActive = false
    if (splashHandle) {
      try { splashHandle.dispose() } catch { /* ignore */ }
      splashHandle = null
    }
    cancelPendingOpenRafs()
    if (rafId && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId)
      rafId = 0
    }
    for (const id of timers) clocks.clearTimeout(id)
    timers.clear()
    cancelPetalPrewarm()
    clearParkTimer()
    const stages = new Set([bookStage, transitionStage, parkedStage].filter(Boolean))
    for (const stage of stages) {
      try { stage.dispose() } catch { /* ignore */ }
    }
    bookStage = null
    bookHost = null
    parkedStage = null
    parkedStageHost = null
    transitionStage = null
    transitionStageHome = null
    transitionPaneRect = null
    decoEl?.remove()
    veilEl.remove()
    mistEl.remove()
    canvasEl.remove()
    if (transitionBookHost) transitionBookHost.remove()
    if (transitionScope) transitionScope.remove()
    transitionBookHost = null
  }

  schedulePetalPrewarm()

  // 真实浏览器环境下亮色首次启动自动播放开屏动画（暗色/reduced-motion/同窗重载自动跳过）。
  // 用 try/catch 彻底隔离：开屏任何异常都绝不允许中断主题运行时初始化或导致装饰层重复挂载。
  if (options.autoSplash !== false && !options.scheduler && typeof win?.Image === 'function') {
    try { playSplash() } catch { /* ignore */ }
  }

  return {
    config,
    triggerTransition,
    playSplash,
    mountBook,
    get splashActive() {
      return !!(
        (splashHandle && splashHandle.active)
        || (win && win.__XILIAN_THEME_SPLASH__ && win.__XILIAN_THEME_SPLASH__.active)
      )
    },
    get lastSplashDiag() {
      if (lastSplashDiag) return { ...lastSplashDiag }
      if (splashHandle && splashHandle.diag) return { ...splashHandle.diag }
      if (win && win.__XILIAN_THEME_SPLASH__ && win.__XILIAN_THEME_SPLASH__.diag) {
        return { ...win.__XILIAN_THEME_SPLASH__.diag }
      }
      if (win && win.__XILIAN_THEME_LAST_SPLASH_DIAG__) {
        return { ...win.__XILIAN_THEME_LAST_SPLASH_DIAG__ }
      }
      return null
    },
    get bookStage() {
      return bookStage
    },
    get lastBookRect() {
      return lastBookRect ? { ...lastBookRect } : null
    },
    get lastPaneRect() {
      return lastPaneRect ? { ...lastPaneRect } : null
    },
    get lastPaneRadius() {
      return lastPaneRadius
    },
    get transitionPaneRect() {
      return transitionPaneRect ? { ...transitionPaneRect } : null
    },
    get transitionActive() {
      return transitionActive
    },
    get transitionElapsedMs() {
      return lastElapsedMs
    },
    get transitionFrameCount() {
      return frameCount
    },
    get transitionOverlayStarts() {
      return overlayStartCount
    },
    get petalSpritesReady() {
      return Array.isArray(petalSprites) && petalSprites.every(Boolean)
    },
    get lastTransitionPerf() {
      return lastTransitionPerf ? { ...lastTransitionPerf } : null
    },
    get lastTriggerSource() {
      return lastTriggerSource
    },
    get stageFlow() {
      return { mountCount, parkCount, adoptCount }
    },
    dispose,
  }
}

// Auto-mount when loaded directly via <script type="module" src="/xilian-theme/runtime.js">
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__XILIAN_THEME_MANUAL__) {
  if (!window.__XILIAN_THEME_INSTANCE__) {
    window.__XILIAN_THEME_INSTANCE__ = mountXilianThemeRuntime()
  }
}
