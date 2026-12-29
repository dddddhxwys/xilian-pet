/** 桌宠、独立主题和开发挂载入口共用的配置写入逻辑。 */
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { THEME_REQUIRED_FILES } from './theme-files.mjs'
import { addPluginRow, looksLikePluginEntryPath, readPluginRowPath, removePluginRow, ROW_ID } from './patch-edit.mjs'

export const PET_CONFIG = { pathPrefix: '/xilian-pet', captureRawShapes: 20, minHoldMs: 500 }

export function missingThemeFiles(root) {
  return THEME_REQUIRED_FILES.filter(file => !existsSync(join(root, file)))
}

export function savePatch(file, original, updated) {
  if (original === updated) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = file + '.bak-' + stamp + '-' + randomUUID().slice(0, 8)
  const tmp = file + '.' + randomUUID() + '.tmp'
  copyFileSync(file, backup, constants.COPYFILE_EXCL)
  try {
    writeFileSync(tmp, updated, { flag: 'wx', encoding: 'utf8' })
    if (readFileSync(backup, 'utf8') !== original || readFileSync(file, 'utf8') !== original) {
      throw new Error('安装期间 profile 有其他修改，已保留当前文件，请重新运行')
    }
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
  return backup
}

function registration(profileDir, name) {
  const file = join(profileDir, 'package.json')
  if (!existsSync(file)) return {}
  const pkg = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  const dep = pkg.dependencies?.[name]
  const bundles = pkg.dsh?.profile?.bundles
  return {
    listed: Array.isArray(bundles) && bundles.includes(name),
    dir: typeof dep === 'string' && dep.startsWith('link:') && dep.length > 5
      ? resolve(profileDir, dep.slice(5)) : null,
  }
}

// 在 CLI 改写旧链接前读取并校验。只有注册成功且链接正确时才落盘。
function planSettings(previous, target) {
  if (!previous || basename(previous) !== 'pet-plugin' || basename(dirname(previous)) !== 'packages') return null
  const settings = dir => join(dirname(dir), 'pet-shell', '.state', 'settings.json')
  const from = settings(previous)
  const to = settings(target)
  if (existsSync(to) || !existsSync(from)) return null
  const raw = readFileSync(from, 'utf8')
  let parsed
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { parsed = null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('旧版 settings.json 内容无效，请修复后重试：' + from)
  }
  return { to, raw }
}

function carrySettings({ to, raw }) {
  mkdirSync(dirname(to), { recursive: true })
  try {
    writeFileSync(to, raw, { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') return false // 登记期间新目录已有设置，以新设置为准。
    throw error
  }
  return true
}

// 锁覆盖读取、CLI 登记和最终替换。只清理由已退出进程持有的锁。
// 唯一标记确保两个重试者不能误删对方刚创建的锁。未知内容一律保留。
function releaseAbandonedLock(lock) {
  if (!lstatSync(lock).isDirectory()) return false
  const entries = readdirSync(lock)
  // 正常加锁用整个非空目录重命名。空锁只会在回收过程中被中断时留下。
  if (!entries.length) {
    rmdirSync(lock)
    return true
  }
  if (entries.length !== 1) return false
  const owner = /^([1-9]\d*)-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(entries[0])
  if (!owner) return false
  const marker = join(lock, entries[0])
  const stat = lstatSync(marker)
  if (!stat.isFile() || stat.size !== 0) return false
  try {
    process.kill(Number(owner[1]), 0)
    return false
  } catch (error) {
    if (error.code !== 'ESRCH') return false
  }
  unlinkSync(marker)
  rmdirSync(lock)
  return true
}

function lockProfile(dir) {
  const lock = join(dir, '.xilian-install.lock')
  const owner = process.pid + '-' + randomUUID()
  const staging = join(dir, '.xilian-install-' + owner + '.tmp')
  const marker = join(staging, owner)
  const cleanup = () => {
    rmSync(marker, { force: true })
    rmdirSync(staging)
  }
  // 先准备好进程标记再原子占位，避免进程在两步之间退出留下无主锁。
  mkdirSync(staging)
  try {
    writeFileSync(marker, '', { flag: 'wx' })
    if (existsSync(lock) && !releaseAbandonedLock(lock)) {
      throw new Error('安装锁被占用')
    }
    renameSync(staging, lock)
  } catch (error) {
    cleanup()
    if (!existsSync(lock)) throw error
    const busy = new Error('此 profile 正在安装或留有安装锁，请稍后重试：' + lock, { cause: error })
    busy.code = 'XILIAN_INSTALL_BUSY'
    throw busy
  }
  return () => {
    renameSync(lock, staging)
    cleanup()
  }
}

export function installProfile(options) {
  if (options.dryRun) return install(options)
  const release = lockProfile(options.profileDir)
  try {
    return install(options)
  } finally {
    release()
  }
}

/**
 * register 仅在官方模式传入。先验证配置变更可行，再登记并核对实际链接。
 * CLI 失败时保留原手写配置，不会在新挂载就绪前删除用户的旧入口。
 */
function install({ profileDir, packageDir, packageName, rowId = ROW_ID, config = PET_CONFIG,
  official = false, register, dryRun = false }) {
  const file = join(profileDir, 'cordis.patch.yml')
  const current = readFileSync(file, 'utf8')
  const mounted = readPluginRowPath(current, rowId)
  const old = registration(profileDir, packageName)
  const entry = join(packageDir, 'index.js')
  if (!existsSync(entry)) throw new Error('缺少插件入口 ' + entry)
  if (!official && old.listed && (!old.dir || relative(old.dir, packageDir) !== '')) {
    throw new Error('此 profile 已由官方 bundle 挂载到其他位置，请使用官方安装更新，已保留原配置')
  }
  const bundle = official || old.listed
  const handwritten = looksLikePluginEntryPath(mounted)
  const patch = bundle ? removePluginRow(current, rowId, packageName)
    : mounted && !handwritten ? { text: current }
    : addPluginRow(current, { rowId, pluginEntry: entry, config })
  const updated = patch.text
  let settings = null
  if (rowId === ROW_ID) {
    const previous = handwritten ? dirname(/^file:/i.test(mounted) ? fileURLToPath(mounted) : mounted) : old.dir
    settings = planSettings(previous, packageDir)
  }
  if (dryRun) return { changed: current !== updated, mounted, bundle }
  if (official && register) {
    const code = register()
    if (code !== 0) throw new Error('官方安装失败（退出码 ' + code + '），未改动原挂载行')
  }
  if (bundle) {
    const actual = registration(profileDir, packageName)
    if (!actual.listed || !actual.dir || relative(actual.dir, packageDir) !== '') {
      throw new Error('官方安装回读失败，未在 bundles 中找到指向当前目录的 ' + packageName + '，已保留原配置')
    }
  }
  const migrated = settings ? carrySettings(settings) : false
  const backup = savePatch(file, current, updated)
  return { changed: Boolean(backup), backup, mounted, bundle, migrated }
}
