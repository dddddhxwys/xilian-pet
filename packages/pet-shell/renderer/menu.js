// 独立菜单小窗 v2 = 多 Agent 状态看板（去掉派活与打断）。
// 纯渲染层：数据折算在 menu-model.js（纯函数，可单测），峰谷计算在 peak-time.js。
import { HOLIDAYS } from './holidays.js'
import { buildHolidaySet, beijingParts, peakStatus } from './peak-time.js'
import { buildMenuView, computeCardHeight, formatTokens, sourceBadgeLabel } from './menu-model.js'

const api = window.xilianMenu

const menuEl = document.getElementById('menu')
const globalPillEl = document.getElementById('globalPill')
const settingsBtnEl = document.getElementById('settingsBtn')
const sourceBarEl = document.getElementById('sourceBar')
const menuBodyEl = document.getElementById('menuBody')
const menuFooterEl = document.getElementById('menuFooter')
const hintEl = document.getElementById('hint')

const holidaySet = buildHolidaySet(HOLIDAYS)

let rawData = { sessions: [], urgent: [], collabs: [], tokens: null, link: null }
let selectedSource = null
const dismissedIds = new Set()
const decidedUrgentIds = new Set()
let hintTimer = null
let lastPeak = null

const hhmm = (minutesOfDay) =>
  `${String(Math.floor(minutesOfDay / 60)).padStart(2, '0')}:${String(minutesOfDay % 60).padStart(2, '0')}`

function showHint(text) {
  hintEl.textContent = text
  hintEl.hidden = false
  scheduleResize()
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    hintEl.hidden = true
    scheduleResize()
  }, 1800)
}

function scheduleResize() {
  requestAnimationFrame(() => {
    const h = computeCardHeight({
      cardHeight: menuEl.getBoundingClientRect().height,
      bodyClientHeight: menuBodyEl.clientHeight,
      bodyScrollHeight: menuBodyEl.scrollHeight,
    })
    if (h > 0) api?.resize?.(h)
  })
}

function renderDeepSeekFooter(tokens) {
  const status = peakStatus(Date.now(), holidaySet)
  const peakText =
    status.countdown === '' ? `DeepSeek ${status.label}` : `DeepSeek ${status.label} · ${status.countdown}后切换`

  const price = status.peak ? '高峰时段（单价是空闲时段的 2 倍）' : '空闲时段（单价是高峰的一半）'
  const lines = [
    `DeepSeek ${price}`,
    '规则：北京时间 周一至周五（不含法定节假日）9:00-12:00、14:00-18:00 为高峰，其余为空闲',
  ]
  if (status.nextAt !== null) {
    const p = beijingParts(status.nextAt)
    lines.push(`下次切换：${p.dateKey} ${hhmm(p.minutes)}（${status.peak ? '转空闲' : '转高峰'}）`)
  }
  if (!status.covered) lines.push(`⚠️ 节假日表没有 ${status.year} 年，暂按"周一至周五"判断`)

  if (lastPeak !== status.peak) {
    console.log(`峰谷：${status.label}${status.countdown === '' ? '' : `（${status.countdown} 后切换）`}`)
    lastPeak = status.peak
  }

  const totalText = formatTokens(tokens?.total)
  const hitRate = tokens?.cacheHitRate
  const cacheText = hitRate === null || hitRate === undefined ? '—' : `${Math.round(hitRate * 100)}%`

  const strip = document.createElement('div')
  strip.className = 'ctx-strip'
  strip.title = lines.join('\n')

  const left = document.createElement('div')
  left.className = 'ctx-left'
  const dot = document.createElement('span')
  dot.className = `peak-dot${status.peak ? ' on' : ''}`
  const label = document.createElement('span')
  label.textContent = peakText
  left.append(dot, label)

  const right = document.createElement('div')
  right.className = 'ctx-right'
  const tokSpan = document.createElement('span')
  tokSpan.innerHTML = `<b>${totalText}</b>`
  const cacheSpan = document.createElement('span')
  cacheSpan.innerHTML = `缓存 <b>${cacheText}</b>`
  right.append(tokSpan, cacheSpan)

  strip.append(left, right)
  return strip
}

