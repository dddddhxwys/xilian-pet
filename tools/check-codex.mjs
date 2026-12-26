/** Codex 日志 → 观测器 → Pet Hub → 窗口状态。用可控时钟和真实文件复现 Windows 的旧 mtime。 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const minute = 60_000

export function checkCodex(check, { createCodexWatcher, createPetHub }) {
  function scenario(label, run) {
    check('Codex：' + label, () => {
      const dir = mkdtempSync(join(tmpdir(), 'xilian-rollout-'))
      try {
        let clock = Date.parse('2026-12-26T12:46:00Z')
        const now = () => clock
        const events = []
        const hub = createPetHub({ now, codexRunningMs: 5 * minute })
        const watcher = createCodexWatcher({
          sessionsDir: dir,
          now,
          onStatus: (patch) => hub.setSourceStatus('codex', patch),
          onEvent: (ev) => { events.push(ev); hub.ingestEvent(ev) },
        })
        const log = join(dir, 'rollout-test.jsonl')
        const line = (kind, extra = {}, ts = clock) =>
          JSON.stringify({ type: 'event_msg', timestamp: new Date(ts), payload: { type: kind, ...extra } }) + '\n'
        const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: 's', cwd: 'C:\\work\\demo' } }) + '\n'
        const backdate = () => utimesSync(log, clock / 1000, (clock - 22 * minute) / 1000)
        const tick = (ms = 0) => { clock += ms; watcher.tick(); hub.sweepStale() }
        const source = () => hub.getMenuData().sources.find((s) => s.id === 'codex')
        run({ dir, log, meta, now, line, backdate, tick, hub, events, source })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  scenario('长任务越过 15 分钟，mtime 停住仍跟踪新增事件和结束', ({ log, meta, now, line, backdate, tick, hub, events, source }) => {
    writeFileSync(log, meta + line('task_started'))
    tick()
    tick(22 * minute)
    assert.equal(hub.getGlobalState(), 'idle')
    appendFileSync(log, line('item_completed', { item: { type: 'Reasoning' } }))
    backdate()
    tick()
    assert.equal(hub.getGlobalState(), 'running')
    assert.equal(hub.getMenuData().sessions[0].lastActivityAt, now())
    tick(2_000)
    assert.equal(source().status, 'running')
    assert.equal(events.length, 2, '没有新字节时不应重复上报')
    appendFileSync(log, line('task_complete'))
    backdate()
    tick()
    assert.equal(hub.getGlobalState(), 'done')
    tick(46_000)
    assert.equal(hub.getGlobalState(), 'idle')
  })

  scenario('中途启动从旧 mtime 日志恢复，六个更新的文件不能挤掉它', ({ dir, log, meta, now, line, backdate, tick, hub, events, source }) => {
    writeFileSync(log, meta + 'x'.repeat(70_000) + '\n' + line('task_started'))
    backdate()
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, i + '.jsonl'), '{}\n')
    const old = join(dir, 'old.jsonl')
    writeFileSync(old, line('task_started', {}, now() - 60 * minute))
    utimesSync(old, now() / 1000, (now() - 60 * minute) / 1000)
    tick()
    assert.deepEqual(events.map((e) => e.sessionId), ['s'])
    assert.equal(hub.getMenuData().sessions[0].title, 'Codex · demo')
    assert.equal(source().activeCount, 1)
    appendFileSync(log, line('turn_aborted'))
    backdate()
    tick()
    assert.equal(hub.getGlobalState(), 'idle')
  })

  scenario('旧会话重新开始，七个同时写入的会话都能显示', ({ dir, log, meta, now, line, backdate, tick, source }) => {
    writeFileSync(log, meta + line('task_complete', {}, now() - 30 * minute))
    backdate()
    tick()
    assert.equal(source().status, 'offline')
    appendFileSync(log, line('task_started'))
    backdate()
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, i + '.jsonl'), line('task_started', { thread_id: 'c' + i }))
    tick()
    assert.equal(source().activeCount, 7)
  })

  scenario('大文件首轮末行在中文字符中间截断，续写后只消费一次', ({ log, meta, line, tick, hub, events }) => {
    const end = Buffer.from(line('task_complete', { result: '已完成' }))
    const cut = end.indexOf('已') + 1
    writeFileSync(log, meta + 'x'.repeat(70_000) + '\n' + line('task_started'))
    appendFileSync(log, end.subarray(0, cut))
    tick()
    assert.equal(hub.getGlobalState(), 'running')
    appendFileSync(log, end.subarray(cut))
    tick()
    tick()
    assert.deepEqual(events.map((e) => e.state), ['running', 'done'])
  })

  scenario('长思考允许短时静默，真实进度续期，结束后后台消息不复活', ({ log, meta, line, tick, hub, events }) => {
    writeFileSync(log, meta + line('task_started'))
    tick()
    tick(100_000)
    assert.equal(hub.getGlobalState(), 'running')
    appendFileSync(log, line('item_completed', { item: { type: 'AgentMessage' } }))
    tick()
    tick(210_000)
    assert.equal(hub.getGlobalState(), 'running')
    tick(91_000)
    assert.equal(hub.getGlobalState(), 'idle', '无新事件的崩溃会话仍须过期')
    appendFileSync(log, line('task_complete'))
    tick()
    appendFileSync(log, line('token_count') +
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'untrusted_input' } }) + '\n' +
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output' } }) + '\n')
    tick()
    assert.deepEqual(events.map((e) => e.state), ['running', 'running', 'done'])
  })

  scenario('冷启动按事件时间恢复长思考，其他来源仍按 90 秒过期', ({ log, meta, line, now, tick, hub }) => {
    const timestamp = now() - 120_000
    const reasoning = { type: 'response_item', timestamp: new Date(timestamp), payload: { type: 'reasoning' } }
    writeFileSync(log, meta + JSON.stringify(reasoning) + '\n')
    hub.ingestEvent({ source: 'agy', sessionId: 'a', state: 'running', timestamp })
    tick()
    assert.equal(hub.getMenuData().sessions.find((s) => s.source === 'agy').state, 'idle')
    assert.equal(hub.getGlobalState(), 'running')
    tick(181_000)
    assert.equal(hub.getGlobalState(), 'idle')
  })

  for (const long of [false, true]) {
    scenario((long ? '超长首行' : '普通首行') + '中父子线程共享 session_id，子任务完成不能结束父任务', ({ dir, log, meta, line, tick, hub }) => {
      writeFileSync(log, meta + line('task_started'))
      tick()
      const child = join(dir, 'child.jsonl')
      const payload = { session_id: 's', id: 'child', parent_thread_id: 's', base_instructions: long ? 'a'.repeat(80_000) : '' }
      writeFileSync(child, JSON.stringify({ type: 'session_meta', payload }) + '\n' + line('task_started'))
      tick()
      assert.equal(hub.getMenuData().sessions.length, 2)
      appendFileSync(child, line('item_completed', { thread_id: 'child', item: { type: 'Reasoning' } }))
      tick()
      appendFileSync(child, line('task_complete', long ? { session_id: 's' } : {}))
      tick()
      const states = Object.fromEntries(hub.getMenuData().sessions.map((s) => [s.sessionId, s.state]))
      assert.deepEqual(states, { s: 'running', child: 'done' })
      assert.equal(hub.getGlobalState(), 'running')
      appendFileSync(log, line('task_complete'))
      tick()
      assert.equal(hub.getGlobalState(), 'done')
    })
  }

  scenario('窗口就绪和 DSH 空闲重连不能盖掉 Codex，审批仍优先', ({ log, meta, line, tick, hub }) => {
    writeFileSync(log, meta + line('task_started'))
    tick()
    assert.equal(hub.getRendererFrame().state, 'running')
    const snapshot = { type: 'snapshot', state: 'idle', sessions: [], seq: 3 }
    assert.deepEqual(hub.syncDshFrame(snapshot), { ...snapshot, state: 'running' })
    assert.equal(snapshot.state, 'idle')
    assert.equal(hub.syncDshFrame({ type: 'state', state: 'approval' }).state, 'approval')
    assert.equal(hub.syncDshFrame({ type: 'state', state: 'idle' }).state, 'running')
    assert.equal(hub.getRendererFrame(snapshot).state, 'running')
    appendFileSync(log, line('turn_aborted'))
    tick()
    assert.equal(hub.getRendererFrame(snapshot).state, 'idle')
  })

  scenario('DSH 旧快照已过时，新的整体状态与按会话上报仍能分别生效', ({ hub }) => {
    const sessions = [{ sessionId: 'd', state: 'approval' }]
    assert.equal(hub.syncDshFrame({ type: 'snapshot', state: 'approval', sessions }).state, 'approval')
    assert.equal(hub.syncDshFrame({ type: 'state', state: 'idle' }).state, 'idle')
    hub.ingestEvent({ source: 'codex', sessionId: 's', state: 'running' })
    assert.equal(hub.getRendererFrame().state, 'running')
    assert.equal(hub.syncDshFrame({ type: 'state', sessionId: 'd', state: 'question' }).state, 'question')
    assert.equal(hub.syncDshFrame({ type: 'state', sessionId: 'd', state: 'idle' }).state, 'running')
    const activity = { type: 'activity', text: 'test' }
    assert.deepEqual(hub.syncDshFrame(activity), activity)
  })
}
