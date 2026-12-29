/**
 * 昔涟桌宠 · 独立原地更新应用脚本
 *
 * 设计要点：
 *   1. 由 updater.js 先复制到 `.state/update-staging/apply-update.mjs` 再通过
 *      `ELECTRON_RUN_AS_NODE=1` 独立拉起，确保替换过程不会锁住自身；
 *   2. 严格跳过用户数据与运行环境（.state / node_modules / node / .git 等）；
 *   3. 替换前将旧文件完整备份到 backupDir，任意写入失败自动回滚；
 *   4. 保留用户原有 VERSION.txt 的「形态」（例如 full-model 增量升完仍保持 full-model）；
 *   5. 所有核心函数导出为纯/可注入接口，供离线自测与变异测试调用。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 根目录一级受保护项：更新时绝不覆盖、绝不删除 */
export const PROTECTED_ROOT_ENTRIES = new Set([
  '.git',
  '.state',
  'node_modules',
  'node',
  'dist-release',
  '.cache',
  '.audit',
  '.pnpm-store',
  '.release',
  'setup-log.txt',
  'install-log.txt',
  'setup-theme-log.txt',
])

/**
 * 判断某个相对路径是否受保护（不得被更新包覆盖）。
 * - 顶层命中 PROTECTED_ROOT_ENTRIES；
 * - 或路径中任意一段是 `.state`（例如 `packages/pet-shell/.state/settings.json`）。
 */
export function isProtectedPath(rel) {
  const normalized = String(rel ?? '').replaceAll('\\', '/').replace(/^\/+/, '')
  if (!normalized) return true
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return true
  if (PROTECTED_ROOT_ENTRIES.has(segments[0])) return true
  if (segments.includes('.state') || segments.includes('.git')) return true
  return false
}

/**
 * 合并 VERSION.txt：增量包来自 slim-model，但用户原装可能是 full-model。
 * 保留用户原有的「形态」行，其余内容（版本号、构建时间等）使用新版。
 */
export function mergeVersionTxt(existingText, nextText) {
  const existingFlavor = /^形态\s*:\s*(\S+)/m.exec(String(existingText ?? ''))?.[1]
  if (!existingFlavor) return nextText
  if (/^形态\s*:\s*\S+/m.test(nextText)) {
    return nextText.replace(/^(形态\s*:\s*)\S+/m, `$1${existingFlavor}`)
  }
  return nextText
}

