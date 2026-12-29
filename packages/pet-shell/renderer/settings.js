// 设置小窗的渲染端（方案 2 · 笺顶细线 3 Tab，带从属/因果视觉联动）。
// 真正的设置读写都在主进程（settings.js 纯函数 + .state/settings.json），这里只发请求。
const api = window.xilianSettings

const versionEl = document.getElementById('version')
const systemTabDotEl = document.getElementById('systemTabDot')
const updateSubEl = document.getElementById('updateSub')
const updateBtnEl = document.getElementById('updateBtn')
const releaseBtnEl = document.getElementById('releaseBtn')
const updateProgressEl = document.getElementById('updateProgress')
const updateProgressFillEl = document.getElementById('updateProgressFill')
const scaleEl = document.getElementById('scale')
const scaleValEl = document.getElementById('scaleVal')
const opacityEl = document.getElementById('opacity')
const opacityValEl = document.getElementById('opacityVal')
const mirrorEl = document.getElementById('mirror')
const mirrorRowEl = document.getElementById('mirrorRow')
const mirrorHintEl = document.getElementById('mirrorHint')
const autoFaceEl = document.getElementById('autoFace')
const gazeFollowEl = document.getElementById('gazeFollow')
const clickInteractionEl = document.getElementById('clickInteraction')
const bubbleTipEl = document.getElementById('bubbleTip')
const agentBubbleEl = document.getElementById('agentBubble')
const agentBubbleSideEl = document.getElementById('agentBubbleSide')
const agentBubbleSideRowEl = document.getElementById('agentBubbleSideRow')
const agentBubbleSideHintEl = document.getElementById('agentBubbleSideHint')
const sourceTogglesEl = document.getElementById('sourceToggles')
const sourcesHintEl = document.getElementById('sourcesHint')
const approvalViaPetEl = document.getElementById('approvalViaPet')
const approvalRowEl = document.getElementById('approvalRow')
const approvalHintEl = document.getElementById('approvalHint')
const blushEl = document.getElementById('blush')
const autostartEl = document.getElementById('autostart')
const centerPetEl = document.getElementById('centerPet')
const noteEl = document.getElementById('note')
const noteDefault = noteEl.textContent

const fmtScale = (value) => `${Number(value).toFixed(2)}×`
const fmtPercent = (value) => `${Math.round(Number(value) * 100)}%`

let latestSources = { dsh: true, agy: true, codex: true }
let latestUpdate = null

/** 渲染版本与更新行（以及「联动与系统」Tab 小红点） */
function paintUpdate(u) {
  if (!u || typeof u !== 'object') return
  latestUpdate = u
  const hasNew = u.status === 'available'
  if (systemTabDotEl) systemTabDotEl.hidden = !hasNew

  if (updateProgressEl && updateProgressFillEl) {
    const showBar = u.status === 'downloading' || u.status === 'staging' || u.status === 'applying'
    updateProgressEl.hidden = !showBar
    if (showBar) {
      const pct = typeof u.progress === 'number' ? Math.max(4, Math.min(100, u.progress)) : 35
      updateProgressFillEl.style.width = `${pct}%`
    }
  }

  let sub = '点击检查是否有新版本'
  let subTitle = ''
  let btnText = '检查更新'
  let btnDisabled = false
  let btnAccent = false
  let showRelease = false

  if (u.status === 'checking') {
    sub = '正在检查更新…'
    btnText = '检查中'
    btnDisabled = true
  } else if (u.status === 'downloading' || u.status === 'staging' || u.status === 'applying') {
    sub = u.progressText || '正在准备更新…'
    btnText = u.status === 'applying' ? '重启中' : '更新中'
    btnDisabled = true
  } else if (u.status === 'available') {
    sub = u.canAutoUpdate
      ? `发现新版本 v${u.latestVersion}${u.notes ? ` · ${u.notes}` : ''}`
      : `发现 v${u.latestVersion}（${u.blockReason ?? '请手动下载'}）`
    subTitle = u.notes || sub
    btnText = u.canAutoUpdate ? '立即更新' : '重新检查'
    btnAccent = u.canAutoUpdate
    showRelease = true
  } else if (u.status === 'up-to-date') {
    sub = `已是最新（v${u.latestVersion ?? u.localVersion}）`
  } else if (u.status === 'ahead') {
    sub = `本地版本高于线上（线上 v${u.latestVersion}）`
  } else if (u.status === 'failed') {
    sub = `更新未完成：${u.error ?? '网络异常'}`
    subTitle = sub
    btnText = '重试'
    showRelease = true
  } else if (u.lastResult) {
    if (u.lastResult.ok) {
      sub = u.lastResult.pluginChanged
        ? `已更新至 v${u.lastResult.toVersion} · 含插件改动，重启 DSH 生效`
        : `已更新至 v${u.lastResult.toVersion}`
    } else {
      sub = `上次更新已回滚：${u.lastResult.error ?? '未知原因'}`
      showRelease = true
    }
    subTitle = sub
  }

  if (updateSubEl) {
    updateSubEl.textContent = sub
    updateSubEl.title = subTitle || sub
  }
  if (updateBtnEl) {
    updateBtnEl.textContent = btnText
    updateBtnEl.disabled = btnDisabled
    updateBtnEl.classList.toggle('accent', btnAccent)
  }
  if (releaseBtnEl) {
    releaseBtnEl.hidden = !showRelease
  }
}

