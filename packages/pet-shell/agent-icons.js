/**
 * 从本机已安装的桌面 Agent 应用提取真实图标（零第三方图标文件入库）。
 *
 * 做法：
 *  1. 按来源（dsh / agy / codex / claude）查找本机常见的 .exe 安装路径（含 WindowsApps 商店包）；
 *  2. 交给 Electron 的 `app.getFileIcon(exePath, { size: 'normal' })` 提取系统级原版应用图标并转成 data URL；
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
            add(path.win32.join(pkgDir, 'Codex.exe'))
            add(path.win32.join(pkgDir, 'chatgpt-desktop.exe'))
            add(path.win32.join(pkgDir, 'openai-skydive-taskbar.exe'))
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

/**
 * 创建带缓存的应用图标解析器。
 *
 * @param {{
 *   getFileIcon?: (filePath: string, opts?: { size?: 'small' | 'normal' | 'large' }) => Promise<{ isEmpty?: () => boolean, toDataURL?: () => string } | null>,
 *   existsSync?: (p: string) => boolean,
 *   readdirSync?: (p: string) => string[],
 *   env?: Record<string, string | undefined>,
 *   log?: Function
 * }} [opts]
 */
export function createAgentIconResolver({
  getFileIcon = null,
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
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
      for (const exePath of candidates) {
        let exists = false
        try {
          exists = Boolean(existsSync(exePath))
        } catch {
          exists = false
        }
        // Windows Store / MSIX 的 App Execution Alias（如 WindowsApps\OpenAI.Codex_*\chatgpt-desktop.exe）
        // 是 NTFS 重解析点：fs.existsSync 会返回 false，但 fs.lstatSync 成功，且 app.getFileIcon 可直接提取图标。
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
