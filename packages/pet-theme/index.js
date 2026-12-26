/**
 * 昔涟 DSH 伴生主题 · Host 插件（零依赖、零构建、纯 ESM）
 *
 * 职责：
 *  1. 通过 exact 路由提供 /xilian-theme/health、theme.css、runtime.js 及 5 张《如我所书》分层 PNG
 *  2. 订阅非阻塞通知事件 `webserver/index-inject`，向 DSH 页面注入主题样式与运行时脚本
 *  3. 严守红线：不订阅任何 waterfall 事件，不修改任何 agent / 工具执行链路
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildThemeCss } from './theme-css.js'

export const name = 'xilian-theme'
export const inject = ['webServer']

/** 代码修订号 —— 每次改本包逻辑 +1，/xilian-theme/health 回显以验活 */
export const CODE_REVISION = 41

/**
 * DSH 0.3.0 起命名路由默认要求鉴权。主题的路由本来就是公开的静态素材 /
 * 状态回声，但 `/xilian-theme/health` 要能被本机脚本探测；只对 loopback
 * 放行，非 loopback 仍要求 DSH 鉴权。
 */
function loopbackAuth(request) {
  const address = request?.socket?.remoteAddress
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') {
    return 'anonymous'
  }
  return 'required'
}

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const ASSETS_DIR = join(PKG_DIR, 'assets')

/** 允许静态暴露的封面分层素材白名单（防止路径穿越） */
export const ALLOWED_ASSETS = Object.freeze([
  'cover-base.png',
  'sun-flames.png',
  'big-crescent.png',
  'small-crescent.png',
  'star6.png',
])

/** 开屏动画专用 WebP 素材白名单 */
export const SPLASH_ASSETS = Object.freeze([
  'letter-portrait.webp',
])

export function normalizeThemeConfig(raw = {}) {
  const prefixRaw = typeof raw?.pathPrefix === 'string' ? raw.pathPrefix.trim() : '/xilian-theme'
  const pathPrefix = ('/' + prefixRaw.replace(/^\/+|\/+$/g, '')) || '/xilian-theme'
  return {
    pathPrefix: pathPrefix === '/' ? '/xilian-theme' : pathPrefix,
    enableMotion: raw?.enableMotion !== false,
    enableTransition: raw?.enableTransition !== false,
    enableDeco: raw?.enableDeco !== false,
    enableSplash: raw?.enableSplash !== false,
  }
}

