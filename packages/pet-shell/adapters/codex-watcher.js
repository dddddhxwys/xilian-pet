/**
 * Codex 本地会话观测器（纯 Node，零 Electron 依赖，可完整单测）。
 *
 * 取证依据：本机 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` 真实落盘格式：
 *  - session_meta → id 是线程，子线程可能与父线程共享 session_id
 *  - `type: "event_msg"`：
 *      · `payload.type === "task_started"` → running
 *      · `payload.type === "task_complete"` / `"turn_complete"` → done
 *      · `payload.type === "turn_aborted"` / `"task_aborted"` → idle
 *      · `payload.type === "item_completed"` → `payload.item.type` (CommandExecution / FileChange / Reasoning)
 *  - `type: "response_item"`：
 *      · `payload.type === "custom_tool_call"` / `"function_call"` → running + 工具文案
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CODEX_TOOL_LABELS = {
  exec: '执行了命令',
  shell: '执行了命令',
  apply_patch: '修改了文件',
  edit_file: '修改了文件',
  write_file: '写了文件',
  read_file: '读取了文件',
  web_search: '联网搜索了',
}

function codexToolLabel(name) {
  if (typeof name !== 'string' || name === '') return '执行了操作'
  return CODEX_TOOL_LABELS[name.toLowerCase()] ?? `调用了 ${name}`
}

function basenameFromCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return ''
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

/**
 * 解析单行 Codex JSONL，返回标准化增量更新（纯函数）。
 * 返回 `null` 表示该行不触发桌宠状态变化（如 token_count / reasoning 密文等）。
 *
 * @param {string} line
 * @param {{sessionId?: string, parentThreadId?: string, title?: string}} [ctx]
 */
export function parseCodexLine(line, ctx = {}) {
  if (typeof line !== 'string' || line.trim() === '') return null
  let obj
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
  const timestamp = Number.isFinite(ts) ? ts : undefined
  const payload = obj.payload ?? {}

  if (obj.type === 'session_meta') {
    const sid = payload.id || payload.session_id || ctx.sessionId
    const folder = basenameFromCwd(payload.cwd)
    return {
      metaOnly: true,
      sessionId: sid,
      parentThreadId: payload.parent_thread_id,
      title: folder ? `Codex · ${folder}` : ctx.title,
      timestamp,
    }
  }

  if (obj.type === 'event_msg') {
    const kind = payload.type
    // 终止事件常常没有 thread_id，即使附带共享的 session_id 也要归到当前子线程。
    const sid = payload.thread_id || (ctx.parentThreadId && ctx.sessionId) || payload.session_id || ctx.sessionId
    if (kind === 'task_started' || kind === 'turn_started') {
      return { source: 'codex', sessionId: sid, title: ctx.title, state: 'running', activity: '开始处理任务', timestamp }
    }
    if (kind === 'task_complete' || kind === 'turn_complete') {
      return { source: 'codex', sessionId: sid, title: ctx.title, state: 'done', activity: '已完成任务', timestamp }
    }
    if (kind === 'turn_aborted' || kind === 'task_aborted') {
      return { source: 'codex', sessionId: sid, title: ctx.title, state: 'idle', activity: '空闲', timestamp }
    }
    if (kind === 'error' || kind === 'turn_error') {
      return { source: 'codex', sessionId: sid, title: ctx.title, state: 'error', activity: '执行出错', timestamp }
    }
    if (kind === 'item_completed') {
      const itemType = payload.item?.type
      if (itemType === 'CommandExecution') {
        return { source: 'codex', sessionId: sid, title: ctx.title, state: 'running', activity: '执行了命令', timestamp }
      }
      if (itemType === 'FileChange') {
        return { source: 'codex', sessionId: sid, title: ctx.title, state: 'running', activity: '修改了文件', timestamp }
      }
      if (itemType === 'Reasoning') {
        return { source: 'codex', sessionId: sid, title: ctx.title, state: 'running', activity: '思考中…', timestamp }
      }
      if (itemType === 'AgentMessage' || itemType === 'McpToolCall' || itemType === 'ImageView') {
        return { source: 'codex', sessionId: sid, title: ctx.title, state: 'running', activity: '正在处理任务', timestamp }
      }
    }
    return null
  }

  if (obj.type === 'response_item') {
    const kind = payload.type
    if (kind === 'reasoning') {
      return { source: 'codex', sessionId: ctx.sessionId, title: ctx.title, state: 'running', activity: '思考中…', timestamp }
    }
    if (kind === 'custom_tool_call' || kind === 'function_call') {
      const name = payload.name
      if (name === 'untrusted_input') return null
      return {
        source: 'codex',
        sessionId: ctx.sessionId,
        title: ctx.title,
        state: 'running',
        activity: codexToolLabel(name),
        timestamp,
      }
    }
  }

  return null
}

