/**
 * 昔涟桌宠 · 渲染端逻辑
 *
 * 关键点：
 *  1. 窗口默认点击穿透（setIgnoreMouseEvents(true, {forward:true})），
 *     鼠标移动仍会送到本页；这里用 **alpha 掩码** 判断是否落在不透明像素上，
 *     决定要不要让窗口接管鼠标 —— 避免透明区域挡住下层应用（PLAN.md §三 设计要点 2）。
 *  2. 拖动自己做：命中不透明像素后按 mousedown 进入拖拽，用 screenX/screenY 求增量，
 *     经 IPC 让主进程移动窗口（不用 -webkit-app-region，避免与命中测试打架）。
 *  3. 素材是占位图；状态用光环表达。换成 Live2D 时只需替换渲染层。
 *
 * 命名注意：桥接对象叫 window.xilianPet，**不能**叫 window.pet ——
 * HTML 里任何 id="pet" 的元素都会自动创建 window.pet，撞名会让本文件直接
 * SyntaxError 而完全不执行（实测踩过）。
 */

const api = window.xilianPet
const stage = document.getElementById('stage')
const canvas = document.getElementById('live2dCanvas')
const img = document.getElementById('petSprite')
const bubble = document.getElementById('bubble')
const bubbleText = document.getElementById('bubbleText')
// 原底部输入条（#composer）已**整个删除** —— 它压着裙摆和脚（实测重叠 28px），
// 派活/打断现在都在独立操作面板里（见 main.js 的 openMenuWindow）。
// 曾经这里有 #notice（通知条）与 #noticeText：按用户要求**整体删除**
//（2026-10-11："取消这个通知条功能"）→ 连带删掉提醒引擎、notice 帧、点击唤回 DSH。
// ⚠️ 曾经的 `#status`（右下角 SSE 连接小绿点）已按用户要求**挪进操作面板**
//（2026-10-05："把那个表示插件在线的小绿点整合到菜单里面去"）→ 见 menu.html 的「插件」一行
// 审批不在本窗口里画 —— 她头顶只有 ~87px 留白，放不下审批卡（必然遮住她）。
// 审批走**专用小窗**（main.js 的 openApprovalWindow），见 approval.js。

const ALPHA_THRESHOLD = 24

let alphaMap = null
let mapW = 0
let mapH = 0
/**
 * 掩码坐标系（= **画布的 CSS 尺寸**），给主进程做命中映射用。
 * ⚠️ 不能换算成窗口尺寸：实测窗口被系统撑到 820×804 时画布仍是 260×300，
 *    用窗口尺寸映射会把掩码拉伸铺满窗口 → "远离昔涟反而能拖、在她身上拖不动"。
 */
let mapCssW = 0
let mapCssH = 0
let interactive = null
let dragging = false
/** 拖拽期间给主进程续期的定时器（主进程有 6s 看门狗，见 main.js 的 DRAG_STALE_MS） */
let dragRenewTimer = null
let bubbleTimer = null
let latestSessionId = undefined
/** 用量视图：插件在状态帧里带（见 reducer 的 primaryTokens），右键时交给菜单小窗显示 */
let tokensView = null
/**
 * 行为开关（阶段 4，主进程推过来的）：
 * - clickInteraction=false：左键点她**不演分区效果**（摸头/墨镜/秋千弹）。拖拽、右键面板照常。
 * - bubble=false：不显示气泡提示（下一项接）。
 * 默认全开（和 settings.js 的 DEFAULT_SETTINGS 一致）；主进程启动时会补发一次。
 */
let behavior = { clickInteraction: true, bubble: true, blush: true }

// Live2D 是否成功接管。失败时保持 false → 用占位图 + 占位图的 alpha 掩码（验收项 A10 降级）
let live2dActive = false
let maskTimer = null

// live2d.js 是 ES 模块，由启动流程动态 import（见文件末尾）。
// 用动态 import 是刻意的：静态 import 一旦失败会连本文件都不执行，降级就没了。
// 命名上刻意**不叫** setState/fit 之类 —— 本文件已有同名函数。
let live2d = null

// ── alpha 掩码 ──────────────────────────────────────────────────────
// Live2D 接管时从 WebGL 画布取样（模型会形变，不能用原始纹理当掩码）；
// 降级时用占位 <img>。两者共用同一套掩码结构。
// 取样实现放在 live2d.js（readAlpha），避免两处各写一份 drawImage 逻辑。
function maskSource() {
  return live2dActive ? canvas : img
}

/**
 * 把掩码降采样后交给主进程做命中测试。
 *
 * 为什么要降采样：主进程每 16ms 查一次，掩码只需"够用"。
 * 520×600 全量送是 31 万字节 × 每秒 4 次 ≈ 1.2MB/s，降 4 倍后只剩 ~78KB/s。
 * 取块内**最大值**而不是平均值 —— 宁可判成不透明，也不能漏掉细小的可点区域
 * （比如发梢、绳子的细线）。
 */
/**
 * 当前「可见且需要接住鼠标」的 UI 区域（CSS px，相对视口）。
 *
 * 为什么要送给主进程：点击穿透的判定**在主进程**（见 main.js 顶部 —— 绕开 Electron 在
 * Windows 上的鼠标转发 bug），而主进程手上只有 Live2D 的 alpha 掩码，
 * **它不知道输入条 / 气泡这些 HTML 控件**。
 * 于是"控件在、但角色轮廓没盖住"的位置会被判成透明 → 穿透 → 按钮点不动。
 * 实测症状：输入条右侧的「打断」点不到（那儿没有角色像素），
 * 而「派活」恰好压在角色上所以能点 —— 很迷惑人。
 */
