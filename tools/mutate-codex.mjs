/** node tools/mutate-codex.mjs — 只在内存里撤回单个修复，用真实临时日志验证行为。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkCodex } from './check-codex.mjs'

const original = {
  watcher: readFileSync(new URL('../packages/pet-shell/adapters/codex-watcher.js', import.meta.url), 'utf8'),
  hub: readFileSync(new URL('../packages/pet-shell/pet-hub.js', import.meta.url), 'utf8'),
}

const mutations = [
  ['只看修改时间', 'watcher', 'for (const item of files) {', 'for (const item of files) { if (item.mtimeMs < cutoff) continue'],
  ['只读前六份日志', 'watcher', 'of files) {', 'of files.slice(0, 6)) {'],
  ['跳过静默旧文件的首次检查', 'watcher', 'COLD_PROBES_PER_TICK = 16', 'COLD_PROBES_PER_TICK = 0'],
  ['重复读未修改文件', 'watcher', 'if (!grew && state.offset !== null) continue', 'if (!grew) state.offset = 0'],
  ['丢弃半行', 'watcher', 'offset: start + end', 'offset: size'],
  ['忽略进度消息', 'watcher', "itemType === 'AgentMessage'", 'false'],
  ['忽略思考记录', 'watcher', "kind === 'reasoning'", 'false'],
  ['父子共用会话', 'watcher', 'payload.id || payload.session_id', 'payload.session_id || payload.id'],
  ['长首行丢失线程 id', 'watcher', 'firstLine.match(/"id"', 'firstLine.match(/"session_id"'],
  ['结束写回父任务', 'watcher', '(ctx.parentThreadId && ctx.sessionId)', 'false'],
  ['子任务完成抢占动作', 'hub', "s.source === 'codex' && s.state === 'done'", 'false'],
  ['长思考 90 秒就过期', 'hub', "codexRunningMs : source === 'agy'", "staleRunningMs : source === 'agy'"],
  ['永不过期', 'hub', 'age > (source', 'false && age > (source'],
  ['DSH 空闲覆盖工作状态', 'hub', 'return getRendererFrame(frame)', 'return frame'],
  ['忽略最新 DSH 整体状态', 'hub', 'dshAggregate = normalizeState(frame.state)', 'dshAggregate = null'],
]

const load = (code) => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
async function run({ watcher, hub }) {
  const { createCodexWatcher } = await load(watcher)
  const { createPetHub } = await load(hub)
  const failures = []
  checkCodex((label, fn) => {
    try {
      fn()
    } catch (err) {
      if (!(err instanceof assert.AssertionError)) throw err
      failures.push(label)
    }
  }, { createCodexWatcher, createPetHub })
  return failures
}

assert.deepEqual(await run(original), [], '原版必须先通过行为测试')
for (const [name, file, before, after] of mutations) {
  assert.equal(original[file].split(before).length, 2, '变异位置不唯一或已变化 ' + name)
  const failures = await run({ ...original, [file]: original[file].replace(before, after) })
  assert.ok(failures.length, '漏检 ' + name)
  console.log('检出', name, '→', failures[0])
}
console.log('全部检出', mutations.length, '个变异')
