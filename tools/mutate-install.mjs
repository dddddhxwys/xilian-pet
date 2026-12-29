/** node tools/mutate-install.mjs — 在内存中改动实现，逐一跑与 check-plugin 相同的行为测试。 */
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { checkInstall } from './check-install.mjs'

const lib = name => new URL('./lib/' + name + '.mjs', import.meta.url)
const data = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
const original = {
  patch: readFileSync(lib('patch-edit'), 'utf8'),
  setup: readFileSync(lib('profile-install'), 'utf8'),
}
const mutations = [
  ['在 [] 后直接追加', 'patch', 'const addition = profile(snippet)', "if (!doc.contents.items.length) return { text: text + '\\n' + snippet, changed: true }\n  const addition = profile(snippet)"],
  ['删除最后一行留下空文件', 'patch', 'if (bundleName) {', "if (!blocks.length) return { text: '\\n', changed: true, removed: 1 }\n  if (bundleName) {"],
  ['删除整个共享块', 'patch', 'if (list.items.length === 0)', 'if (true)'],
  ['前缀错认插件 id', 'patch', "row.get('id') !== id", "!String(row.get('id')).startsWith(id)"],
  ['跳过旧路径更新', 'patch', 'old === next', 'true'],
  ['换路径时清空设置', 'patch', 'const targets = [mount.row', "return { text: pluginRowSnippet(opts), changed: true }\n    const targets = [mount.row"],
  ['官方迁移丢弃用户覆盖', 'patch', 'if (row.items.length > 2)', 'if (false)'],
  ['官方安装留下纯注释空文档', 'patch', 'bundleName && !doc.contents.range', 'false'],
  ['忽略无法解析的别名', 'patch', '  doc.toJS()\n', ''],
  ['未核对实际链接', 'setup', "relative(actual.dir, packageDir) !== ''", 'false'],
  ['停止迁移外壳设置', 'setup', 'settings ? carrySettings(settings) : false', 'false'],
  ['忽略已有设置', 'setup', 'existsSync(to) || !existsSync(from)', '!existsSync(from)'],
  ['旧设置损坏时仍先登记', 'setup', 'settings = planSettings(previous, packageDir)',
    'try { settings = planSettings(previous, packageDir) } catch (error) { if (official && register) register(); throw error }'],
  ['登记前提前复制', 'setup', 'const code = register()', 'if (settings) carrySettings(settings)\n    const code = register()'],
  ['覆盖登记期间新建的设置', 'setup', "writeFileSync(to, raw, { flag: 'wx' })", 'writeFileSync(to, raw)'],
  ['新设置已存在时错误中止', 'setup', "if (error.code === 'EEXIST') return false", 'if (false) return false'],
  ['绕过安装锁', 'setup', 'const release = lockProfile(options.profileDir)', 'const release = () => {}'],
  ['异常后遗留锁', 'setup', '    release()\n', ''],
  ['误回收活进程的安装锁', 'setup', 'process.kill(Number(owner[1]), 0)', "throw Object.assign(new Error(), { code: 'ESRCH' })"],
  ['无法回收中断安装的锁', 'setup', "if (error.code !== 'ESRCH') return false", 'return false'],
  ['把权限不足当成进程退出', 'setup', "if (error.code !== 'ESRCH') return false", ''],
  ['删除内容不明的标记', 'setup', ' || stat.size !== 0', ''],
  ['空锁永久阻断安装', 'setup', 'if (!entries.length) {', 'if (false) {'],
  ['忽略并发修改', 'setup', "readFileSync(backup, 'utf8') !== original || readFileSync(file, 'utf8') !== original", 'false'],
]

async function run({ patch, setup }) {
  const patchUrl = data(patch.replace('./yaml-parser.mjs', lib('yaml-parser').href))
  const setupUrl = data(setup.replace('./patch-edit.mjs', patchUrl).replace('./theme-files.mjs', lib('theme-files').href))
  const api = { ...await import(patchUrl), ...await import(setupUrl) }
  const failures = []
  checkInstall((label, fn) => {
    try { fn() } catch (error) { failures.push({ label, error: error.message.slice(0, 100) }) }
  }, api)
  return failures
}

assert.deepEqual(await run(original), [], '基线测试失败，不能统计变异')
let killed = 0
for (const [name, file, before, after] of mutations) {
  const source = original[file]
  assert.equal(source.split(before).length, 2, '变异注入位置已变化：' + name)
  const failures = await run({ ...original, [file]: source.replace(before, after) })
  if (failures.length) {
    killed++
    console.log('检出', name, '→', failures[0].label)
  } else {
    console.error('漏检', name)
  }
}
console.log('检出 ' + killed + '/' + mutations.length + ' 个变异')
assert.equal(killed, mutations.length)
