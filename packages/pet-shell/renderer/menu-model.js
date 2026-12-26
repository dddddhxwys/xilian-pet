/**
 * 新版右键菜单的纯函数视图模型（零 DOM / Electron 依赖，可被自测直接导入验证）。
 *
 * 设计原则（v2 多 Agent 状态看板）：
 *  1. 去掉派活与打断后，菜单聚焦「一眼看清谁在干活、谁卡住了、谁在线」；
 *  2. 按行动优先级分层：待处理（approval/question）> 协作链 > 活跃/已完成 > 折叠空闲；
 *  3. 数据源解耦：默认兼容单源 DSH，同时原生支持 `sources` / `collabs` / 多来源筛选；
 *  4. DeepSeek 峰谷与缓存统计按需挂载：仅当 DSH 在线且未筛选其他 Agent 时显示。
 */

const SOURCE_LABELS = {
  dsh: 'DSH',
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude',
}

const SESSION_STATE_PRIORITY = {
  approval: 5,
  question: 4,
  error: 3,
  running: 2,
  done: 1,
  idle: 0,
}

const DEFAULT_ACTIVITY = {
  approval: '等待你审批',
  question: '向你提了问题',
  error: '运行出错',
  running: '正在处理中…',
  done: '已完成',
  idle: '空闲',
}

/**
 * 计算菜单卡片的真实自然高度（不受当前窗口 max-height:100% 截断）。
 *
 * 根因修复（2026-12-24 实机）：当窗口曾被缩到 156px 后，活跃会话增多或展开空闲列表时，
 * `#menu` 的 `max-height: 100%` 会把卡片锁死在 156px，溢出部分被 `.m-body` 的
 * `overflow-y: auto` 吞掉，导致只测 `menuEl.getBoundingClientRect().height` 永远长不高。
 * 真实自然高度 = 当前卡片高度 + `.m-body` 被吞掉的纵向溢出量。
 */
export function computeCardHeight({ cardHeight, bodyClientHeight = 0, bodyScrollHeight = 0 } = {}) {
  const base = Number.isFinite(cardHeight) && cardHeight > 0 ? cardHeight : 0
  if (base <= 0) return 0
  const overflow =
    Number.isFinite(bodyScrollHeight) && Number.isFinite(bodyClientHeight)
      ? Math.max(0, bodyScrollHeight - bodyClientHeight)
      : 0
  return Math.ceil(base + overflow)
}

/** 来源短徽章文案 */
export function sourceBadgeLabel(source) {
  if (typeof source !== 'string' || source === '') return 'DSH'
  return SOURCE_LABELS[source.toLowerCase()] ?? source.toUpperCase()
}

/** 大数字用人话显示：2.85 亿 / 12.4 万 */
export function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return String(Math.round(n))
}

/**
 * 格式化耗时/距今时间（纯函数，now 由调用方传入）。
 * @param {number|null|undefined} timestampMs
 * @param {number} nowMs
 * @param {'elapsed'|'ago'} [mode]
 */
export function formatElapsed(timestampMs, nowMs, mode = 'ago') {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 5) return mode === 'elapsed' ? `${diffSec}s` : '刚刚'
  if (diffSec < 60) return mode === 'elapsed' ? `${diffSec}s` : `${diffSec}s 前`
  const mins = Math.floor(diffSec / 60)
  const secs = diffSec % 60
  if (mins < 60) {
    return mode === 'elapsed' ? (secs > 0 ? `${mins}m ${secs}s` : `${mins}m`) : `${mins}m 前`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) return mode === 'elapsed' ? `${hours}h ${mins % 60}m` : `${hours}h 前`
  const days = Math.floor(hours / 24)
  return `${days}d 前`
}

/**
 * 推断默认 DSH 来源胶囊（当上游尚未提供多源 `sources` 数组时使用）。
 */
function buildDefaultDshSource(sessions, urgent, link) {
  const up = link?.connected === true
  const hasUrgent = urgent.some((u) => (u.source ?? 'dsh') === 'dsh')
  const runningCount = sessions.filter((s) => (s.source ?? 'dsh') === 'dsh' && s.state === 'running').length
  let status = 'offline'
  if (up) {
    if (hasUrgent) status = 'urgent'
    else if (runningCount > 0) status = 'running'
    else status = 'online'
  } else if (link?.error) {
    status = 'reconnecting'
  }
  const detail = up
    ? `DSH · 已连接${link?.url ? ` (${link.url})` : ''}`
    : `DSH · ${link?.error ? `重连中：${link.error}` : '未连接'}`
  return {
    id: 'dsh',
    name: 'DSH',
    status,
    detail,
    activeCount: runningCount + (hasUrgent ? urgent.filter((u) => (u.source ?? 'dsh') === 'dsh').length : 0),
  }
}

/**
 * 把原始菜单数据 + 本地交互状态折算成可直接渲染的视图对象。
 *
 * @param {object} data
 * @param {object} [uiState]
 * @param {number} [nowMs]
 */
