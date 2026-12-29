/**
 * 从本机已安装的桌面 Agent 应用提取真实图标（零第三方图标文件入库）。
 *
 * 做法：
 *  1. 按来源（dsh / agy / codex / claude）查找本机常见的 .exe 安装路径（含 WindowsApps 商店包）；
 *  2. Codex 商店版先从应用包取浅底图标，其余交给 Electron 提取可执行文件图标；
 *  3. 结果按来源做内存缓存；找不到或提取失败时返回 null，由渲染端优雅回退到内置矢量图标。
 */

import fs from 'node:fs'
import path from 'node:path'

/**
 * 返回某个 Agent 来源在本机可能的可执行文件候选路径列表（纯函数，可单测）。
 *
 * @param {string} source
 * @param {{env?: Record<string, string | undefined>, readdirSync?: Function}} [opts]
 * @returns {string[]}
 */
export function findAgentExeCandidates(source, { env = process.env, readdirSync = fs.readdirSync } = {}) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  const localAppData = env.LOCALAPPDATA || ''
  const programFiles = env.ProgramFiles || 'C:\\Program Files'
  const out = []

  const add = (p) => {
    if (typeof p === 'string' && p.trim() !== '' && !out.includes(p)) out.push(p)
  }

  if (key === 'dsh') {
    if (localAppData) add(path.win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'))
    add(path.win32.join(programFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'))
    add('F:\\dsh\\DeepSeek Harness.exe')
    return out
  }

  if (key === 'agy') {
    if (localAppData) {
      add(path.win32.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'))
      add(path.win32.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'))
    }
    add(path.win32.join(programFiles, 'Antigravity', 'Antigravity.exe'))
    return out
  }

  if (key === 'codex') {
    if (localAppData) {
      // Microsoft Store / MSIX 安装的 OpenAI.Codex_* 包
      const winApps = path.win32.join(localAppData, 'Microsoft', 'WindowsApps')
      try {
        const entries = readdirSync(winApps)
        for (const name of entries) {
          if (/^OpenAI\.Codex_/i.test(name)) {
            const pkgDir = path.win32.join(winApps, name)
            add(path.win32.join(pkgDir, 'chatgpt-desktop.exe'))
            add(path.win32.join(pkgDir, 'Codex.exe'))
          }
        }
      } catch {
        // 目录不存在或无权限时静默跳过
      }
      add(path.win32.join(localAppData, 'Programs', 'Codex', 'Codex.exe'))
      add(path.win32.join(localAppData, 'Programs', 'OpenAI Codex', 'Codex.exe'))
      add(path.win32.join(localAppData, 'Codex', 'Codex.exe'))
    }
    return out
  }

  if (key === 'claude') {
    if (localAppData) {
      add(path.win32.join(localAppData, 'AnthropicClaude', 'claude.exe'))
      add(path.win32.join(localAppData, 'Programs', 'Claude', 'Claude.exe'))
      add(path.win32.join(localAppData, 'Programs', 'claude-desktop', 'Claude.exe'))
    }
    return out
  }

  return out
}

// 商店版的启动别名会让 getFileIcon 返回非空的 Windows 通用程序图标。
// 从别名找到实际包目录，无需枚举受保护的 Program Files 或写死盘符和版本号。
function codexPackageTarget(alias, readlinkSync) {
  if (!/^OpenAI\.Codex_/i.test(path.win32.basename(path.win32.dirname(alias)))) return null
  try {
    const target = readlinkSync(alias)
    if (/^[A-Z]:\\.*\\OpenAI\.Codex_[^\\]+\\app\\(?:ChatGPT|Codex)\.exe$/i.test(target)) return target
  } catch {}
  return null
}

function codexPackageIcon(target, readFileSync) {
  const assets = path.win32.join(path.win32.dirname(target), '..', 'assets')
  // 气泡始终为浅色。普通 unplated 可能是透明底白标，缩到 24px 几乎看不见。
  for (const size of [96, 64, 48]) {
    const file = path.win32.join(assets, 'Square44x44Logo.targetsize-' + size + '_altform-lightunplated.png')
    try {
      const png = readFileSync(file)
      if (png.length > 24 && png.readUInt32BE(0) === 0x89504e47 && png.readUInt32BE(4) === 0x0d0a1a0a) {
        return 'data:image/png;base64,' + png.toString('base64')
      }
    } catch {}
  }
  return null
}

/**
 * 创建带缓存的应用图标解析器。
 *
 * @param {{
 *   getFileIcon?: (filePath: string, opts?: { size?: 'small' | 'normal' | 'large' }) => Promise<{ isEmpty?: () => boolean, toDataURL?: () => string } | null>,
 *   existsSync?: (p: string) => boolean,
 *   lstatSync?: Function,
 *   readlinkSync?: Function,
 *   readFileSync?: Function,
 *   readdirSync?: (p: string) => string[],
 *   env?: Record<string, string | undefined>,
 *   log?: Function
 * }} [opts]
 */
export function createAgentIconResolver({
  getFileIcon = null,
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
  readlinkSync = fs.readlinkSync,
  readFileSync = fs.readFileSync,
  readdirSync = fs.readdirSync,
  env = process.env,
  log = () => {},
} = {}) {
  /** @type {Map<string, string | null>} 已完成解析的缓存（null 表示已查过但没找到） */
  const cache = new Map()
  /** @type {Map<string, Promise<string | null>>} 进行中的并发去重表 */
  const inflight = new Map()

  function getCached(source) {
    const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
    return cache.has(key) ? cache.get(key) : undefined
  }

  async function resolve(source) {
    const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
    if (key === '') return null
    if (cache.has(key)) return cache.get(key)
    if (inflight.has(key)) return inflight.get(key)

    const job = (async () => {
      if (typeof getFileIcon !== 'function') {
        cache.set(key, null)
        return null
      }
      const candidates = findAgentExeCandidates(key, { env, readdirSync })
      for (const candidate of candidates) {
        const target = key === 'codex' ? codexPackageTarget(candidate, readlinkSync) : null
        if (target) {
          const iconUrl = codexPackageIcon(target, readFileSync)
          if (iconUrl) {
            cache.set(key, iconUrl)
            log('侧边气泡：已读取 Codex 商店包浅底图标')
            return iconUrl
          }
        }
        const exePath = target ?? candidate
        let exists = false
        try {
          exists = Boolean(existsSync(exePath))
        } catch {
          exists = false
        }
        // 无法解析的旧版别名仍可尝试 lstat，避免 existsSync 对重解析点误报不存在。
        if (!exists && typeof lstatSync === 'function') {
          try {
            lstatSync(exePath)
            exists = true
          } catch {
            exists = false
          }
        }
        if (!exists) continue
        try {
          const icon = await getFileIcon(exePath, { size: 'normal' })
          if (icon && typeof icon.toDataURL === 'function' && icon.isEmpty?.() !== true) {
            const url = icon.toDataURL()
            if (typeof url === 'string' && url.startsWith('data:image/')) {
              cache.set(key, url)
              log(`侧边气泡：已提取 ${key} 应用图标（${exePath}）`)
              return url
            }
          }
        } catch (err) {
          log(`侧边气泡：提取 ${key} 图标失败（${exePath}）：${err?.message ?? err}`)
        }
      }
      cache.set(key, null)
      return null
    })()

    inflight.set(key, job)
    try {
      return await job
    } finally {
      inflight.delete(key)
    }
  }

  return {
    getCached,
    resolve,
  }
}