// ── 顶部细线 Tab 切换 ───────────────────────────────────────────────
for (const tabBtn of document.querySelectorAll('.s-tab')) {
  tabBtn.addEventListener('click', () => {
    const key = tabBtn.dataset.tab
    for (const b of document.querySelectorAll('.s-tab')) {
      const on = b === tabBtn
      b.classList.toggle('active', on)
      b.setAttribute('aria-selected', String(on))
    }
    for (const pane of document.querySelectorAll('[data-pane]')) {
      pane.hidden = pane.dataset.pane !== key
    }
  })
}

/**
 * 同步所有存在从属 / 因果关系的视觉状态与禁用状态：
 *  1. 自动朝向（开） → 接管并禁用「手动左右翻转」；
 *  2. 侧边显示工作中的智能体（关） → 禁用从属子项「侧边气泡位置」；
 *  3. 观测智能体：关闭 DSH 时提示「审批由桌宠同意」受影响；全部关闭时给出联动提示。
 */
function syncRelations() {
  // 1) 自动朝向 ↔ 手动左右翻转（互斥覆盖）
  const mirrorControlled = autoFaceEl.checked
  mirrorEl.disabled = mirrorControlled
  if (mirrorRowEl) {
    mirrorRowEl.classList.toggle('muted', mirrorControlled)
    mirrorRowEl.dataset.linkState = mirrorControlled ? 'inactive' : 'active'
  }
  if (mirrorHintEl) {
    mirrorHintEl.textContent = mirrorControlled
      ? '已由自动朝向接管，关闭上方后可手动控制'
      : '手动固定当前朝向'
  }

  // 2) 侧边智能体气泡 → 侧边气泡位置（父子从属）
  const bubbleEnabled = agentBubbleEl.checked
  if (agentBubbleSideRowEl) {
    agentBubbleSideRowEl.classList.toggle('muted', !bubbleEnabled)
    agentBubbleSideRowEl.dataset.linkState = bubbleEnabled ? 'active' : 'inactive'
  }
  if (agentBubbleSideEl) {
    for (const btn of agentBubbleSideEl.querySelectorAll('button[data-side]')) {
      btn.disabled = !bubbleEnabled
    }
  }
  if (agentBubbleSideHintEl) {
    agentBubbleSideHintEl.textContent = bubbleEnabled
      ? '贴边时自动翻至另一侧'
      : '需先开启上方侧边气泡'
  }

  // 3) 观测智能体 → 审批由桌宠同意（DSH 因果关联）
  const dshOn = latestSources.dsh === true
  const anySourceOn = latestSources.dsh || latestSources.agy || latestSources.codex
  if (sourcesHintEl) {
    sourcesHintEl.textContent = anySourceOn
      ? '决定哪些来源驱动状态台与侧边气泡'
      : '已全部关闭，状态台与侧边气泡将不显示任务'
  }
  if (approvalRowEl) {
    approvalRowEl.classList.toggle('muted', !dshOn)
    approvalRowEl.dataset.linkState = dshOn ? 'active' : 'inactive'
  }
  if (approvalHintEl) {
    approvalHintEl.textContent = dshOn
      ? '仅作用于 DSH · 改动需重启 DSH'
      : 'DSH 观测已关闭（开启 DSH 后联动生效）'
  }
}