export function buildMenuView(data = {}, uiState = {}, nowMs = Date.now()) {
  const selectedSource = typeof uiState.selectedSource === 'string' && uiState.selectedSource !== '' ? uiState.selectedSource : null
  const dismissedIds = uiState.dismissedIds instanceof Set ? uiState.dismissedIds : new Set(uiState.dismissedIds ?? [])
  const decidedUrgentIds = uiState.decidedUrgentIds instanceof Set ? uiState.decidedUrgentIds : new Set(uiState.decidedUrgentIds ?? [])

  const rawSessions = (Array.isArray(data.sessions) ? data.sessions : []).map((s) => ({
    ...s,
    source: typeof s?.source === 'string' && s.source !== '' ? s.source : 'dsh',
    state: typeof s?.state === 'string' && s.state !== '' ? s.state : 'idle',
    title: s?.title || s?.sessionId || '未命名会话',
    activity: s?.activity || DEFAULT_ACTIVITY[s?.state] || '空闲',
  }))

  const rawUrgent = (Array.isArray(data.urgent) ? data.urgent : [])
    .filter((u) => u && typeof u.id === 'string' && !decidedUrgentIds.has(u.id))
    .map((u) => ({
      ...u,
      source: typeof u.source === 'string' && u.source !== '' ? u.source : 'dsh',
    }))

  const rawCollabs = Array.isArray(data.collabs) ? data.collabs : []

  const sources =
    Array.isArray(data.sources) && data.sources.length > 0
      ? data.sources
      : [buildDefaultDshSource(rawSessions, rawUrgent, data.link)]

  // 按来源过滤
  const matchesSource = (src) => selectedSource === null || src === selectedSource
  const urgent = rawUrgent.filter((u) => matchesSource(u.source))
  const collabs = rawCollabs.filter(
    (c) =>
      selectedSource === null ||
      c.orchestrator === selectedSource ||
      (Array.isArray(c.workers) && c.workers.some((w) => w.source === selectedSource)),
  )

  const filteredSessions = rawSessions.filter((s) => matchesSource(s.source))
  const activeSessions = []

  for (const s of filteredSessions) {
    const isDismissedDone = s.state === 'done' && dismissedIds.has(s.sessionId)
    if (s.state === 'idle' || isDismissedDone) continue
    activeSessions.push({
      ...s,
      elapsed: formatElapsed(s.lastActivityAt, nowMs, s.state === 'running' ? 'elapsed' : 'ago'),
    })
  }

  activeSessions.sort((a, b) => {
    const pa = SESSION_STATE_PRIORITY[a.state] ?? 0
    const pb = SESSION_STATE_PRIORITY[b.state] ?? 0
    if (pb !== pa) return pb - pa
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
  })

  // 全局状态胶囊（始终反映全局态势，不受筛选影响）
  const totalUrgent = rawUrgent.length
  const totalRunning =
    rawCollabs.length + rawSessions.filter((s) => s.state === 'running').length
  const totalDone = rawSessions.filter((s) => s.state === 'done' && !dismissedIds.has(s.sessionId)).length
  const hasReconnecting = sources.some((s) => s.status === 'reconnecting')
  const anyOnline = sources.some((s) => s.status !== 'offline' && s.status !== 'reconnecting')

  let globalPill
  if (totalUrgent > 0) {
    globalPill = { tone: 'urgent', text: `${totalUrgent} 项待处理` }
  } else if (totalRunning > 0) {
    globalPill = { tone: 'running', text: `${totalRunning} 项进行中` }
  } else if (totalDone > 0) {
    globalPill = { tone: 'done', text: `${totalDone} 项已完成` }
  } else if (hasReconnecting) {
    globalPill = { tone: 'warn', text: '重连中' }
  } else if (!anyOnline) {
    globalPill = { tone: 'idle', text: '未连接' }
  } else {
    globalPill = { tone: 'idle', text: '全部空闲' }
  }

  // DeepSeek 上下文条：仅当 DSH 在线（且未筛选其他来源）时挂载
  const dshSource = sources.find((s) => s.id === 'dsh')
  const dshOnline = dshSource ? dshSource.status !== 'offline' && dshSource.status !== 'reconnecting' : false
  const showDeepSeekContext = dshOnline && (selectedSource === null || selectedSource === 'dsh')

  const onlineCount = sources.filter((s) => s.status !== 'offline' && s.status !== 'reconnecting').length
  const reconnectingCount = sources.filter((s) => s.status === 'reconnecting').length
  const generalFooter =
    reconnectingCount > 0
      ? `${onlineCount} 个在线 · ${reconnectingCount} 个重连中`
      : onlineCount > 0
        ? `${onlineCount} 个 Agent 在线观测中`
        : '等待 Agent 连接…'

  return {
    globalPill,
    sources,
    urgent,
    collabs,
    activeSessions,
    showDeepSeekContext,
    generalFooter,
    tokens: data.tokens ?? null,
  }
}
