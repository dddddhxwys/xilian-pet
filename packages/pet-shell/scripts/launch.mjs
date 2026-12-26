/**
 * 启动脚本 —— 负责处理两个本机特有的坑，然后拉起 Electron。
 *
 * 用法：
 *   node packages/pet-shell/scripts/launch.mjs            # 启动桌面窗
 *   node packages/pet-shell/scripts/launch.mjs --check     # 只做环境自检，不开窗
 *
 * 坑 1：ELECTRON_RUN_AS_NODE=1 由 DSH 宿主注入到本 shell 的环境里，
 *       Electron 见到它就当纯 node 跑（不开窗、静默退出）。
 *       注意必须 **删除** 该变量，设成空字符串没用 —— Electron 在 C++ 侧用
 *       getenv() != nullptr 判断，空串依然算存在。
 * 坑 2：Electron 默认把 userData 放在 AppData（agent shell 的沙箱写不进去），
 *       所以窗口状态与缓存目录都改到工作区内。
 */

import { createRequire } from 'node:module'
import { spawn, spawnSync, execSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseListeningPorts, resolveDshUrl } from '../dsh-discovery.js'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const packageDir = join(here, '..')
const rootDir = join(packageDir, '..', '..')

const checkOnly = process.argv.includes('--check')

/**
 * 找 Electron 可执行文件。
 *
 * ⚠️ **不能**只靠 `require('electron')`：发给朋友的**精简包**里没有
 *    `node_modules/electron` 这个 npm 包（只有 `tools/fetch-electron.mjs` 下载来的
 *    `dist/`），那时 `require('electron')` 会抛 —— 启动器直接挂掉。
 *    所以直连 dist 路径，require 只作为"pnpm 正常安装过"时的兜底。
 */