function visibleUiRects() {
  const rects = []
  // 通知条（#notice）已整体删除（2026-10-11），现在**没有任何**能接住点击的 HTML 控件：
  // 气泡是 pointer-events:none 的被动展示，把它算进来会在它覆盖的区域形成一个
  // "点了没反应、也不穿透"的死区。所以这里刻意返回空数组 —— **保留函数**是因为
  // 主进程的命中协议要收这个字段（将来再加可点控件时，往这里 push 就行）。
  return rects
}

function publishMask() {
  if (!alphaMap || !mapW || !mapH) return
  const step = Math.max(1, Math.ceil(Math.max(mapW, mapH) / 160))
  const w = Math.floor(mapW / step)
  const h = Math.floor(mapH / step)
  if (w < 1 || h < 1) return
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let max = 0
      for (let dy = 0; dy < step; dy++) {
        const sy = y * step + dy
        if (sy >= mapH) break
        const row = sy * mapW
        for (let dx = 0; dx < step; dx++) {
          const sx = x * step + dx
          if (sx >= mapW) break
          const a = alphaMap[row + sx]
          if (a > max) max = a
        }
      }
      out[y * w + x] = max
    }
  }
  // ⚠️ 映射基准必须是**画布的 CSS 尺寸**，不是 `window.innerWidth`，更不是窗口 bounds。
  //    掩码是从画布（`mapW×mapH` = 设备像素，实测 390×450）降采样来的，
  //    所以它的坐标系就是画布的 CSS 尺寸（390/1.5 = 260×300）。
  //    实测某台机器上窗口被系统从 261×301 撑到 820×804，**连 innerWidth 都跟着胀**，
  //    而画布始终是 260×300（构图日志里那个"舞台"没变过）——
  //    用前两者映射都会错位（一次算出 155÷675×130=29，一次 117÷820×130=18，
  //    正确答案都是 58），只有用画布尺寸才对，而且画布不随窗口胀大而变 ✓
  // ⚠️ 映射基准 = **画布的 CSS 尺寸**（mapCssW/mapCssH），不是 window.innerWidth、更不是窗口 bounds。
  //    掩码是从画布的设备像素降采样来的，坐标系跟着画布走。
  //    实测某台机器窗口被系统从 261×301 撑到 820×804、连 innerWidth 都跟着胀，
  //    而画布始终 260×300（构图日志里的"舞台"没变过）——
  //    用前两者映射都错位（算出来是 29 和 18，正确答案是 58），只有画布尺寸对 ✓
  api.sendMask(w, h, out, visibleUiRects(), { w: mapCssW || mapW, h: mapCssH || mapH })
}

async function buildAlphaMap() {
  if (live2dActive) {
    const shot = live2d?.readAlpha?.()
    if (!shot) return
    mapW = shot.width
    mapH = shot.height
    // 画布的 CSS 尺寸（= 掩码坐标系）；readAlpha 一并给出，退化时用设备像素兜底
    mapCssW = shot.cssWidth || shot.width
    mapCssH = shot.cssHeight || shot.height
    alphaMap = shot.alpha
    publishMask()
    return
  }

  await img.decode()
  const w = img.naturalWidth
  const h = img.naturalHeight
  if (!w || !h) return

  const scratch = document.createElement('canvas')
  scratch.width = w
  scratch.height = h
  const context = scratch.getContext('2d', { willReadFrequently: true })
  context.clearRect(0, 0, w, h)
  context.drawImage(img, 0, 0)

  const { data } = context.getImageData(0, 0, w, h)
  mapW = w
  mapH = h
  alphaMap = new Uint8Array(mapW * mapH)
  for (let i = 0; i < alphaMap.length; i++) alphaMap[i] = data[i * 4 + 3]
  publishMask()
}

function overOpaquePixel(clientX, clientY) {
  if (alphaMap === null) return false
  const rect = maskSource().getBoundingClientRect()
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return false
  const u = Math.floor(((clientX - rect.left) / rect.width) * mapW)
  const v = Math.floor(((clientY - rect.top) / rect.height) * mapH)
  if (u < 0 || v < 0 || u >= mapW || v >= mapH) return false
  return alphaMap[v * mapW + u] > ALPHA_THRESHOLD
}

/**
 * 掩码里的**不透明范围**，换算成窗口 CSS 像素。
 *
 * 用途：只给**调试**用 —— `PET_ZONE_DEBUG=1` 时画内容框、做部件普查/翅膀剖线，
 * 让人把"框"和画面核对起来。
 *
 * ⚠️ 它**不再参与点击判定**。历史教训：上一版拿它去"自标定"顶点换算（`unitMapper`），
 * 虽然碰巧能对，但那是启发式；正确做法是**按库的公式**换算
 * （见 `hit-test.js` 的 `rawToLocal` 与 docs/接手复核报告.md §2）✓
 */
function contentBox() {
  if (alphaMap === null) return null
  const rect = maskSource().getBoundingClientRect()
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (let v = 0; v < mapH; v++) {
    for (let u = 0; u < mapW; u++) {
      if (alphaMap[v * mapW + u] <= ALPHA_THRESHOLD) continue
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
    }
  }
  if (!(maxU >= minU) || !(maxV >= minV)) return null
  const sx = rect.width / mapW
  const sy = rect.height / mapH
  return {
    left: rect.left + minU * sx,
    top: rect.top + minV * sy,
    // +1：把最后一个不透明格子自身的宽度也算进去
    width: (maxU - minU + 1) * sx,
    height: (maxV - minV + 1) * sy,
  }
}

function insideRect(el, clientX, clientY) {
  if (el.hidden) return false
  const r = el.getBoundingClientRect()
  return clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom
}

/** 只有「落在不透明像素上」或「悬停在 UI 控件上」时才接管鼠标，其余保持穿透 */
function shouldBeInteractive(clientX, clientY) {
  if (overOpaquePixel(clientX, clientY)) return true
  return insideRect(bubble, clientX, clientY)
}

