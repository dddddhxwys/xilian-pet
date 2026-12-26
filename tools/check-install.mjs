/** 与变异测试共用。只在新建的隔离目录运行，不读取用户 profile。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseDocument } from './lib/yaml-parser.mjs'
import { resolveApprovalViaPet } from '../packages/pet-plugin/approval-config.js'

const pet = 'xilian-pet'
const theme = 'xilian-theme'
const pkg = '@local/xilian-pet-plugin'
const pre = "    - id: xilian-pet-extra\n      name: '@test/sibling'\n"
const post = "    - id: other\n      name: '@test/other'\n      config: { id: xilian-pet }\n"
const settings = '      config:\n        minHoldMs: 875\n        approval:\n          viaPet: false\n'
const old = "    - id: xilian-pet\n      name: 'C:/old/index.js'\n" + settings
const oldTheme = "    - id: xilian-theme\n      name: 'C:/old/theme.js'\n      config:\n        enableMotion: false\n"
const shared = '- insert:\n' + pre + old + post + oldTheme
const read = p => readFileSync(p, 'utf8')
const write = (p, s) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, s)
}

function array(text) {
  const doc = parseDocument(text, { schema: 'core' })
  assert.deepEqual(doc.errors, [])
  assert.deepEqual(doc.warnings, [])
  const data = doc.toJS()
  assert.ok(Array.isArray(data), 'DSH 顶层必须是数组')
  return data
}
function inserted(text) {
  return array(text).flatMap(block => block.insert ?? [])
}

function fixture(fn) {
  const root = realpathSync(tmpdir())
  const dir = mkdtempSync(join(root, 'xilian-install-'))
  const profileDir = join(dir, 'profiles', 'desktop')
  const file = join(profileDir, 'cordis.patch.yml')
  const manifest = join(profileDir, 'package.json')
  const packageDir = join(dir, 'new', 'packages', 'pet-plugin')
  const entry = join(packageDir, 'index.js')
  const register = (target = packageDir, bundles = [pkg]) => {
    write(manifest, JSON.stringify({ dependencies: { [pkg]: 'link:' + target }, dsh: { profile: { bundles } } }))
    return 0
  }
  try {
    write(file, '[]\n')
    write(entry, '')
    fn({ dir, file, manifest, entry, register, options: { packageName: pkg, packageDir, profileDir } })
  } finally {
    assert.equal(dirname(realpathSync(dir)), root)
    rmSync(dir, { recursive: true, force: true })
  }
}

export function checkInstall(check, { addPluginRow, removePluginRow, readPluginRowPath, installProfile }) {
  check('初始空数组可安装桌宠和主题，重复安装不改变文件', () => {
    for (const initial of ['[]\n', '# DSH 示例 !!js 仅为注释\r\n[]\r\n', '\uFEFF[]\r\n', '# comment\n', '']) {
      const opts = { pluginEntry: "C:/Sam's app/index.js" }
      const created = addPluginRow(initial, opts)
      assert.deepEqual(inserted(created.text), [{ id: pet, name: opts.pluginEntry }])
      const both = addPluginRow(created.text, { rowId: theme, pluginEntry: 'C:/theme.js' })
      assert.deepEqual(inserted(both.text).map(x => x.id), [pet, theme])
      assert.deepEqual(addPluginRow(both.text, opts), { text: both.text, changed: false })
    }
  })

  check('只删除精确 id，保留同块前后插件、嵌套 id 和主题', () => {
    const result = removePluginRow(shared)
    assert.deepEqual(inserted(result.text), inserted(shared).filter(x => x.id !== pet))
    assert.equal(removePluginRow(result.text).changed, false)
    assert.equal(readPluginRowPath(result.text), null)
  })

  check('删除唯一挂载后仍为合法空数组', () => {
    const src = "# DSH\n- insert: [{id: xilian-theme, name: 'C:/old/theme.js'}]\n"
    assert.deepEqual(array(removePluginRow(src, theme, '@local/xilian-pet-theme').text), [])
  })

  check('注释、主题路径、相似 id 不能冒充桌宠挂载', () => {
    const input = '# xilian-pet\n- insert:\n' + pre + oldTheme.replace('old', pet)
    const result = addPluginRow(input, { pluginEntry: 'C:/new.js' })
    assert.equal(readPluginRowPath(result.text), 'C:/new.js')
    assert.equal(inserted(result.text).length, 3)
  })

  check('安装器换目录只改入口，审批保持关闭，已注册包的配置不变', () => fixture(({ file, entry, options }) => {
    write(file, shared)
    const saved = installProfile(options)
    assert.equal(read(saved.backup), shared)
    const result = read(file)
    assert.deepEqual(inserted(result), inserted(shared).map(x => x.id === pet ? { ...x, name: entry } : x))
    const config = inserted(result).find(x => x.id === pet).config
    assert.equal(resolveApprovalViaPet(config, null).value, false)
    assert.equal(installProfile(options).changed, false)
    const official = "- id: xilian-pet\n  name: '@local/xilian-pet-plugin'\n  disabled: true\n"
    write(file, official)
    assert.equal(installProfile(options).changed, false)
    assert.equal(read(file), official)
  }))

  check('主题换目录原地更新，保留注释、CRLF、关闭动效和空格路径', () => {
    const original = (shared + '# keep\n').replaceAll('\n', '\r\n')
    const next = addPluginRow(original, { rowId: theme, pluginEntry: 'C:/new theme/index.js', config: { enableMotion: true } })
    assert.equal(next.text, original.replace('C:/old/theme.js', 'C:/new theme/index.js'))
    assert.equal(inserted(next.text).find(x => x.id === theme).config.enableMotion, false)
  })

  check('手写迁到官方，审批和主题配置变为目标覆盖，其他插件保持原序', () => fixture(({ file, options, register }) => {
    write(file, shared)
    installProfile({ ...options, official: true, register: () => register() })
    const migrated = removePluginRow(read(file), theme, '@local/xilian-pet-theme')
    const data = array(migrated.text)
    assert.deepEqual(inserted(migrated.text), inserted(shared).filter(x => ![pet, theme].includes(x.id)))
    for (const id of [pet, theme]) {
      const before = inserted(shared).find(x => x.id === id)
      const after = data.find(x => x.id === id)
      assert.deepEqual(after.config, before.config)
      assert.equal(after.name, id === pet ? pkg : '@local/xilian-pet-theme')
    }
  }))

  check('官方注册需回读 bundles 和当前目录，失败或旧链接时不摘手写挂载', () => fixture(({ file, options, register, dir }) => {
    write(file, shared)
    for (const run of [undefined, () => 7, () => register(join(dir, 'old')), () => register(undefined, [])]) {
      assert.throws(() => installProfile({ ...options, official: true, register: run }), /官方安装/)
      assert.equal(read(file), shared)
    }
    installProfile({ ...options, official: true, register: () => register() })
    assert.equal(inserted(read(file)).some(x => x.id === pet), false)
  }))

  check('无效配置、可执行标签和重复挂载在修改文件或登记前拒绝', () => fixture(({ file, options }) => {
    for (const src of ['[]\n- insert: []\n', 'key: 1\n', '- id: foo\n  config: !!js invalid\n', '- insert:\n' + old + old]) {
      let calls = 0
      write(file, src)
      assert.throws(() => installProfile({ ...options, official: true, register: () => ++calls }))
      assert.equal(read(file), src)
      assert.equal(calls, 0)
    }
  }))

  check('换目录迁移外壳设置，只复制 settings.json，已有设置不覆盖', () => {
    for (const official of [true, false]) fixture(({ dir, options, file, register }) => {
      const oldDir = join(dir, 'old', 'packages', 'pet-plugin')
      const location = base => join(dirname(base), 'pet-shell', '.state', 'settings.json')
      const from = location(oldDir)
      const to = location(options.packageDir)
      const settings = JSON.stringify({ version: 1, behavior: { approvalViaPet: false }, appearance: { scale: 1.25 } })
      write(from, settings)
      write(join(dirname(from), 'pet.log'), 'old')
      const reset = () => official ? register(oldDir) : write(file, addPluginRow('[]', { pluginEntry: join(oldDir, 'index.js') }).text)
      const install = () => installProfile({ ...options, official, register: () => register() })
      reset()
      assert.equal(install().migrated, true)
      assert.equal(read(to), settings)
      assert.equal(existsSync(join(dirname(to), 'pet.log')), false)
      reset()
      write(to, '{"version":1}')
      install()
      assert.equal(read(to), '{"version":1}')
    })
  })

  check('dry-run 不注册、不写配置，安装期间的新改动不会被覆盖', () => fixture(({ file, options, register }) => {
    write(file, shared)
    let called = false
    installProfile({ ...options, dryRun: true, official: true, register() { called = true } })
    assert.equal(called, false)
    assert.equal(read(file), shared)
    const modified = '# concurrent\n' + shared
    assert.throws(() => installProfile({ ...options, official: true, register() {
      write(file, modified)
      return register()
    } }), /其他修改/)
    assert.equal(read(file), modified)
  }))
}