/**
 * 把主进程返回的状态画出来。
 * ⚠️ 控件的值必须用主进程规范化后的值回填，否则界面和真实设置会分叉。
 */
function paint(state) {
  if (!state) return
  versionEl.textContent = `v${state.appVersion}`
  const { scale = 1, opacity = 1, mirror = false, autoFace = true, gazeFollow = true } = state.settings?.appearance ?? {}
  scaleEl.value = String(scale)
  scaleValEl.textContent = fmtScale(scale)
  opacityEl.value = String(opacity)
  opacityValEl.textContent = fmtPercent(opacity)
  mirrorEl.checked = mirror === true
  autoFaceEl.checked = autoFace === true
  if (gazeFollowEl) gazeFollowEl.checked = gazeFollow === true

  const {
    clickInteraction = true,
    bubble = true,
    agentBubble = true,
    agentBubbleSide = 'auto',
    approvalViaPet = true,
    blush = true,
    autostart = false,
  } = state.settings?.behavior ?? {}
  clickInteractionEl.checked = clickInteraction === true
  bubbleTipEl.checked = bubble === true
  agentBubbleEl.checked = agentBubble === true
  approvalViaPetEl.checked = approvalViaPet === true
  blushEl.checked = blush === true
  autostartEl.checked = autostart === true

  if (agentBubbleSideEl) {
    for (const btn of agentBubbleSideEl.querySelectorAll('button[data-side]')) {
      btn.classList.toggle('active', btn.dataset.side === agentBubbleSide)
    }
  }

  const src = state.settings?.sources ?? {}
  latestSources = {
    dsh: src.dsh !== false,
    agy: src.agy !== false,
    codex: src.codex !== false,
  }
  if (sourceTogglesEl) {
    for (const btn of sourceTogglesEl.querySelectorAll('button[data-src]')) {
      btn.classList.toggle('on', latestSources[btn.dataset.src] === true)
    }
  }

  syncRelations()
  if (state.update) paintUpdate(state.update)
}

/** 底部提示条，1.6s 后恢复原文 */
let noteTimer = null
function flashNote(text) {
  noteEl.textContent = text
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => {
    noteEl.textContent = noteDefault
  }, 1600)
}

document.getElementById('done').addEventListener('click', () => api.close())
document.getElementById('close').addEventListener('click', () => api.close())

// ── 滑杆：防抖 120ms 写盘 ──────────────────────────────────────────
function wireSlider(input, valueEl, format, field, onDone) {
  let timer = null
  input.addEventListener('input', () => {
    const value = Number(input.value)
    valueEl.textContent = format(value)
    clearTimeout(timer)
    timer = setTimeout(async () => {
      try {
        paint(await api.patch({ appearance: { [field]: value } }))
        onDone?.()
      } catch (error) {
        flashNote(`保存失败：${error?.message ?? error}`)
      }
    }, 120)
  })
}

wireSlider(scaleEl, scaleValEl, fmtScale, 'scale', () => flashNote(`大小已调至 ${fmtScale(scaleEl.value)}`))
wireSlider(opacityEl, opacityValEl, fmtPercent, 'opacity', () => flashNote('不透明度已更新'))

// ── 开关：改动即写盘 + 回填 ────────────────────────────────────────
function wireToggle(input, group, field, onDone) {
  input.addEventListener('change', async () => {
    try {
      paint(await api.patch({ [group]: { [field]: input.checked } }))
      onDone?.()
    } catch (error) {
      flashNote(`保存失败：${error?.message ?? error}`)
    }
  })
}