/** 从文件前几 KB 尝试提取 session_meta（不读整个大文件；首行超长时用轻量正则兜底 cwd / session_id） */
function readHeadMeta(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(16 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    const headText = buf.subarray(0, n).toString('utf8')
    const firstLine = headText.split(/\r?\n/)[0]
    const parsed = parseCodexLine(firstLine)
    if (parsed?.metaOnly) return parsed
    // 首行含大段 base_instructions 超过 16KB 被截断时，直接从头部 JSON 片段提取字段
    const sid = firstLine.match(/"id"\s*:\s*"([^"]+)"/)?.[1] ?? firstLine.match(/"session_id"\s*:\s*"([^"]+)"/)?.[1]
    const parentThreadId = firstLine.match(/"parent_thread_id"\s*:\s*"([^"]+)"/)?.[1]
    const cwdMatch = firstLine.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/)
    let cwd = ''
    if (cwdMatch?.[1]) {
      try {
        cwd = JSON.parse(`"${cwdMatch[1]}"`)
      } catch {
        cwd = cwdMatch[1]
      }
    }
    const folder = basenameFromCwd(cwd)
    if (sid || folder) {
      return { metaOnly: true, sessionId: sid, parentThreadId, title: folder ? `Codex · ${folder}` : undefined }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

const TAIL_BYTES = 64 * 1024
// 旧文件也可能仍在写。首次分批检查尾部，限制 Electron 主线程每轮的同步读取量。
const COLD_PROBES_PER_TICK = 16

/** 从目录扫描时的大小读到最后一个完整换行。短读或打开失败留待下一轮重试。 */
function readIncrementalLines(filePath, prevOffset, size) {
  if (!size) return { offset: 0, lines: [] }
  const start = prevOffset || Math.max(0, size - TAIL_BYTES - 1)

  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const len = size - start
    const buf = Buffer.allocUnsafe(len)
    if (fs.readSync(fd, buf, 0, len, start) !== len) return null
    // 在原始字节上找边界，末行可能只写了半个 UTF-8 字符，不能直接跳到 size。
    const end = buf.lastIndexOf(0x0a) + 1
    if (!end) return { offset: prevOffset, lines: [] }
    const first = !prevOffset && start > 0 ? buf.indexOf(0x0a) + 1 : 0
    return {
      offset: start + end,
      lines: buf.toString('utf8', first, end).split(/\r?\n/),
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

/** Windows 上写入句柄未关闭时 mtime 可能停在打开时。保留所有文件的大小供增量比较。 */
function listSessionFiles(rootDir) {
  const results = []
  function walk(dir, depth) {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        walk(full, depth + 1)
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full)
          results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  walk(rootDir, 0)
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * 启动 Codex 本地会话增量观测器。
 */
export function createCodexWatcher({
  sessionsDir = path.join(os.homedir(), '.codex', 'sessions'),
  pollMs = 2_000,
  recentWindowMs = 15 * 60_000,
  onEvent = () => {},
  onStatus = () => {},
  log = () => {},
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, {size: number, offset: number|null, activeAt: number, sessionId?: string, parentThreadId?: string, title?: string}>} */
  const tracked = new Map()
  let timer = null
  let lastCount = null

  function tick() {
    const time = now()
    const cutoff = time - recentWindowMs
    const files = listSessionFiles(sessionsDir)
    const present = new Set(files.map((f) => f.path))
    for (const file of tracked.keys()) {
      if (!present.has(file)) tracked.delete(file)
    }

    let coldBudget = COLD_PROBES_PER_TICK
    for (const item of files) {
      let state = tracked.get(item.path)
      if (!state || item.size < state.size) {
        state = { size: item.size, offset: null, activeAt: item.mtimeMs }
        tracked.set(item.path, state)
      }
      const grew = item.size > state.size
      if (!grew && state.offset !== null) continue
      if (!grew && item.mtimeMs < cutoff) {
        if (coldBudget <= 0) continue
        coldBudget--
      }

      const batch = readIncrementalLines(item.path, state.offset ?? 0, item.size)
      if (!batch) continue
      state.size = item.size
      state.offset = batch.offset
      if (grew) state.activeAt = time
      if (!batch.lines.length) continue

      if (!state.sessionId) {
        const meta = item.size > TAIL_BYTES ? readHeadMeta(item.path) : null
        const fallbackId = path.basename(item.path, '.jsonl').slice(-12)
        state.sessionId = meta?.sessionId || fallbackId
        state.parentThreadId = meta?.parentThreadId
        state.title = meta?.title || `Codex · ${fallbackId.slice(0, 8)}`
      }

      let latestEvent = null
      for (const line of batch.lines) {
        const parsed = parseCodexLine(line, state)
        if (!parsed) continue
        if (parsed.metaOnly) {
          if (parsed.sessionId) state.sessionId = parsed.sessionId
          state.parentThreadId = parsed.parentThreadId
          if (parsed.title) state.title = parsed.title
          continue
        }
        latestEvent = parsed
      }

      if (!latestEvent) continue
      // 冷启动以日志内事件时间为准。没有时间戳的旧文件不能因被扫描而复活。
      const timestamp = latestEvent.timestamp ?? state.activeAt
      state.activeAt = Math.max(state.activeAt, timestamp)
      if (timestamp < cutoff) continue
      onEvent({ ...latestEvent, timestamp, parentThreadId: state.parentThreadId })
    }

    let count = 0
    for (const state of tracked.values()) {
      if (state.activeAt >= cutoff) count++
    }
    if (!fs.existsSync(sessionsDir)) count = -1
    if (lastCount !== count) {
      lastCount = count
      onStatus({
        online: count > 0,
        detail: count < 0 ? 'Codex · 未检测到本地会话目录'
          : count === 0 ? 'Codex · 暂无近期活动'
          : `Codex · 本地会话观测中（${count} 个近期会话）`,
      })
    }
  }

  return {
    tick,
    start() {
      if (timer !== null) return
      try {
        tick()
      } catch (err) {
        log(`Codex 观测首轮异常：${err?.message ?? err}`)
      }
      timer = setInterval(() => {
        try {
          tick()
        } catch (err) {
          log(`Codex 观测异常：${err?.message ?? err}`)
        }
      }, pollMs)
      timer.unref?.()
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}