export function buildIndexInjections(config, cssText = buildThemeCss()) {
  const p = config.pathPrefix
  const runtimeUrl = `${p}/runtime.js?v=${CODE_REVISION}`
  const splashUrl = `${p}/splash.js?v=${CODE_REVISION}`
  const splashWorkerUrl = `${p}/splash-worker.js?v=${CODE_REVISION}`
  const cfgJson = JSON.stringify({
    assetBase: `${p}/assets`,
    pathPrefix: p,
    enableMotion: config.enableMotion,
    enableTransition: config.enableTransition,
    enableDeco: config.enableDeco,
    enableSplash: config.enableSplash !== false,
  })
  const bootScript =
    `(() => {\n` +
    `  if (window.__XILIAN_THEME_BOOTED__) return;\n` +
    `  window.__XILIAN_THEME_BOOTED__ = true;\n` +
    // 把 Host 归一化后的配置与 manual 标记先挂到全局：Client 插件在 DSH 0.3.x
    // 的同步配置为空 Proxy 时仍能读到 pathPrefix / 四个开关，而不是退回默认值。
    `  window.__XILIAN_THEME_CONFIG__ = ${cfgJson};\n` +
    `  window.__XILIAN_THEME_MANUAL__ = true;\n` +
    // 在 DSH 处于「HARNESS · Loading plugins...」阶段即刻拉起开屏动画顶替 loading 页：
    // 1) 同步先挂 html.xl-splash-booting 帷幕（纯 CSS，在 React module 执行前即生效，杜绝短暂闪出 loading 页）；
    // 2) 挂 1800ms 硬超时兜底，任何异常都不会卡白屏；
    // 3) 独立挂在 window.__XILIAN_THEME_SPLASH__ 上，后续 client.js 接管 runtime 时不会打断它。
    `  if (${config.enableSplash !== false && config.enableMotion !== false}) {\n` +
    `    const clearCurtain = () => {\n` +
    `      try { if (window.__XILIAN_THEME_BOOT_CURTAIN_TIMER__) { clearTimeout(window.__XILIAN_THEME_BOOT_CURTAIN_TIMER__); window.__XILIAN_THEME_BOOT_CURTAIN_TIMER__ = 0; } } catch {}\n` +
    `      try { document.documentElement && document.documentElement.classList.remove('xl-splash-booting'); } catch {}\n` +
    `    };\n` +
    `    window.__XILIAN_THEME_CLEAR_BOOT_CURTAIN__ = clearCurtain;\n` +
    `    const reducedNow = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);\n` +
    `    let alreadyPlayed = !!window.__XILIAN_THEME_SPLASH_PLAYED__;\n` +
    `    try { if (window.sessionStorage && window.sessionStorage.getItem('xilian-theme:splash-played') === '1') alreadyPlayed = true; } catch {}\n` +
    `    if (!reducedNow && !alreadyPlayed) {\n` +
    `      try {\n` +
    `        if (document.documentElement) document.documentElement.classList.add('xl-splash-booting');\n` +
    `        window.__XILIAN_THEME_BOOT_CURTAIN_TIMER__ = setTimeout(clearCurtain, 1800);\n` +
    `      } catch {}\n` +
    `      import(${JSON.stringify(splashUrl)}).then((mod) => {\n` +
    `        if (!mod || typeof mod.shouldPlayStartupSplash !== 'function' || typeof mod.mountStartupSplash !== 'function') { clearCurtain(); return; }\n` +
    `        const isDark = !!(document.body && document.body.hasAttribute('data-ds-dark-theme'))\n` +
    `          || !!(document.documentElement && document.documentElement.dataset && document.documentElement.dataset.dsThemeSource === 'dark');\n` +
    `        const mode = isDark ? 'dark' : 'light';\n` +
    `        const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);\n` +
    `        const cfg = window.__XILIAN_THEME_CONFIG__ || ${cfgJson};\n` +
    `        if (!mod.shouldPlayStartupSplash({ mode, enableSplash: cfg.enableSplash, enableMotion: cfg.enableMotion, reducedMotion: reduced, win: window })) { clearCurtain(); return; }\n` +
    `        mod.mountStartupSplash({\n` +
    `          mode,\n` +
    `          assetBase: cfg.assetBase,\n` +
    `          workerUrl: ${JSON.stringify(splashWorkerUrl)},\n` +
    `          onDone: (_reason, diag) => {\n` +
    `            clearCurtain();\n` +
    `            try { window.__XILIAN_THEME_LAST_SPLASH_DIAG__ = diag; } catch {}\n` +
    `            if (typeof fetch === 'function' && diag) {\n` +
    `              fetch(${JSON.stringify(p + '/diag')}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ splashReport: true, lastSplashDiag: diag, splashActive: false }) }).catch(() => {});\n` +
    `            }\n` +
    `          },\n` +
    `        });\n` +
    `      }).catch(() => { clearCurtain(); });\n` +
    `    }\n` +
    `  }\n` +
    `  import(${JSON.stringify(runtimeUrl)}).then((mod) => {\n` +
    `    if (window.__XILIAN_THEME_INSTANCE__ || typeof mod.mountXilianThemeRuntime !== 'function') return;\n` +
    `    window.__XILIAN_THEME_INSTANCE__ = mod.mountXilianThemeRuntime({ ...(window.__XILIAN_THEME_CONFIG__ || ${cfgJson}), autoSplash: false });\n` +
    `  }).catch(() => {});\n` +
    `})();`
  return [
    { kind: 'style', text: `/* xilian-pet-theme:index-inject */\n${cssText}` },
    { kind: 'script', placement: 'body', text: bootScript },
  ]
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload)
  const buf = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
  })
  res.end(req.method === 'HEAD' ? undefined : buf)
}

function sendText(req, res, status, contentType, body, cacheControl = 'no-cache') {
  const buf = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(buf.length),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : buf)
}