wireToggle(mirrorEl, 'appearance', 'mirror', () => flashNote(mirrorEl.checked ? '已左右翻转' : '已恢复朝向'))
wireToggle(autoFaceEl, 'appearance', 'autoFace', () =>
  flashNote(autoFaceEl.checked ? '自动朝向已开启（已接管左右翻转）' : '自动朝向已关闭（可手动翻转）'),
)
if (gazeFollowEl) {
  wireToggle(gazeFollowEl, 'appearance', 'gazeFollow', () =>
    flashNote(gazeFollowEl.checked ? '视线追踪已开启（眼神 + 轻微转头）' : '视线追踪已关闭'),
  )
}
wireToggle(clickInteractionEl, 'behavior', 'clickInteraction', () =>
  flashNote(clickInteractionEl.checked ? '点击互动已开启' : '点击互动已关闭'),
)
wireToggle(bubbleTipEl, 'behavior', 'bubble', () =>
  flashNote(bubbleTipEl.checked ? '侧边台词气泡已开启' : '侧边台词气泡已关闭'),
)
wireToggle(agentBubbleEl, 'behavior', 'agentBubble', () =>
  flashNote(agentBubbleEl.checked ? '侧边智能体图标已开启' : '侧边智能体图标已关闭'),
)
wireToggle(blushEl, 'behavior', 'blush', () =>
  flashNote(blushEl.checked ? '腮红已开启' : '腮红已关闭'),
)
wireToggle(autostartEl, 'behavior', 'autostart', () =>
  flashNote(autostartEl.checked ? '已设为开机自动启动' : '已取消开机自动启动'),
)
wireToggle(approvalViaPetEl, 'behavior', 'approvalViaPet', () =>
  flashNote(
    approvalViaPetEl.checked
      ? '已保存：审批交给桌宠（重启 DSH 后生效）'
      : '已保存：审批交回 DSH（重启 DSH 后生效）',
  ),
)

// ── 侧边气泡位置三选一 ─────────────────────────────────────────────
agentBubbleSideEl?.addEventListener('click', async (event) => {
  if (!agentBubbleEl.checked) return
  const btn = event.target.closest('button[data-side]')
  if (!btn || btn.disabled) return
  const side = btn.dataset.side
  try {
    paint(await api.patch({ behavior: { agentBubbleSide: side } }))
    flashNote(`侧边气泡位置：${btn.textContent}`)
  } catch (error) {
    flashNote(`保存失败：${error?.message ?? error}`)
  }
})

// ── 多 Agent 观测来源微开关 ────────────────────────────────────────
sourceTogglesEl?.addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-src]')
  if (!btn) return
  const key = btn.dataset.src
  const next = !latestSources[key]
  try {
    paint(await api.patch({ sources: { [key]: next } }))
    flashNote(`${btn.textContent} 观测已${next ? '开启' : '关闭'}`)
  } catch (error) {
    flashNote(`保存失败：${error?.message ?? error}`)
  }
})

// ── 窗口回到屏幕中央 ───────────────────────────────────────────────
centerPetEl?.addEventListener('click', () => {
  api.centerPet?.()
  flashNote('已将昔涟移回当前屏幕中央')
})

// ── 检查更新 / 一键增量更新 / 发布页 ────────────────────────────────
updateBtnEl?.addEventListener('click', async () => {
  try {
    if (latestUpdate?.status === 'available' && latestUpdate.canAutoUpdate) {
      flashNote('开始下载增量更新包…')
      const next = await api.applyUpdate?.()
      if (next) paintUpdate(next)
    } else {
      api.dismissUpdateResult?.()
      const next = await api.checkUpdate?.()
      if (next) paintUpdate(next)
    }
  } catch (error) {
    flashNote(`更新操作失败：${error?.message ?? error}`)
  }
})

releaseBtnEl?.addEventListener('click', () => {
  api.openRelease?.()
  flashNote('已在浏览器打开发布页')
})

api.onUpdateState?.((uState) => paintUpdate(uState))

document.getElementById('reset').addEventListener('click', async () => {
  try {
    paint(await api.reset())
    flashNote('已恢复全部默认设置')
  } catch (error) {
    flashNote(`恢复默认失败：${error?.message ?? error}`)
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') api.close()
})

api
  .get()
  .then(paint)
  .catch((error) => {
    versionEl.textContent = '读取失败'
    flashNote(`读取设置失败：${error?.message ?? error}`)
  })
