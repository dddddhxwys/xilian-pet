/**
 * 桌宠侧边「合一星笺」一体化琉璃呼吸气泡渲染端。
 * 统一承载「运行中 Agent 原版图标」与「昔涟轻声台词（15px 灵动小羽毛笔）」：
 *  - 仅有 Agent 运行：显示图标（单 Agent 配 3 颗起伏思考波浪点）
 *  - 同时有台词：同一个水泡舒展显示「图标 | 羽毛笔 + 台词」
 *  - 仅有台词：显示「羽毛笔 + 台词」
 */

const api = window.xilianAgentBubble
const bubbleEl = document.getElementById('agentBubble')
const iconsEl = document.getElementById('abIcons')
const thinkDotsEl = document.getElementById('abThinkDots')
const overflowEl = document.getElementById('abOverflow')
const dividerEl = document.getElementById('abDivider')
const talkEl = document.getElementById('abTalk')
const quillEl = document.getElementById('abQuill')
const talkTextEl = document.getElementById('abTalkText')

const SVG_NS = 'http://www.w3.org/2000/svg'

/** 各 Agent 的回退静态矢量图标（仅在本机未能提取原版应用图标时使用） */
const ICON_SPECS = {
  dsh: [
    {
      tag: 'path',
      d: 'M4.5 14.5C4.5 9.8 8.3 6.5 13.1 6.5c3.2 0 5.5 1.5 6.6 3.7.4.8.1 1.8-.7 2.2-.9.5-1.7.4-2.5.1-.5 2.7-2.8 4.8-6.4 4.8-3.3 0-5.6-1.3-5.6-2.8z',
      fill: 'currentColor',
    },
    {
      tag: 'path',
      d: 'M3.2 10.2c1.1.3 1.9 1.1 2.2 2.2-1.1.4-2.1.2-2.9-.5.1-.7.3-1.2.7-1.7z',
      fill: 'currentColor',
    },
    { tag: 'circle', cx: '14.6', cy: '10.6', r: '1.05', fill: '#eef3ff' },
  ],
  agy: [
    {
      tag: 'path',
      d: 'M12 3.5L5.2 19.2c-.3.7.2 1.3.9 1.1l3.1-1c.5-.2.9-.5 1.1-1l1.7-4.1 1.7 4.1c.2.5.6.8 1.1 1l3.1 1c.7.2 1.2-.4.9-1.1L12 3.5z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linejoin': 'round',
    },
    { tag: 'circle', cx: '12', cy: '11.2', r: '1.8', fill: 'currentColor' },
  ],
  codex: [
    {
      tag: 'path',
      d: 'M12 4.2a3.6 3.6 0 0 1 3.2 1.9l2.4 1.4a3.6 3.6 0 0 1 1.3 4.9 3.6 3.6 0 0 1-1.3 4.9l-2.4 1.4a3.6 3.6 0 0 1-6.4 0l-2.4-1.4a3.6 3.6 0 0 1-1.3-4.9 3.6 3.6 0 0 1 1.3-4.9l2.4-1.4A3.6 3.6 0 0 1 12 4.2z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.7',
      'stroke-linejoin': 'round',
    },
    {
      tag: 'path',
      d: 'M9.5 10.5L12 9l2.5 1.5v3L12 15l-2.5-1.5v-3z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linejoin': 'round',
    },
  ],
  claude: [
    {
      tag: 'path',
      d: 'M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2.1',
      'stroke-linecap': 'round',
    },
  ],
  generic: [
    {
      tag: 'path',
      d: 'M12 3.5l2.1 6.4L20.5 12l-6.4 2.1L12 20.5l-2.1-6.4L3.5 12l6.4-2.1L12 3.5z',
      fill: 'currentColor',
    },
  ],
}

function buildSvgIcon(iconKey) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'ab-svg')
  svg.setAttribute('aria-hidden', 'true')
  const shapes = ICON_SPECS[iconKey] ?? ICON_SPECS.generic
  for (const spec of shapes) {
    const el = document.createElementNS(SVG_NS, spec.tag)
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag') el.setAttribute(k, v)
    }
    svg.append(el)
  }
  return svg
}