function render() {
  const view = buildMenuView(
    rawData,
    { selectedSource, dismissedIds, decidedUrgentIds },
    Date.now(),
  )

  // 1. 头部全局胶囊
  globalPillEl.dataset.tone = view.globalPill.tone
  globalPillEl.textContent = view.globalPill.text

  // 2. Agent 连通胶囊栏
  sourceBarEl.innerHTML = ''
  for (const src of view.sources) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className =
      'src-chip' +
      (selectedSource === src.id ? ' selected' : '') +
      (src.status === 'offline' ? ' offline' : '')
    chip.title = `${src.detail}（点击筛选）`

    const dot = document.createElement('span')
    dot.className = `src-dot ${src.status}`
    const name = document.createElement('span')
    name.textContent = src.name
    chip.append(dot, name)
    if (src.activeCount > 0) {
      const cnt = document.createElement('span')
      cnt.className = 'src-count'
      cnt.textContent = String(src.activeCount)
      chip.appendChild(cnt)
    }
    chip.onclick = () => {
      selectedSource = selectedSource === src.id ? null : src.id
      render()
    }
    sourceBarEl.appendChild(chip)
  }

  // 3. 主画布
  menuBodyEl.innerHTML = ''

  // A. 需要你处理（审批 / 提问）
  if (view.urgent.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    lbl.innerHTML = `<span>需要你处理</span><span>${view.urgent.length}</span>`
    menuBodyEl.appendChild(lbl)

    for (const u of view.urgent) {
      const card = document.createElement('div')
      card.className = 'urgent-card'

      const top = document.createElement('div')
      top.className = 'urgent-top'
      const badge = document.createElement('span')
      badge.className = `agent-badge ${u.source}`
      badge.textContent = sourceBadgeLabel(u.source)
      const title = document.createElement('span')
      title.className = 'urgent-title'
      title.textContent = u.title || u.toolName || '待处理请求'
      const tag = document.createElement('span')
      tag.className = 'urgent-tag'
      tag.textContent = u.tag || (u.kind === 'question' ? '等你确认' : '待审批')
      top.append(badge, title, tag)
      card.appendChild(top)

      if (u.detail) {
        const detail = document.createElement('div')
        detail.className = 'urgent-detail'
        detail.textContent = u.detail
        detail.title = u.detail
        card.appendChild(detail)
      }

      if (u.canDecideInline) {
        const actions = document.createElement('div')
        actions.className = 'urgent-actions'
        const denyBtn = document.createElement('button')
        denyBtn.type = 'button'
        denyBtn.className = 'btn-xs danger'
        denyBtn.textContent = '拒绝'
        denyBtn.onclick = async () => {
          const res = await api?.decideApproval?.({ id: u.id, decision: 'deny' })
          if (res?.status === 200) {
            decidedUrgentIds.add(u.id)
            showHint('已拒绝该操作')
            render()
          } else {
            showHint('该审批已结束或超时')
          }
        }
        const allowBtn = document.createElement('button')
        allowBtn.type = 'button'
        allowBtn.className = 'btn-xs primary'
        allowBtn.textContent = '允许一次'
        allowBtn.onclick = async () => {
          const res = await api?.decideApproval?.({ id: u.id, decision: 'allow' })
          if (res?.status === 200) {
            decidedUrgentIds.add(u.id)
            showHint('已允许一次')
            render()
          } else {
            showHint('该审批已结束或超时')
          }
        }
        actions.append(denyBtn, allowBtn)
        card.appendChild(actions)
      } else {
        const actions = document.createElement('div')
        actions.className = 'urgent-actions'
        const focusBtn = document.createElement('button')
        focusBtn.type = 'button'
        focusBtn.className = 'btn-xs primary'
        focusBtn.textContent = `切回 ${sourceBadgeLabel(u.source)} 窗口 ↗`
        focusBtn.onclick = async () => {
          const res = await api?.focusAgent?.(u.source)
          if (res?.ok) {
            api?.close?.()
          } else {
            showHint(`未找到 ${sourceBadgeLabel(u.source)} 窗口`)
          }
        }
        actions.appendChild(focusBtn)
        card.appendChild(actions)
      }

      menuBodyEl.appendChild(card)
    }
  }

  // B. 多 Agent 协作链路（预留结构，有数据时自动渲染）
  if (view.collabs.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    lbl.innerHTML = '<span>协作进行中</span><span>主控 → 委派</span>'
    menuBodyEl.appendChild(lbl)

    for (const c of view.collabs) {
      const card = document.createElement('div')
      card.className = 'collab-card'
      const head = document.createElement('div')
      head.className = 'collab-head'
      const badge = document.createElement('span')
      badge.className = `agent-badge ${c.orchestrator}`
      badge.textContent = sourceBadgeLabel(c.orchestrator)
      const title = document.createElement('span')
      title.className = 'collab-title'
      title.textContent = c.title
      const stage = document.createElement('span')
      stage.className = 'collab-stage'
      stage.textContent = c.stageText || '协作中'
      head.append(badge, title, stage)
      card.appendChild(head)

      if (c.activity) {
        const act = document.createElement('div')
        act.className = 'session-activity'
        act.textContent = c.activity
        card.appendChild(act)
      }

      if (Array.isArray(c.workers) && c.workers.length > 0) {
        const list = document.createElement('div')
        list.className = 'collab-workers'
        for (const w of c.workers) {
          const wr = document.createElement('div')
          wr.className = 'worker-row'
          const dot = document.createElement('span')
          dot.className = `src-dot ${w.status === 'running' ? 'running' : 'online'}`
          const wb = document.createElement('span')
          wb.className = `agent-badge ${w.source}`
          wb.textContent = sourceBadgeLabel(w.source)
          const wt = document.createElement('span')
          wt.className = 'worker-text'
          wt.textContent = w.text
          const wm = document.createElement('span')
          wm.className = 'worker-meta'
          wm.textContent = w.elapsed || ''
          wr.append(dot, wb, wt, wm)
          list.appendChild(wr)
        }
        card.appendChild(list)
      }
      menuBodyEl.appendChild(card)
    }
  }

  // C. 活跃 / 已完成会话
  if (view.activeSessions.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    lbl.innerHTML = `<span>${view.collabs.length > 0 ? '其他活跃会话' : '活跃会话'}</span><span>${view.activeSessions.length}</span>`
    menuBodyEl.appendChild(lbl)

    for (const s of view.activeSessions) {
      const row = document.createElement('div')
      row.className = 'session-row'

      const dot = document.createElement('span')
      const dotCls =
        s.state === 'running'
          ? 'running'
          : s.state === 'approval' || s.state === 'question'
            ? 'urgent'
            : s.state === 'error'
              ? 'error'
              : 'online'
      dot.className = `src-dot ${dotCls}`

      const main = document.createElement('div')
      main.className = 'session-main'
      const line1 = document.createElement('div')
      line1.className = 'session-line1'
      const badge = document.createElement('span')
      badge.className = `agent-badge ${s.source}`
      badge.textContent = sourceBadgeLabel(s.source)
      const title = document.createElement('span')
      title.className = 'session-title'
      title.textContent = s.title
      title.title = s.title
      line1.append(badge, title)

      const act = document.createElement('div')
      act.className = 'session-activity'
      act.textContent = s.activity
      main.append(line1, act)

      const right = document.createElement('div')
      right.className = 'session-right'
      if (s.elapsed) {
        const tm = document.createElement('span')
        tm.className = 'session-time'
        tm.textContent = s.elapsed
        right.appendChild(tm)
      }
      if (s.state === 'done') {
        const ack = document.createElement('button')
        ack.type = 'button'
        ack.className = 'ack-btn'
        ack.textContent = '收下 ✓'
        ack.onclick = () => {
          dismissedIds.add(s.sessionId)
          render()
        }
        right.appendChild(ack)
      }

      row.append(dot, main, right)
      menuBodyEl.appendChild(row)
    }
  }

  // D. 空态（不展示空闲会话，只关心活跃与待处理）
  if (
    view.urgent.length === 0 &&
    view.collabs.length === 0 &&
    view.activeSessions.length === 0
  ) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = selectedSource
      ? `${sourceBadgeLabel(selectedSource)} 当前没有活跃任务（再点上方胶囊查看全部）`
      : '此刻所有 Agent 都很安静 ✨'
    menuBodyEl.appendChild(empty)
  }

  // 4. 底部上下文条（DeepSeek 峰谷按需挂载）
  menuFooterEl.innerHTML = ''
  if (view.showDeepSeekContext) {
    menuFooterEl.appendChild(renderDeepSeekFooter(view.tokens))
  } else {
    const strip = document.createElement('div')
    strip.className = 'ctx-strip'
    strip.textContent = view.generalFooter
    menuFooterEl.appendChild(strip)
  }

  scheduleResize()
}

// ── 事件绑定 ─────────────────────────────────────────────────────────
settingsBtnEl.onclick = () => api?.openSettings?.()

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') api?.close?.()
})

// ── 主进程数据推送 ────────────────────────────────────────────────────
api?.onData?.((data) => {
  rawData = {
    ...rawData,
    ...(data ?? {}),
  }
  render()
})

api?.onLink?.((link) => {
  rawData = { ...rawData, link }
  render()
})

// 复用窗口重新显示时立刻重算峰谷与耗时；一直开着也每 30s 刷新一次
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) render()
})
setInterval(() => {
  if (!document.hidden) render()
}, 30_000)

render()
api?.ready?.()