/**
 * 只负责光标样式。
 *
 * ⚠️ **不再**通过 IPC 切换点击穿透 —— 那件事已交给主进程轮询光标。
 * 原因见 main.js 顶部：Electron 在 Windows 上的鼠标转发（forward:true）是已知 bug，
 * 一旦有别的窗口进前台，转发就会停 → 渲染端收不到 mousemove → 窗口永远卡在穿透状态。
 */
function updateCursor(next) {
  if (next === interactive) return
  interactive = next
  document.body.style.cursor = next ? 'grab' : 'default'
}

// ── 鼠标：命中测试 + 拖拽 + 点击 ───────────────────────────────────
// ⚠️ 「点」和「拖」必须分开判 —— 以前是 mousedown 无条件 `dragging = true`，
// 于是 mouseup 里的 `if (!dragging)` 永远不成立，**单击清未读从来没生效过**。
// 现在的判据：按下后位移不超过 CLICK_SLOP_PX 就算"点击"。
const CLICK_SLOP_PX = 4
let pressX = 0
let pressY = 0
let movedFar = false

window.addEventListener(
  'mousemove',
  (event) => {
    if (dragging) {
      if (Math.abs(event.screenX - pressX) > CLICK_SLOP_PX || Math.abs(event.screenY - pressY) > CLICK_SLOP_PX) {
        movedFar = true
      }
      // ⚠️ 这里**刻意不自己算位移**（2026-11-22）：
      //    原来用 event.screenX/screenY 求增量再交给主进程 setPosition，
      //    在混合 DPI（笔记本内屏 + 外接屏缩放不同）下外接屏上会"不跟手"
      //    —— 两个量不在同一坐标系，增量会累积成漂移。
      //    现在位移完全由主进程用 DIP 的 getCursorScreenPoint + setPosition 绝对定位驱动；
      //    这里只发一个"鼠标动了"的信号，让主进程借事件频率立刻更新（别被 16ms 轮询节流）。
      api.dragTick?.()
      return
    }
    updateCursor(shouldBeInteractive(event.clientX, event.clientY))
  },
  { passive: true },
)

window.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return // 右键留给菜单小窗，不参与拖拽
  // ⚠️ 这里**故意不再**用 shouldBeInteractive() 复核一遍 —— 实测它吞掉了 **9.5% 的按下**
  //    （476 次按下 / 45 次"松手时并不在拖拽态"）。原因：两边判据不等价：
  //      · 主进程：4×4 取最大值的**降采样**掩码（每格覆盖 ~2 CSS px，偏宽松）
  //      · 这里  ：**全分辨率逐像素**查（抗锯齿/半透明边缘判不过）
  //    于是边缘处主进程放行、这里否决 → 按下被静默丢掉（没有拖拽、也没有分区反应）。
  //    而事件能送到这里，本身就说明**主进程已判定此处可交互**（否则
  //    setIgnoreMouseEvents(true) 会让事件直接穿透到桌面，我们根本收不到）—— 它才是权威。
  //    真按在空白处也无害：松手时 movedFar=false，照常走分区判定，没分区就没反应 ✓
  dragging = true
  movedFar = false
  // 告诉主进程进入拖拽态：拖拽期间它会让窗口一直保持可交互，
  // 否则鼠标快速移出角色（超出不透明区域）的那一瞬间窗口就会变回穿透，拖拽被"甩掉"。
  // （按下就先告诉它，是为了保住拖拽手感；是不是"点击"稍后用 movedFar 判。）
  api.setDragging(true)
  // 拖拽期间每 2s 续期一次：主进程有 6s 看门狗，丢一次 mouseup（松手在窗口外）
  // 或渲染端卡死都不会让窗口永久卡在"吞掉所有点击"的状态。
  if (dragRenewTimer === null) {
    dragRenewTimer = setInterval(() => {
      if (!dragging) {
        clearInterval(dragRenewTimer)
        dragRenewTimer = null
        return
      }
      api.setDragging(true)
    }, 2000)
  }
  pressX = event.screenX
  pressY = event.screenY
  // 诊断：拖拽链路很短但容易在某一步静默断掉（实测"松手无动作"就是这样），
  // 所以三个关键点各记一行 —— 一次交互 3 行，代价很小、排查价值很高。
  api.log(`[拖动] 按下 screen=(${event.screenX},${event.screenY})`)
  if (!live2dActive) img.classList.add('squish')
  document.body.style.cursor = 'grabbing'
})

/**
 * 左键分区互动 —— 每区配什么效果。
 *
 * 用户 2026-10-05 定的三区：**点脸 → 墨镜**、**点头顶 → 惊喜**、**点秋千 → 弹一下**。
 * 判定完全交给 `live2d.hitPart()`（部件级：cdi3 的具名部件 + 画层三角形 + renderOrder z 序，
 * 详见 live2d.js 的 `PART_ZONES` 与 `hit-test.js` 的 `pickPartAt`）——
 * 这里只负责"哪个区给什么反应"。
 *
 * ⚠️ 只允许**表情**与**整体物理小动作**两类手段（用户 2026-10-05 选），
 *    所以没有 Scene 动作、没有台词气泡、没有系统动作 ✓
 */
