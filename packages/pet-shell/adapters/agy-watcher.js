/**
 * Antigravity 本地会话观测器（纯 Node，零 Electron 依赖，可完整单测）。
 *
 * 取证依据：本机 `~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl`：
 *  - `type: "USER_INPUT"` → 提取 `<USER_REQUEST>` 文本作为标题，状态切为 `running`
 *  - `type: "PLANNER_RESPONSE"`：
 *      · 带 `tool_calls` 非空 → `running`（如果调用了 `ask_question` → `question`）
 *      · 无 `tool_calls` 且 `status === "DONE"` → `done`（已完成回复）
 *  - `type: "GENERIC"`（工具返回结果）→ `running`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const AGY_TOOL_LABELS = {
  run_command: '执行了命令',
  edit_file: '修改了文件',
  write_file: '写了文件',
  read_file: '读取了文件',
  search_web: '联网搜索了',
  ask_question: '向你提了问题',
  invoke_subagent: '派了子任务',
  run_workflow: '执行了工作流',
}

function agyToolLabel(name) {
  if (typeof name !== 'string' || name === '') return '执行了操作'
  return AGY_TOOL_LABELS[name.toLowerCase()] ?? `调用了 ${name}`
}

/** 从 `<USER_REQUEST>...</USER_REQUEST>` 中提取精简标题 */
export function extractAgyTitle(content) {
  if (typeof content !== 'string') return ''
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
  const raw = (match ? match[1] : content).replace(/\s+/g, ' ').trim()
  if (raw === '') return ''
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw
}

/**
 * 解析单行 Antigravity transcript.jsonl（纯函数）。
 *
 * @param {string} line
 * @param {{sessionId?: string, title?: string}} [ctx]
 */
export function parseAgyLine(line, ctx = {}) {
  if (typeof line !== 'string' || line.trim() === '') return null
  let obj
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  const ts = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN
  const timestamp = Number.isFinite(ts) ? ts : undefined
  const sessionId = ctx.sessionId || 'agy-session'

  if (obj.type === 'USER_INPUT') {
    const extracted = extractAgyTitle(obj.content)
    return {
      source: 'agy',
      sessionId,
      title: ctx.title || extracted || `AGY · ${sessionId.slice(0, 8)}`,
      state: 'running',
      activity: '开始思考…',
      urgent: { id: `${sessionId}:approval`, resolved: true },
      timestamp,
    }
  }

  if (obj.type === 'PLANNER_RESPONSE') {
    const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
    if (calls.length > 0) {
      // 1) 提问类工具 → question 档 + 置顶待确认卡
      const askCall = calls.find((c) => c?.name === 'ask_question')
      if (askCall) {
        return {
          source: 'agy',
          sessionId,
          title: ctx.title,
          state: 'question',
          activity: '向你提了问题',
          urgent: {
            id: `${sessionId}:question`,
            kind: 'question',
            tag: '等你确认',
            title: ctx.title || 'Antigravity 提问',
            detail: '请在 Antigravity 窗口中回复问题',
            canDecideInline: false,
          },
          timestamp,
        }
      }
      // 2) 沙箱外高权限命令（BypassSandbox: true）→ approval 档 + 置顶待审批卡
      const approvalCall = calls.find((c) => {
        if (c?.name !== 'run_command') return false
        const raw = c?.args?.BypassSandbox
        return raw === true || raw === 'true' || raw === '"true"'
      })
      if (approvalCall) {
        const unquoteJsonString = (v) => {
          if (typeof v !== 'string') return ''
          if (v.startsWith('"') && v.endsWith('"')) {
            try {
              const parsed = JSON.parse(v)
              if (typeof parsed === 'string') return parsed
            } catch {}
          }
          return v.replace(/^"|"$/g, '')
        }
        const cmdText = unquoteJsonString(approvalCall?.args?.CommandLine)
        const summaryText = unquoteJsonString(approvalCall?.args?.toolSummary)
        const cleanDetail = (summaryText || cmdText).slice(0, 80)
        return {
          source: 'agy',
          sessionId,
          title: ctx.title,
          state: 'approval',
          activity: '请求执行高权限命令',
          urgent: {
            id: `${sessionId}:approval`,
            kind: 'approval',
            tag: '等你审批',
            title: ctx.title || 'Antigravity 权限审批',
            detail: cleanDetail || '请在 Antigravity 窗口中确认权限',
            command: cmdText || cleanDetail,
            reason: summaryText || 'Antigravity 请求在沙箱外执行命令',
            canDecideInline: false,
          },
          timestamp,
        }
      }

      const lastCall = calls[calls.length - 1]
      const toolName = lastCall?.name || ''
      return {
        source: 'agy',
        sessionId,
        title: ctx.title,
        state: 'running',
        activity: agyToolLabel(toolName),
        timestamp,
      }
    }

    if (obj.status === 'DONE' && typeof obj.content === 'string' && obj.content.trim() !== '') {
      return {
        source: 'agy',
        sessionId,
        title: ctx.title,
        state: 'done',
        activity: '已完成回复',
        urgent: { id: `${sessionId}:approval`, resolved: true },
        timestamp,
      }
    }
    return null
  }

  if (obj.type === 'GENERIC') {
    return {
      source: 'agy',
      sessionId,
      title: ctx.title,
      state: 'running',
      activity: '处理工具结果中…',
      urgent: { id: `${sessionId}:approval`, resolved: true },
      timestamp,
    }
  }

  return null
}

