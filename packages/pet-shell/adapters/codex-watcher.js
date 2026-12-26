/**
 * Codex 本地会话观测器（纯 Node，零 Electron 依赖，可完整单测）。
 *
 * 取证依据：本机 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` 真实落盘格式：
 *  - `type: "session_meta"` → `payload.session_id`, `payload.cwd`, `payload.originator`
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
 * @param {{sessionId?: string, title?: string}} [ctx]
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
    const sid = payload.session_id || payload.id || ctx.sessionId
    const folder = basenameFromCwd(payload.cwd)
    return {
      metaOnly: true,
      sessionId: sid,
      title: folder ? `Codex · ${folder}` : ctx.title,
      timestamp,
    }
  }

  if (obj.type === 'event_msg') {
    const kind = payload.type
    const sid = payload.thread_id || payload.session_id || ctx.sessionId
    if (kind === 'task_started') {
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
    }
    return null
  }

  if (obj.type === 'response_item') {
    const kind = payload.type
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
    if (parsed) return parsed
    // 首行含大段 base_instructions 超过 16KB 被截断时，直接从头部 JSON 片段提取字段
    const sidMatch = headText.match(/"session_id"\s*:\s*"([^"]+)"/)
    const cwdMatch = headText.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/)
    const sid = sidMatch?.[1]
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
      return { metaOnly: true, sessionId: sid, title: folder ? `Codex · ${folder}` : undefined }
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

/** 增量读取文件新增字节（首次大文件只读尾部 64 KB） */
function readIncrementalLines(filePath, prevOffset, maxTailBytes = 64 * 1024) {
  let stat
  try {
    stat = fs.statSync(filePath)
  } catch {
    return { offset: prevOffset, lines: [], mtimeMs: 0 }
  }
  const size = stat.size
  if (size <= prevOffset) return { offset: size, lines: [], mtimeMs: stat.mtimeMs }

  let start = prevOffset
  let dropFirstPartial = false
  if (prevOffset === 0 && size > maxTailBytes) {
    start = size - maxTailBytes
    dropFirstPartial = true
  }

  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const len = size - start
    const buf = Buffer.alloc(len)
    const bytesRead = fs.readSync(fd, buf, 0, len, start)
    let text = buf.subarray(0, bytesRead).toString('utf8')
    if (dropFirstPartial) {
      const idx = text.indexOf('\n')
      text = idx >= 0 ? text.slice(idx + 1) : ''
    }
    const lastNl = text.lastIndexOf('\n')
    if (lastNl < 0) return { offset: prevOffset, lines: [], mtimeMs: stat.mtimeMs }
    const complete = text.slice(0, lastNl)
    const consumedBytes = Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8')
    const nextOffset = dropFirstPartial ? size : start + consumedBytes
    return {
      offset: nextOffset,
      lines: complete.split(/\r?\n/).filter((l) => l.trim() !== ''),
      mtimeMs: stat.mtimeMs,
    }
  } catch {
    return { offset: prevOffset, lines: [], mtimeMs: stat.mtimeMs }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

/** 枚举最近活跃的 .jsonl 文件（深度最多 4 层：sessions/YYYY/MM/DD/*.jsonl） */
function findRecentJsonl(rootDir, recentWindowMs, nowMs) {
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
          if (nowMs - st.mtimeMs <= recentWindowMs) {
            results.push({ path: full, mtimeMs: st.mtimeMs })
          }
        } catch {}
      }
    }
  }
  walk(rootDir, 0)
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 6)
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
  /** @type {Map<string, {offset: number, sessionId: string, title: string}>} */
  const tracked = new Map()
  let timer = null
  let lastOnline = null

  function tick() {
    const exists = fs.existsSync(sessionsDir)
    if (!exists) {
      if (lastOnline !== false) {
        lastOnline = false
        onStatus({ online: false, detail: 'Codex · 未检测到本地会话目录' })
      }
      return
    }

    const recent = findRecentJsonl(sessionsDir, recentWindowMs, now())
    const isOnline = recent.length > 0
    if (lastOnline !== isOnline) {
      lastOnline = isOnline
      onStatus({
        online: isOnline,
        detail: isOnline ? `Codex · 本地会话观测中（${recent.length} 个近期会话）` : 'Codex · 暂无近期活动',
      })
    }

    for (const item of recent) {
      let state = tracked.get(item.path)
      const isFirst = state === undefined
      if (isFirst) {
        const meta = readHeadMeta(item.path)
        const fallbackId = path.basename(item.path, '.jsonl').slice(-12)
        state = {
          offset: 0,
          sessionId: meta?.sessionId || fallbackId,
          title: meta?.title || `Codex · ${fallbackId.slice(0, 8)}`,
        }
        tracked.set(item.path, state)
      }

      const { offset, lines } = readIncrementalLines(item.path, state.offset)
      state.offset = offset
      if (lines.length === 0) continue

      let latestEvent = null
      for (const line of lines) {
        const parsed = parseCodexLine(line, state)
        if (!parsed) continue
        if (parsed.metaOnly) {
          if (parsed.sessionId) state.sessionId = parsed.sessionId
          if (parsed.title) state.title = parsed.title
          continue
        }
        latestEvent = parsed
      }

      if (latestEvent) {
        onEvent({
          ...latestEvent,
          sessionId: latestEvent.sessionId || state.sessionId,
          title: latestEvent.title || state.title,
          sourceDetail: `Codex · 本地会话观测中`,
        })
      }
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
