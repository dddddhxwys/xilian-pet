// 独立菜单小窗 v3 = 「精密通道」去胶囊化多 Agent 状态台。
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
    status.countdown === '' ? `DeepSeek · ${status.label}` : `DeepSeek · ${status.label}（${status.countdown}）`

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
  const hitPct = hitRate === null || hitRate === undefined ? null : Math.max(0, Math.min(100, Math.round(hitRate * 100)))
  const cacheText = hitPct === null ? '—' : `${hitPct}%`

  const strip = document.createElement('div')
  strip.className = 'ctx-strip'
  strip.title = lines.join('\n')

  const row = document.createElement('div')
  row.className = 'ctx-row'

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
  const tokBold = document.createElement('b')
  tokBold.textContent = totalText
  tokSpan.append(tokBold)

  const cacheSpan = document.createElement('span')
  const cacheBold = document.createElement('b')
  cacheBold.textContent = cacheText
  cacheSpan.append('缓存 ', cacheBold)
  right.append(tokSpan, cacheSpan)

  row.append(left, right)
  strip.append(row)

  if (hitPct !== null) {
    const bar = document.createElement('div')
    bar.className = 'ctx-bar'
    const fill = document.createElement('i')
    fill.style.width = `${hitPct}%`
    bar.append(fill)
    strip.append(bar)
  }

  return strip
}

function render() {
  const view = buildMenuView(
    rawData,
    { selectedSource, dismissedIds, decidedUrgentIds },
    Date.now(),
  )

  // 1. 头部全局态势（去胶囊化：呼吸圆点 + 纯文字）
  globalPillEl.dataset.tone = view.globalPill.tone
  globalPillEl.textContent = view.globalPill.text

  // 2. 一体式 6px 柔方通道槽（含「全部」+ 各来源）
  sourceBarEl.replaceChildren()

  const allBtn = document.createElement('button')
  allBtn.type = 'button'
  allBtn.className = 'src-chip' + (selectedSource === null ? ' selected' : '')
  allBtn.title = '查看全部智能体'
  allBtn.textContent = '全部'
  allBtn.onclick = () => {
    if (selectedSource !== null) {
      selectedSource = null
      render()
    }
  }
  sourceBarEl.append(allBtn)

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
      chip.append(cnt)
    }
    chip.onclick = () => {
      selectedSource = selectedSource === src.id ? null : src.id
      render()
    }
    sourceBarEl.append(chip)
  }

  // 3. 主画布
  menuBodyEl.replaceChildren()

  // A. 需要你处理（审批 / 提问）
  if (view.urgent.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    const lblText = document.createElement('span')
    lblText.textContent = '需要你处理'
    const lblNum = document.createElement('span')
    lblNum.textContent = String(view.urgent.length)
    lbl.append(lblText, lblNum)
    menuBodyEl.append(lbl)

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
      card.append(top)

      if (u.detail) {
        const detail = document.createElement('div')
        detail.className = 'urgent-detail'
        detail.textContent = u.detail
        detail.title = u.detail
        card.append(detail)
      }

      const actions = document.createElement('div')
      actions.className = 'urgent-actions'
      if (u.canDecideInline) {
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
      } else {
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
        actions.append(focusBtn)
      }
      card.append(actions)
      menuBodyEl.append(card)
    }
  }

  // B. 多 Agent 协作链路
  if (view.collabs.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    const lblText = document.createElement('span')
    lblText.textContent = '协作进行中'
    const lblSub = document.createElement('span')
    lblSub.textContent = '主控 → 委派'
    lbl.append(lblText, lblSub)
    menuBodyEl.append(lbl)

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
      card.append(head)

      if (c.activity) {
        const act = document.createElement('div')
        act.className = 'session-activity'
        act.textContent = c.activity
        card.append(act)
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
          list.append(wr)
        }
        card.append(list)
      }
      menuBodyEl.append(card)
    }
  }

  // C. 活跃 / 已完成会话（一体清单 + 左 2.5px 品牌色竖条）
  if (view.activeSessions.length > 0) {
    const lbl = document.createElement('div')
    lbl.className = 'sec-label'
    const lblText = document.createElement('span')
    lblText.textContent = view.collabs.length > 0 ? '其他活跃会话' : '活跃会话'
    const lblNum = document.createElement('span')
    lblNum.textContent = String(view.activeSessions.length)
    lbl.append(lblText, lblNum)
    menuBodyEl.append(lbl)

    const list = document.createElement('div')
    list.className = 'session-list'

    for (const s of view.activeSessions) {
      const row = document.createElement('div')
      row.className = 'session-row'
      row.dataset.source = s.source || 'dsh'
      row.dataset.state = s.state || 'running'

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
        right.append(tm)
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
        right.append(ack)
      }

      row.append(main, right)
      list.append(row)
    }

    menuBodyEl.append(list)
  }

  // D. 空态
  if (
    view.urgent.length === 0 &&
    view.collabs.length === 0 &&
    view.activeSessions.length === 0
  ) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = selectedSource
      ? `${sourceBadgeLabel(selectedSource)} 当前没有活跃任务`
      : '此刻一切安静，所有智能体均为空闲'
    menuBodyEl.append(empty)
  }

  // 4. 底部上下文条（DeepSeek 峰谷按需挂载）
  menuFooterEl.replaceChildren()
  if (view.showDeepSeekContext) {
    menuFooterEl.append(renderDeepSeekFooter(view.tokens))
  } else {
    const strip = document.createElement('div')
    strip.className = 'ctx-strip'
    strip.textContent = view.generalFooter
    menuFooterEl.append(strip)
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

// 复用窗口重新弹出时重算峰谷与耗时；一直开着也每 15s 自动刷新
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) render()
})
setInterval(() => {
  if (!document.hidden) render()
}, 15_000)

api?.ready?.()