const ZONE_EFFECTS = {
  // 脸 → 墨镜。给 2 秒：戴上去要看得清，但也不能一直戴着（那是"状态"不是"反应"）
  face: () => live2d?.pokeExpression('sunglasses', 2000),
  // 头顶（**只有** 头饰 / 头发 / 背饰）→ **"舒服得闭上眼 + 轻轻歪头"**（用户 2026-10-05 选的 ⑤）
  // ⚠️ 这里**刻意不用现成表情**：`surprise` 实测几乎看不出来（只把瞳孔高光换成星星），
  //    语义上也错（"被摸头"是亲昵，不是吓一跳）；`happy` 则被 `done`（干完活）占着会撞脸。
  //    改成临时参数覆盖（眼睑 `{to}` 到 `EYE_CLOSED_OPEN` = 闭到底、`ParamAngleZ` 叠加 -16°），
  //    参数表在 `motion-policy.js` 的 `HEAD_PAT`，有自测 ✓
  //    ⚠️ 2026-10-11 修过一次：原来是 `to: 0.25`（只闭 75%），用户实测"眼睛没有完全闭上"。
  head: () => live2d?.patHead(),
  // 秋千 → 弹一下（用户："像被手指弹了似的"）
  swing: () => live2d?.flick('light'),
}

/**
 * 秋千连点计数（用户 2026-10-05 定：**3 秒内点秋千超过 5 次就出晕**）。
 * 窗口是**固定**的，从"首次点击"起算 3s —— 逻辑在 `motion-policy.js`（纯函数，可自测）。
 * 惰性初始化：`live2d` 模块是动态 import 的，可能失败。
 */
let swingComboState = null

/**
 * 主进程放弃了拖拽态（看门狗判"卡住" / 失焦超时）→ **必须同步清零本地的 dragging**。
 * 不同步的话两边状态分叉：主进程已恢复"按掩码判穿透"，而这里还以为在拖，
 * 于是她要么在松开鼠标后继续跟着鼠标跑，要么反过来怎么拖都不动
 * —— 用户报的"一开始能拖、后面突然拖不动"就出在这条链上。
 */
api.onDragCancel?.((reason) => {
  if (!dragging) return
  dragging = false
  movedFar = false
  if (dragRenewTimer !== null) {
    clearInterval(dragRenewTimer)
    dragRenewTimer = null
  }
  document.body.style.cursor = 'grab'
  api.log(`[拖动] 主进程取消了拖拽态（${reason}）→ 本地同步复位`)
})

window.addEventListener('mouseup', (event) => {
  if (!dragging) {
    api.log('[拖动] 松手时并不在拖拽态（mousedown 没接上？）')
    return
  }
  dragging = false
  api.setDragging(false)
  if (dragRenewTimer !== null) {
    clearInterval(dragRenewTimer)
    dragRenewTimer = null
  }
  if (!live2dActive) img.classList.remove('squish')
  document.body.style.cursor = 'grab'
  api.log(`[拖动] 松手 movedFar=${movedFar}`)
  if (movedFar) {
    // 拖完松手 → **秋千余摆 + 眨一下眼**（用户选了"秋千余摆 + 看你一眼"的组合）。
    // ⚠️ 刻意不是"整体弹一下"：那是"被戳"的反应，搬动之后的自然反应是**余摆**——
    //    她本来就坐在秋千上，被挪了位置之后秋千轻轻晃几下再停 ✓
    // ✅ 已定稿（用户验收："眼睛会眨，两个秋千部件会小幅度上下晃动……挺好的"）
    live2d?.flick('settle')
    live2d?.blink()
    return
  }
  // ── 左键分区互动 ───────────────────────────────────────────────
  // 判定交给部件级命中测试；这一行日志是故意的：排查"点了没反应"时，
  // 看日志就知道是"没命中任何分区"还是"命中了但那个区还没配效果" ✓
  const hit = live2d?.hitPart?.(event.clientX, event.clientY) ?? null
  api.log(
    `[点击] (${Math.round(event.clientX)},${Math.round(event.clientY)}) → ` +
      (hit ? `${hit.partName}（${hit.zone}）` : '无分区'),
  )
  // 行为开关：点击互动关掉后**不演任何分区效果**（拖拽在上面已经处理完，右键面板是另一条链路）
  if (behavior.clickInteraction === false) {
    api.log('[点击] 点击互动已关闭 → 不演分区效果（拖拽/右键面板不受影响）')
    return
  }
  if (hit && ZONE_EFFECTS[hit.zone]) {
    ZONE_EFFECTS[hit.zone]()
    // 秋千：照常"弹一下"，另外数连点 —— 固定窗口内第 6 次 → 出晕（spiral）
    if (hit.zone === 'swing' && typeof live2d?.swingComboClick === 'function') {
      swingComboState = swingComboState ?? live2d.createSwingCombo()
      const r = live2d.swingComboClick(swingComboState, performance.now())
      swingComboState = r.state
      api.log(`[点击] 秋千连点 第 ${r.count} 次${r.dizzy ? '（3s 内超过 5 次）→ 出晕' : ''}`)
      if (r.dizzy) live2d.pokeExpression('spiral', 1500)
    }
    return
  }
  // 未配区的部件（身体 / 手 / 腿 / 裙摆 / 后裙 / 两侧发 / 后发）→ **什么都不做**。
  // 这是刻意的：行为可预测、不会误触；不再有"清未读"这层副作用 ✓
})

// ── 操作面板（独立小窗）─────────────────────────────────────────────
// 面板是**独立窗口**（main.js 的 openMenuWindow），不在本窗口里画 ——
// 她本体占满 260×300，画在里面必然遮住她；原来的底部输入条就压着她的裙摆和脚（实测重叠 28px），
// 所以那条输入条**整个删掉了**，操作全搬到面板里。
// 这边只负责：请求弹出面板、把气泡提示显示出来。

// 右键昔涟 → 弹面板 + 问号表情。
// 注意 mousedown 里已按 `event.button !== 0` 挡掉右键，所以右键不会触发拖拽。
window.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if (!overOpaquePixel(event.clientX, event.clientY)) return
  live2d?.pokeExpression('question', 3900) // "你想干嘛？"
  openPanel()
})

// 双击她 = **不做任何事**（用户要求去掉"双击唤起面板"）。
// 双击的事件序列是 click, click, dblclick —— 单击仍然是"清未读"。

