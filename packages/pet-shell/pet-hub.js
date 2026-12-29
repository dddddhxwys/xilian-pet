/**
 * Pet Hub —— 多 Agent 状态聚合中枢（纯 Node，零 Electron 依赖，可完整单测）。
 *
 * 职责：
 *  1. 统一收纳来自 DSH（SSE）、Codex（JSONL watcher）、Antigravity（transcript watcher）
 *     以及任意外部 Hook（POST /ingest）的会话、状态、待处理事项与协作链路；
 *  2. 按 6 档优先级（approval > question > done > error > running > idle）聚合全局状态，
 *     驱动 Live2D 动作与桌面气泡（不再依赖 DSH 存活）；
 *  3. 为新版右键菜单 v2 生成标准化的多源视图数据（sources / urgent / collabs / sessions / tokens）。
 */

import http from 'node:http'

export const HUB_STATE_PRIORITY = {
  approval: 5,
  question: 4,
  done: 3,
  error: 2,
  running: 1,
  idle: 0,
}

export const DEFAULT_HUB_PORT = 19388

const DEFAULT_SOURCE_META = {
  dsh: { name: 'DSH', capabilities: { observe: true, approve: true } },
  agy: { name: 'AGY', capabilities: { observe: true, approve: false } },
  codex: { name: 'Codex', capabilities: { observe: true, approve: false } },
  claude: { name: 'Claude', capabilities: { observe: true, approve: false } },
}

const VALID_STATES = new Set(Object.keys(HUB_STATE_PRIORITY))
const MAX_BODY_BYTES = 256 * 1024

function normalizeState(state) {
  return typeof state === 'string' && VALID_STATES.has(state) ? state : 'idle'
}

function sourceDisplayName(id) {
  if (typeof id !== 'string' || id === '') return 'AGENT'
  return DEFAULT_SOURCE_META[id.toLowerCase()]?.name ?? id.toUpperCase()
}

function makeKey(source, sessionId) {
  return `${source}:${sessionId}`
}

/**
 * 创建 Pet Hub 实例。
 *
 * @param {object} [opts]
 * @param {(frame:object)=>void} [opts.onFrame]        聚合后的桌宠状态/活动帧（推给 Live2D）
 * @param {(menuData:object)=>void} [opts.onMenuChange] 多源数据变化回调（菜单开着时实时刷新）
 * @param {()=>Promise<object|null>} [opts.loadDshSnapshot] 从 DSH 读取完整会话列表
 * @param {()=>number} [opts.now]                      时间函数（测试可注入）
 * @param {number} [opts.staleRunningMs]               非 DSH 来源多久无更新自动降回 idle（默认 90s）
 * @param {number} [opts.codexRunningMs]               Codex 两次写日志之间允许的静默时间
 * @param {number} [opts.agyRunningMs]                 AGY 两次写 transcript 之间允许的静默时间
 * @param {number} [opts.doneDecayMs]                  非 DSH 的 done 态在全局状态保留多久（默认 45s）
 */
