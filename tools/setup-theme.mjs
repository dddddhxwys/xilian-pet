/**
 * 昔涟伴生主题 · 一键安装（独立主题包用，也供主安装器 setup.mjs 顺带调用）
 *
 * 与桌宠安装器的区别：
 *   · 不下 Electron、不碰 Live2D 模型、不建桌面快捷方式
 *   · 只把 `packages/pet-theme` 登记进 DSH（优先走 DSH 官方 bundle CLI，找不到退回手写 patch）
 *   · 每一步都幂等，可反复双击重跑
 *
 * 用法：
 *   node tools/setup-theme.mjs                  真正执行
 *   node tools/setup-theme.mjs --dry-run        只检查，不写任何文件
 *   node tools/setup-theme.mjs --profile=<名字>  指定 DSH profile
 *   node tools/setup-theme.mjs --patch          强制走手写 patch
 *   node tools/setup-theme.mjs --official       强制走官方 bundle 注册
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { installProfile, missingThemeFiles } from './lib/profile-install.mjs'
import { readLocalRelease } from './lib/update-check.mjs'

export const THEME_ROW_ID = 'xilian-theme'
export const THEME_DEFAULT_CONFIG = {
  pathPrefix: '/xilian-theme',
  enableMotion: true,
  enableTransition: true,
  enableDeco: true,
}

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')

const argv = process.argv.slice(2)
const DRY_RUN = argv.includes('--dry-run')
const OFFICIAL = argv.includes('--official')
const PATCH_ONLY = argv.includes('--patch')
const EMBEDDED = argv.includes('--embedded')
const onlyThisProfile = argv.includes('--only-this-profile')
const profileArg = argv.find((a) => a.startsWith('--profile='))?.slice('--profile='.length)

function readThemePackageName() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'packages', 'pet-theme', 'package.json'), 'utf8')).name
  } catch {
    return '@local/xilian-pet-theme'
  }
}

function readVersion() {
  const local = readLocalRelease(ROOT)
  if (local.version === null) return '(未知)'
  return local.flavor === null ? `v${local.version}` : `v${local.version}（${local.flavor}）`
}

const counts = { ok: 0, warn: 0, fail: 0 }
const LOG_PATH = join(ROOT, 'setup-theme-log.txt')
const logLines = []
if (!EMBEDDED) {
  process.on('exit', () => {
    try {
      writeFileSync(LOG_PATH, `${logLines.join('\n')}\n`, 'utf8')
    } catch {
      /* 写不了就算了 */
    }
  })
}

const line = (s = '') => {
  const text = String(s)
  logLines.push(text)
  console.log(text)
}
const ok = (title, detail = '') => {
  counts.ok++
  line(`  ✅ ${title}`)
  if (detail) line(`     ${detail}`)
}
const warn = (title, detail = '') => {
  counts.warn++
  line(`  ⚠️  ${title}`)
  if (detail) line(`     ${detail}`)
}
const bad = (title, detail = '') => {
  counts.fail++
  line(`  ❌ ${title}`)
  if (detail) line(`     ${detail}`)
}

const run = (file, args, label, envExtra) => {
  line(`    → ${label ?? `${file} ${args.join(' ')}`}`)
  if (DRY_RUN) return 0
  const env = envExtra === undefined ? process.env : { ...process.env, ...envExtra }
  const r = spawnSync(file, args, { cwd: ROOT, stdio: 'inherit', env })
  return r.status ?? 1
}

if (!EMBEDDED) {
  line('昔涟伴生主题 · 一键安装')
  line('─'.repeat(56))
  line(`  版本     : ${readVersion()}`)
  line(`  安装目录 : ${ROOT}`)
  line(`  Node     : ${process.version}  (${process.platform}/${process.arch})`)
  line(`  模式     : ${DRY_RUN ? '只检查（--dry-run，不写任何东西）' : '实际执行'}`)
  line('')
}

const themeDir = join(ROOT, 'packages', 'pet-theme')
const missing = missingThemeFiles(ROOT)
if (missing.length) {
  bad('伴生主题文件不完整，请重新解压', missing.join(', '))
  process.exit(1)
}
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profilesRoot = join(dshHome, 'profiles')
const wantedProfile = profileArg ?? process.env.DSH_PROFILE ?? null

function listProfileDirs() {
  const found = []
  const add = (dir) => {
    if (typeof dir !== 'string' || dir === '') return
    if (!existsSync(join(dir, 'cordis.patch.yml'))) return
    if (!found.includes(dir)) found.push(dir)
  }
  if (process.env.DSH_PROFILE_DIR) add(process.env.DSH_PROFILE_DIR)
  if (wantedProfile !== null) add(join(profilesRoot, wantedProfile))
  try {
    for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) add(join(profilesRoot, entry.name))
    }
  } catch {
    /* profiles 目录不存在 */
  }
  return found
}