function sendBuffer(req, res, status, contentType, buf, cacheControl = 'public, max-age=31536000, immutable') {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(buf.length),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : buf)
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeThemeConfig(rawConfig)
  const startedAt = Date.now()
  const cssText = buildThemeCss()
  const runtimeText = readFileSync(join(PKG_DIR, 'runtime.js'), 'utf8')
  const splashText = readFileSync(join(PKG_DIR, 'splash.js'), 'utf8')
  const splashEngineText = readFileSync(join(PKG_DIR, 'splash-engine.js'), 'utf8')
  const splashDarkEngineText = readFileSync(join(PKG_DIR, 'splash-dark-engine.js'), 'utf8')
  const splashWorkerText = readFileSync(join(PKG_DIR, 'splash-worker.js'), 'utf8')

  const assetBuffers = new Map()
  for (const filename of [...ALLOWED_ASSETS, ...SPLASH_ASSETS]) {
    assetBuffers.set(filename, readFileSync(join(ASSETS_DIR, filename)))
  }

  const route = (subPath, handler) => {
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${config.pathPrefix}${subPath}`,
        auth: loopbackAuth,
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(req, res, 405, { ok: false, error: 'method-not-allowed' })
            return
          }
          handler(req, res)
        },
      }),
    )
  }

  let lastClientDiag = null

  route('/health', (req, res) => {
    sendJson(req, res, 200, {
      ok: true,
      name,
      code: CODE_REVISION,
      uptimeMs: Date.now() - startedAt,
      config,
      assets: [...ALLOWED_ASSETS],
      lastClientDiag,
    })
  })

  // 客户端自检上报（仅限 loopback，免去用户手开 DevTools 控制台）
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${config.pathPrefix}/diag`,
      auth: loopbackAuth,
      handler: (req, res) => {
        if (req.method !== 'POST') {
          sendJson(req, res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        let raw = ''
        req.on('data', (chunk) => {
          if (raw.length < 16384) raw += chunk.toString('utf8')
        })
        req.on('end', () => {
          try {
            const patch = JSON.parse(raw)
            // 转场后的轻量补报只带更新字段，合并保留首次完整自检的几何快照。
            lastClientDiag = {
              ...(lastClientDiag && typeof lastClientDiag === 'object' ? lastClientDiag : {}),
              ...patch,
              receivedAt: Date.now(),
            }
          } catch {
            lastClientDiag = { raw: raw.slice(0, 512), receivedAt: Date.now() }
          }
          sendJson(req, res, 200, { ok: true })
        })
      },
    }),
  )

  route('/theme.css', (req, res) => {
    sendText(req, res, 200, 'text/css; charset=utf-8', cssText)
  })

  route('/runtime.js', (req, res) => {
    sendText(req, res, 200, 'application/javascript; charset=utf-8', runtimeText)
  })

  route('/splash.js', (req, res) => {
    sendText(req, res, 200, 'application/javascript; charset=utf-8', splashText)
  })

  route('/splash-engine.js', (req, res) => {
    sendText(req, res, 200, 'application/javascript; charset=utf-8', splashEngineText)
  })

  route('/splash-dark-engine.js', (req, res) => {
    sendText(req, res, 200, 'application/javascript; charset=utf-8', splashDarkEngineText)
  })

  route('/splash-worker.js', (req, res) => {
    sendText(req, res, 200, 'application/javascript; charset=utf-8', splashWorkerText)
  })

  for (const filename of ALLOWED_ASSETS) {
    route(`/assets/${filename}`, (req, res) => {
      sendBuffer(req, res, 200, 'image/png', assetBuffers.get(filename))
    })
  }

  for (const filename of SPLASH_ASSETS) {
    route(`/assets/${filename}`, (req, res) => {
      sendBuffer(req, res, 200, 'image/webp', assetBuffers.get(filename))
    })
  }

  // 非阻塞注入：只往 table 追加标准 IndexInjection，绝不阻断或覆盖官方注入项
  ctx.on('webserver/index-inject', (table) => {
    if (Array.isArray(table)) {
      table.push(...buildIndexInjections(config, cssText))
    }
  })
}