export function createPetHub({
  onFrame = () => {},
  onMenuChange = () => {},
  loadDshSnapshot = null,
  onUrgentChange = () => {},
  now = () => Date.now(),
  staleRunningMs = 90_000,
  codexRunningMs = staleRunningMs,
  agyRunningMs = staleRunningMs,
  doneDecayMs = 45_000,
} = {}) {
  /** @type {Map<string, {id:string, name:string, enabled:boolean, online:boolean, reconnecting:boolean, detail:string, updatedAt:number}>} */
  const sourceStatus = new Map([
    ['dsh', { id: 'dsh', name: 'DSH', enabled: true, online: false, reconnecting: false, detail: 'DSH · 未连接', updatedAt: 0 }],
    ['agy', { id: 'agy', name: 'AGY', enabled: true, online: false, reconnecting: false, detail: 'Antigravity · 等待活动', updatedAt: 0 }],
    ['codex', { id: 'codex', name: 'Codex', enabled: true, online: false, reconnecting: false, detail: 'Codex · 等待活动', updatedAt: 0 }],
  ])

  /** @type {Map<string, {source:string, sessionId:string, parentThreadId?:string, title:string, state:string, activity:string, lastActivityAt:number, updatedAt:number}>} */
  const sessions = new Map()
  /** @type {Map<string, {id:string, source:string, kind:string, tag?:string, title:string, detail?:string, canDecideInline:boolean}>} */
  const urgents = new Map()
  /** @type {Map<string, object>} */
  const collabs = new Map()

  let dshTokens = null
  let dshAggregate = null
  let dshLink = { connected: false }
  let dshRefresh = null
  let dshDirty = false
  let dshVersion = 0
  let lastGlobalState = 'idle'
  let lastEmittedActivity = ''

  function ensureSource(id) {
    const clean = typeof id === 'string' && id.trim() !== '' ? id.trim().toLowerCase() : 'external'
    let entry = sourceStatus.get(clean)
    if (!entry) {
      entry = {
        id: clean,
        name: sourceDisplayName(clean),
        enabled: true,
        online: true,
        reconnecting: false,
        detail: `${sourceDisplayName(clean)} · 已连接`,
        updatedAt: now(),
      }
      sourceStatus.set(clean, entry)
    }
    return entry
  }

  /**
   * 启用或停用某个来源。停用后该来源不再出现在菜单来源栏中，且会清空其残留会话与待处理项。
   */
  function setSourceEnabled(sourceId, enabled) {
    const entry = ensureSource(sourceId)
    const nextEnabled = Boolean(enabled)
    if (entry.enabled === nextEnabled) return
    entry.enabled = nextEnabled
    entry.updatedAt = now()
    if (!nextEnabled) {
      entry.online = false
      entry.reconnecting = false
      for (const [key, item] of sessions.entries()) {
        if (item.source === entry.id) sessions.delete(key)
      }
      for (const [key, u] of urgents.entries()) {
        if (u.source === entry.id) {
          urgents.delete(key)
          onUrgentChange({ action: 'remove', urgent: u })
        }
      }
      for (const [key, c] of collabs.entries()) {
        if ((c.orchestrator || '').toLowerCase() === entry.id) collabs.delete(key)
      }
      if (entry.id === 'dsh') {
        dshAggregate = null
        dshTokens = null
        invalidateDshRefresh()
      }
    }
    emitUpdates(null)
  }

  /**
   * 更新某个来源的连通状态。
   */
  function setSourceStatus(sourceId, patch = {}) {
    const entry = ensureSource(sourceId)
    if (typeof patch.enabled === 'boolean') {
      setSourceEnabled(sourceId, patch.enabled)
      if (!patch.enabled) return
    }
    if (!entry.enabled) return
    if (typeof patch.online === 'boolean') entry.online = patch.online
    if (typeof patch.reconnecting === 'boolean') entry.reconnecting = patch.reconnecting
    if (typeof patch.detail === 'string') entry.detail = patch.detail
    if (typeof patch.name === 'string' && patch.name !== '') entry.name = patch.name
    entry.updatedAt = now()
    if (sourceId === 'dsh') {
      if (patch.link) dshLink = patch.link
      if (patch.online === false) invalidateDshRefresh()
    }
    emitUpdates(null)
  }

  function invalidateDshRefresh() {
    dshVersion++
    dshDirty = false
  }

  // DSH 的 state 是整体状态，primarySessionId 只表示最近活跃。并行会话增减时
  // state 和 seq 可能完全不变，必须从 /state 确认会话列表，才能准确更新气泡角标。
  function refreshDshSnapshot() {
    if (!loadDshSnapshot) return
    dshDirty = true
    if (dshRefresh) return dshRefresh
    // 同一批 SSE 帧只读一次。请求途中又来状态帧时丢弃旧结果，串行补读最新值。
    dshRefresh = Promise.resolve().then(async () => {
      try {
        while (dshDirty) {
          dshDirty = false
          const version = dshVersion
          const snapshot = await loadDshSnapshot().catch(() => null)
          if (version !== dshVersion || dshDirty || !Array.isArray(snapshot?.sessions)) continue
          syncDshSnapshot(snapshot)
        }
      } finally {
        dshRefresh = null
      }
    })
    return dshRefresh
  }

  /**
   * 同步 DSH 的全量会话快照（来自 /state 或 SSE）。
   */
  function syncDshSnapshot({ sessions: dshList = [], tokens = null, link = null, state = null } = {}) {
    if (sourceStatus.get('dsh')?.enabled === false) return
    invalidateDshRefresh()
    const ts = now()
    dshAggregate = VALID_STATES.has(state) ? state : null
    if (tokens !== undefined) dshTokens = tokens
    if (link !== null) dshLink = link

    const incomingKeys = new Set()
    for (const s of dshList) {
      if (!s || typeof s.sessionId !== 'string' || s.sessionId === '') continue
      const key = makeKey('dsh', s.sessionId)
      incomingKeys.add(key)
      const prev = sessions.get(key)
      sessions.set(key, {
        source: 'dsh',
        sessionId: s.sessionId,
        title: s.title || prev?.title || s.sessionId,
        state: normalizeState(s.state),
        activity: s.activity || prev?.activity || '',
        lastActivityAt: Number.isFinite(s.lastActivityAt) ? s.lastActivityAt : ts,
        updatedAt: ts,
      })
    }
    // 清理 DSH 已经移除的旧会话
    for (const [key, item] of sessions.entries()) {
      if (item.source === 'dsh' && !incomingKeys.has(key)) sessions.delete(key)
    }
    emitUpdates(null)
  }

  // SSE 重连、渲染端晚就绪时也使用同一个聚合状态，保留快照里的 tokens 等字段。
  function getRendererFrame(frame = { type: 'state' }) {
    return { ...frame, state: lastGlobalState }
  }

  function syncDshFrame(frame, link) {
    if (frame.type !== 'snapshot' && frame.type !== 'state') return frame
    if (sourceStatus.get('dsh')?.enabled !== false) {
      if (frame.type === 'snapshot') {
        syncDshSnapshot({ ...frame, sessions: Array.isArray(frame.sessions) ? frame.sessions : [], link })
      } else if (frame.sessionId) {
        invalidateDshRefresh()
        ingestEvent({ ...frame, source: 'dsh' })
      } else {
        // reducer.evaluate 发的是全局状态，无 sessionId。它比快照里的旧会话状态新。
        dshAggregate = normalizeState(frame.state)
        if (frame.tokens !== undefined) dshTokens = frame.tokens
        lastGlobalState = computeGlobalState() // 本帧由主进程直接转发，不再重复推送
        refreshDshSnapshot()
      }
    }
    return getRendererFrame(frame)
  }

  function isExpired(source, state, age) {
    if (source === 'dsh') return false
    if (state === 'running') {
      return age > (source === 'codex' ? codexRunningMs : source === 'agy' ? agyRunningMs : staleRunningMs)
    }
    return state === 'done' && age > doneDecayMs
  }

  /** 接收单条标准化事件（来自 Codex / Antigravity watcher 或 HTTP POST /ingest）。 */
  function ingestEvent(ev) {
    if (!ev || typeof ev !== 'object') return { ok: false, error: 'invalid-payload' }
    const source = typeof ev.source === 'string' && ev.source.trim() !== '' ? ev.source.trim().toLowerCase() : ''
    if (source === '') return { ok: false, error: 'missing-source' }

    const ts = Number.isFinite(ev.timestamp) ? ev.timestamp : now()
    const src = ensureSource(source)
    if (!src.enabled) return { ok: true, ignored: true, state: lastGlobalState }
    src.online = true
    src.reconnecting = false
    if (typeof ev.sourceDetail === 'string' && ev.sourceDetail !== '') src.detail = ev.sourceDetail
    src.updatedAt = ts

    let bubbleHint = null

    // 1. 会话状态更新
    if (typeof ev.sessionId === 'string' && ev.sessionId !== '') {
      const key = makeKey(source, ev.sessionId)
      const prev = sessions.get(key)
      let nextState = ev.state !== undefined ? normalizeState(ev.state) : prev?.state ?? 'running'
      let nextActivity = typeof ev.activity === 'string' ? ev.activity : prev?.activity ?? ''
      const nextTitle = typeof ev.title === 'string' && ev.title !== '' ? ev.title : prev?.title ?? ev.sessionId

      // 历史旧事件防护：非 DSH 来源刚启动首次扫到陈年日志时，已过期的 running/done 直接归为 idle，不弹假气泡
      if (isExpired(source, nextState, now() - ts)) {
        nextState = 'idle'
        nextActivity = '空闲'
      }

      if (source === 'dsh') dshAggregate = null
      sessions.set(key, {
        source,
        sessionId: ev.sessionId,
        parentThreadId: typeof ev.parentThreadId === 'string' ? ev.parentThreadId : prev?.parentThreadId,
        title: nextTitle,
        state: nextState,
        activity: nextActivity,
        lastActivityAt: ts,
        updatedAt: now(),
      })

      // 只有有意义的活动或状态切换才触发气泡，避免刷屏
      if (nextActivity && nextState !== 'idle') {
        const prefix = `[${src.name}] `
        const label = nextActivity.startsWith('[') ? nextActivity : `${prefix}${nextActivity}`
        if (label !== lastEmittedActivity || prev?.state !== nextState) {
          bubbleHint = { source, sessionId: ev.sessionId, state: nextState, activity: label }
        }
      }
    }

    // 2. 待处理事项（审批 / 提问）
    if (ev.urgent && typeof ev.urgent === 'object' && typeof ev.urgent.id === 'string') {
      const uKey = makeKey(source, ev.urgent.id)
      if (ev.urgent.resolved === true) {
        const existed = urgents.get(uKey)
        if (existed) {
          urgents.delete(uKey)
          onUrgentChange({ action: 'remove', urgent: existed })
        }
      } else {
        const item = {
          id: ev.urgent.id,
          source,
          kind: ev.urgent.kind || 'question',
          tag: ev.urgent.tag || (ev.urgent.kind === 'approval' ? '待审批' : '等你确认'),
          title: ev.urgent.title || '需要你处理',
          detail: ev.urgent.detail || '',
          command: ev.urgent.command || '',
          reason: ev.urgent.reason || '',
          canDecideInline: ev.urgent.canDecideInline === true,
        }
        urgents.set(uKey, item)
        onUrgentChange({ action: 'add', urgent: item })
      }
    }

    // 3. 多 Agent 协作链路（主控 → 委派）
    if (ev.collab && typeof ev.collab === 'object' && typeof ev.collab.id === 'string') {
      if (ev.collab.finished === true) {
        collabs.delete(ev.collab.id)
      } else {
        collabs.set(ev.collab.id, {
          id: ev.collab.id,
          orchestrator: ev.collab.orchestrator || source,
          title: ev.collab.title || '协作任务',
          stageText: ev.collab.stageText || '协作中',
          activity: ev.collab.activity || '',
          workers: Array.isArray(ev.collab.workers) ? ev.collab.workers : [],
        })
      }
    }

    emitUpdates(bubbleHint)
    return { ok: true, state: lastGlobalState }
  }

  /**
   * 直接写入/清除 DSH 审批（由 main.js 在收到 SSE approval 帧时调用）。
   */
  function setUrgent(source, urgentItem) {
    if (!urgentItem || typeof urgentItem.id !== 'string') return
    urgents.set(makeKey(source, urgentItem.id), { ...urgentItem, source })
    emitUpdates(null)
  }

  function resolveUrgent(source, id) {
    if (typeof id === 'string' && id !== '') {
      urgents.delete(makeKey(source, id))
    } else {
      for (const [k, u] of urgents.entries()) {
        if (u.source === source) urgents.delete(k)
      }
    }
    emitUpdates(null)
  }

  /**
   * 清理超时卡在 running / done 的外部会话（防止外部进程异常退出导致桌宠永远卡在思考态）。
   */
  function sweepStale() {
    const ts = now()
    let changed = false
    for (const item of sessions.values()) {
      if (isExpired(item.source, item.state, ts - item.lastActivityAt)) {
        item.state = 'idle'
        item.activity = '空闲'
        changed = true
      }
    }
    if (changed) emitUpdates(null)
    return changed
  }

  function computeGlobalState() {
    let best = dshAggregate ?? 'idle'
    let bestP = HUB_STATE_PRIORITY[best]

    for (const u of urgents.values()) {
      const st = u.kind === 'approval' ? 'approval' : 'question'
      const p = HUB_STATE_PRIORITY[st]
      if (p > bestP) {
        best = st
        bestP = p
      }
    }

    for (const s of sessions.values()) {
      if (s.source === 'dsh' && dshAggregate !== null) continue
      // 子线程的完成记录留在菜单里，父任务仍在运行时不切换到完成动作。
      if (s.source === 'codex' && s.state === 'done' && s.parentThreadId &&
          sessions.get(makeKey('codex', s.parentThreadId))?.state === 'running') continue
      const p = HUB_STATE_PRIORITY[s.state] ?? 0
      if (p > bestP) {
        best = s.state
        bestP = p
      }
    }
    return best
  }

  function getSourcesList() {
    const out = []
    for (const src of sourceStatus.values()) {
      if (!src.enabled) continue
      let hasUrgent = false
      let runningCount = 0
      let urgentCount = 0
      for (const u of urgents.values()) {
        if (u.source === src.id) {
          hasUrgent = true
          urgentCount += 1
        }
      }
      for (const s of sessions.values()) {
        if (s.source === src.id && s.state === 'running') runningCount += 1
      }
      let status = 'offline'
      if (src.reconnecting) status = 'reconnecting'
      else if (src.online) {
        if (hasUrgent) status = 'urgent'
        else if (runningCount > 0) status = 'running'
        else status = 'online'
      }
      out.push({
        id: src.id,
        name: src.name,
        status,
        detail: src.detail,
        activeCount: runningCount + urgentCount,
      })
    }
    return out
  }

  function getMenuData() {
    const sessionList = [...sessions.values()].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    return {
      sources: getSourcesList(),
      urgent: [...urgents.values()],
      collabs: [...collabs.values()],
      sessions: sessionList,
      tokens: dshTokens,
      link: dshLink,
    }
  }

  function emitUpdates(bubbleHint) {
    const nextState = computeGlobalState()
    const stateChanged = nextState !== lastGlobalState
    lastGlobalState = nextState

    if (stateChanged || bubbleHint !== null) {
      if (bubbleHint?.activity) lastEmittedActivity = bubbleHint.activity
      onFrame({
        type: 'state',
        state: nextState,
        source: bubbleHint?.source ?? 'hub',
        sessionId: bubbleHint?.sessionId ?? null,
        activity: bubbleHint?.activity ?? null,
        tokens: dshTokens,
      })
    }
    onMenuChange(getMenuData())
  }

  return {
    setSourceEnabled,
    setSourceStatus,
    syncDshSnapshot,
    refreshDshSnapshot,
    syncDshFrame,
    getRendererFrame,
    ingestEvent,
    setUrgent,
    resolveUrgent,
    sweepStale,
    getMenuData,
    getGlobalState: () => lastGlobalState,
  }
}