const allProfiles = listProfileDirs()
if (profileArg !== undefined && (!profileArg || basename(profileArg) !== profileArg || ['.', '..'].includes(profileArg) ||
    !allProfiles.includes(join(profilesRoot, profileArg)))) {
  bad('找不到指定的 profile，未安装：' + profileArg)
  process.exit(1)
}
if (profileArg !== undefined) allProfiles.splice(0, allProfiles.length, join(profilesRoot, profileArg))
const profileDir =
  (wantedProfile !== null && allProfiles.includes(join(profilesRoot, wantedProfile))
    ? join(profilesRoot, wantedProfile)
    : null) ??
  (allProfiles.includes(join(profilesRoot, 'desktop')) ? join(profilesRoot, 'desktop') : null) ??
  allProfiles[0] ??
  null

if (!EMBEDDED) line('① 找 DSH profile')
if (profileDir === null) {
  bad(
    '没找到 DSH 的 profile（伴生主题需要安装在 DSH 中）',
    `找过：${profilesRoot}\\<任何带 cordis.patch.yml 的 profile>\n` +
      '  请先安装并启动一次 DSH，然后重新双击 安装主题.cmd。',
  )
  process.exit(1)
} else if (!EMBEDDED) {
  ok(`profile：${profileDir}`)
  if (allProfiles.length > 1) {
    line(`     这台机器上有 ${allProfiles.length} 个 profile（下面会全部挂上）：`)
    for (const one of allProfiles) line(`       ${one === profileDir ? '→' : ' '} ${one}`)
  }
  line('')
}

const dshInstallDir = process.env.PET_DSH_INSTALL ?? ''
const cliExe = dshInstallDir === '' ? '' : join(dshInstallDir, 'DeepSeek Harness.exe')
const cliJs =
  dshInstallDir === ''
    ? ''
    : join(
        dshInstallDir,
        'resources',
        'app.asar',
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh-desktop-host',
        'lib',
        'cli.js',
      )
const cliReady = cliExe !== '' && existsSync(cliExe)
const WANT_OFFICIAL = OFFICIAL || (!PATCH_ONLY && cliReady)

if (!EMBEDDED) {
  line(WANT_OFFICIAL ? '② 官方安装（bundle 注册 → 出现在 DSH 插件列表里）' : '② 挂载伴生主题（手写 patch）')
}

const packageName = readThemePackageName()
const register = cliReady ? () => run(cliExe,
  [cliJs, 'plugin', '--profile', basename(profileDir), 'add', themeDir],
  undefined, { ELECTRON_RUN_AS_NODE: '1' }) : undefined
try {
  const result = installProfile({ profileDir, packageDir: themeDir, packageName,
    rowId: THEME_ROW_ID, config: THEME_DEFAULT_CONFIG, official: WANT_OFFICIAL, register, dryRun: DRY_RUN })
  if (DRY_RUN) {
    warn('（dry-run）未写入，' + (result.changed ? '将备份并更新配置' : '无需改写配置'))
  } else {
    ok(result.bundle ? '伴生主题官方安装已确认，重启 DSH 后生效'
      : result.changed ? '已更新伴生主题挂载，原设置已保留' : '伴生主题已挂载，跳过',
      result.backup ? '备份：' + result.backup : themeDir)
  }
} catch (error) {
  bad(error.message, OFFICIAL && !cliReady ? '没有找到 DSH CLI，请从 DSH 插件页安装 ' + themeDir : '请核对 profile 后重试。')
}

if (!DRY_RUN && !onlyThisProfile && allProfiles.length > 1) {
  const modeArgs = [
    ...(OFFICIAL ? ['--official'] : PATCH_ONLY ? ['--patch'] : []),
    ...(EMBEDDED ? ['--embedded'] : []),
  ]
  for (const other of allProfiles) {
    if (other === profileDir) continue
    line(`  ↻ 伴生主题也挂到 profile「${basename(other)}」`)
    const code = run(process.execPath, [
      fileURLToPath(import.meta.url),
      `--profile=${basename(other)}`,
      '--only-this-profile',
      ...modeArgs,
    ])
    if (code !== 0) bad('profile「' + basename(other) + '」安装失败，退出码 ' + code)
  }
}

if (!EMBEDDED) {
  line('')
  line('─'.repeat(56))
  line(`结果：${counts.ok} 项就绪 · ${counts.warn} 项告警 · ${counts.fail} 项失败`)
  line(`本次输出已存到：${LOG_PATH}`)
  line('')
  if (counts.fail > 0) {
    line('按上面提示处理后，重跑一次 安装主题.cmd 即可（幂等）。')
    process.exit(1)
  }
  line('下一步：')
  line('  1. 重启 DSH（或刷新 DSH 页面）即可看到「忆晶珍珠 / δ-me13」昔涟伴生主题')
  line('  2. 不想用时，在 DSH 插件列表里关掉「昔涟主题」即可')
} else if (counts.fail > 0) {
  process.exit(1)
}
