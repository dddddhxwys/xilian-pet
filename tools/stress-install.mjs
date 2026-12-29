/**
 * node tools/stress-install.mjs
 * Exercise the installer against generated YAML and disposable profiles.
 * Run a copy of this script under a release's tools/ to test its bundled modules.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from './lib/yaml-parser.mjs'
import { addPluginRow, removePluginRow } from './lib/patch-edit.mjs'
import { installProfile } from './lib/profile-install.mjs'

const self = fileURLToPath(import.meta.url)
const pet = 'xilian-pet'
const theme = 'xilian-theme'
const pkg = '@local/xilian-pet-plugin'
const config = { approval: { viaPet: false }, minHoldMs: 875 }
const read = p => fs.readFileSync(p, 'utf8')
function write(p, s) {
  fs.mkdirSync(dirname(p), { recursive: true })
  fs.writeFileSync(p, s)
}
function parse(text) {
  const doc = parseDocument(text, { schema: 'core' })
  assert.deepEqual(doc.errors, [])
  assert.deepEqual(doc.warnings, [])
  const arr = doc.toJS()
  assert.ok(Array.isArray(arr), 'not a YAML array')
  return arr
}

function sample(i) {
  const sibling = {
    id: 'xilian-pet-helper-' + i,
    name: '@example/sibling',
    config: { description: 'xilian-theme\n- id: xilian-pet\n', value: i, flags: [true, null, '001'] },
  }
  const other = { id: 'test.' + i, name: '@example/test', disabled: true }
  const inputs = [
    '[]',
    '# profile\n[] # defaults',
    '- insert:\n    - id: other\n      name: app\n      config:\n        message: |\n          - id: xilian-pet\n          name: fake\n',
    '- insert: [' + JSON.stringify(sibling) + ']',
    JSON.stringify([{ insert: [other, sibling] }]),
    '---\n- insert:\n    - ' + JSON.stringify(other) + '\n...\n',
    '- insert:\n    - id: one\n      name: first\n      config: &opts {count: 3}\n    - id: two\n      name: second\n      config: *opts',
    '- id: unused\n  disabled: false\n# trailing comment',
  ]
  const index = i % inputs.length
  const eol = (i & 8) ? '\r\n' : '\n'
  const prefix = (i & 16) ? '\uFEFF# Chinese 中文\n' : ''
  const suffix = (i & 32) ? '' : '\n'
  return (prefix + inputs[index] + suffix).replaceAll('\n', eol)
}

function cycle(i) {
  const src = sample(i)
  const base = parse(src)
  const special = ["O'Brien", '昔涟 目录 !', 'app #2 & [3]', 'v_1.0', '100% ready', '新目录(副本)', 'more..dots', 'emoji 🌸']
  const name = special[Math.floor(i / 64) % special.length]
  const order = i % 3 ? [theme, pet] : [pet, theme]
  let text = src
  for (const id of order) {
    for (let move = 0; move < 3; ++move) {
      const entry = 'C:\\' + name + '\\v' + move + '\\' + id + '\\index.js'
      const options = {
        pluginEntry: entry, rowId: id,
        config: move ? { replaced: true } : id === pet ? config : { enableMotion: false, seed: i },
      }
      const result = addPluginRow(text, options)
      assert.equal(result.changed, true)
      text = result.text
      assert.deepEqual(addPluginRow(text, options), { text, changed: false })
      const blocks = parse(text)
      assert.deepEqual(blocks.slice(0, base.length), base)
      const matches = blocks.flatMap(x => x.insert ?? []).filter(x => x.id === id)
      assert.deepEqual(matches, [{ id, name: entry, config: id === pet ? config : { enableMotion: false, seed: i } }])
    }
  }
  for (const id of [...order].reverse()) {
    const bundle = id === pet ? pkg : '@local/xilian-pet-theme'
    const next = removePluginRow(text, id, bundle)
    assert.equal(next.removed, 1)
    text = next.text
    assert.equal(removePluginRow(text, id, bundle).changed, false)
  }
  const end = parse(text)
  assert.deepEqual(end.slice(0, base.length), base)
  assert.deepEqual(end.slice(base.length), order.map(id => ({
    id, name: id === pet ? pkg : '@local/xilian-pet-theme',
    config: id === pet ? config : { enableMotion: false, seed: i },
  })))
}

function options(dir, themeOnly = false) {
  const profileDir = join(dir, 'profile')
  const packageDir = join(dir, 'new', 'packages', themeOnly ? 'pet-theme' : 'pet-plugin')
  return { profileDir, packageDir, packageName: themeOnly ? '@local/xilian-pet-theme' : pkg,
    rowId: themeOnly ? theme : pet, config: themeOnly ? { enableMotion: false } : config }
}

function fixture(run) {
  const root = fs.realpathSync(tmpdir())
  const dir = fs.mkdtempSync(join(root, 'xilian-stress-'))
  const { profileDir, packageDir } = options(dir)
  const patch = join(profileDir, 'cordis.patch.yml')
  const manifest = join(profileDir, 'package.json')
  const register = () => {
    write(manifest, JSON.stringify({ dependencies: { [pkg]: 'link:' + packageDir }, dsh: { profile: { bundles: [pkg] } } }))
    return 0
  }
  try {
    write(patch, '[]\n')
    write(join(packageDir, 'index.js'), '')
    write(join(options(dir, true).packageDir, 'index.js'), '')
    run({ dir, profileDir, patch, register, manifest })
  } finally {
    assert.equal(dirname(fs.realpathSync(dir)), root)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Run another real Node process between the first installer's verification and rename.
// Only the disposable test process installs the hook. No timing assumptions or sleeps.
function contend({ dir, patch }) {
  const rename = fs.renameSync
  let second
  fs.renameSync = (from, to) => {
    if (to === patch && !second) {
      second = spawnSync(process.execPath, [self, '--peer', dir], { stdio: 'inherit', timeout: 10000, windowsHide: true })
    }
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    installProfile(options(dir))
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  assert.ok(second, 'installer never reached its commit')
  if (second.error) throw second.error
  assert.ok([0, 75].includes(second.status), 'unexpected peer exit ' + second.status)
  if (second.status === 75) installProfile(options(dir, true))
  const ids = parse(read(patch)).flatMap(x => x.insert ?? []).map(x => x.id).sort()
  assert.deepEqual(ids, [pet, theme], 'concurrent install lost a successful write, peer exit ' + second.status)
  return second.status
}

function main() {
  const failures = []
  function test(label, fn) {
    try {
      const result = fn()
      console.log('PASS', label, result ?? '')
    } catch (e) {
      failures.push(label)
      console.error('FAIL', label, e.message.slice(0, 220))
    }
  }
  test('512 YAML update cycles', () => {
    let count = 0
    const examples = []
    for (let i = 0; i < 512; ++i) {
      try { cycle(i) } catch (error) {
        ++count
        if (examples.length < 2) examples.push([i, error.message.slice(0, 120)])
      }
    }
    console.log('cycles', 512 - count, 'passed,', count, 'failed', JSON.stringify(examples))
    assert.equal(count, 0)
  })
  test('comments only + official registration', () => fixture(({ dir, patch, register }) => {
    write(patch, '# Keep this note\n# profile defaults\n')
    installProfile({ ...options(dir), official: true, register })
    assert.deepEqual(parse(read(patch)), [])
    assert.ok(read(patch).includes('# Keep this note'))
  }))
  test('broken settings do not switch active installation', () => fixture(({ dir, manifest, register }) => {
    const old = join(dir, 'old', 'packages', 'pet-plugin')
    const previous = JSON.stringify({ dependencies: { [pkg]: 'link:' + old }, dsh: { profile: { bundles: [pkg] } } })
    write(manifest, previous)
    write(join(dirname(old), 'pet-shell', '.state', 'settings.json'), '{"version":1,')
    assert.throws(() => installProfile({ ...options(dir), official: true, register }))
    assert.equal(read(manifest), previous, 'CLI changed the active link before settings validation')
  }))
  test('overlapping pet and theme updates', () => {
    const outcomes = { retried: 0, concurrent: 0 }
    for (let i = 0; i < 5; ++i) fixture(ctx => {
      if (contend(ctx) === 75) ++outcomes.retried
      else ++outcomes.concurrent
    })
    return outcomes
  })
  test('interrupted before write, then repeat', () => fixture(({ dir, patch, register }) => {
    const old = addPluginRow('[]', { pluginEntry: 'C:/old/pet.js', config }).text
    write(patch, old)
    const args = { ...options(dir), official: true }
    assert.throws(() => installProfile({ ...args, register: () => { throw new Error('simulated failure') } }))
    assert.equal(read(patch), old)
    installProfile({ ...args, register })
    assert.deepEqual(parse(read(patch)), [{ id: pet, name: pkg, config }])
  }))
  test('owner process exits during registration, next install can recover', () => fixture(({ dir, patch, profileDir }) => {
    const before = read(patch)
    const owner = spawnSync(process.execPath, [self, '--interrupt', dir], { stdio: 'inherit', timeout: 10000, windowsHide: true })
    if (owner.error) throw owner.error
    assert.equal(owner.status, 42)
    assert.equal(read(patch), before)
    const lock = join(profileDir, '.xilian-install.lock')
    const abandoned = fs.existsSync(lock)
    installProfile(options(dir))
    assert.equal(fs.existsSync(lock), false)
    assert.deepEqual(parse(read(patch)).flatMap(x => x.insert).map(x => x.id), [pet])
    console.log('abandoned lock found:', abandoned)
  }))
  test('interruption immediately after creating the lock directory', () => fixture(({ dir, patch }) => {
    const before = read(patch)
    const owner = spawnSync(process.execPath, [self, '--early-exit', dir], { stdio: 'inherit', timeout: 10000, windowsHide: true })
    if (owner.error) throw owner.error
    // A release without a lock never reaches the fault injection point.
    if (owner.status === 0) {
      console.log('no lock directory in this build')
      return
    }
    assert.equal(owner.status, 43)
    assert.equal(read(patch), before)
    assert.equal(installProfile(options(dir)).changed, true)
  }))
  console.log('failed groups:', failures.length)
  if (failures.length) process.exitCode = 1
}

if (['--peer', '--interrupt', '--early-exit'].includes(process.argv[2])) {
  const dir = fs.realpathSync(resolve(process.argv[3]))
  assert.equal(dirname(dir), fs.realpathSync(tmpdir()))
  assert.ok(dir.startsWith(join(dirname(dir), 'xilian-stress-')))
  if (process.argv[2] === '--early-exit') {
    const mkdir = fs.mkdirSync
    fs.mkdirSync = (path, ...args) => {
      const result = mkdir(path, ...args)
      if (dirname(path) === options(dir).profileDir) process.exit(43)
      return result
    }
    syncBuiltinESMExports()
  }
  if (process.argv[2] === '--interrupt') {
    installProfile({ ...options(dir), official: true, register() { process.exit(42) } })
    throw new Error('did not reach registration')
  }
  try { installProfile(options(dir, true)) } catch (error) {
    if (error.code !== 'XILIAN_INSTALL_BUSY') throw error
    process.exitCode = 75
  }
} else {
  main()
}