function readFirstTitle(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(12 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/)
    for (const line of lines.slice(0, 5)) {
      const parsed = parseAgyLine(line)
      if (parsed?.title) return parsed.title
    }
    return ''
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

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

function findRecentTranscripts(brainDir, recentWindowMs, nowMs) {
  const results = []
  let entries
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const transcript = path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      const st = fs.statSync(transcript)
      if (nowMs - st.mtimeMs <= recentWindowMs) {
        results.push({ convId: e.name, path: transcript, mtimeMs: st.mtimeMs })
      }
    } catch {}
  }
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 6)
}

/**
 * 启动 Antigravity 本地 transcript 增量观测器。
 */
export function createAgyWatcher({
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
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
    const exists = fs.existsSync(brainDir)
    if (!exists) {
      if (lastOnline !== false) {
        lastOnline = false
        onStatus({ online: false, detail: 'Antigravity · 未检测到本地脑区目录' })
      }
      return
    }

    const recent = findRecentTranscripts(brainDir, recentWindowMs, now())
    const isOnline = recent.length > 0
    if (lastOnline !== isOnline) {
      lastOnline = isOnline
      onStatus({
        online: isOnline,
        detail: isOnline ? `Antigravity · 本地对话观测中（${recent.length} 个近期对话）` : 'Antigravity · 暂无近期活动',
      })
    }

    for (const item of recent) {
      let state = tracked.get(item.path)
      if (state === undefined) {
        const title = readFirstTitle(item.path) || `AGY · ${item.convId.slice(0, 8)}`
        state = {
          offset: 0,
          sessionId: item.convId,
          title,
        }
        tracked.set(item.path, state)
      }

      const { offset, lines } = readIncrementalLines(item.path, state.offset)
      state.offset = offset
      if (lines.length === 0) continue

      let latestEvent = null
      for (const line of lines) {
        const parsed = parseAgyLine(line, state)
        if (!parsed) continue
        if (parsed.title && state.title.startsWith('AGY · ')) state.title = parsed.title
        latestEvent = parsed
      }

      if (latestEvent) {
        onEvent({
          ...latestEvent,
          sessionId: state.sessionId,
          title: state.title,
          sourceDetail: 'Antigravity · 本地对话观测中',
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
        log(`Antigravity 观测首轮异常：${err?.message ?? err}`)
      }
      timer = setInterval(() => {
        try {
          tick()
        } catch (err) {
          log(`Antigravity 观测异常：${err?.message ?? err}`)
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