// 面板执行完动作后的提示，走气泡显示（派活/打断都在主进程执行，那边回报过来）
api.onBubble((text) => showBubble(text))

/** 请求弹出操作面板（**只有右键这一条路** —— 双击已按用户要求去掉） */
function openPanel() {
  api
    .openMenu({ tokens: tokensView })
    .then((result) => api.log(`操作面板：${result?.ok ? '已弹出' : JSON.stringify(result)}`))
    .catch((error) => api.log(`操作面板打开失败：${error?.message ?? error}`))
}

// 审批卡已移到**专用小窗**（approval.html/js）—— 本窗口里画必然遮住她。
// 审批帧由主进程直接处理（见 main.js 的 handleApprovalFrame），本窗口不再参与。

// ── UI 状态 ─────────────────────────────────────────────────────────
function setState(state) {
  // （原来这里会把状态写到 #halo 上做光晕配色；光晕已按用户要求去掉。）
  // 转发给 Live2D。内部做了去重，同一状态重复推送不会重复触发。
  // 注意 live2d 可能还是 null（模块加载中或加载失败），所以用可选链。
  try {
    live2d?.setState(state)
  } catch (error) {
    api.log(`Live2D 状态切换失败：${error.message}`)
  }
}

/**
 * ⚠️ 2026-10-05：**未读功能整体移除**（用户："把未读功能去除"）。
 *    删掉了 `setBadge()` / `markRead()` / `+N` 背板 / 单击清未读，
 *    以及插件侧的 `unread` 统计与 `POST /read` 路由。
 *    现在单击只做**分区互动**（点秋千 = 弹一下），没有"清未读"这层副作用 ✓
 */

/**
 * 气泡正文：一行一个 `.bline`（工作时的气泡每行前面还有一支羽毛笔，见下面的 showActivityBubble）。
 * 用 DOM 一行行搭，不用 innerHTML —— 文案之后可能来自别处，别把标签注入当默认。
 */
function setBubbleRows(text, { quill = false } = {}) {
  const rows = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  bubbleText.replaceChildren()
  for (const line of rows) {
    const row = document.createElement('div')
    row.className = 'bline'
    if (quill) {
      const mark = document.createElement('span')
      mark.className = 'bq'
      // 「笔 + 笔迹」循环动画的 DOM 结构（纯 SVG/CSS，模板在 bubble-lines.js 里）。
      // 拿到模板就插进去；拿不到（模块没加载）就退化成空的 .bq（气泡只剩文字，不会崩）。
      const quillRow = window.XL_BUBBLE_LINES?.QUILL_ROW_HTML
      if (typeof quillRow === 'string' && quillRow !== '') mark.innerHTML = quillRow // 静态常量，无用户输入
      row.append(mark)
    }
    const span = document.createElement('span')
    span.className = 'bt'
    span.textContent = line
    row.append(span)
    bubbleText.append(row)
  }
}

function showBubble(text, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return
  // 行为开关：气泡提示关掉后不弹（设置窗「气泡与互动 · 侧边台词气泡」）
  if (behavior.bubble === false) {
    api.log(`[气泡] 已关闭 → 不显示：「${text.slice(0, 30)}」`)
    return
  }
  if (typeof api.showTextBubble === 'function') {
    // 优先走主进程侧边独立小窗（不遮头顶、随桌宠缩放、自动避让 Agent 琉璃水泡）
    bubble.hidden = true
    api.showTextBubble({ text, quill: options.quill === true })
  } else {
    setBubbleRows(text, options)
    bubble.hidden = false
  }
  clearTimeout(bubbleTimer)
  bubbleTimer = setTimeout(() => {
    bubble.hidden = true
    api.hideTextBubble?.()
  }, 6000)
  api.log(`[气泡] 显示：${text.slice(0, 30)}`)
}

/**
 * 「工作时」的气泡：用 `bubble-lines.js` 里那 6 句（用户 2026-11-08 给的文本）轮换，
 * 每句前面加一支倾斜的羽毛笔。
 *
 * ⚠️ 轮换有**最小间隔**：活动帧（activity）可能连着来，没有节流就会在一秒内把 6 句刷完，
 *    看起来像闪屏。间隔内重复显示当前这句（顺便把自动隐藏的计时器续上）。
 * ⚠️ 模块没加载出来（理论上不会）就退回插件给的原文 —— 宁可少个图标，也别把状态说没了。
 */
let bubbleLineIndex = -1
let bubbleLineAt = 0
const BUBBLE_LINE_MIN_MS = 1200

function showActivityBubble(originalText) {
  const lines = window.XL_BUBBLE_LINES
  if (lines === undefined || lines === null) {
    showBubble(originalText)
    return
  }
  const now = Date.now()
  if (now - bubbleLineAt >= BUBBLE_LINE_MIN_MS) {
    bubbleLineIndex = lines.nextBubbleLine(bubbleLineIndex).index
    bubbleLineAt = now
  }
  showBubble(lines.BUBBLE_LINES[bubbleLineIndex] ?? originalText, { quill: true })
}

// ── A7 主动提醒（通知条）已**整体删除** ─────────────────────────────
// 2026-10-11 用户："取消这个通知条功能"。删掉的是这一整块 `showNotice()` / `hideNotice()`
// 与"点击通知 → 把 DSH 唤到前台"的监听器。
// 说明：它当时其实只显示审批积压 / 久坐 / 花销三类提醒（`reducer.js` 里那几个
// `notice: 'approval' / 'error' / 'turn-completed'` 帧因为不带 `text`，早就在
// `showNotice()` 第一行被丢弃了），所以删掉它**没有丢任何别的可见信息**：
// 审批有自己的小窗、出错会切成出错表情 + 气泡里写"出错了"。

