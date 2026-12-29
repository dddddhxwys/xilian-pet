/**
 * 昔涟桌宠 · 应用内更新引擎
 *
 * 职责：
 *   1. 检查更新（复用 tools/lib/update-check.mjs，Electron 主进程注入 net.fetch 自动跟随系统代理）；
 *   2. 顺序尝试多源下载 slim-model 更新包（~4.5 MB），流式计算并强制比对 SHA256；
 *   3. 解压到 `.state/update-staging/extracted/` 并校验完整性与插件变动；
 *   4. 复制 apply-update.mjs 到暂存区并独立拉起，退出当前桌宠完成原地替换与重启。
 *
 * 全部 I/O 与网络均可注入，可完全离线单测与变异测试。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  RELEASES_PAGE,
  checkForUpdate,
  readLocalRelease,
  resolveDownloadUrls,
} from '../../tools/lib/update-check.mjs'
import { extractZipFile } from '../../tools/lib/zip-reader.mjs'
import { detectPluginChanged } from './apply-update.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * 顺序尝试候选下载源：流式落盘 + 实时计算 SHA256 + 进度回调。
 * 任何网络错误、非 2xx、或 SHA256 不匹配都会立刻删除 `.part` 残包并切换下一个源。
 *
 * @param {object} opts
 * @param {string[]} opts.urls 有序候选地址
 * @param {string} opts.destPath 最终落盘路径
 * @param {string} opts.expectedSha256 清单声明的 64 位小写 SHA256（必填）
 * @param {number|null} [opts.expectedSize] 预期字节数（供无 Content-Length 时估算进度）
 * @param {Function} [opts.fetchImpl] 默认 globalThis.fetch
 * @param {number} [opts.timeoutMs] 单源超时（默认 45s）
 * @param {Function} [opts.onProgress] ({ received, total, percent, url }) => void
 */
export async function downloadWithMirrors({
  urls,
  destPath,
  expectedSha256,
  expectedSize = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45_000,
  onProgress = () => {},
}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    return { ok: false, reason: '没有可用的下载地址', attempts: [] }
  }
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    return { ok: false, reason: '清单缺少合法 SHA256，已拒绝下载', attempts: [] }
  }

  mkdirSync(dirname(destPath), { recursive: true })
  const partPath = `${destPath}.part`
  const attempts = []

  const safeUnlink = (p) => {
    try {
      if (existsSync(p)) unlinkSync(p)
    } catch {
      /* 忽略清理失败 */
    }
  }

  for (const url of urls) {
    safeUnlink(partPath)
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      })
      if (response.ok !== true) {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.body) {
        throw new Error('响应体为空')
      }

      const headerLen = Number(response.headers?.get?.('content-length') ?? 0)
      const total = headerLen > 0 ? headerLen : expectedSize ?? 0
      const hash = createHash('sha256')
      let received = 0

      await new Promise((resolveStream, rejectStream) => {
        const ws = createWriteStream(partPath)
        ws.on('error', rejectStream)
        ;(async () => {
          try {
            for await (const chunk of response.body) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              hash.update(buf)
              received += buf.length
              if (!ws.write(buf)) {
                await new Promise((r) => ws.once('drain', r))
              }
              const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : null
              onProgress({ received, total, percent, url })
            }
            ws.end(() => resolveStream())
          } catch (err) {
            ws.destroy()
            rejectStream(err)
          }
        })()
      })

      const actualSha256 = hash.digest('hex')
      if (actualSha256 !== expectedSha256) {
        safeUnlink(partPath)
        throw new Error(`SHA256 校验不匹配（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`)
      }

      safeUnlink(destPath)
      renameSync(partPath, destPath)
      onProgress({ received, total: received, percent: 100, url })
      attempts.push({ url, ok: true })
      return { ok: true, url, sha256: actualSha256, bytes: received, attempts }
    } catch (error) {
      safeUnlink(partPath)
      attempts.push({ url, ok: false, reason: error?.message ?? String(error) })
    }
  }

  return {
    ok: false,
    reason: `全部 ${urls.length} 个下载源均失败`,
    attempts,
  }
}