/** 递归枚举目录下所有文件的相对路径（正斜杠），跳过受保护目录 */
function walkFiles(baseDir, prefix = '', out = []) {
  if (!existsSync(baseDir)) return out
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (isProtectedPath(rel)) continue
    const full = join(baseDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, rel, out)
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * 对比旧目录与暂存目录中的 `packages/pet-plugin/`，判断本次更新是否包含插件变动。
 * 插件变动需要用户重启 DSH 才能生效。
 */
export function detectPluginChanged(rootDir, stagedDir) {
  const oldPluginDir = join(rootDir, 'packages', 'pet-plugin')
  const newPluginDir = join(stagedDir, 'packages', 'pet-plugin')
  const oldFiles = walkFiles(oldPluginDir).sort()
  const newFiles = walkFiles(newPluginDir).sort()
  if (oldFiles.length !== newFiles.length) return true
  for (let i = 0; i < oldFiles.length; i++) {
    if (oldFiles[i] !== newFiles[i]) return true
    if (fileSha256(join(oldPluginDir, oldFiles[i])) !== fileSha256(join(newPluginDir, newFiles[i]))) {
      return true
    }
  }
  return false
}

/**
 * 执行暂存目录 → 目标根目录的安全覆盖；任意一步失败自动从 backupDir 回滚。
 *
 * @param {object} opts
 * @param {string} opts.rootDir 目标安装根目录
 * @param {string} opts.stagedDir 已解压的新版暂存目录
 * @param {string} opts.backupDir 备份目录（覆盖前旧文件落盘处）
 * @param {boolean} [opts.allowGitDir] 默认 false：检测到 .git 拒绝覆盖（仅测试可显式放行）
 * @param {Function} [opts.copyFileImpl] 注入用，默认 copyFileSync
 */
export function applyStagedUpdate({
  rootDir,
  stagedDir,
  backupDir,
  allowGitDir = false,
  copyFileImpl = copyFileSync,
}) {
  if (!allowGitDir && existsSync(join(rootDir, '.git'))) {
    throw new Error('检测到 .git 源码开发目录，已拒绝自动覆盖，请改用 git pull 更新')
  }
  if (!existsSync(join(stagedDir, 'package.json')) || !existsSync(join(stagedDir, 'packages', 'pet-shell', 'main.js'))) {
    throw new Error('更新暂存目录不完整（缺少 package.json 或 packages/pet-shell/main.js）')
  }

  const files = walkFiles(stagedDir)
  if (files.length === 0) {
    throw new Error('更新暂存目录没有任何可更新文件')
  }

  rmSync(backupDir, { recursive: true, force: true })
  mkdirSync(backupDir, { recursive: true })

  const replaced = []
  const created = []

  try {
    for (const rel of files) {
      if (isProtectedPath(rel)) continue
      const src = join(stagedDir, rel)
      const dst = join(rootDir, rel)
      const existed = existsSync(dst)

      if (existed) {
        const bak = join(backupDir, rel)
        mkdirSync(dirname(bak), { recursive: true })
        copyFileSync(dst, bak)
        replaced.push(rel)
      } else {
        created.push(rel)
      }

      mkdirSync(dirname(dst), { recursive: true })
      if (rel === 'VERSION.txt' && existed) {
        const merged = mergeVersionTxt(readFileSync(dst, 'utf8'), readFileSync(src, 'utf8'))
        // 通过临时文件再走 copyFileImpl，确保注入的故障测试也能覆盖到这一路
        const tmpMerged = join(backupDir, '__merged_VERSION.txt')
        writeFileSync(tmpMerged, merged, 'utf8')
        copyFileImpl(tmpMerged, dst)
      } else {
        copyFileImpl(src, dst)
      }
    }
    return {
      updatedCount: files.length,
      replacedCount: replaced.length,
      createdCount: created.length,
    }
  } catch (applyError) {
    // ── 自动回滚：恢复已覆盖的旧文件 + 删除本次新建的文件 ──
    const rollbackErrors = []
    for (const rel of replaced) {
      try {
        const bak = join(backupDir, rel)
        const dst = join(rootDir, rel)
        if (existsSync(bak)) {
          mkdirSync(dirname(dst), { recursive: true })
          copyFileSync(bak, dst)
        }
      } catch (err) {
        rollbackErrors.push(`${rel}: ${err?.message ?? err}`)
      }
    }
    for (const rel of created) {
      try {
        rmSync(join(rootDir, rel), { force: true })
      } catch (err) {
        rollbackErrors.push(`删除 ${rel}: ${err?.message ?? err}`)
      }
    }
    const suffix =
      rollbackErrors.length === 0
        ? '（已自动完整回滚至旧版本）'
        : `（回滚时遇到部分错误：${rollbackErrors.join('; ')}）`
    throw new Error(`应用更新失败：${applyError?.message ?? applyError}${suffix}`)
  }
}

/** 轮询等待旧桌宠进程退出（最长 timeoutMs） */
async function waitForPidExit(pid, timeoutMs = 12_000) {
  if (!Number.isInteger(pid) || pid <= 0) return
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return // 进程已退出
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

function parseArg(name) {
  const prefix = `--${name}=`
  const hit = process.argv.slice(2).find((a) => a.startsWith(prefix))
  return hit === undefined ? null : hit.slice(prefix.length)
}

async function runCli() {
  const pid = Number(parseArg('pid') ?? 0)
  const rootDir = parseArg('root')
  const stagedDir = parseArg('staged')
  const backupDir = parseArg('backup')
  const stateDir = parseArg('state')
  const relaunchScript = parseArg('relaunch')
  const fromVersion = parseArg('from') ?? ''
  const toVersion = parseArg('to') ?? ''
  const pluginChanged = parseArg('plugin-changed') === '1'

  if (!rootDir || !stagedDir || !backupDir || !stateDir) {
    process.exitCode = 1
    return
  }

  await waitForPidExit(pid, 12_000)
  // 额外留 300ms 让 Windows 释放文件句柄
  await new Promise((r) => setTimeout(r, 300))

  const resultPath = join(stateDir, 'update-result.json')
  try {
    const summary = applyStagedUpdate({ rootDir, stagedDir, backupDir })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          ok: true,
          fromVersion,
          toVersion,
          pluginChanged,
          updatedCount: summary.updatedCount,
          appliedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    // 成功后清理暂存与备份目录
    rmSync(stagedDir, { recursive: true, force: true })
    rmSync(backupDir, { recursive: true, force: true })
  } catch (error) {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          ok: false,
          fromVersion,
          toVersion,
          error: error?.message ?? String(error),
          appliedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    process.exitCode = 1
  }

  // 无论成功还是回滚，都重新拉起桌宠，让用户在界面里看到结果
  if (relaunchScript && existsSync(relaunchScript)) {
    const child = spawn(process.execPath, [relaunchScript], {
      cwd: rootDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    child.unref()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli()
}