// ── 与主进程的帧通道 ────────────────────────────────────────────────
// ⚠️ 插件（SSE）连接状态的小绿点**已从本窗口移除**（用户 2026-10-05：
//    "把那个表示插件在线的小绿点整合到菜单里面去"）→ 现在显示在操作面板里。
// 这里只把状态记进日志（排查"面板显示未连接"时，宠物这边的日志能对上时间）。
api.onLink((link) => {
  api.log(`插件连接：${link.connected ? '已连接' : '未连接'}${link.error ? `（${link.error}）` : ''}`)
})

api.onFrame((frame) => {
  // 任何一帧只要带了主会话 id 就记住它。
  // 为什么不能只在 snapshot 里学：DSH 刚重启时 /state 是空的，窗口可能"先连上、会话后出现"，
  // 那样 snapshot 里没有会话、sessionId 会一直是 undefined → 派活 503。
  // 主会话由插件算（以最近活跃为准），这里只管记住。
  if (typeof frame.primarySessionId === 'string' && frame.primarySessionId !== '') {
    latestSessionId = frame.primarySessionId
  }
  // 用量视图（右键时交给菜单小窗）。状态帧也带 —— 这样数字是新鲜的，
  // 而不是停在 SSE 连接那一刻的 snapshot。
  if (frame.tokens !== undefined) tokensView = frame.tokens
  switch (frame.type) {
    case 'hello':
      api.log(`hello protocol=${frame.protocol}`)
      break
    case 'snapshot':
      setState(frame.state)
      break
    case 'state':
      setState(frame.state)
      break
    // approval / approval-resolved 帧由**主进程**处理（handleApprovalFrame → 审批专用小窗），
    // 本窗口刻意不显示任何审批 UI：她头顶只有 ~87px 留白，放不下，必然遮住她。
    case 'activity':
      // 活动摘要原本是「执行了命令」这类；按用户要求换成 6 句轮换文案 + 羽毛笔，
      // 原文不再上屏（仍在插件侧、日志里可查）。实现见 showActivityBubble()。
      showActivityBubble(frame.text)
      break
    case 'stream':
      // 老的逐字流：插件默认已不再推（bubbleMode: 'activity'），保留分支以防切回
      if (frame.sessionId !== undefined) latestSessionId = frame.sessionId
      showBubble(frame.text)
      break
    case 'control':
      api.log(`control ${frame.action} ok=${frame.ok}`)
      break
    default:
      api.log(`未识别的帧：${JSON.stringify(frame).slice(0, 160)}`)
  }
})

// ── 启动 ────────────────────────────────────────────────────────────
/**
 * 告诉主进程"可以显示窗口了"。
 *
 * 主进程会一直等到这个信号 —— 否则会先按保底尺寸显示，约 3 秒后构图测完再跳一下
 * （用户实测报的"打开一会突然变大"）。所以这里必须保证**任何路径都会发**，
 * 包括 Live2D 失败降级成占位图的情况。
 */
let fitReadySent = false
function signalFitReady() {
  if (fitReadySent) return
  fitReadySent = true
  api.fitReady()
}

