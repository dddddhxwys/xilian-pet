// 审批小窗。只做三件事：显示审批内容、把决定发回主进程、在解决后自动消失。
// 动作由主进程执行（它持有 postControl），见 main.js。
//
// 2026-11-25 新增「风险等级徽章 + 命中高亮」——**纯展示**：
// 决策（允许/拒绝/超时交棒）完全不看 risk，代码里也不许拿它做分支。
const api = window.xilianApproval

const cardEl = document.getElementById('card')
const titleEl = document.getElementById('title')
const badgeEl = document.getElementById('riskBadge')
const commandEl = document.getElementById('command')
const reasonEl = document.getElementById('reason')
const whyEl = document.getElementById('riskWhy')
const hintEl = document.getElementById('hint')
const allowBtn = document.getElementById('allow')
const denyBtn = document.getElementById('deny')

/** 等级 → 徽章文字（插件没给 label 时的兜底；颜色由 CSS 按 data-level 决定） */
const RISK_TEXT = { high: '高危', medium: '中危', low: '低危', unknown: '未知' }
const RISK_LEVELS = new Set(Object.keys(RISK_TEXT))

/** 当前审批 id —— 决定要带上它，主进程据此回审批链 */
let currentId = null
let decided = false

/**
 * 把命令原文 + 命中区间渲染成高亮文本。
 *
 * ⚠️ **不用 innerHTML**：命令是外部内容（工具参数），拼 HTML 等于给自己开注入洞。
 * 这里用纯 DOM 拼：文本节点 + 命中片段的 <span class="hit">。
 *
 * @param {string} command
 * @param {Array<{start:number,end:number,level?:string}>} hits
 */
function renderCommand(command, hits) {
  commandEl.textContent = ''
  commandEl.title = command
  if (command === '') {
    commandEl.textContent = '（拿不到命令原文，放行前请谨慎）'
    return
  }
  const list = (Array.isArray(hits) ? hits : [])
    .filter(
      (h) =>
        h &&
        Number.isFinite(h.start) &&
        Number.isFinite(h.end) &&
        h.start >= 0 &&
        h.end > h.start &&
        h.end <= command.length,
    )
    .sort((a, b) => a.start - b.start)

  let cursor = 0
  for (const hit of list) {
    if (hit.start < cursor) continue // 重叠片段跳过（插件侧已合并过）
    if (hit.start > cursor) commandEl.append(document.createTextNode(command.slice(cursor, hit.start)))
    const span = document.createElement('span')
    span.className = 'hit'
    if (RISK_LEVELS.has(hit.level)) span.dataset.level = hit.level
    span.textContent = command.slice(hit.start, hit.end)
    commandEl.append(span)
    cursor = hit.end
  }
  if (cursor < command.length) commandEl.append(document.createTextNode(command.slice(cursor)))
}

function render(frame) {
  currentId = typeof frame?.id === 'string' ? frame.id : null
  decided = false
  const readOnly = frame?.readOnly === true
  const sourceName =
    frame?.source === 'agy' ? 'Antigravity' : frame?.source === 'codex' ? 'Codex' : frame?.source ? String(frame.source).toUpperCase() : ''

  titleEl.textContent = readOnly
    ? `${sourceName || '外部 Agent'} 正在等你审批`
    : frame?.toolName
      ? `agent 想执行 ${frame.toolName}`
      : 'agent 想执行一个操作'

  const command = typeof frame?.command === 'string' && frame.command !== '' ? frame.command : ''
  const risk = frame?.risk !== null && typeof frame?.risk === 'object' ? frame.risk : null
  const level = risk !== null && RISK_LEVELS.has(risk.level) ? risk.level : ''

  // 卡片配色 + 徽章
  if (level !== '') {
    cardEl.dataset.level = level
    badgeEl.hidden = false
    badgeEl.dataset.level = level
    badgeEl.textContent = typeof risk.label === 'string' && risk.label !== '' ? risk.label : RISK_TEXT[level]
  } else {
    // 旧插件（没有 risk 字段）：保持原来的橙色卡片，不显示徽章
    delete cardEl.dataset.level
    badgeEl.hidden = true
    badgeEl.textContent = ''
  }

  renderCommand(command, risk?.hits)

  const reason = typeof frame?.reason === 'string' ? frame.reason : ''
  reasonEl.textContent = reason
  reasonEl.hidden = reason === ''

  // "分级依据"：分类器命中了什么。没有依据的分类器比没有分类器更危险（用户会盲信徽章）
  const why = risk !== null && Array.isArray(risk.reasons) ? risk.reasons.filter((r) => typeof r === 'string' && r !== '') : []
  whyEl.textContent = why.length > 0 ? `分级依据：${why.join(' · ')}` : ''
  whyEl.hidden = why.length === 0

  // 区分能力边界：DSH 可就地允许/拒绝；外部 Agent（Antigravity / Codex）为只读提醒，切回原窗口确认
  allowBtn.disabled = false
  denyBtn.disabled = false
  if (readOnly) {
    allowBtn.hidden = true
    denyBtn.textContent = '知道了'
    hintEl.textContent = `请切回 ${sourceName || '对应 Agent'} 窗口确认 · 处理后自动关闭`
  } else {
    allowBtn.hidden = false
    denyBtn.textContent = '拒绝'
    hintEl.textContent = '60 秒后自动交回 DSH 界面 · 分级仅供参考'
  }
}

function decide(decision) {
  if (currentId === null || decided) return
  if (allowBtn.hidden) {
    window.close()
    return
  }
  decided = true
  // 先把按钮禁用：防止连点导致"允许 + 拒绝"都发出去
  for (const el of document.querySelectorAll('button')) el.disabled = true
  api.decide({ id: currentId, decision })
}

if (api === undefined) {
  document.getElementById('card').style.borderColor = '#e2686a'
} else {
  api.onApproval((frame) => render(frame))
  // 主进程执行完（或超时交棒）会回报结果 → 关掉自己
  api.onResult(() => window.close())
  document.getElementById('allow').addEventListener('click', () => decide('allow'))
  document.getElementById('deny').addEventListener('click', () => decide('deny'))
  // 页面就绪 → 让主进程补发内容（loadFile 是异步的，先发的那次会丢）
  api.ready()
}