let lastSizeKey = ''

function reportSize() {
  if (!bubbleEl || bubbleEl.hidden) return
  const rect = bubbleEl.getBoundingClientRect()
  const width = Math.ceil(rect.width)
  const height = Math.ceil(rect.height)
  const key = `${width}x${height}`
  if (width > 0 && height > 0 && key !== lastSizeKey) {
    lastSizeKey = key
    api?.resize?.({ width, height })
  }
}

function render(payload) {
  if (!bubbleEl || !iconsEl) return
  const view = payload?.view
  const talk = payload?.talk
  const side = payload?.side === 'left' ? 'left' : 'right'
  bubbleEl.dataset.side = side

  const opacity = Number(payload?.opacity)
  if (Number.isFinite(opacity) && opacity > 0 && opacity <= 1) {
    bubbleEl.style.opacity = String(opacity)
  }

  const agents = view?.visible && Array.isArray(view?.agents) ? view.agents : []
  const hasAgents = agents.length > 0
  const talkText = typeof talk?.text === 'string' ? talk.text.replace(/\s+/g, ' ').trim() : ''
  const hasTalk = talkText !== ''

  if (!hasAgents && !hasTalk) {
    bubbleEl.hidden = true
    iconsEl.hidden = true
    iconsEl.replaceChildren()
    if (thinkDotsEl) thinkDotsEl.hidden = true
    if (overflowEl) overflowEl.hidden = true
    if (dividerEl) dividerEl.hidden = true
    if (talkEl) talkEl.hidden = true
    lastSizeKey = ''
    return
  }

  bubbleEl.hidden = false

  // 1. Agent 图标区
  if (hasAgents) {
    iconsEl.hidden = false
    const fragment = document.createDocumentFragment()
    for (const agent of agents) {
      const slot = document.createElement('span')
      slot.className = 'ab-slot'
      slot.dataset.icon = agent.iconKey || 'generic'
      slot.setAttribute('aria-label', agent.sourceLabel || 'Agent')

      if (typeof agent.iconDataUrl === 'string' && agent.iconDataUrl.startsWith('data:image/')) {
        slot.classList.add('has-app-icon')
        const img = document.createElement('img')
        img.className = 'ab-app-icon'
        img.src = agent.iconDataUrl
        img.alt = agent.sourceLabel || 'Agent'
        img.draggable = false
        slot.append(img)
      } else {
        slot.append(buildSvgIcon(agent.iconKey))
      }

      if (Number.isFinite(agent.count) && agent.count > 1) {
        const badge = document.createElement('span')
        badge.className = 'ab-badge'
        badge.textContent = String(agent.count)
        slot.append(badge)
      }
      fragment.append(slot)
    }
    iconsEl.replaceChildren(fragment)
  } else {
    iconsEl.hidden = true
    iconsEl.replaceChildren()
  }

  // 2. 仅单 Agent 且无台词时展示 3 颗起伏思考波浪点（有台词时自动让位给台词区）
  if (thinkDotsEl) {
    thinkDotsEl.hidden = !(hasAgents && !hasTalk && agents.length === 1 && !(view?.overflowCount > 0))
  }

  if (overflowEl) {
    if (hasAgents && view?.overflowCount > 0) {
      overflowEl.textContent = `+${view.overflowCount}`
      overflowEl.hidden = false
    } else {
      overflowEl.hidden = true
    }
  }

  // 3. 图标与台词之间的樱粉细竖分隔线
  if (dividerEl) {
    dividerEl.hidden = !(hasAgents && hasTalk)
  }

  // 4. 台词区（15px 灵动小羽毛笔 + 轻声台词）
  if (talkEl && talkTextEl) {
    if (hasTalk) {
      talkEl.hidden = false
      if (quillEl) quillEl.hidden = talk?.quill !== true
      talkTextEl.textContent = talkText
    } else {
      talkEl.hidden = true
      talkTextEl.textContent = ''
    }
  }

  requestAnimationFrame(reportSize)
}

api?.onData?.(render)
api?.ready?.()
