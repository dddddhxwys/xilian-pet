/** 桌宠、独立主题和开发挂载入口共用的配置写入逻辑。 */
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

// 只迁移同一桌宠安装目录里的用户设置。新目录已有设置时始终以新设置为准。
function carrySettings(previous, target) {
  if (!previous || basename(previous) !== 'pet-plugin' || basename(dirname(previous)) !== 'packages') return false
  const settings = dir => join(dirname(dir), 'pet-shell', '.state', 'settings.json')
  const from = settings(previous)
  const to = settings(target)
  if (existsSync(to) || !existsSync(from)) return false
  const raw = readFileSync(from, 'utf8')
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('旧版 settings.json 内容无效')
  mkdirSync(dirname(to), { recursive: true })
  writeFileSync(to, raw, { flag: 'wx' })
  return true
}

/**
 * register 仅在官方模式传入。先验证配置变更可行，再登记并核对实际链接。
 * CLI 失败时保留原手写配置，不会在新挂载就绪前删除用户的旧入口。
 */
export function installProfile({ profileDir, packageDir, packageName, rowId = ROW_ID, config = PET_CONFIG,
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
  const updated = patch.text.trim() ? patch.text : '[]\n'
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
  let migrated = false
  if (rowId === ROW_ID) {
    const previous = handwritten ? dirname(/^file:/i.test(mounted) ? fileURLToPath(mounted) : mounted) : old.dir
    migrated = carrySettings(previous, packageDir)
  }
  const backup = savePatch(file, current, updated)
  return { changed: Boolean(backup), backup, mounted, bundle, migrated }
}