/** 读取上次应用更新后写下的结果文件（存在且合法时返回对象，否则 null） */
export function readUpdateResult(stateDir) {
  const file = join(stateDir, 'update-result.json')
  if (!existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

/** 清除上次更新结果提示 */
export function clearUpdateResult(stateDir) {
  const file = join(stateDir, 'update-result.json')
  try {
    if (existsSync(file)) unlinkSync(file)
  } catch {
    /* 忽略 */
  }
}

/**
 * 创建主进程更新控制器。
 * @param {object} opts
 * @param {string} opts.rootDir 项目/发行包根目录
 * @param {string} opts.stateDir 状态目录（默认 packages/pet-shell/.state）
 * @param {string} opts.appVersion 当前应用版本
 * @param {Function} [opts.fetchImpl] 注入 Electron net.fetch 或测试 mock
 * @param {boolean} [opts.allowGitDir] 仅测试用，生产永远 false
 * @param {Function} [opts.onStateChange] (state) => void
 * @param {Function} [opts.log] 日志函数
 */
export function createUpdater({
  rootDir,
  stateDir,
  appVersion,
  fetchImpl = globalThis.fetch,
  allowGitDir = false,
  onStateChange = () => {},
  log = () => {},
}) {
  let lastCheck = null
  let busy = false

  const isGitRepo = () => !allowGitDir && existsSync(join(rootDir, '.git'))

  let state = {
    status: 'idle', // idle | checking | available | up-to-date | ahead | failed | downloading | verifying | staging | applying
    localVersion: appVersion,
    latestVersion: null,
    releasedAt: null,
    notes: '',
    releaseUrl: RELEASES_PAGE,
    progress: null, // 0..100 或 null
    progressText: '',
    error: null,
    canAutoUpdate: !isGitRepo(),
    blockReason: isGitRepo() ? '当前为源码开发目录（存在 .git），请使用 git pull 更新' : null,
    lastResult: readUpdateResult(stateDir),
    checkedAt: null,
  }

  function emit(patch) {
    state = { ...state, ...patch }
    onStateChange({ ...state })
  }

  function getState() {
    return { ...state }
  }

  async function check({ silent = false, sources, timeoutMs = 5000 } = {}) {
    if (busy) return getState()
    busy = true
    emit({ status: 'checking', error: null, progress: null, progressText: '' })
    try {
      const local = readLocalRelease(rootDir)
      const localVersion = local.version ?? appVersion
      const result = await checkForUpdate({
        localVersion,
        localFlavor: local.flavor,
        sources,
        timeoutMs,
        fetchImpl,
      })
      lastCheck = result
      const gitBlocked = isGitRepo()
      const hasIncremental = Boolean(result.incrementalAsset)
      const blockReason = gitBlocked
        ? '当前为源码开发目录（存在 .git），请使用 git pull 更新'
        : result.status === 'available' && !hasIncremental
          ? '清单缺少 slim-model 增量更新包，请前往发布页手动下载'
          : null

      if (result.status === 'failed') {
        log(`[updater] 检查更新失败（silent=${silent}）：${result.reason}`)
        emit({
          status: silent ? 'idle' : 'failed',
          localVersion,
          error: silent ? null : result.reason,
          releaseUrl: RELEASES_PAGE,
          checkedAt: Date.now(),
        })
      } else {
        log(`[updater] 检查更新完成：status=${result.status} local=${localVersion} latest=${result.latest}`)
        emit({
          status: result.status,
          localVersion,
          latestVersion: result.latest,
          releasedAt: result.releasedAt ?? null,
          notes: result.notes ?? '',
          releaseUrl: result.releaseUrl ?? RELEASES_PAGE,
          canAutoUpdate: result.status === 'available' && !gitBlocked && hasIncremental,
          blockReason,
          error: null,
          checkedAt: Date.now(),
        })
      }
    } catch (error) {
      log(`[updater] 检查更新异常：${error?.message ?? error}`)
      emit({
        status: silent ? 'idle' : 'failed',
        error: silent ? null : error?.message ?? String(error),
        checkedAt: Date.now(),
      })
    } finally {
      busy = false
    }
    return getState()
  }

  async function downloadAndApply({ quitApp, spawnImpl = spawn } = {}) {
    if (busy) return getState()
    if (isGitRepo()) {
      emit({
        status: 'failed',
        error: '当前为源码开发目录（存在 .git），已拒绝自动覆盖，请使用 git pull 更新',
      })
      return getState()
    }
    const asset = lastCheck?.incrementalAsset
    if (!asset) {
      emit({ status: 'failed', error: '请先检查更新，且确认线上存在 slim-model 更新包' })
      return getState()
    }

    busy = true
    const stagingRoot = join(stateDir, 'update-staging')
    const zipPath = join(stagingRoot, 'update.zip')
    const extractedDir = join(stagingRoot, 'extracted')
    const backupDir = join(stagingRoot, 'backup')
    const workerSrc = join(here, 'apply-update.mjs')
    const workerDst = join(stagingRoot, 'apply-update.mjs')

    try {
      rmSync(stagingRoot, { recursive: true, force: true })
      mkdirSync(stagingRoot, { recursive: true })

      const urls = resolveDownloadUrls(asset, { downloadMirrors: lastCheck.downloadMirrors ?? [] })
      log(`[updater] 开始下载 ${asset.file}（候选源 ${urls.length} 个）`)
      emit({ status: 'downloading', progress: 0, progressText: '正在连接下载源…', error: null })

      const dl = await downloadWithMirrors({
        urls,
        destPath: zipPath,
        expectedSha256: asset.sha256,
        expectedSize: asset.size,
        fetchImpl,
        onProgress: ({ percent, received, total }) => {
          const mbRecv = (received / 1048576).toFixed(1)
          const mbTot = total > 0 ? ` / ${(total / 1048576).toFixed(1)} MB` : ' MB'
          emit({
            status: 'downloading',
            progress: percent,
            progressText: percent !== null ? `下载中 ${percent}%（${mbRecv}${mbTot}）` : `已下载 ${mbRecv} MB`,
          })
        },
      })

      if (!dl.ok) {
        throw new Error(dl.reason)
      }

      log(`[updater] 下载并校验 SHA256 成功（来源：${dl.url}，${dl.bytes} B）`)
      emit({ status: 'staging', progress: 100, progressText: '正在解压并验证更新包…' })

      extractZipFile(zipPath, extractedDir, { stripTopDir: true })
      if (
        !existsSync(join(extractedDir, 'package.json')) ||
        !existsSync(join(extractedDir, 'packages', 'pet-shell', 'main.js'))
      ) {
        throw new Error('更新包内容不完整（缺少关键入口文件）')
      }

      const pluginChanged = detectPluginChanged(rootDir, extractedDir)
      copyFileSync(workerSrc, workerDst)
      log(`[updater] 解压完成（pluginChanged=${pluginChanged}），准备移交独立进程替换并重启`)

      emit({ status: 'applying', progress: 100, progressText: '准备重启以应用更新…' })

      const relaunchScript = join(rootDir, 'packages', 'pet-shell', 'scripts', 'launch.mjs')
      const child = spawnImpl(
        process.execPath,
        [
          workerDst,
          `--pid=${process.pid}`,
          `--root=${rootDir}`,
          `--staged=${extractedDir}`,
          `--backup=${backupDir}`,
          `--state=${stateDir}`,
          `--relaunch=${relaunchScript}`,
          `--from=${state.localVersion}`,
          `--to=${asset.version}`,
          `--plugin-changed=${pluginChanged ? '1' : '0'}`,
        ],
        {
          cwd: stateDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        },
      )
      child?.unref?.()

      // 短暂延迟让渲染端收到 'applying' 状态后再退出
      if (typeof quitApp === 'function') {
        setTimeout(() => quitApp(), 150)
      }
    } catch (error) {
      log(`[updater] 更新失败：${error?.message ?? error}`)
      emit({
        status: 'failed',
        progress: null,
        progressText: '',
        error: error?.message ?? String(error),
      })
    } finally {
      busy = false
    }
    return getState()
  }

  function dismissLastResult() {
    clearUpdateResult(stateDir)
    emit({ lastResult: null })
  }

  return {
    getState,
    check,
    downloadAndApply,
    dismissLastResult,
  }
}
