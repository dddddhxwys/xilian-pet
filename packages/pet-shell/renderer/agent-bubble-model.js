/**
 * 桌宠侧边「正在工作的 Agent」图标气泡 —— 纯函数视图模型（零 DOM / Electron 依赖，可完整单测）。
 *
 * 职责：
 *  1. 从 Pet Hub 的多源快照（sessions + collabs）中筛出当前正在工作的 Agent；
 *  2. 按来源（dsh / agy / codex / claude / ...）聚合去重，保留各来源运行中任务数（count）与最近活跃时间；
 *  3. 按最近活跃时间倒序、映射到对应图标 key，无工作 Agent 时返回 visible: false 自动隐藏。
 */

const SOURCE_LABELS = {
  dsh: 'DSH',
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude',
}

const KNOWN_ICON_KEYS = new Set(['dsh', 'agy', 'codex', 'claude'])

/** 侧边气泡最多直接展示的 Agent 图标数（超出部分折叠为 "+N"） */
export const MAX_VISIBLE_AGENTS = 4

/** 来源短名称（供辅助标签/兜底使用） */
export function agentSourceLabel(source) {
  if (typeof source !== 'string' || source.trim() === '') return 'AGENT'
  const clean = source.trim().toLowerCase()
  return SOURCE_LABELS[clean] ?? clean.toUpperCase()
}

/** 来源映射到对应的图标标识（未知来源回退 generic） */
export function agentIconKey(source) {
  if (typeof source !== 'string' || source.trim() === '') return 'generic'
  const clean = source.trim().toLowerCase()
  return KNOWN_ICON_KEYS.has(clean) ? clean : 'generic'
}

/**
 * 从 Pet Hub 菜单快照构建侧边图标气泡视图模型。
 *
 * @param {object} [data] Pet Hub 的 getMenuData() 返回值
 * @returns {{
 *   visible: boolean,
 *   totalCount: number,
 *   agents: Array<{ source: string, iconKey: string, sourceLabel: string, count: number, lastActivityAt: number }>,
 *   overflowCount: number
 * }}
 */
export function buildWorkingAgentsView(data = {}) {
  const safe = data && typeof data === 'object' ? data : {}
  const rawSessions = Array.isArray(safe.sessions) ? safe.sessions : []
  const rawCollabs = Array.isArray(safe.collabs) ? safe.collabs : []

  const seenTasks = new Set()
  /** @type {Map<string, { source: string, iconKey: string, sourceLabel: string, count: number, lastActivityAt: number }>} */
  const bySource = new Map()
  let totalCount = 0

  function record(sourceRaw, taskKey, lastActivityAt) {
    if (seenTasks.has(taskKey)) return
    seenTasks.add(taskKey)
    totalCount += 1

    const source = typeof sourceRaw === 'string' && sourceRaw.trim() !== '' ? sourceRaw.trim().toLowerCase() : 'dsh'
    const ts = Number.isFinite(lastActivityAt) ? lastActivityAt : 0
    const prev = bySource.get(source)
    if (prev) {
      prev.count += 1
      if (ts > prev.lastActivityAt) prev.lastActivityAt = ts
    } else {
      bySource.set(source, {
        source,
        iconKey: agentIconKey(source),
        sourceLabel: agentSourceLabel(source),
        count: 1,
        lastActivityAt: ts,
      })
    }
  }

  // 1. 正在运行中的会话（state === 'running'）
  for (let i = 0; i < rawSessions.length; i += 1) {
    const s = rawSessions[i]
    if (!s || typeof s !== 'object' || s.state !== 'running') continue
    const source = typeof s.source === 'string' && s.source.trim() !== '' ? s.source.trim().toLowerCase() : 'dsh'
    const sid = typeof s.sessionId === 'string' && s.sessionId.trim() !== '' ? s.sessionId.trim() : `anon-${i}`
    record(source, `${source}:${sid}`, s.lastActivityAt)
  }

  // 2. 进行中的多 Agent 协作链
  for (let i = 0; i < rawCollabs.length; i += 1) {
    const c = rawCollabs[i]
    if (!c || typeof c !== 'object') continue
    const source =
      typeof c.orchestrator === 'string' && c.orchestrator.trim() !== ''
        ? c.orchestrator.trim().toLowerCase()
        : 'dsh'
    const cid = typeof c.id === 'string' && c.id.trim() !== '' ? c.id.trim() : `anon-${i}`
    record(source, `collab:${cid}`, Number.MAX_SAFE_INTEGER)
  }

  const allAgents = [...bySource.values()].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  const agents = allAgents.slice(0, MAX_VISIBLE_AGENTS)
  const overflowCount = Math.max(0, allAgents.length - agents.length)

  return {
    visible: agents.length > 0,
    totalCount,
    agents,
    overflowCount,
  }
}