/**
 * 启动本机 loopback HTTP Ingest 服务（127.0.0.1），让任意外部 Hook / 脚本可直接推送事件。
 *
 * @param {ReturnType<typeof createPetHub>} hub
 * @param {{port?: number, host?: string, log?: Function}} [opts]
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 */
export function startHubHttpServer(hub, { port = DEFAULT_HUB_PORT, host = '127.0.0.1', log = () => {} } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    const send = (status, body) => {
      const text = JSON.stringify(body)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
      })
      res.end(text)
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const data = hub.getMenuData()
      return send(200, {
        ok: true,
        service: 'xilian-pet-hub',
        state: hub.getGlobalState(),
        sources: data.sources,
      })
    }

    if (req.method === 'GET' && url.pathname === '/state') {
      return send(200, {
        ok: true,
        state: hub.getGlobalState(),
        ...hub.getMenuData(),
      })
    }

    if (req.method === 'POST' && url.pathname === '/ingest') {
      let bytes = 0
      const chunks = []
      req.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_BODY_BYTES) {
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const result = hub.ingestEvent(parsed)
          if (!result.ok) return send(400, result)
          return send(200, result)
        } catch {
          return send(400, { ok: false, error: 'invalid-json' })
        }
      })
      return
    }

    return send(404, { ok: false, error: 'not-found' })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const actualPort = server.address().port
      log(`Pet Hub HTTP 已监听 http://${host}:${actualPort}（POST /ingest）`)
      resolve({
        port: actualPort,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