/** 尝试用 Live2D 接管；任何一步失败都返回 false → 保持占位图（验收项 A10 降级） */
async function startLive2D() {
  if (!live2d) {
    api.log('Live2D 模块不可用 → 使用占位形象')
    return false
  }
  const info = await api.modelInfo()
  api.log(`模型信息 ${JSON.stringify(info)}`)
  if (!info?.exists || !info.url) {
    api.log('模型文件不存在 → 使用占位形象（A10 降级）')
    return false
  }

  // 构图缓存（按模型分开存）：有就直接套用，省掉现场测量
  const cachedFit = await api.fitCacheGet(info.url).catch(() => null)
  if (cachedFit) api.log(`找到构图缓存 ${Math.round(cachedFit.w)}×${Math.round(cachedFit.h)}`)

  await live2d.init({
    canvas,
    modelUrl: info.url,
    log: (message) => api.log(`[live2d] ${message}`),
    forceMotion: info.forceMotion,
    sampleMs: info.sampleMs,
    handDebug: info.handDebug,
    qmarkTrace: info.qmarkTrace,
    cachedFit,
    onFitReady: (box, fromCache) => {
      if (!fromCache && box) {
        api.fitCacheSet(info.url, box).catch(() => {})
        api.log(`构图测量完成，已缓存 ${Math.round(box.w)}×${Math.round(box.h)}`)
      }
      signalFitReady()
    },
  })

  // 精确捕捉动作关键帧：从**动作开始**（= init 返回）算起，
  // 而不是从窗口 ready 算起（那会差 1~3 秒且不稳定，实测踩不到高光时刻）。
  if (info.snapshotAtMs > 0) {
    setTimeout(() => {
      api.log(`到达动作 ${info.snapshotAtMs}ms，请求截图`)
      api.snapshotNow()
    }, info.snapshotAtMs)
  }
  // 调试用：把"有交互区"的部件框画在窗口上（PET_ZONE_DEBUG=1），和画面核对用。
  // ⚠️ 命中判定走的是**三角形**，这里画的是包围盒 —— 只是给人看的。
  //    框要是和她的头发/脸对不上，就说明坐标变换错了（这是这套判定唯一的风险点）。
  if (info.zoneDebug) {
    const overlay = document.createElement('canvas')
    const dpr = 2
    overlay.width = window.innerWidth * dpr
    overlay.height = window.innerHeight * dpr
    overlay.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9'
    document.body.append(overlay)
    const ctx = overlay.getContext('2d')
    const COLORS = { face: '#ff3b6b', head: '#3b8cff', swing: '#ffd23b' }
    let logged = false
    const paint = () => {
      ctx.clearRect(0, 0, overlay.width, overlay.height)
      ctx.lineWidth = 2
      ctx.font = 'bold 12px sans-serif'
      const boxes = live2d?.debugZoneBoxes?.() ?? []
      for (const b of boxes) {
        const color = COLORS[b.zone] ?? '#fff'
        ctx.strokeStyle = color
        ctx.fillStyle = color
        ctx.strokeRect(b.x * dpr, b.y * dpr, b.w * dpr, b.h * dpr)
        ctx.fillText(b.partName, b.x * dpr + 3, b.y * dpr + 13)
      }
      if (!logged && boxes.length > 0) {
        logged = true
        api.log(`[分区调试] ${boxes.map((b) => `${b.partName}(${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}×${Math.round(b.h)})`).join('　')}`)
        // 端到端自检：取每个部件框的中心点，看**命中测试**实际返回哪个区。
        // 框只是画出来给人看的，真正决定行为的是 hitPart ✓ 这一步把整条链路验掉。
        const probes = boxes.map((b) => {
          const hit = live2d?.hitPart?.(b.x + b.w / 2, b.y + b.h / 2)
          return `${b.partName}→${hit ? hit.zone : 'miss'}`
        })
        api.log(`[分区调试] 中心点命中自检：${probes.join('　')}`)

        // ── 部件普查 ────────────────────────────────────────────
        // 用户："重新梳理一遍各个部件" —— 之前我一直在**猜**哪个部件是哪块 ✗
        // 这张普查把每个部件在窗口里的**实际可见范围**测出来：
        //   占多少格（8px 一格）、包围盒、最前面/最后面的画层 z 序
        // 再配一张"字母地图"，就能把"名字 ↔ 她身上哪一块"对上 ✓
        const step = 8
        const parts = new Map()
        const cellPart = []
        for (let y = 0; y < window.innerHeight; y += step) {
          const row = []
          for (let x = 0; x < window.innerWidth; x += step) {
            const px = x + step / 2
            const py = y + step / 2
            const raw = live2d?.debugFrontPartName?.(px, py)
            row.push(raw ?? null)
            if (!raw) continue
            const e = parts.get(raw.partName) ?? {
              cells: 0,
              minX: Infinity,
              minY: Infinity,
              maxX: -Infinity,
              maxY: -Infinity,
              minD: Infinity,
              maxD: -Infinity,
              zone: raw.zone,
            }
            e.cells++
            e.minX = Math.min(e.minX, px)
            e.maxX = Math.max(e.maxX, px)
            e.minY = Math.min(e.minY, py)
            e.maxY = Math.max(e.maxY, py)
            e.minD = Math.min(e.minD, raw.drawable)
            e.maxD = Math.max(e.maxD, raw.drawable)
            parts.set(raw.partName, e)
          }
          cellPart.push(row)
        }
        const ranked = [...parts.entries()].sort((a, b) => b[1].cells - a[1].cells)
        const letterOf = new Map()
        const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
        ranked.forEach(([name], idx) => letterOf.set(name, ALPHA[idx] ?? '?'))
        api.log(`[部件普查] 窗口 ${window.innerWidth}×${window.innerHeight}，每格 ${step}px；只统计**看得见的**（最前面那个部件）`)
        for (const [name, e] of ranked) {
          api.log(
            `[部件普查] ${letterOf.get(name)} ${name.padEnd(6)} ${String(e.cells).padStart(3)}格 ` +
              `x ${Math.round(e.minX)}..${Math.round(e.maxX)} y ${Math.round(e.minY)}..${Math.round(e.maxY)} ` +
              `z ${e.minD}..${e.maxD}${e.zone ? `  → 区=${e.zone}` : ''}`,
          )
        }
        api.log('[部件普查] 字母地图（= 该格最前面的部件）')
        for (const row of cellPart) {
          api.log(`[部件普查] ${row.map((r) => (r ? letterOf.get(r.partName) : ' ')).join('')}`)
        }

        // ── 翅膀剖线 ────────────────────────────────────────────
        // 用户："秋千的判定还是错的，靠下的部分一直都点不到"
        // ⇒ 在左右两侧翅膀各取一条**竖线**，从上到下逐点看命中的是哪个部件。
        //    这样一眼就能看出"翅膀下半部分归谁"，不用再猜 ✓
        const box = contentBox()
        if (box) {
          // 单条剖线会漏（实测 x=46 那条只有上半段命中），所以横向多取几条
          for (const ratio of [0.08, 0.14, 0.2, 0.26, 0.32, 0.68, 0.74, 0.8, 0.86, 0.92]) {
            const colX = box.left + box.width * ratio
            const seq = []
            for (let y = box.top; y < box.top + box.height; y += 6) {
              const raw = live2d?.debugFrontPartName?.(colX, y)
              seq.push(raw ? raw.partName : '·')
            }
            const runs = []
            for (const s of seq) {
              const last = runs[runs.length - 1]
              if (last && last.name === s) last.n++
              else runs.push({ name: s, n: 1 })
            }
            api.log(
              `[翅膀剖线] x=${String(Math.round(colX)).padStart(3)}(${Math.round(ratio * 100)}%) 上→下：` +
                runs.map((r) => `${r.name}×${r.n}`).join(' → '),
            )
          }
        }
        // ── 对账：模型**全部**部件 vs 我方的名字表 ────────────────
        // 用户质疑"部件名不可信"这个说法（"我认为是你从一开始就理解错了"）——
        // 那就把两边摆出来：模型运行时返回的 id 是什么、我方表里配的名字是什么、
        // 以及它实际渲染在哪（格数 + 位置）。
        const all = live2d?.debugAllParts?.() ?? []
        api.log(`[部件对账] 模型报告 ${all.length} 个部件（index / 模型返回的 id / 我方表里的名字 / 实测可见格数）`)
        for (const p of all) {
          const e = parts.get(p.name)
          api.log(
            `[部件对账] ${String(p.index).padStart(2)} ${String(p.id).padEnd(10)} ${String(p.name).padEnd(8)} ` +
              (e ? `${String(e.cells).padStart(3)}格 x ${Math.round(e.minX)}..${Math.round(e.maxX)} y ${Math.round(e.minY)}..${Math.round(e.maxY)}` : '（从没在最前面）'),
          )
        }
      }
      requestAnimationFrame(paint)
    }
    paint()
  }

  // 调试用：反复弹她（PET_FORCE_FLICK=1）——
  // 核对"被弹"的效果，不必真的用鼠标去点秋千。
  // ⚠️ 刻意**反复弹**（600ms 一次、每 700ms 一发）：裁剪时机很难对准，
  //    连发才能保证随便抓一帧都能落在振荡里（踩过：抓帧总在弹完之后）。
  if (info.forceFlick) {
    setInterval(() => {
      live2d?.flick('light')
    }, 700)
  }
  // 调试用：启动后自动弹出操作面板（PET_FORCE_MENU=1），配合 PET_SNAPSHOT_MENU 拍面板。
  // 刻意等到 2.5s：要等 SSE 连上并收到带 tokens 的状态帧，拍出来才有真实数字。
  if (info.forceMenu) {
    setTimeout(() => {
      api.log('调试模式：自动弹出操作面板')
      // 和真实右键路径保持一致（否则拍不到 poke 的效果）
      live2d?.pokeExpression('question', 3900)
      openPanel()
    }, 2500)
  }
  // 审批的调试开关（PET_FORCE_APPROVAL）现在由**主进程**处理 ——
  // 审批小窗是独立窗口，不归本渲染端管（见 main.js）。
  return true
}
;(async () => {
  // 动态 import 模块版 live2d.js。失败也不能影响占位图降级。
  try {
    live2d = await import('./live2d.js')
  } catch (error) {
    api.log(`Live2D 模块加载失败：${error.message} → 将使用占位形象`)
    live2d = null
  }

  try {
    live2dActive = await startLive2D()
  } catch (error) {
    api.log(`Live2D 初始化失败：${error.message} → 回退占位形象`)
    live2dActive = false
  }
  // 行为开关可能在 live2d 初始化之前就到了 → 这里补一次"腮红"设置（其余开关是渲染端自己用的）
  if (live2dActive) live2d?.setBlushEnabled?.(behavior.blush !== false)

  // 主进程改完窗口尺寸（「大小」设置）会发 pet:relayout —— 直接重排，比等 resize 可靠
  api.onRelayout?.(() => {
    try {
      live2d?.relayout?.()
    } catch (error) {
      api.log(`relayout 失败：${error.message}`)
    }
  })

  // 不透明度：整块舞台（她 + 气泡）一起淡。
  // ⚠️ 不能用主进程 win.setOpacity —— Windows 透明窗口上无效（实测像素没变化）。
  api.onOpacity?.((value) => {
    const next = Number.isFinite(value) ? Math.min(1, Math.max(0.3, value)) : 1
    const stageEl = document.getElementById('stage')
    if (stageEl) stageEl.style.opacity = String(next)
  })

  // 左右镜像：交给 live2d 镜像渲染（命中掩码会自动一起翻）
  api.onMirror?.((value) => {
    try {
      live2d?.setMirror?.(value === true)
    } catch (error) {
      api.log(`镜像失败：${error.message}`)
    }
  })

  // 视线追踪（眼神 + 轻微转头）：主进程轮询全屏光标后推归一化目标过来
  api.onGaze?.((value) => {
    try {
      live2d?.setGaze?.(value)
    } catch {
      // 视线追踪是纯增强，不影响主渲染
    }
  })

  // 行为开关（阶段 4）：点击互动关掉后，左键点她**不演效果**，但拖拽和右键面板照常
  api.onBehavior?.((value) => {
    const blushChanged = value?.blush !== undefined && value.blush !== behavior.blush
    behavior = { ...behavior, ...value }
    // 腮红开关在渲染端生效：live2d 里同时管"自绘腮红"和"藏模型腮红"
    if (blushChanged) live2d?.setBlushEnabled?.(behavior.blush !== false)
    api.log(
      `行为开关已更新：点击互动 ${behavior.clickInteraction ? '开' : '关'}，气泡 ${behavior.bubble ? '开' : '关'}，腮红 ${behavior.blush ? '开' : '关'}`,
    )
  })

  // 兜底：无论成功失败，8 秒内一定要放行窗口显示，
  // 免得构图回调因为任何意外没触发，窗口永远不出现。
  setTimeout(signalFitReady, 8000)
  // 降级路径没有构图回调，直接放行
  if (!live2dActive) signalFitReady()

  // 成功才隐藏占位图；失败时 canvas 保持空白，视觉上等价于没接管
  if (live2dActive) img.hidden = true

  try {
    await buildAlphaMap()
    api.log(`alpha 掩码就绪 ${mapW}×${mapH}（来源：${live2dActive ? 'Live2D 画布' : '占位图'}）`)
  } catch (error) {
    api.log(`alpha 掩码构建失败：${error.message} → 退化为整窗可交互`)
    // 送一张全不透明的掩码给主进程，等价于"整窗可交互"，避免完全点不到
    const side = 8
    api.sendMask(side, side, new Uint8Array(side * side).fill(255), visibleUiRects())
  }

  // Live2D 模型会形变，掩码要跟着刷新（250ms 一次，开销可忽略）
  if (live2dActive) {
    maskTimer = setInterval(() => {
      buildAlphaMap().catch(() => {})
    }, 250)
  }

  updateCursor(false)
  api.log(`渲染端已加载（live2d=${live2dActive}）`)
  // 握手：handler 都注册好了，请主进程补发最近的连接状态与快照。
  // 不做这一步，主进程在页面加载完成前发出的 'pet:link' 会被直接丢掉（实测踩过）。
  api.ready()
})()