function resolveElectronPath() {
  const exeName = process.platform === 'win32' ? 'electron.exe' : 'electron'
  const candidates = [
    process.env.ELECTRON_OVERRIDE_DIST_PATH
      ? join(process.env.ELECTRON_OVERRIDE_DIST_PATH, exeName)
      : null,
    join(rootDir, 'node_modules', 'electron', 'dist', exeName),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return require('electron')
}

let electronPath
try {
  electronPath = resolveElectronPath()
} catch (error) {
  console.error(
    '[launch] 找不到 Electron 可执行文件。\n' +
      '  先跑一次下载：node tools/fetch-electron.mjs\n' +
      `  原因：${error.message}`,
  )
  process.exit(1)
}

const stateDir = join(packageDir, '.state')
const cacheDir = join(stateDir, 'cache')
const userDataDir = join(stateDir, 'user-data')
mkdirSync(cacheDir, { recursive: true })
mkdirSync(userDataDir, { recursive: true })

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

env.PET_STATE_DIR = env.PET_STATE_DIR ?? stateDir
env.PET_ROUTE_PREFIX = env.PET_ROUTE_PREFIX ?? '/xilian-pet'

/**
 * 找 DSH 地址：**不能写死端口** —— DSH 重启可能换端口（实测 19387 → 63974），
 * 写死会让桌宠一直 `ECONNREFUSED`。优先级见 dsh-discovery.js。
 *
 * 这里注入"枚举监听端口"的实现：用 netstat（正常用户进程里可用；
 * agent 沙箱里管道 stdio 会 EPERM，所以外面包了 try/catch，失败就退化为"只探默认端口"）。
 */
function listListeningPorts() {
  try {
    const text = execSync('netstat -ano -p TCP', { encoding: 'utf8', timeout: 8000, windowsHide: true })
    return parseListeningPorts(text)
  } catch (error) {
    console.log('[launch] netstat 枚举失败（沙箱/权限）→ 只探测默认端口：', error?.message ?? error)
    return []
  }
}

const dsh = await resolveDshUrl(env, env.PET_ROUTE_PREFIX, { listListeningPorts })
env.PET_DSH_URL = dsh.url

console.log('[launch] electron   =', electronPath)
console.log('[launch] DSH_URL    =', env.PET_DSH_URL, `（${dsh.source}）`)
console.log('[launch] prefix     =', env.PET_ROUTE_PREFIX)
console.log('[launch] state dir  =', env.PET_STATE_DIR)
console.log('[launch] ELECTRON_RUN_AS_NODE 已删除 =', !('ELECTRON_RUN_AS_NODE' in env))

// 坑 3（实测）：Chromium 自带的沙箱在 agent shell 的受限令牌下初始化会直接失败 ——
// `electron.exe --version` 退出码 0x80000003（STATUS_BREAKPOINT）且没有任何输出；
// 加上 `--no-sandbox` 就能正常打印 v44.4.5。所以启动前探测一次，失败就自动放宽。
// 放宽的理由：宠物页面只加载本地文件（CSP 里 connect-src 'none'、img/script 仅 'self'），
// 不加载任何远程内容，renderer 沙箱在这里不是主要防线。你自己终端里跑则会走默认沙箱。
/**
 * 检查 Electron 所在目录是否带 Windows 低完整性/DENY ACL（例如位于 AI 沙箱工作区内）。
 *
 * 2026-12-26 实测踩坑：单独把 `electron.exe` 设为 Medium 完整性后，主进程确实以 Medium 运行且
 * 系统托盘正常显示，但 `electron.exe --version` 不会拉起渲染/GPU 子进程（探测假通过）；
 * 真正开窗时 Chromium 沙箱子进程在带 Low Mandatory Level / Everyone:(DENY) 的目录里会以
 * `0x80000003`（-2147483645）崩溃，导致「只有托盘、桌宠窗口空白/不见」。
 * 这里补一道目录 ACL 检查：命中则自动回退到 `--no-sandbox`（主进程仍保持 Medium，托盘照常显示）；
 * 普通发行包目录没有这些 ACL，仍走默认沙箱。
 */
function hasRestrictedElectronDir(dir) {
  if (process.platform !== 'win32') return false
  try {
    const out = execSync(`icacls "${dir}"`, { encoding: 'utf8', timeout: 5000, windowsHide: true })
    return /Low Mandatory Level|\(DENY\)/i.test(out)
  } catch {
    return false
  }
}

const relaxFlags = []
if (process.env.PET_FORCE_NO_SANDBOX === '1') {
  relaxFlags.push('--no-sandbox')
  console.log('[launch] PET_FORCE_NO_SANDBOX=1，直接使用放宽参数')
} else {
  // ⚠️ 探测命令**必须带 `--user-data-dir`**（2026-10-12 踩）：
  //    不带它时 Electron 在部分机器上会因 userData 不可写直接崩（0xC0000005 / 0x80000003），
  //    探针就会把"环境问题"误判成"Chromium 沙箱不能用"，于是**每次都白白加上 `--no-sandbox`** ——
  //    窗口和渲染照常，但托盘图标等 syshell 交互会受影响（用户实机：托盘一直不显示）。
  //    stdio: 'ignore' 是刻意的 —— 受限沙箱下管道 stdio 会 EPERM，我们只需要退出码。
  const probeDir = join(rootDir, 'packages', 'pet-shell', '.state', 'probe-user-data')
  mkdirSync(probeDir, { recursive: true })
  const probe = spawnSync(electronPath, ['--version', `--user-data-dir=${probeDir}`], { env, stdio: 'ignore', timeout: 20_000 })
  const restrictedDir = probe.status === 0 && hasRestrictedElectronDir(dirname(electronPath))
  if (probe.status === 0 && !restrictedDir) {
    console.log('[launch] Chromium 沙箱探测通过（带 user-data-dir），使用默认沙箱设置')
  } else {
    relaxFlags.push('--no-sandbox')
    const why = restrictedDir
      ? 'Electron 目录带 Low Mandatory Level / DENY ACL（沙箱子进程会 0x80000003 崩溃）'
      : `exit=${probe.status}`
    console.log(`[launch] Chromium 沙箱探测未通过（${why}）→ 自动追加 ${relaxFlags.join(' ')}`)
    console.log('[launch] 原因：受限环境下 Chromium 沙箱子进程无法初始化；宠物只加载本地文件，风险可控')
  }
}

/**
 * ⚠️ 刻意**不再自动加 `--disable-gpu`**。
 *
 * 原来是 `['--no-sandbox', '--disable-gpu']` 一起加，但 `--disable-gpu` 会把渲染
 * 压到软件路径（SwiftShader），而渲染端要靠**回读 WebGL 画布的 alpha** 生成
 * "哪里算她的身体"的掩码（`live2d.readAlpha` → 250ms 一次）。
 * 软件路径下这个回读会残缺 → 掩码只覆盖一部分身体
 * → 症状正是用户实机报的"**只有一部分可以拖动，多次拖动之后完全不能拖动**"。
 *
 * 探测通过与否只跟 `--no-sandbox` 有关（上面注释也写了）；
 * GPU 起不来时 Chromium 自己会优雅退到软件渲染，不需要我们提前把它按死。
 * 真要复现那条软件路径排障，用 `PET_DISABLE_GPU=1` 显式打开。
 */
if (process.env.PET_DISABLE_GPU === '1') {
  relaxFlags.push('--disable-gpu')
  console.log('[launch] PET_DISABLE_GPU=1 → 追加 --disable-gpu（仅排障；会让掩码回读不可靠）')
}

if (checkOnly) {
  console.log('[launch] --check 模式，不启动窗口')
  process.exit(0)
}

// Electron 不认 ELECTRON_USER_DATA_DIR 环境变量，必须用 Chromium 的 --user-data-dir 开关；
// 放在应用路径之前最稳妥。默认 userData 在 AppData，沙箱写不进去。
const child = spawn(
  electronPath,
  [
    ...relaxFlags,
    `--user-data-dir=${userDataDir}`,
    join(packageDir, 'main.js'),
    // --hit-debug / --check / --silent 是我们自己的开关，不能漏给 Electron
    ...process.argv.slice(2).filter((a) => !['--check', '--hit-debug', '--silent'].includes(a)),
  ],
  {
    stdio: 'inherit',
    env,
    cwd: packageDir,
  },
)

child.on('exit', (code, signal) => {
  console.log(`[launch] electron 退出 code=${code} signal=${signal}`)
  process.exit(code ?? 0)
})
