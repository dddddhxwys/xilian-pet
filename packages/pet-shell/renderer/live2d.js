/**
 * 昔涟桌宠 · Live2D 渲染层
 *
 * 职责：加载 Cubism 模型 → 铺满舞台 → 把桌宠状态映射成表情/动作/参数。
 *
 * ── 三个必须知道的技术约束（都是实测踩出来的）────────────────────
 *
 * 1. **模型必须走 `pet://` 协议，不能走 `file://`**
 *    Cubism Core 把 `.moc3` 读成 ArrayBuffer 要经过 fetch/XHR，
 *    而 Chromium 禁止 file:// 页面对 file:// 发 fetch。协议在主进程 main.js 注册。
 *
 * 2. **版本组合是钉死的，不能随手升级**
 *    · 模型是 Cubism 5.0（`.moc3` 版本号 5）
 *    · 官方 Core 的 `MocVersion_50 = 5` 是最新支持上限
 *    · 必须 `pixi.js@7` + `pixi-live2d-display@0.5.0-beta`
 *      （npm 的 `latest` 是 0.4.0/2022 年，配 PixiJS v6 且不感知 moc3 版本）
 *
 * 3. **这个模型没有"情绪表情"，exp3 全是特效开关**
 *    `reset/surprise/spiral/happy/sunglasses/question/ropeOn/ropeOff`
 *    `swingOff/swingOn/swingMid/swingLeft/swingRight`
 *    → 开心、惊喜这些是**道具/卡通特效**，不是眉眼情绪。
 *      眉眼的"情绪"要靠 `ParamBrow*`（8 个参数）自己组合。
 *
 * 命名：挂 window.xilianLive2D（仅便于在 devtools 里调试；实际由 pet.js 动态 import）。
 *
 * ⚠️ 本文件是 **ES 模块**（由 pet.js 用 `await import('./live2d.js')` 加载）。
 *    为什么必须是模块：它和 pet.js 都曾是普通 <script>，**共享同一个全局作用域** ——
 *    实测踩过两次：
 *      1. `const ALPHA_THRESHOLD` 两边都写 → `SyntaxError: Identifier ... has already
 *         been declared` → **pet.js 整个不执行**（整页静默失效）
 *      2. `function setState` 两边都有 → 函数声明**静默互相覆盖**（更危险，不报错）
 *    模块自带作用域，从根上杜绝这类撞名。
 *    用动态 import（而不是静态 import）是刻意的：静态 import 一旦失败会连 pet.js 一起
 *    不执行，降级到占位图（验收项 A10）就没了。
 */

/**
 * 各桌宠状态 → 动作 / 表达式 / 参数。
 *
 * ⚠️ 四个动作原本都叫 `Scene1~4`，名字看不出内容。这里的对应关系是靠
 * **参数采样 + 高光时刻截图**反推出来的（`PET_SAMPLE_PARAMS=1` / `PET_SNAPSHOT_AT_MOTION_MS`），
 * 依据是各动作独有的"特效开关"参数与画面表现：
 *
 *   Scene[0] 3s   → Param15 嘻嘻 + Param5 星星 + Param12 手指
 *                    画面：双手抬到胸前的小动作 + 细碎亮点
 *   Scene[1] 4s   → Param7 闪耀 + Param17/18 叉腰1/2
 *                    画面：闭眼笑 + 张嘴 + 周围明显星光
 *   Scene[2] 3s   → Param10/11 招牌1/2 + 嘴开闭 + 角度X 甩到 -25°
 *                    画面：摆招牌姿势 + 张嘴说话
 *   Scene[3] 180s → Param13/14 秋千1/2 + Param31 秋千特殊 + Param32 秋千开关
 *                    画面：秋千明显倾斜摆动、腿鞋摇晃满量程（±30°）
 */
// 状态→动作映射、动作播完后的决策、参数切换计划 —— 全在纯模块里，
// 好让自测脱离 Electron 也能直接断言（本文件依赖 PIXI 全局，Node 里 import 不了）。
import {
  BASE_MOTION,
  FLICK_PRESETS,
  HEAD_PAT,
  INTRO_MOTION,
  STATE_MAP,
  blinkOpenness,
  decideOnMotionFinish,
  describeFlick,
  fadeProps,
  flickOffset,
  planParamTransition,
  propFadePhases,
  resolvePokeParams,
  HANDS_DOWN,
} from './motion-policy.js'
import { gazeParamDeltas, stepGaze } from './gaze-math.js'
// ⚠️ 必须是**同目录**的相对路径：`pet://app/` 只服务 renderer/ 目录，
//    `../hit-test.js` 会被解析成 pet://app/hit-test.js → 404 → 整个模块加载失败 → 静默降级成占位图 ✗（实机踩过）
import { PART_NAMES, PART_ZONES, pickPartAt, rawToLocal } from './hit-math.js'
// 构图变换（含镜像）的纯函数：坐标算错是镜像最典型的 bug，单独抽出来用 Node 行为断言钉死
import { expressionForMirror, fitTransform } from './mirror-math.js'
import { dizzyLayout, shouldToggleDizzy, spiralPath } from './dizzy-math.js'

/**
 * ⚠️ 这个模型同一时刻**只能有一个表情生效** ——
 * `model.expression(name)` 是"替换当前表情"，不是叠加。
 * 所以 STATE_MAP 里存的是**单个** expression 名，不要写成数组（写过，是误导）。
 * 需要多个效果同时开时，得用 `params` 直接驱动参数（如 running 的 Param9）。
 */

/** 上一次由 `params` 直接写入的参数 —— 切状态时要把不在新状态里的清零（见 planParamTransition） */
let appliedParams = {}


/**
 * 开场动作的播放速度。
 *
 * 历史：早先开场是「比嘘」（Scene[0]，3 秒），用户嫌"手放得太快"→ 放慢到 0.6 倍（约 5 秒）。
 * 2026-11-12 开场换成「招牌」（Scene[2]，也是 3 秒）：0.6 倍要 5 秒，用户嫌长
 * → 1.2 倍（约 2.5s）→ 用户又要 **3.5 秒**，所以现在是 3.0s / 3.5s ≈ **0.857 倍**。
 * 想改时长直接按 `3.0 / 目标秒数` 算这个常数即可（例如 2s → 1.5，4s → 0.75）。
 */
const INTRO_SPEED = 0.857
/** 开场手势是否还在演（演完/被打断后置 false） */
let introPending = true
/**
 * 这些状态是"立刻要你注意"的，可以**打断**开场手势；
 * 其余状态（idle/running/question/done…）都排队等手势演完再应用 ——
 * 否则 agent 正在干活（running）时启动，开场手势会被立刻掐掉，等于没做。
 */
const INTRO_INTERRUPT = new Set(['approval', 'error'])
/** 开场手势期间到达的状态，记下来，演完再应用 */
let stateWaitingIntro = null

/**
 * 需要**我们自己接管**眨眼的动作 —— 其余动作自己会演眼睛。
 *
 * 为什么只有 Scene[3]：它是 180 秒的荡秋千长循环，但**只在前 2.2 秒驱动眼睛**
 * （参数采样实测 `ParamEyeLOpen 活动 0.04~2.21s`），之后冻结在闭眼值；
 * 而库的自动眨眼条件是 `if (!motionUpdated)`（有动作在播就不跑），
 * 两件事叠加 → 待机时眼睛一直闭着。所以这个动作需要我们接管。
 *
 * 反过来，Scene[0]/[1]/[2] **全程**都在驱动眼睛（`活动 0.0x~4.5s`），
 * 让它们自己演才对。我们插进去会把动作设计的眼神盖掉 ——
 * 用户反馈的"比嘘的时候眼睛没动作"就是这个：
 * Scene[0] 本来是个**半眯眼的保密表情**，被我们强行写成睁眼 + 自己的眨眼节拍。
 * （第一版把这个集合写反了：只排除 Scene[1]，其余全接管 —— 那是错的。）
 */
const EYE_IDLE_MOTIONS = new Set([3])
// 2026-11-16：**只在"提问"这一档**额外接管眼睛（见 shouldDriveEyes）。
// 原因：用户实测提问时"眼睛不停一闭一睁" —— Scene[1] 自己的眼部曲线在循环/巡检重开时
// 反复触发闭眼。交给我们的眨眼逻辑 → 睁眼 + 每 2.4~6.2 秒正常眨一下，问题消失。
// ⚠️ 不能直接写进 EYE_IDLE_MOTIONS：Scene[1] 现在同时是"完成"动作，完成要的是
//    笑眼（happy），被我们接管会把笑眼盖掉。所以按**状态**判断，而不是按动作。

// ── 眨眼 ────────────────────────────────────────────────────────────
// ⚠️ 为什么必须自己实现（这是实测踩出来的 bug）：
//   库的自动眨眼条件是 `if (!motionUpdated) eyeBlink.updateParameters(...)`
//   —— **只有没有动作播放时才眨眼**。而我们待机用的是 Scene[3]（180 秒循环），
//   动作永远在播 → 自动眨眼永远不跑。
//   更糟的是 Scene[3] **只在前 2.2 秒驱动眼睛**（参数采样实测：
//   `ParamEyeLOpen 范围 0.00~1.00 活动 0.04~2.21s`），之后冻结在闭眼值，
//   于是待机时眼睛一直闭着。
//   所以挂在 `beforeModelUpdate`（动作之后）自己输出眨眼值，把眼睛接管过来。
const BLINK_MS = 140 // 单次眨眼时长
const BLINK_GAP_MIN_MS = 2400 // 两次眨眼的间隔（随机，避免机械节拍）
const BLINK_GAP_MAX_MS = 6200

let blinkStartAt = 0 // 本次眨眼开始时刻；0 = 当前没在眨
let nextBlinkAt = 0

/** 每帧输出眼睛开合（1 = 睁，0 = 闭）。仅用于"自己不驱动眼睛"的动作 */
function shouldDriveEyes() {
  // 基础待机动作：库不会自动眨眼，必须我们接管（见上方注释）
  if (EYE_IDLE_MOTIONS.has(currentMotion)) return true
  // 提问：同一套"睁眼 + 自己眨"的逻辑（动作换成了 Scene[1]，但眼睛要我们管）
  return state.currentState === 'question'
}

function applyBlink(now) {
  // 动作自己在演眼睛时让位（见 EYE_IDLE_MOTIONS 注释）
  if (!shouldDriveEyes()) return

  if (blinkStartAt === 0 && now >= nextBlinkAt) {
    blinkStartAt = now
    nextBlinkAt = now + BLINK_GAP_MIN_MS + Math.random() * (BLINK_GAP_MAX_MS - BLINK_GAP_MIN_MS)
  }

  let openness = 1
  if (blinkStartAt !== 0) {
    const p = (now - blinkStartAt) / BLINK_MS
    if (p >= 1) {
      blinkStartAt = 0
    } else {
      // 0→0.5 闭，0.5→1 睁。⚠️ 开合曲线**抽在 motion-policy.js 的 blinkOpenness()** ——
      //    它和摸头反应（HEAD_PAT）共用同一个"闭到底"的定义（EYE_CLOSED_OPEN）。
      //    2026-10-11 用户报"点头顶时眼睛没有完全闭上"，根因就是两处各写各的数字
      //    （摸头写 0.25、眨眼写 0）—— 现在钉成一份，别再各写一个数字 ✗
      openness = blinkOpenness(p)
    }
  }
  setParams({ ParamEyeLOpen: openness, ParamEyeROpen: openness })
}

/** 一次性动作的兜底定时器、特效保持定时器、当前动作索引 */
let oneShotTimer = null
let lingerTimer = null
let currentMotion = null
/**
 * 一次性动作的"预计结束时刻"。巡检靠它避开"正在演一次性动作"那段，
 * 免得把叉腰/比嘘打断。
 */
let oneShotUntil = 0
/**
 * 动作巡检定时器 + 心跳计数。
 *
 * ⚠️ 为什么必须有巡检：实机日志显示"她退回默认坐姿"时**根本没有 motionFinish**
 *    —— 库在某个路径上把动作停掉却不派事件，于是"等 motionFinish 再重开"永远等不到。
 *    所以改成主动看"动作管理器是否已空闲"。
 */
let motionWatchdog = null
let watchdogTicks = 0
/** pokeExpression 的恢复定时器（连点右键时只保留最后一次） */
let pokeTimer = null

/** error 档的兜底：模型没有"困扰/失败"参数，用眉毛 + 眼睛手工凑一个皱眉苦脸 */
const ERROR_FACE = {
  ParamBrowLY: -1,
  ParamBrowRY: -1,
  ParamBrowLAngle: -1,
  ParamBrowRAngle: -1,
  ParamBrowLForm: -1,
  ParamBrowRForm: -1,
  ParamEyeLSmile: 0,
  ParamEyeRSmile: 0,
  ParamMouthForm: -1,
}

const state = {
  app: null,
  model: null,
  canvas: null,
  ready: false,
  error: null,
  currentState: null,
  log: () => {},
}

// ── 构图参数 ────────────────────────────────────────────────────────
// 为什么不能按"模型画布"适配：画布是 4200×3500，但角色只占中间一块，
// 四周大量空白 → 按画布适配会让角色显得很小、上方留一大片空（实测就是这个现象）。
// 改成按**渲染出来的实际不透明包围盒**适配。
const FIT_MARGIN_PX = 6 // 四周留白（CSS 像素）
const FIT_FILL = 0.94 // 内容最多占可用区域的比例，留点余量给动作的最大幅度
const FIT_MEASURE_MS = 3000 // 测量窗口：必须覆盖动作的一个周期，否则会按"某一瞬间"适配而裁到动作
const FIT_SAMPLE_MS = 200
const ALPHA_THRESHOLD = 24

/**
 * 从渲染画布读回 alpha 通道。
 * 依赖 PIXI 的 `preserveDrawingBuffer: true` —— 否则在渲染循环之外 drawImage 读到的是空白。
 * 命中测试（pet.js）与构图测量都用它，避免两处各写一份。
 */
export function readAlpha() {
  const c = state.canvas
  if (!c || !c.width || !c.height) return null
  const scratch = document.createElement('canvas')
  scratch.width = c.width
  scratch.height = c.height
  const ctx = scratch.getContext('2d', { willReadFrequently: true })
  ctx.clearRect(0, 0, c.width, c.height)
  ctx.drawImage(c, 0, 0)
  const { data } = ctx.getImageData(0, 0, c.width, c.height)
  const alpha = new Uint8Array(c.width * c.height)
  for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3]
  // ⚠️ 一并返回**画布的 CSS 尺寸**：掩码的坐标系就是它（不是窗口、也不是 innerWidth）。
  //    主进程必须拿它做命中映射 —— 实测某台机器窗口被系统撑到 820×804（连 innerWidth
  //    都跟着胀），而画布始终 260×300；用窗口尺寸映射会把掩码拉伸铺满窗口，
  //    表现为"远离昔涟反而能拖、在她身上拖不动"。
  return {
    alpha,
    width: c.width,
    height: c.height,
    cssWidth: c.clientWidth || c.width,
    cssHeight: c.clientHeight || c.height,
  }
}

/** 先把模型整块铺进舞台（保底，保证测量期间角色可见） */
export function fit() {  const { model, canvas } = state
  if (!model || !canvas) return
  const cw = canvas.clientWidth || canvas.width
  const ch = canvas.clientHeight || canvas.height
  const mw = model.width
  const mh = model.height
  if (!mw || !mh) return
  const scale = Math.min(cw / mw, ch / mh)
  model.scale.set(scale)
  model.position.set((cw - mw * scale) / 2, ch - mh * scale)
  fitBase = { x: model.position.x, y: model.position.y, rotation: model.rotation }
  state.log(`初步适配（按画布）${mw.toFixed(0)}×${mh.toFixed(0)} → 舞台 ${cw}×${ch}，scale=${scale.toFixed(4)}`)
}

/**
 * 按当前画布尺寸**立即重排**（主进程改完窗口尺寸后会发 `pet:relayout` 叫它）。
 *
 * 为什么不只靠 `window.resize`：2026-10-12 实测拖动大小滑杆后，窗口外框确实从
 * 260×300 变成 156×180，但渲染端**没有重排**（构图日志没有新行）→ 模型保持旧大小/旧位置，
 * 被窗口右下裁掉，用户看到的是"大小没起作用、角色像被平移"。
 * 直接由主进程发信号最可靠，`resize` 防抖作为兜底保留。
 */
export function relayout() {
  // ⚠️ 不能只排一次：主进程 setBounds 之后，渲染端视口尺寸的更新**是滞后的**
  //    （实测紧接着排的那次读到的还是旧尺寸，然后被"参数指纹去重"静默掉）。
  //    补两次（200ms / 600ms）覆盖这个窗口；layoutFromContent 本身幂等、日志会去重。
  layoutFromContent()
  setTimeout(() => layoutFromContent(), 200)
  setTimeout(() => layoutFromContent(), 600)
}

/** 在测量窗口内反复采样，最后按包围盒并集重新构图 */
function measureAndFitContent() {
  const shots = []
  const t0 = performance.now()
  const step = () => {
    const shot = readAlpha()
    if (shot) shots.push(shot)
    if (performance.now() - t0 < FIT_MEASURE_MS) {
      setTimeout(step, FIT_SAMPLE_MS)
    } else {
      applyContentFit(shots)
    }
  }
  step()
}

/** 内容在**模型局部坐标**里的包围盒（由测量得出；缓存下来供重新布局用） */
let contentLocal = null

/**
 * 当前是否左右镜像（阶段 4）。
 *
 * 实现方式：**镜像渲染**（PIXI 的 scaleX 取负），而不是给画布加 CSS transform ——
 * 这样画布位图本身就是镜像后的，`readAlpha()` 取到的命中掩码**自动也是镜像的**，
 * 点击/拖拽与画面对应，不需要额外翻转映射（翻转映射正是这类功能最容易错的地方）。
 */
let mirrorMode = false

/**
 * 按"所有采样帧包围盒的并集"重新构图。
 *
 * 为什么取并集：模型一直在动（荡秋千时翅膀会甩开），
 * 按单帧适配会在动作幅度最大的时候切掉边缘。
 */
function applyContentFit(shots) {
  const { model, canvas } = state
  if (!model || !shots.length) return
  const cssW = canvas.clientWidth || canvas.width
  const cssH = canvas.clientHeight || canvas.height

  let minX = Infinity
  let minY = Infinity
  let maxX = -1
  let maxY = -1
  let mw = 0
  let mh = 0
  for (const { alpha, width, height } of shots) {
    mw = width
    mh = height
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width; x++) {
        if (alpha[row + x] > ALPHA_THRESHOLD) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
      }
    }
  }
  if (maxX < 0) {
    state.log('构图测量：所有像素全透明，跳过适配')
    return
  }

  // 掩码坐标 → CSS 坐标（画布有 devicePixelRatio 缩放），再折算回**模型局部坐标**。
  // ⚠️ 全程只用模型局部坐标做布局计算 —— 之前混用"当前 CSS 尺寸"和"新 scale"，
  //    量纲不对（实测算出"上方留白 281px"而窗口才 300px 高）。
  const kx = cssW / mw
  const ky = cssH / mh
  const s = model.scale.x
  contentLocal = {
    x: (minX * kx - model.position.x) / s,
    y: (minY * ky - model.position.y) / s,
    w: ((maxX - minX + 1) * kx) / s,
    h: ((maxY - minY + 1) * ky) / s,
  }
  state.log(
    `内容包围盒（模型局部）：x=${contentLocal.x.toFixed(0)} y=${contentLocal.y.toFixed(0)} ` +
      `w=${contentLocal.w.toFixed(0)} h=${contentLocal.h.toFixed(0)}（${shots.length} 帧并集）`,
  )
  layoutFromContent()
  // 通知外部"构图已就绪"：主进程据此显示窗口，并把结果写进缓存
  state.onFitReady?.(contentLocal, false)
}

/** 用缓存的包围盒重新排布（窗口尺寸变化时也走这里） */
/**
 * 上一次重排的参数指纹 + 被静音掉的重复次数。
 *
 * ⚠️ 为什么要去重：分数 DPI（125%/150%）下，canvas 的**设备像素尺寸**和窗口的
 *    CSS 尺寸换算是有损的（261 CSS × 1.5 = 391.5 → 取整成 390），于是 resize
 *    会反复送来"其实尺寸没实质变化"的通知；而每次重排都会**打一行日志**
 *    （一行 = 一次 IPC + 一次写盘）。
 *    实测一台 1.5x 的机器：**66 秒里刷了 2000+ 行**，渲染端被重排和日志占满，
 *    掩码回读与鼠标处理被饿死 → 表现为"只有一部分能拖、最后完全拖不动"。
 *    而在 2.0x 的机器上换算是整数、量出来是稳定的，所以完全没这个症状。
 */
let lastLayoutStamp = ''
let suppressedLayouts = 0

function layoutFromContent() {
  const { model } = state
  if (!model || !contentLocal) return
  // ⚠️ 舞台尺寸要读 **#stage**，不能读 canvas.clientWidth：
  //    Pixi 开了 autoDensity，会把画布的**内联 style 宽高**定死成创建时的尺寸，
  //    窗口缩小后 stage/body/innerWidth 都变成 156×182 了，画布却还是 262×302
  //    → 模型按 262 的世界排布、被 156 的窗口裁掉右下角（用户看到的"没缩放、像被平移"）。
  const stageEl = document.getElementById('stage')
  const cssW = stageEl?.clientWidth || window.innerWidth
  const cssH = stageEl?.clientHeight || window.innerHeight
  // 先让 Pixi 渲染器/画布同步到舞台尺寸，再算构图（顺序不能反）
  try {
    state.app?.renderer?.resize?.(cssW, cssH)
  } catch (error) {
    state.log(`渲染器 resize 失败：${error.message}`)
  }

  // 构图变换（含镜像）算在纯函数里：坐标算错是镜像最典型的 bug，Node 里有行为断言
  const fit = fitTransform(contentLocal, cssW, cssH, {
    mirror: mirrorMode,
    marginPx: FIT_MARGIN_PX,
    fill: FIT_FILL,
  })
  const s2 = fit.scale
  const dY = cssH - FIT_MARGIN_PX - contentLocal.h * s2 // 贴底（像站在桌面上）
  model.scale.set(fit.scaleX, fit.scaleY)
  model.position.set(fit.posX, fit.posY)
  // ⚠️ 记下"构图给出的基准位置/旋转" —— "被弹"的位移是**相对它**的偏移。
  //    之前是"弹的时候记一份当时的变换当基准"，结果：
  //    弹的过程中再点一次（或构图在此期间重跑）→ 基准被记成**偏移后**的位置
  //    → 弹完还原到错位置 → 越来越偏、最后跑出窗口（用户实测："显示不完全"）✗
  fitBase = { x: model.position.x, y: model.position.y, rotation: model.rotation }

  // 参数指纹：内容尺寸 / 舞台 / 缩放 / 镜像。只有它变了才值得记一行
  const layoutStamp = `${(contentLocal.w * s2).toFixed(0)}×${(contentLocal.h * s2).toFixed(0)}@${cssW}×${cssH}/${s2.toFixed(4)}${mirrorMode ? '/mirror' : ''}`
  if (layoutStamp === lastLayoutStamp) {
    suppressedLayouts++
  } else {
    // 先把"上一次被静音了多少次"吐出来 —— 这本身就是一台机器有没有抖动循环的判据
    if (suppressedLayouts > 0) {
      state.log(`构图：上一条相同参数被重复触发 ${suppressedLayouts} 次（已静音，正常应为个位数）`)
      suppressedLayouts = 0
    }
    lastLayoutStamp = layoutStamp
    state.log(
      `构图：内容 ${(contentLocal.w * s2).toFixed(0)}×${(contentLocal.h * s2).toFixed(0)} CSS px / ` +
        `舞台 ${cssW}×${cssH}，scale=${s2.toFixed(4)}，上方留白 ${dY.toFixed(0)}px${mirrorMode ? '，镜像' : ''}`,
    )
  }

  // 下次内容尺寸变化时（窗口/DPR 变了）自动重排，不用重新测量
  if (!state.resizeHooked) {
    state.resizeHooked = true
    let lastResize = ''
    let layoutTimer = 0
    window.addEventListener('resize', () => {
      // ① 尺寸实质没变就完全不做（分数 DPI 下这种通知会反复来）
      const size = `${window.innerWidth}×${window.innerHeight}`
      if (size === lastResize) return
      lastResize = size
      // ② 防抖（**不是节流**）：拖动"大小"滑杆会连着来很多次 resize，
      //    "超时就丢弃"的节流会让**最后一次尺寸永远不重排** → 模型保持旧大小/旧位置，
      //    看起来像"没缩放、还被平移了一下"（2026-10-12 用户实测大小滑杆失效的根因）。
      //    防抖保证最后一次一定会排。
      clearTimeout(layoutTimer)
      layoutTimer = setTimeout(() => {
        layoutTimer = 0
        layoutFromContent()
      }, 120)
    })
  }
}

/**
 * 设置左右镜像（阶段 4）。
 *
 * 镜像 = **镜像渲染**（PIXI scaleX 取负），画布位图本身翻过来，
 * 所以 `readAlpha()` 出来的命中掩码自动也是镜像的 —— 不需要额外翻转点击映射。
 */
export function setMirror(value) {
  const next = value === true
  if (next === mirrorMode) return
  mirrorMode = next
  state.log(`镜像：${next ? '开' : '关'}`)
  layoutFromContent()
  // 镜像切换会改变"问号用模型还是用 DOM" —— 立刻按当前状态重放一次表情并同步 DOM 问号
  const mapped = STATE_MAP[state.currentState] ?? STATE_MAP.idle
  setExpression(mapped.expression ?? 'reset')
  syncDomQuestionMark()
}

/** 直接写底层 Cubism 参数（模型内部参数 id） */
function setParams(params) {
  const core = state.model?.internalModel?.coreModel
  if (!core) return
  for (const [id, value] of Object.entries(params)) {
    try {
      core.setParameterValueById(id, value)
    } catch (error) {
      state.log(`参数 ${id} 设置失败：${error.message}`)
    }
  }
}

/** 按名字切换表情（找得到才切）。注意：同一时刻只有一个表情生效。 */
function setExpression(name) {
  const model = state.model
  if (!model || !name) return
  // ⚠️ 镜像时**问号不能用模型表情**：那张问号贴图会跟着模型一起被镜像成"反问号"。
  //    换成 reset 关掉它，由 DOM 的 #questionMark 画一个不镜像的问号（见 syncDomQuestionMark）。
  const effective = expressionForMirror(name, mirrorMode)
  const available = new Set((model.internalModel?.settings?.expressions ?? []).map((e) => e.Name))
  if (!available.has(effective)) {
    state.log(`表情 ${effective} 不存在，跳过`)
    return
  }
  try {
    model.expression(effective)
  } catch (error) {
    state.log(`表情 ${effective} 失败：${error.message}`)
  }
  syncDomQuestionMark()
}

/**
 * 镜像时替代模型问号的 **DOM 问号**（未镜像、可读）。
 *
 * 显示条件：镜像开启，并且（当前状态是 question 或正在临时弹问号）。
 */
let questionFlashUntil = 0
let questionFlashTimer = null
/** 镜像问号现在该不该显示（供每帧强制 Param6 用） */
function questionMarkVisible() {
  return mirrorMode && (Date.now() < questionFlashUntil || state.currentState === 'question')
}
/**
 * 同步 DOM 问号的显隐与**动画模式**。
 *
 * 两种模式（用户 2026-10-12 定的编排）：
 *  - `flash`：右键临时弹的 → 一次性「左晃 → 停 → 右晃 → 到终点淡出」；
 *  - `loop` ：常驻提问状态（agent 在等你回答）→ 一直轻轻摇，**不能淡出**（否则用户看不到）。
 * `restartFlash` = true 时强制重启动画（连点右键要重新晃，而不是接着上一次的进度）。
 */
function syncDomQuestionMark(restartFlash = false) {
  const el = document.getElementById('questionMark')
  if (!el) return
  const flashing = Date.now() < questionFlashUntil
  const persistent = state.currentState === 'question'
  const want = mirrorMode && (flashing || persistent)
  const justShown = want && el.hidden
  if (!want) {
    el.hidden = true
    el.classList.remove('flash', 'loop')
    return
  }
  el.hidden = false
  const mode = flashing ? 'flash' : 'loop'
  const changed = !el.classList.contains(mode)
  el.classList.remove('flash', 'loop')
  if (changed || restartFlash) void el.offsetWidth // 强制 reflow，让动画从头开始
  el.classList.add(mode)
  // 刚显示时清掉平滑状态：否则会从"上一次的位置"滑过去（看起来像甩了一下）
  if (justShown) {
    qmarkSmooth = null
    qmarkFaceOffset = null
    qmarkLastSize = { w: 0, h: 0 }
  }
  updateQuestionMarkPosition()
}

/**
 * 把 DOM 问号**贴到模型上**（每帧调用）。
 *
 * 为什么需要（2026-10-12 用户："问号并没有随昔涟一起运动"）：
 * DOM 元素不会跟着 Live2D 的呼吸/摆动走。做法是：
 *  - 在模型**局部坐标系**里取一个"问号位置"的锚点（下面三个常数从实测画面反推）；
 *  - 每帧用 `model.toGlobal()` 映射到舞台像素 —— 它会自动带上镜像、缩放、位移；
 *  - 尺寸也按模型缩放同步，这样「大小」设置变化时问号不会跳大小。
 *
 * 常数来源（`.cache/ui-mockups/pet-question-alpha.png`，stage 262×302、fit scale 0.07）：
 *  - 问号中心屏幕 (205.6, 152.4)；内容包围盒 x 13.5..248.5、y 88..296
 *    → 相对包围盒 u = (205.6-13.5)/235 = 0.8174，v = (152.4-88)/208 = 0.3096
 *  - 屏幕上问号 27.2×32.8 CSS px → 局部尺寸 = 27.2/0.07 × 32.8/0.07
 */
const QMARK_ANCHOR_U = 0.8174
const QMARK_ANCHOR_V = 0.3096
/**
 * 往她那边挪一点（2026-10-12 用户："问号离昔涟太远"），但**要留出与头发的间距**。
 *
 * 0.11 时问号贴在头发边缘：她的**头发有自己的物理摆动**（实测约 10px），
 * 于是有时压进去、有时在外面（用户："终点有时候会覆盖到头发上，有时候不会"）。
 * 0.06 是"贴近一点"那版。
 *
 * ⚠️ 2026-11-01 用户："在镜像翻转的时候离她远一点" → 0.06 改成 **0.02**
 *    （约往外退 10 CSS px；DOM 问号只在镜像模式出现，非镜像用的是模型自带字，不受影响）。
 */
const QMARK_TOWARD_HER_U = 0.02
const QMARK_LOCAL_W = 27.2 / 0.07
const QMARK_LOCAL_H = 32.8 / 0.07

/**
 * 问号要用**脸部部件的实时位置**做参照（2026-10-12 用户："问号并没有跟随昔涟晃动"）。
 *
 * 为什么不能用模型容器：她的呼吸 / 歪头 / 摆身都是**参数级变形**（ParamAngle 等），
 * 模型容器（model.position/scale）几乎不动，用容器算出来的位置等于钉死。
 * 所以每帧从 Cubism 读**脸部画层的顶点**（已含变形），算脸中心，再叠一个固定的局部偏移。
 *
 * ⚠️ **只跟踪 `Part18 脸`（脸基座）**：早先还加了眉/眼/嘴，结果**眨眼和口型**会把平均中心
 * 每帧拉一下（2026-10-12 用户："问号在播动画的时候一直在颤动"）—— 眼睛画层在眨眼时顶点会变，
 * 平均中心就跟着抖。脸基座只随"头怎么动"变，不随表情抖。
 */
const QMARK_TRACK_PARTS = new Set(['Part18'])
/** 局部坐标里的「问号锚点 - 脸中心」；第一次定位时算出来，之后固定 */
let qmarkFaceOffset = null
/**
 * 位置**平滑**：脸中心每帧有物理/采样的微抖（实测帧间最大 0.31px），直接写到 left/top 会"颤"。
 * 指数平滑（每帧向目标靠近 18%）滤掉微抖，同时她动作很慢（~1px/s），跟得上。
 */
let qmarkSmooth = null
const QMARK_SMOOTH = 0.18
/** 上次写过的尺寸：避免每帧重写 width/height 导致图片被反复重采样（另一种"颤"） */
let qmarkLastSize = { w: 0, h: 0 }

/** 每 0.5 秒打印一次问号位置（PET_QMARK_TRACE=1）——排查"不跟着动 / 不摇"这类肉眼判断 */
let qmarkTrace = false
let qmarkTraceAt = 0
/** 诊断用：一个日志窗口内"相邻帧之间位置的最大跳变"（颤抖/抖动的量化指标） */
let qmarkTraceMaxDelta = 0
let qmarkTracePrevX = null
let qmarkTracePrevY = null

/**
 * 一次性校准：找出**模型自带问号**的那些画层。
 *
 * ⚠️ 实测发现 `Param6` **不是显隐开关**（Param6=1 / =0 的可见画层数完全一样，都是 89 个），
 *    它是**变形**开关 —— 所以不能靠"可见差集"找，只能比较每个画层在 Param6 两种状态下的
 *    **中心位置 / 包围盒尺寸**：问号画层的位移/缩放会明显变化，其它画层几乎不动。
 */
const glyphCalib = { phase: 'init', frames: 0, stats0: null, stats1: null, drawables: null }
/** 读所有「部件不透明度」（问号大概率是部件级 opacity 开关，画层 opacity 读不到它） */
function capturePartOpacities(core) {
  const count = core.getPartCount?.() ?? 0
  const out = []
  for (let i = 0; i < count; i++) out.push(core.getPartOpacityByIndex?.(i) ?? 1)
  return out
}

function captureDrawableStats(core) {
  const canvas = localCanvas()
  const count = core.getDrawableCount?.() ?? 0
  const out = []
  for (let i = 0; i < count; i++) {
    const opacity = core.getDrawableOpacity?.(i) ?? 1
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) {
      out.push({ opacity })
      continue
    }
    let sumX = 0
    let sumY = 0
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v++) {
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      sumX += p.x
      sumY += p.y
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
    out.push({ x: sumX / vertexCount, y: sumY / vertexCount, w: maxX - minX, h: maxY - minY, opacity })
  }
  return out
}

/** 直接按名字应用表情（**绕过镜像映射**）—— 只给校准用，别在业务路径里用 */
function applyExpressionRaw(name) {
  const model = state.model
  if (!model || !name) return
  try {
    model.expression(name)
  } catch (error) {
    state.log(`[qmark] 校准应用表情 ${name} 失败：${error.message}`)
  }
}

function calibrateQuestionGlyph() {
  const core = state.model?.internalModel?.coreModel
  if (!core || glyphCalib.phase === 'done') return
  if (!contentLocal) return
  glyphCalib.frames++
  if (glyphCalib.frames < 10) return // 等模型稳定几帧
  glyphCalib.phase = 'done'
  // 模型里问号的**设计位置**（从透明底截图反推，见 QMARK_ANCHOR_U/V 注释）：
  // 屏幕 (205.6,152.4) CSS ↔ 局部坐标 ≈ (3208,1158)。找"包围盒盖住这个点"的画层。
  const predicted = {
    x: contentLocal.x + QMARK_ANCHOR_U * contentLocal.w,
    y: contentLocal.y + QMARK_ANCHOR_V * contentLocal.h,
  }
  const canvas = localCanvas()
  const count = core.getDrawableCount?.() ?? 0
  const candidates = []
  for (let i = 0; i < count; i++) {
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v++) {
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const w = maxX - minX
    const h = maxY - minY
    const inside = predicted.x >= minX && predicted.x <= maxX && predicted.y >= minY && predicted.y <= maxY
    const near = Math.hypot(cx - predicted.x, cy - predicted.y) < 500
    if (inside || near) {
      const part = core.getPartId?.(core.getDrawableParentPartIndex?.(i)) ?? '?'
      candidates.push({
        index: i,
        part,
        cx: Math.round(cx),
        cy: Math.round(cy),
        w: Math.round(w),
        h: Math.round(h),
        inside,
        opacity: +(core.getDrawableOpacity?.(i) ?? 1).toFixed(2),
      })
    }
  }
  // 诊断：把"屏幕上实际看到的问号中心"反算回模型局部坐标，再列出附近的画层。
  //   镜像时模型问号被画在**镜像那一侧**（实测屏幕 CSS ≈ (70.4,152)，来自放大截图的像素定位），
  //   用它反查可以避开"设计位置估算误差"的问题。
  let observedCandidates = []
  try {
    const obs = state.model.toLocal({ x: 70.4, y: 152 })
    if (obs && Number.isFinite(obs.x)) {
      const obsRadius = 260
      for (let i = 0; i < count; i++) {
        const positions = core.getDrawableVertexPositions?.(i)
        const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
        if (!positions || vertexCount < 3) continue
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (let v = 0; v < vertexCount; v++) {
          const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
          if (p.x < minX) minX = p.x
          if (p.y < minY) minY = p.y
          if (p.x > maxX) maxX = p.x
          if (p.y > maxY) maxY = p.y
        }
        const cx = (minX + maxX) / 2
        const cy = (minY + maxY) / 2
        const inside = obs.x >= minX && obs.x <= maxX && obs.y >= minY && obs.y <= maxY
        if (inside || Math.hypot(cx - obs.x, cy - obs.y) < obsRadius) {
          const part = core.getPartId?.(core.getDrawableParentPartIndex?.(i)) ?? '?'
          observedCandidates.push({
            index: i,
            part,
            cx: Math.round(cx),
            cy: Math.round(cy),
            w: Math.round(maxX - minX),
            h: Math.round(maxY - minY),
            inside,
            opacity: +(core.getDrawableOpacity?.(i) ?? 1).toFixed(2),
          })
        }
      }
      state.log(
        `[qmark] 屏幕点(70.4,152) → 局部 (${obs.x.toFixed(0)},${obs.y.toFixed(0)})，附近画层：` +
          observedCandidates
            .map(
              (c) =>
                `#${c.index}[${c.part}]@(${c.cx},${c.cy}) ${(c.w * 0.07).toFixed(1)}x${(c.h * 0.07).toFixed(1)}CSS op=${c.opacity}${c.inside ? ' 含点' : ''}`,
            )
            .join(' | '),
      )
    }
  } catch (error) {
    state.log(`[qmark] 反查失败：${error.message}`)
  }
  state.log(
    `[qmark] 候选画层（预测 (${predicted.x.toFixed(0)},${predicted.y.toFixed(0)}))：` +
      candidates
        .map(
          (c) =>
            `#${c.index}[${c.part}]@(${c.cx},${c.cy}) ${(c.w * 0.07).toFixed(1)}x${(c.h * 0.07).toFixed(1)}CSS op=${c.opacity}${c.inside ? ' 含点' : ''}`,
        )
        .join(' | '),
  )
  // 取"尺寸最小 + 离预测点最近"的那个（问号是一张小图）
  candidates.sort(
    (a, b) =>
      (a.inside ? 0 : 1) - (b.inside ? 0 : 1) ||
      Math.hypot(a.cx - predicted.x, a.cy - predicted.y) - Math.hypot(b.cx - predicted.x, b.cy - predicted.y),
  )
  const chosen = candidates.find((c) => c.w * c.h < 900 * 900) ?? candidates[0] ?? null
  glyphCalib.drawables = chosen ? [chosen.index] : []
  // 锚点偏移：初始位置仍然精确等于"模型问号的设计位置"，之后跟着这个画层一起变形/移动
  glyphCalib.localOffset = chosen ? { x: predicted.x - chosen.cx, y: predicted.y - chosen.cy } : { x: 0, y: 0 }
  glyphCalib.glyphSizeLocal = chosen ? { w: chosen.w, h: chosen.h } : null
  state.log(
    `[qmark] 校准：预测点=(${predicted.x.toFixed(0)},${predicted.y.toFixed(0)})，附近画层 ${candidates.length} 个 → ` +
      (chosen
        ? `选 #${chosen.index}[${chosen.part}]@(${chosen.cx},${chosen.cy}) ${(chosen.w * 0.07).toFixed(1)}x${(chosen.h * 0.07).toFixed(1)}CSS 偏移=(${glyphCalib.localOffset.x.toFixed(0)},${glyphCalib.localOffset.y.toFixed(0)})`
        : '没找到'),
  )
}

/** 模型自带问号画层的当前中心（局部像素；每帧随她的变形一起动） */
function glyphCenterLocal() {
  const core = state.model?.internalModel?.coreModel
  if (!core || !glyphCalib.drawables?.length) return null
  const canvas = localCanvas()
  let sumX = 0
  let sumY = 0
  let n = 0
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const i of glyphCalib.drawables) {
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions) continue
    for (let v = 0; v < vertexCount; v++) {
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      sumX += p.x
      sumY += p.y
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
      n++
    }
  }
  if (n === 0) return null
  return { x: sumX / n, y: sumY / n, w: maxX - minX, h: maxY - minY }
}


/**
 * 脸部**坐标系**：中心 + 朝向（模型局部像素；已含变形）。
 *
 * ⚠️ 为什么需要朝向（2026-10-12 用户："问号并没有跟昔涟协同"）：
 * 只跟"脸中心平移"的话，她的头一歪/一摆，问号相对头部的位置就变了 ——
 * 于是问号有时贴在脸边、有时压到头发上（用户观察到"终点有时候覆盖头发，有时候不会"）。
 * 正确做法：把偏移量记在**脸的坐标系**里（沿脸的左右轴 / 上下轴），
 * 每帧用脸部当前的朝向重新展开 → 不管她怎么歪头，问号始终在"同一个相对位置"。
 *
 * 朝向用 Part18 顶点的**二阶矩**算（主方向 = 脸的横轴）：
 *   θ = 0.5 · atan2(2·Sxy, Sxx − Syy)
 * 这样和变形完全一致（不依赖参数名/符号），镜像由 `model.toGlobal()` 统一处理。
 */
function faceFrameLocal(parts = QMARK_TRACK_PARTS) {
  const core = state.model?.internalModel?.coreModel
  if (!core) return null
  const canvas = localCanvas()
  const count = core.getDrawableCount?.() ?? 0
  let sumX = 0
  let sumY = 0
  let n = 0
  const points = []
  for (let i = 0; i < count; i++) {
    const partId = core.getPartId?.(core.getDrawableParentPartIndex?.(i))
    if (!parts.has(partId)) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 1) continue
    for (let v = 0; v < vertexCount; v++) {
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      sumX += p.x
      sumY += p.y
      points.push(p)
      n++
    }
  }
  if (n === 0) return null
  const cx = sumX / n
  const cy = sumY / n
  let sxx = 0
  let syy = 0
  let sxy = 0
  for (const p of points) {
    const dx = p.x - cx
    const dy = p.y - cy
    sxx += dx * dx
    syy += dy * dy
    sxy += dx * dy
  }
  // 主方向 = 脸的横轴；atan2 半角公式给出 (−π/2, π/2] 内的朝向，不会有 π 跳变
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy)
  return { x: cx, y: cy, angle }
}

/** 2D 旋转（局部坐标） */
function rotateVec(x, y, angle) {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return { x: x * c - y * s, y: x * s + y * c }
}

/** 问号可能压到的"她身上"的部件（头发/头饰/背饰/后发/外侧发/头发阴影） */
const QMARK_HAIRY_PARTS = new Set(['Part7', 'Part8', 'Part9', 'Part10', 'Part22', 'Part30', 'Part31'])

/**
 * 诊断：问号当前**是否压到头发**（0 = 没压）。
 *
 * 做法：取 `.qmark-inner` 的屏幕外接矩形，采样 9 个点 → `model.toLocal()` 换算回模型局部 →
 * 用**和点击判定同一套** `pickPartAt()` 三角形测试，看命中的部件是不是头发/头饰/背饰。
 * 为什么要这么测：照片目测分不清"贴着"还是"压着"，而且头发会动 —— 只有逐帧量化才能调出间距。
 */
function markOverlapsHair() {
  const el = document.getElementById('questionMark')
  const inner = el?.querySelector('.qmark-inner')
  const model = state.model
  const core = model?.internalModel?.coreModel
  if (!inner || !core || el.hidden) return null
  const rect = inner.getBoundingClientRect()
  const drawables = collectDrawables(core)
  const canvas = localCanvas()
  let hits = 0
  let total = 0
  for (const u of [0.12, 0.5, 0.88]) {
    for (const v of [0.12, 0.5, 0.88]) {
      const local = model.toLocal({ x: rect.left + rect.width * u, y: rect.top + rect.height * v })
      if (!local) continue
      total++
      const hit = pickPartAt(drawables, local.x, local.y, canvas)
      if (hit && QMARK_HAIRY_PARTS.has(hit.partId)) hits++
    }
  }
  return { hits, total }
}

// ── 嘴部白底（2026-11-12）──────────────────────────────────────────────
// 用户："嘴巴周围有一圈白边"。
// 真机对照：把 `Part32 嘴` 压成 0 → 白框消失、嘴的 line 还在（嘴 line 在 Part33 里）。
// 所以那圈白边是模型"嘴"画层自带的一块**白色底**（贴图里的白底/嘴内底色），
// 平时嘴闭着也画在皮肤上 → 看着像一圈白框。
// 修法（动态、保守）：**嘴闭合时**把那层压 0；一旦张嘴（ParamMouthOpenY > 0.02）就恢复，
// 不影响说话/笑时该有的嘴内效果。
const MOUTH_WHITE_PART = 'Part32'
let mouthWhiteIndex = null
let mouthWhiteHidden = false

function updateMouthWhite(core) {
  if (!core || typeof core.setPartOpacityByIndex !== 'function') return
  if (mouthWhiteIndex === null) {
    const index = partIndexOf(core, MOUTH_WHITE_PART)
    if (index < 0) return
    mouthWhiteIndex = index
  }
  const open = Number(core.getParameterValueById?.('ParamMouthOpenY') ?? 0)
  // ⚠️ 2026-11-12 用户："启动时比嘘的动画，动画时的嘴部消失了"。
  //    原因：启动手势（Scene0 的"右手比嘘"）的嘴是画在 Part32 这块上的 ——
  //    我们为了去掉白框把整层压 0，手势的嘴就一起没了。
  //    所以只在**基础待机动作**（Scene3，待机/思考/审批都播它）期间藏；
  //    启动手势/其它一次性动作原样保留（那段本来就短，白框不明显）。
  const baseMotionOnly = currentMotion === BASE_MOTION
  const hide = baseMotionOnly && !(open > 0.02)
  if (hide !== mouthWhiteHidden) {
    mouthWhiteHidden = hide
    core.setPartOpacityByIndex(mouthWhiteIndex, hide ? 0 : 1)
  }
}

// ── 自绘腮红（2026-11-12）──────────────────────────────────────────────
// 模型自带的腮红（Part21）是单独一块贴图叠在脸上，边缘有颜色落差 —— 缩小显示时
// 能看到一条浅浅的分界线（用户实机截图确认）。做法：把那层藏掉，改画两块
// **柔边径向渐变**（CSS radial-gradient，边缘渐隐到全透明），天然不可能有硬边。
// 位置每帧按脸（Part18）包围盒算，跟着呼吸/动作/镜像一起动（和蚊香眼、问号同一套）。
const BLUSH_PART = 'Part21'
const BLUSH_DX_RATIO = 0.155 // 两眼之间偏侧向（× 脸宽）
const BLUSH_DY_RATIO = 0.07 // 往下（× 脸高）
const BLUSH_SIZE_RATIO = 0.8
const BLUSH_DOWN_RATIO = 0.15 // 画层框里那块腮红偏下 → 中心再往下挪一点才和原画重合 // 自绘腮红相对"模型腮红画层"的大小
const BLUSH_W_RATIO = 0.3 // 宽（× 脸宽，仅兜底）
const BLUSH_H_RATIO = 0.2 // 高（× 脸高）
let blushOriginal = null
let blushLastSize = null

/** 藏掉模型自带的腮红画层（记下原不透明度，方便以后想恢复） */
function setBlushHidden(core, hide) {
  if (!core || typeof core.setPartOpacityByIndex !== 'function') return
  if (hide) {
    if (!blushOriginal) {
      const index = partIndexOf(core, BLUSH_PART)
      if (index < 0) return
      blushOriginal = { index, opacity: core.getPartOpacityByIndex?.(index) ?? 1 }
    }
    core.setPartOpacityByIndex(blushOriginal.index, 0)
  } else if (blushOriginal) {
    core.setPartOpacityByIndex(blushOriginal.index, blushOriginal.opacity)
    blushOriginal = null
  }
}

/** 取某部件下每块画层的屏幕 CSS 包围盒（腮红是左右两块画层；隐藏后几何仍在） */
function partDrawableBoxes(core, canvas, partId, model, sx, sy) {
  const count = core.getDrawableCount?.() ?? 0
  const out = []
  for (let i = 0; i < count; i += 1) {
    if (core.getPartId?.(core.getDrawableParentPartIndex?.(i)) !== partId) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v += 1) {
      const pt = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
    const center = model.toGlobal({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 })
    out.push({
      cx: center.x,
      cy: center.y,
      w: (maxX - minX) * sx,
      h: (maxY - minY) * sy,
    })
  }
  return out
}

/** 设置里的「腮红」开关：true = 显示自绘腮红；false = **完全不显示腮红**（模型那层也保持藏掉） */
/** 诊断：逐帧强制写一组参数（传 null 取消）。只给实验页试姿势用 */
let debugParamOverride = null
export function debugSetParamOverride(values) {
  debugParamOverride = values && typeof values === 'object' ? { ...values } : null
}
function applyDebugParamOverride() {
  if (!debugParamOverride) return
  setParams(debugParamOverride)
}

let blushEnabled = true
export function setBlushEnabled(on) {
  blushEnabled = on === true
}

/** 诊断开关：关掉自绘腮红、并把**模型自带腮红**放回来（A/B 对比用，不是用户开关） */
let blushDebugOff = false
export function debugSetBlushEnabled(on) {
  blushDebugOff = on !== true
  if (blushDebugOff) {
    const root = document.getElementById('blush')
    if (root) root.hidden = true
    const core = state.model?.internalModel?.coreModel
    if (core && blushOriginal) {
      core.setPartOpacityByIndex(blushOriginal.index, blushOriginal.opacity)
      blushOriginal = null
    }
  }
}

/** 每帧：按脸的包围盒摆两块柔边腮红 */
function updateBlush(core) {
  const root = document.getElementById('blush')
  if (!root || !core) return
  if (blushDebugOff) {
    root.hidden = true
    return
  }
  if (!blushEnabled) {
    root.hidden = true
    // 用户把腮红关了 → 模型自带那层也要保持藏掉，否则会露出带分界线的原腮红
    setBlushHidden(core, true)
    return
  }
  const model = state.model
  if (!model) return
  const canvas = localCanvas()
  const sx = Math.abs(model.scale.x)
  const sy = Math.abs(model.scale.y)
  const face = boxToCss(partBoxLocal(core, canvas, DIZZY_FACE_PART), model, sx, sy)
  if (!face) {
    root.hidden = true
    return
  }
  setBlushHidden(core, true)
  root.hidden = false
  // ⚠️ 2026-11-12 用户："你是不是把新的腮红做错了位置" —— 是的。
  //    之前按"脸包围盒 × 比例"硬算，实测明显偏高偏窄（脸框中心本身偏上）：
  //    模型原腮红两块中心 (244.9,401.1)/(325.1,401.1) 约 56×56，
  //    自绘的却跑到 (251.5,368.5)/(295,368.5) 约 42×30。
  //    现在改成**按 Part21 的两块画层逐块摆**（隐藏后几何仍在，和蚊香眼同一套）；
  //    只有完全量不到画层时，才退回"脸包围盒 × 比例"的兜底。
  const boxes = partDrawableBoxes(core, canvas, BLUSH_PART, model, sx, sy)
    .sort((a, b) => a.cx - b.cx)
    .slice(0, 2)
  const els = root.querySelectorAll('.blush')
  const rects = []
  if (boxes.length > 0) {
    for (let i = 0; i < els.length; i += 1) {
      const box = boxes[Math.min(i, boxes.length - 1)]
      rects.push({
        x: box.cx - (box.w * BLUSH_SIZE_RATIO) / 2,
        y: box.cy + box.h * BLUSH_DOWN_RATIO - (box.h * BLUSH_SIZE_RATIO) / 2,
        w: box.w * BLUSH_SIZE_RATIO,
        h: box.h * BLUSH_SIZE_RATIO,
      })
    }
  } else {
    const w = face.w * BLUSH_W_RATIO
    const h = face.h * BLUSH_H_RATIO
    const dx = face.w * BLUSH_DX_RATIO
    const dy = face.h * BLUSH_DY_RATIO
    for (let i = 0; i < els.length; i += 1) {
      const x = face.cx + (i === 0 ? -dx : dx)
      const y = face.cy + dy
      rects.push({ x: x - w / 2, y: y - h / 2, w, h })
    }
  }
  if (!blushLastSize || Math.abs(rects[0].w - blushLastSize.w) > 0.01 || Math.abs(rects[0].h - blushLastSize.h) > 0.01) {
    blushLastSize = { w: rects[0].w, h: rects[0].h }
    for (let i = 0; i < els.length; i += 1) {
      els[i].style.width = `${rects[i].w.toFixed(2)}px`
      els[i].style.height = `${rects[i].h.toFixed(2)}px`
    }
  }
  for (let i = 0; i < els.length; i += 1) {
    els[i].style.transform = `translate3d(${rects[i].x.toFixed(2)}px, ${rects[i].y.toFixed(2)}px, 0)`
  }
}

// ── 蚊香眼（2026-11-09）：审批时的"晕" ─────────────────────────────────
// ACG 的圈圈眼 = **整个眼睛变螺旋**（没有眼白、没有白底）。
// 方案 B（用户实测方案 A 后指定）：**把眼睛画层整体藏掉**（不透明度 0），
//   她的脸就只剩皮肤 + 腮红；再把螺旋画在眼睛原来的位置上 —— 螺旋就是眼睛本身。
// 实测依据（.cache/dizzy-lab）：`core.setPartOpacityByIndex(idx, 0)` 存在，写进去 800ms 后读回仍是 0
//   （不会被动作/物理冲掉）；把 Part13 白眼 / Part14 左眼 / Part16 右眼 藏掉后，
//   眼睛（含睫毛/眼白/瞳孔）全部消失，脸上只剩光洁皮肤 —— 正是参考图那种画法需要的底。
const DIZZY_MEASURE_PARTS = ['Part14', 'Part16'] // 量位置/尺寸用（隐藏后几何仍在）
const DIZZY_HIDE_PARTS = ['Part13', 'Part14', 'Part16'] // 眼睛画层：白眼 / 左眼 / 右眼
const DIZZY_FACE_PART = 'Part18' // 脸：用来把左右位置强制对称
let dizzySpiralReady = false
let dizzyTrace = false
let dizzyTraceAt = 0
const dizzyLastSize = [null, null]
/** 隐藏前的部件不透明度（按 index 记），撤晕眩时原样恢复 */
let dizzyHiddenOriginal = null

/**
 * 诊断开关（只给实验页用；环境变量在渲染端读不到 —— `process` 是 vendor/process-shim.js 的壳）：
 *  · `debugSetDizzyKeepEyes(true)` → 只画螺旋、不藏眼睛，用来肉眼核对"螺旋有没有对准瞳孔"
 *  · `debugSetDizzyTrace(true)` → 打布局日志
 */
let dizzyKeepEyes = false
export function debugSetDizzyKeepEyes(on) {
  dizzyKeepEyes = on === true
}
export function debugSetDizzyTrace(on) {
  dizzyTrace = on === true
}

/** 当前状态要不要"晕"（目前只有 STATE_MAP.approval 带 dizzy:true） */
function dizzyActive() {
  return STATE_MAP[state.currentState]?.dizzy === true
}

/** 按部件 id 找索引（找不到返回 -1） */
function partIndexOf(core, partId) {
  const n = core.getPartCount?.() ?? 0
  for (let i = 0; i < n; i += 1) {
    if (core.getPartId?.(i) === partId) return i
  }
  return -1
}

/**
 * 藏 / 恢复眼睛画层。
 * 每帧都调用一次（hide=true 时重复写 0）—— 动作/表情每帧会重写参数，重写不透明度最保险。
 */
function setDizzyHideEyes(core, hide) {
  if (!core || typeof core.setPartOpacityByIndex !== 'function') return
  if (hide) {
    if (!dizzyHiddenOriginal) {
      const records = []
      for (const id of DIZZY_HIDE_PARTS) {
        const index = partIndexOf(core, id)
        if (index < 0) continue
        records.push({ index, opacity: core.getPartOpacityByIndex?.(index) ?? 1 })
      }
      dizzyHiddenOriginal = records
      state.log(`[晕] 藏眼睛画层 ${records.map((r) => `#${r.index}`).join(',') || '(没找到)'}`)
    }
    for (const r of dizzyHiddenOriginal) core.setPartOpacityByIndex(r.index, 0)
  } else if (dizzyHiddenOriginal) {
    for (const r of dizzyHiddenOriginal) core.setPartOpacityByIndex(r.index, r.opacity)
    dizzyHiddenOriginal = null
  }
}

/** 第一次显示时把螺旋的 path 填进 SVG（path 由纯函数算出来，见 dizzy-math.js） */
function ensureDizzySpiral() {
  if (dizzySpiralReady) return
  const root = document.getElementById('dizzyEyes')
  if (!root) return
  const d = spiralPath()
  for (const path of root.querySelectorAll('.dspiral')) path.setAttribute('d', d)
  dizzySpiralReady = true
}

/** 显示/隐藏蚊香眼（由 STATE_MAP 的 `dizzy` 字段驱动） */
function setDizzyEyes(on) {
  const root = document.getElementById('dizzyEyes')
  if (!root) return
  const want = on === true
  if (!shouldToggleDizzy(root.hidden, want)) return // 已经是目标状态，不重复写 DOM / 打日志
  if (want) {
    ensureDizzySpiral()
    dizzyLastSize[0] = null
    dizzyLastSize[1] = null
  } else {
    // 撤晕眩：把眼睛画层恢复原样（不恢复的话她会一直"没有眼睛"）
    setDizzyHideEyes(state.model?.internalModel?.coreModel, false)
  }
  root.hidden = !want
  state.log(`[晕] 蚊香眼${want ? '显示' : '隐藏'}`)
}

/** 一个部件下所有画层的合并包围盒（局部画布坐标）；没有画层返回 null。
 *  ⚠️ 故意**不过滤"当前不可见"的画层**：眼睛被压闭合时正是看不见的时候，过滤掉就量不到了。 */
function partBoxLocal(core, canvas, partId) {
  const count = core.getDrawableCount?.() ?? 0
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let sumX = 0
  let sumY = 0
  let verts = 0
  let found = false
  for (let i = 0; i < count; i += 1) {
    if (core.getPartId?.(core.getDrawableParentPartIndex?.(i)) !== partId) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    found = true
    for (let v = 0; v < vertexCount; v += 1) {
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
      sumX += p.x
      sumY += p.y
      verts += 1
    }
  }
  // ⚠️ 中心用**顶点质心**而不是包围盒中心：包围盒会被离群顶点（睫毛/高光）带偏，
  //    2026-11-09 实机"一只眼睛跟随不好"就可能来自这里。
  return found
    ? { minX, minY, maxX, maxY, cx: verts ? sumX / verts : (minX + maxX) / 2, cy: verts ? sumY / verts : (minY + maxY) / 2 }
    : null
}

/**
 * 取部件里**最大的一块画层**的包围盒（眼睛 = 那块大的：眼白/瞳孔；睫毛是细长小画层）。
 *
 * 2026-11-09 实机"一只眼睛跟随不好"的真正原因：直接拿整个部件的包围盒当眼睛 ——
 * 实测两个眼睛部件的包围盒一个 41×35、一个 60×36（一边多算了睫毛/高光），
 * 用它的中心当眼睛中心必然一只偏、用它的宽度当螺旋宽度必然偏大。
 */
function biggestDrawableBox(core, canvas, partId) {
  const count = core.getDrawableCount?.() ?? 0
  let best = null
  for (let i = 0; i < count; i += 1) {
    if (core.getPartId?.(core.getDrawableParentPartIndex?.(i)) !== partId) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v += 1) {
      const pt = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
    const area = (maxX - minX) * (maxY - minY)
    if (!best || area > best.area) best = { minX, minY, maxX, maxY, area }
  }
  return best
}

/** 把一个部件包围盒换算成屏幕 CSS 空间的 {cx, cy, w, h}（脸） */
function boxToCss(box, model, sx, sy) {
  if (!box) return null
  const center = model.toGlobal({ x: box.cx ?? (box.minX + box.maxX) / 2, y: box.cy ?? (box.minY + box.maxY) / 2 })
  return {
    cx: center.x,
    cy: center.y,
    w: (box.maxX - box.minX) * sx,
    h: (box.maxY - box.minY) * sy,
  }
}

/**
 * 每帧：把两只"螺旋眼"摆到眼睛原来的位置上。
 *
 * 方案 B：眼睛画层已经被藏掉（只剩皮肤），所以这里直接按**眼睛画层的包围盒**定位 ——
 * 隐藏不会改变几何，量出来就是原来的眼睛位置；左右再以脸中心强制对称（防"一大一小"）。
 */
function updateDizzyEyes(core) {
  const root = document.getElementById('dizzyEyes')
  if (!root || root.hidden || !core) return
  const model = state.model
  if (!model) return
  const canvas = localCanvas()
  const sx = Math.abs(model.scale.x)
  const sy = Math.abs(model.scale.y)
  // 每帧重写一次"藏眼睛"（动作/表情可能重写部件不透明度）
  if (!dizzyKeepEyes) setDizzyHideEyes(core, true)
  const face = boxToCss(partBoxLocal(core, canvas, DIZZY_FACE_PART), model, sx, sy)
  const eyes = DIZZY_MEASURE_PARTS.map((id) => boxToCss(biggestDrawableBox(core, canvas, id), model, sx, sy))
  const layout = dizzyLayout({ eyes: eyes.filter(Boolean), face })
  const els = root.querySelectorAll('.deye')
  if (!layout) {
    for (const el of els) el.style.opacity = '0'
    return
  }
  for (let i = 0; i < els.length; i += 1) {
    const el = els[i]
    const pos = layout.positions[i]
    el.style.transform = `translate3d(${pos.x.toFixed(2)}px, ${pos.y.toFixed(2)}px, 0) translate(-50%, -50%)`
    const last = dizzyLastSize[i]
    if (!last || Math.abs(layout.size.w - last.w) > 0.01 || Math.abs(layout.size.h - last.h) > 0.01) {
      dizzyLastSize[i] = { w: layout.size.w, h: layout.size.h }
      el.style.width = `${layout.size.w.toFixed(2)}px`
      el.style.height = `${layout.size.h.toFixed(2)}px`
    }
    el.style.opacity = '1'
  }
  if (dizzyTrace && Date.now() - dizzyTraceAt > 800) {
    dizzyTraceAt = Date.now()
    const rects = layout.positions.map((p) => `(${p.x.toFixed(0)},${p.y.toFixed(0)})`).join(' ')
    state.log(
      `[晕] 螺旋眼 ${rects} ${layout.size.w.toFixed(1)}x${layout.size.h.toFixed(1)}` +
        ` | 脸 (${face ? `${face.cx.toFixed(0)},${face.cy.toFixed(0)}` : '-'})` +
        ` | 眼框 ${eyes.filter(Boolean).map((e) => `${e.w.toFixed(0)}x${e.h.toFixed(0)}`).join('/')}`,
    )
  }
}

function updateQuestionMarkPosition() {
  const el = document.getElementById('questionMark')
  if (!el || el.hidden) return
  const model = state.model
  if (!model || !contentLocal) return
  const anchor = {
    x: contentLocal.x + (QMARK_ANCHOR_U - QMARK_TOWARD_HER_U) * contentLocal.w,
    y: contentLocal.y + QMARK_ANCHOR_V * contentLocal.h,
  }
  // ── 首选：贴住"模型里问号位置上的那个画层" ─────────────────────────────
  // 它每帧随她的骨骼/物理一起变形 → DOM 问号 = 该画层中心 + 固定偏移，效果就等于
  // "非镜像时模型自带问号跟着她一起摆"（用户 2026-10-12 原话："就像没有镜像之前那样摆动"）。
  const glyph = glyphCenterLocal()
  let target = null
  if (glyph && glyphCalib.localOffset) {
    target = { x: glyph.x + glyphCalib.localOffset.x, y: glyph.y + glyphCalib.localOffset.y }
    // 往她那边靠一点（之前用户说过"离她太远"）：镜像下 local 变小 → 屏幕 x 变大
    target.x -= QMARK_TOWARD_HER_U * contentLocal.w
  }
  // ── 兜底：脸中心 + 脸坐标系偏移（校准没成功时还能正常显示）─────────────
  const face = faceFrameLocal()
  if (face && qmarkFaceOffset === null) {
    const delta = rotateVec(anchor.x - face.x, anchor.y - face.y, -face.angle)
    qmarkFaceOffset = { u: delta.x, v: delta.y }
  }
  if (!target) {
    if (face && qmarkFaceOffset) {
      const back = rotateVec(qmarkFaceOffset.u, qmarkFaceOffset.v, face.angle)
      target = { x: face.x + back.x, y: face.y + back.y }
    } else {
      target = anchor
    }
  }
  const raw = model.toGlobal(target)
  // 平滑：滤掉帧间微抖（0.31px 那种），否则小图上看起来就是"一直在颤"
  if (!qmarkSmooth) qmarkSmooth = { x: raw.x, y: raw.y }
  else {
    qmarkSmooth.x += (raw.x - qmarkSmooth.x) * QMARK_SMOOTH
    qmarkSmooth.y += (raw.y - qmarkSmooth.y) * QMARK_SMOOTH
  }
  // 位置走合成层 translate3d（比每帧改 left/top 稳：不触发布局、也不重新采样）
  el.style.transform = `translate3d(${qmarkSmooth.x.toFixed(2)}px, ${qmarkSmooth.y.toFixed(2)}px, 0) translate(-50%, -50%)`
  // 尺寸只在模型缩放真的变了才写（每帧重写 width/height 会让图片反复重采样 → 颤）
  const sx = Math.abs(model.scale.x)
  const sy = Math.abs(model.scale.y)
  const w = QMARK_LOCAL_W * sx
  const h = QMARK_LOCAL_H * sy
  if (Math.abs(w - qmarkLastSize.w) > 0.01 || Math.abs(h - qmarkLastSize.h) > 0.01) {
    qmarkLastSize = { w, h }
    el.style.width = `${w}px`
    el.style.height = `${h}px`
  }
  if (qmarkTrace && Date.now() - qmarkTraceAt > 500) {
    qmarkTraceAt = Date.now()
    const core = model.internalModel?.coreModel
    const angleZ = core?.getParameterValueById ? Number(core.getParameterValueById('ParamAngleZ')) : NaN
    const angle = (() => {
      const inner = el.querySelector('.qmark-inner')
      if (!inner) return 0
      const m = new DOMMatrix(getComputedStyle(inner).transform)
      return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI)
    })()
    // 验证"协同"：脸的朝向变化时，问号相对脸的**距离**应该基本不变（偏移在脸坐标系里固定）
    const rel = (() => {
      if (!face) return null
      const faceScreen = model.toGlobal({ x: face.x, y: face.y })
      const dx = qmarkSmooth.x - faceScreen.x
      const dy = qmarkSmooth.y - faceScreen.y
      return { d: Math.hypot(dx, dy), a: (Math.atan2(dy, dx) * 180) / Math.PI }
    })()
    // 诊断：所有"头发/头饰/背饰"部件的局部横向范围 vs 问号局部 x —— 算"要留多少间距才不压"
    const hairSpan = (() => {
      const core = model.internalModel?.coreModel
      if (!core) return null
      const canvas = localCanvas()
      const count = core.getDrawableCount?.() ?? 0
      const HAIRY = new Set(['Part7', 'Part8', 'Part9', 'Part10', 'Part22', 'Part30', 'Part31'])
      let minX = Infinity
      let maxX = -Infinity
      for (let i = 0; i < count; i++) {
        const partId = core.getPartId?.(core.getDrawableParentPartIndex?.(i))
        if (!HAIRY.has(partId)) continue
        const positions = core.getDrawableVertexPositions?.(i)
        const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
        for (let v = 0; v < vertexCount; v++) {
          const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
          if (p.x < minX) minX = p.x
          if (p.x > maxX) maxX = p.x
        }
      }
      return Number.isFinite(minX) ? { minX, maxX } : null
    })()
    const overlap = markOverlapsHair()
    // 诊断："她整体动多少" vs "问号动多少" —— 找出问号到底该跟哪个参考点
    //   身体(Part23) / 秋千(Part5) / 全部画层质心（= 整个人的位置）
    const bodyStat = faceFrameLocal(new Set(['Part23']))
    const swingStat = faceFrameLocal(new Set(['Part5']))
    const allStat = (() => {
      const core2 = model.internalModel?.coreModel
      if (!core2) return null
      const canvas = localCanvas()
      const count = core2.getDrawableCount?.() ?? 0
      let sx = 0
      let sy = 0
      let n = 0
      for (let i = 0; i < count; i++) {
        if (core2.getDrawableDynamicFlagIsVisible && !core2.getDrawableDynamicFlagIsVisible(i)) continue
        const positions = core2.getDrawableVertexPositions?.(i)
        const vc = core2.getDrawableVertexCount?.(i) ?? 0
        if (!positions || vc < 3) continue
        for (let v = 0; v < vc; v++) {
          const p2 = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
          sx += p2.x
          sy += p2.y
          n++
        }
      }
      return n > 0 ? { x: sx / n, y: sy / n } : null
    })()
    const glyph = glyphCenterLocal()
    state.log(
      `问号 x=${qmarkSmooth.x.toFixed(1)} y=${qmarkSmooth.y.toFixed(1)} 角度=${angle}° 抖动=${qmarkTraceMaxDelta.toFixed(2)}px ` +
        `脸中心=(${face ? face.x.toFixed(0) : '-'},${face ? face.y.toFixed(0) : '-'}) 脸朝向=${face ? ((face.angle * 180) / Math.PI).toFixed(1) : '-'}° ` +
        `ParamAngleZ=${Number.isFinite(angleZ) ? angleZ.toFixed(1) : '-'} 相对脸=${rel ? `${rel.d.toFixed(1)}px@${rel.a.toFixed(1)}°` : '-'} ` +
        `身体=(${bodyStat ? bodyStat.x.toFixed(0) : '-'},${bodyStat ? bodyStat.y.toFixed(0) : '-'}) 秋千=(${swingStat ? swingStat.x.toFixed(0) : '-'},${swingStat ? swingStat.y.toFixed(0) : '-'}) 全体=(${allStat ? allStat.x.toFixed(0) : '-'},${allStat ? allStat.y.toFixed(0) : '-'}) ` +
        `模型问号画层=${glyph ? `(${glyph.x.toFixed(0)},${glyph.y.toFixed(0)}) ${(glyph.w * 0.07).toFixed(1)}x${(glyph.h * 0.07).toFixed(1)}CSS` : '-'} ` +
        `压发=${overlap ? `${overlap.hits}/${overlap.total}` : '-'}`,
    )
  }
  // 抖动量化：相邻帧之间**显示位置**的跳变（<0.5px 肉眼基本看不出来；>1px 会明显"颤"）
  if (qmarkTrace) {
    if (qmarkTracePrevX !== null) {
      qmarkTraceMaxDelta = Math.max(
        qmarkTraceMaxDelta,
        Math.abs(qmarkSmooth.x - qmarkTracePrevX),
        Math.abs(qmarkSmooth.y - qmarkTracePrevY),
      )
    }
    qmarkTracePrevX = qmarkSmooth.x
    qmarkTracePrevY = qmarkSmooth.y
  } else {
    qmarkTraceMaxDelta = 0
  }
}

/**
 * 临时弹一个特效表情，过一会儿恢复（右键弹问号就靠它）。
 *
 * ⚠️ **恢复不能让"提问状态"的问号被误清**：agent 在等你回答时，状态就是 `question`，
 * 那个问号是**常驻**的。所以恢复方式是"把当前状态该有的表情重新应用一遍" ——
 * 状态本来就是 question 时，等于再应用一次 question，问号留着。
 *
 * ⚠️ **但"一次性特效"不能被复活**（这个坑我踩了）：
 * `done` 是 `{ once: true, expression: 'happy' }` —— 闭眼笑 + 星光，**演完就该撤**
 * （用户明确要求过"从叉腰切换成待机后笑眼不再留存"）。如果恢复时照搬
 * `STATE_MAP['done'].expression`，右键弹完问号后她就会**卡在闭眼笑**上，
 * 而且不会再有东西来清它（实测反馈："右键之后一段时间，问号消失，出现如图表情"）。
 * 所以：一次性且不带 keepEffect 的态，恢复成**基础表情**（idle 的 reset），
 * 其余（idle/running/error/question，以及 keepEffect 的 approval）照搬自己的。
 *
 * ⚠️ 状态不是 question 时，额外**显式把 Param6 清 0**：`reset` 表情的参数表里
 * **没有** Param6（只有 惊喜/圈圈/开心/墨镜 四个），只靠"替换表情"不保险。
 *
 * @param {string} name 表情名（question / surprise / spiral / happy / sunglasses）
 * @param {number} ms   停留时长
 * @returns {boolean} 是否真的应用了
 */
/**
 * ── 部件级命中测试（左键分区互动的地基）──────────────────────────────
 *
 * 用户问："可以区分昔涟头顶跟面部吗？" → **可以，而且能做部件级**。
 *
 * 依据（两条都不是猜的）：
 *  ① `Cyrene.cdi3.json` 里有**具名部件表**（`Part18 脸` / `Part7 头饰` / `Part5 秋千` …）
 *  ② `cubism4` 提供 `getDrawableParentPartIndex(i)`（画层→部件）、
 *     `getDrawableVertexPositions(i)` / `getDrawableVertexIndices(i)`（画层三角形）、
 *     `getPartId(i)` / `getDrawableRenderOrders(i)`（z 序）
 *
 * 做法：点击点经 `model.toLocal()` 逆变换到**模型局部像素**，再按 **`renderOrder` 从大到小**
 * （画面最上层 → 下）取第一个包含该点的**画层三角形**，交给该部件的交互区。
 *
 * ⚠️ 三处必须与库一致，否则整体错位（详见 docs/接手复核报告.md §2）：
 *    · 顶点换算用 `rawToLocal()`（系数 = PixelsPerUnit、**Y 取负**）
 *    · z 序用 `renderOrder`（本模型它是下标的一个**置换**，不是恒等）
 *    · 判定用**三角形**而不是包围盒（否则头发和脸会混在一起）
 *
 * 部件名表与交互区表都在 `../hit-test.js`（纯数据、可自测）。
 */

/**
 * 模型局部像素的换算基准。
 *
 * ⚠️ 系数是 **`PixelsPerUnit`**（本模型 3500），不是 `originalWidth`（= `CanvasWidth`，本模型 4200）。
 * 本模型 `CanvasHeight` 恰好等于 `PixelsPerUnit`（都是 3500），所以只错 X 的时候
 * "Y 看起来是对的" —— 这种巧合最容易骗过自查 ✗
 */
function localCanvas() {
  const im = state.model?.internalModel
  const ppu = im?.pixelsPerUnit ?? 0
  const w = im?.originalWidth ?? 0
  const h = im?.originalHeight ?? 0
  if (ppu > 0 && w > 0 && h > 0) return { ppu, canvasWidth: w, canvasHeight: h }
  // 兜底：拿不到 PixelsPerUnit 时退化成"系数=画布尺寸"，至少不崩（会退化但不静默错位到离谱）
  const fw = im?.width || state.model?.width || 1
  const fh = im?.height || state.model?.height || 1
  return { ppu: fw, canvasWidth: fw, canvasHeight: fh }
}

/** 把当前模型的画层整理成 `pickPartAt` 要的形状（一次点击只做一次） */
function collectDrawables(core) {
  const count = core.getDrawableCount?.() ?? 0
  const out = []
  for (let i = 0; i < count; i++) {
    const positions = core.getDrawableVertexPositions?.(i)
    if (!positions || positions.length < 6) continue
    out.push({
      index: i,
      partId: core.getPartId?.(core.getDrawableParentPartIndex?.(i)),
      // ⚠️ 用 renderOrders（画的先后），不是下标 —— 本模型两者是一个置换
      renderOrder: core.getDrawableRenderOrders?.(i) ?? i,
      positions,
      indices: core.getDrawableVertexIndices?.(i),
      visible: core.getDrawableDynamicFlagIsVisible ? !!core.getDrawableDynamicFlagIsVisible(i) : true,
    })
  }
  return out
}

/**
 * 调试：列出模型里的**全部部件**（`getPartCount()` + `getPartId(i)`），
 * 附上我方 `PART_NAMES` 表里的名字 —— 用来**对账**
 * （`cdi3.json` 的 Id→Name 表 与 模型运行时返回的 id 是不是同一套）。
 */
export function debugAllParts() {
  const core = state.model?.internalModel?.coreModel
  if (!core) return []
  const n = core.getPartCount?.() ?? 0
  const out = []
  for (let i = 0; i < n; i++) {
    const id = core.getPartId?.(i)
    out.push({ index: i, id, name: PART_NAMES[id] ?? '(未收录)' })
  }
  return out
}

/**
 * 诊断用：把内部的 Cubism CoreModel 暴露出来（只给"实验页/排错"用，业务代码别依赖它）。
 *
 * 2026-11-09 加它是因为蚊香眼要验证"能不能把眼睛画层藏起来"（`setPartOpacityByIndex` 到底存不存在、
 * 写进去会不会被 `update()` 覆盖）—— 光看文档/压缩代码猜不出，只能拿真模型试。
 */
/** 诊断：列出某部件下每个画层的屏幕 CSS 包围盒（查腮红/嘴这类"分块"画层的位置） */
export function debugDrawableBoxes(partId) {
  const core = state.model?.internalModel?.coreModel
  const model = state.model
  if (!core || !model) return null
  const canvas = localCanvas()
  const sx = Math.abs(model.scale.x)
  const sy = Math.abs(model.scale.y)
  const count = core.getDrawableCount?.() ?? 0
  const out = []
  for (let i = 0; i < count; i += 1) {
    if (core.getPartId?.(core.getDrawableParentPartIndex?.(i)) !== partId) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v += 1) {
      const pt = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
    const center = model.toGlobal({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 })
    out.push({ index: i, cx: +center.x.toFixed(1), cy: +center.y.toFixed(1), w: +((maxX - minX) * sx).toFixed(1), h: +((maxY - minY) * sy).toFixed(1) })
  }
  return out
}

/** 诊断：立刻应用某状态的 force 并读回（查"写进去到底有没有留住"） */
export function debugForceNow(name) {
  const mapped = STATE_MAP[name] ?? STATE_MAP.idle
  if (mapped.force) setParams(mapped.force)
  const core = state.model?.internalModel?.coreModel
  const read = {}
  for (const id of Object.keys(mapped.force ?? {})) read[id] = core?.getParameterValueById?.(id) ?? null
  return { force: mapped.force ?? null, read }
}

/** 诊断：逐帧采样参数（在 beforeModelUpdate 里读 = 真正进渲染的值） */
let debugWatch = null
export function debugStartParamWatch(ids, ms = 3000) {
  debugWatch = { ids: [...ids], until: performance.now() + ms, seen: 0, min: {}, max: {} }
  return debugWatch.ids
}
export function debugParamWatch() {
  if (!debugWatch) return null
  return { ids: debugWatch.ids, seen: debugWatch.seen, min: debugWatch.min, max: debugWatch.max, done: performance.now() > debugWatch.until }
}
function debugSampleParams(core) {
  if (!debugWatch) return
  for (const id of debugWatch.ids) {
    const v = core?.getParameterValueById?.(id)
    if (!Number.isFinite(v)) continue
    debugWatch.min[id] = debugWatch.min[id] === undefined ? v : Math.min(debugWatch.min[id], v)
    debugWatch.max[id] = debugWatch.max[id] === undefined ? v : Math.max(debugWatch.max[id], v)
  }
  debugWatch.seen += 1
}

/** 诊断：当前状态 / 手部过渡是否在跑 / 蚊香眼是否开着（只给实验页用） */
export function debugInfo() {
  return {
    currentState: state.currentState,
    handMixActive: handMix !== null,
    dizzyActive: dizzyActive(),
    dizzyEyePartsHidden: dizzyHiddenOriginal ? dizzyHiddenOriginal.length : 0,
  }
}

export function debugCoreModel() {
  return state.model?.internalModel?.coreModel ?? null
}

/** 诊断用：读/写某个部件的整体不透明度（找不到返回 null）。 */
export function debugPartOpacity(partId, opacity) {
  const core = state.model?.internalModel?.coreModel
  if (!core) return null
  const n = core.getPartCount?.() ?? 0
  for (let i = 0; i < n; i += 1) {
    if (core.getPartId?.(i) !== partId) continue
    if (Number.isFinite(opacity)) {
      if (typeof core.setPartOpacityByIndex === 'function') core.setPartOpacityByIndex(i, opacity)
      else if (typeof core.setPartOpacity === 'function') core.setPartOpacity(partId, opacity)
    }
    return { index: i, id: partId, opacity: core.getPartOpacityByIndex?.(i) ?? null }
  }
  return null
}

/**
 * 窗口坐标 → **模型局部像素**。
 *
 * ⚠️ 用 `model.toLocal()` —— 它和渲染是同一套变换，所以换算出来的坐标系
 *    就是 `rawToLocal()`（= 库的 `getDrawableVertices`）那一套。
 *    **这正是"两边必须同一套"的含义**：点击点走 toLocal，顶点走 rawToLocal。
 */
function toLocalPixels(clientX, clientY) {
  try {
    return state.model?.toLocal({ x: clientX, y: clientY }) ?? null
  } catch {
    return null
  }
}

/**
 * 调试专用：返回**最前面**那个命中的部件，**不管它有没有配交互区**。
 * 排查"点了没反应"时必须知道"到底命中了谁" ✓
 */
export function debugFrontPartName(clientX, clientY) {
  const model = state.model
  const core = model?.internalModel?.coreModel
  if (!model || !core || !state.ready) return null
  const local = toLocalPixels(clientX, clientY)
  if (!local) return null
  const hit = pickPartAt(collectDrawables(core), local.x, local.y, localCanvas())
  if (!hit) return null
  return {
    partId: hit.partId,
    partName: PART_NAMES[hit.partId] ?? hit.partId,
    zone: PART_ZONES[hit.partId] ?? null,
    drawable: hit.index,
  }
}

/**
 * 命中哪个部件 → 属于哪个交互区。
 *
 * 语义（2026-10-05 重定）：**最前面的部件说了算** ——
 *   按 `renderOrder` 从大到小（= 从画面最上层往下）取**第一个**包含点击点的部件；
 *   它配了区就返回那个区，没配区就返回 `null`（什么都不发生）。
 *
 * 为什么不再"跳过没配区的部件继续往后找"：那会让点身体/头发**穿透到最底层的秋千背景板**，
 * 于是"没配区的部件什么都不做"这条根本不成立 ✗；
 * 而"点眼睛要算脸"这个原始动机，已经靠**把面部簇整体配成 `face`** 解决了 ✓
 * （两侧长发点了没反应，正是用户 2026-10-05 要的行为）
 *
 * @param {number} clientX 窗口 CSS 像素
 * @param {number} clientY
 * @returns {{zone: string, partId: string, drawable: number, partName: string}|null}
 */
export function hitPart(clientX, clientY) {
  const model = state.model
  const core = model?.internalModel?.coreModel
  if (!model || !core || !state.ready) return null
  const local = toLocalPixels(clientX, clientY)
  if (!local) return null

  const hit = pickPartAt(collectDrawables(core), local.x, local.y, localCanvas(), {
    zoneOf: (partId) => PART_ZONES[partId] ?? null,
  })
  if (!hit || !hit.zone) return null
  return {
    zone: hit.zone,
    partId: hit.partId,
    drawable: hit.index,
    partName: PART_NAMES[hit.partId] ?? hit.partId,
  }
}

/**
 * 调试用：把每个"有交互区"的部件的**画层包围盒**换算成窗口像素列出来，方便和画面核对。
 * ⚠️ 只在 `PET_ZONE_DEBUG=1` 时用 —— 命中判定本身走的是三角形，这里只是给人看的。
 */
export function debugZoneBoxes() {
  const model = state.model
  const core = model?.internalModel?.coreModel
  if (!model || !core || !state.ready) return []
  const canvas = localCanvas()
  const count = core.getDrawableCount?.() ?? 0
  const boxes = []
  for (let i = 0; i < count; i++) {
    const partId = core.getPartId?.(core.getDrawableParentPartIndex?.(i))
    const zone = PART_ZONES[partId]
    if (!zone) continue
    const positions = core.getDrawableVertexPositions?.(i)
    const vertexCount = core.getDrawableVertexCount?.(i) ?? 0
    if (!positions || vertexCount < 3) continue
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (let v = 0; v < vertexCount; v++) {
      // ⚠️ 与 pickPartAt 用**同一个**换算（rawToLocal），否则框和判定又会对不上
      const p = rawToLocal(positions[v * 2], positions[v * 2 + 1], canvas)
      minX = Math.min(minX, p.x)
      maxX = Math.max(maxX, p.x)
      minY = Math.min(minY, p.y)
      maxY = Math.max(maxY, p.y)
    }
    // 局部像素 → 窗口（和渲染同一套变换）
    const tl = model.toGlobal({ x: minX, y: minY })
    const br = model.toGlobal({ x: maxX, y: maxY })
    boxes.push({ zone, partId, partName: PART_NAMES[partId] ?? partId, x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y })
  }
  return boxes
}

export function pokeExpression(name, ms = 1700) {
  if (!state.model || !state.ready) return false
  // 镜像时的问号由 DOM 画（模型里的问号会被镜像成反问号），给它一个"显示窗口"
  if (name === 'question') {
    questionFlashUntil = Date.now() + Math.max(200, ms)
    clearTimeout(questionFlashTimer)
    questionFlashTimer = setTimeout(() => {
      questionFlashUntil = 0
      syncDomQuestionMark()
    }, Math.max(200, ms))
    // 连点右键时要从头晃一遍，而不是接着上一次的进度（动画是"一次性"的）
    syncDomQuestionMark(true)
  }
  setExpression(name)
  clearTimeout(pokeTimer)
  pokeTimer = setTimeout(() => {
    const mapped = STATE_MAP[state.currentState]
    const transient = mapped === undefined || (mapped.once === true && mapped.keepEffect !== true)
    setExpression(transient ? STATE_MAP.idle.expression : mapped.expression)
    if (state.currentState !== 'question') setParams({ Param6: 0 })
  }, Math.max(200, ms))
  return true
}

/**
 * 每帧应用状态参数。
 *
 * ⚠️ 为什么必须挂在 `beforeModelUpdate` 上，而不是用 app.ticker 自己跑：
 *   读 pixi-live2d-display 的 update 流程（从压缩代码里还原）——
 *     emit("beforeMotionUpdate") → motionManager.update()   ← 动作把 37 个参数全写一遍
 *     → expressionManager.update()                          ← 表情在后，所以能压过动作
 *     → eyeBlink（**仅当没有动作播放时**才跑）
 *     → physics / pose
 *     → emit("beforeModelUpdate") → coreModel.update()
 *   所以：
 *     · 用 ticker 写参数会被动作每帧覆写，**根本不生效**；
 *     · `beforeModelUpdate` 是动作/表情/物理都跑完之后、提交渲染之前的最后时机。
 *   另一个后果：**动作在播时库不会自动眨眼**（`if (!motionUpdated) eyeBlink...`），
 *   眨眼由动作自带的 `ParamEyeLOpen` 曲线负责 —— 我们不必也不该另外驱动。
 */
/**
 * 参数采样器 —— 用来"看懂"一个动作到底做了什么。
 *
 * 背景：这个模型的 4 个动作都叫 Scene1~4，光看名字不知道是什么。
 * 而它的"表情"其实是**特效开关**（墨镜/星星/问号/闪耀/思考/手指/招牌/秋千…），
 * 所以只要把这些参数**随时间的取值**采下来，就能反推出每个动作的内容 ——
 * 比逐帧截图省事得多，也更准（能看到精确的起止时刻）。
 *
 * 打开方式：PET_SAMPLE_PARAMS=1（可配 PET_SAMPLE_MS 指定采样时长）
 */
const WATCH_PARAMS = {
  Param: '惊喜', Param2: '圈圈', Param3: '开心', Param15: '嘻嘻',
  Param4: '墨镜', Param5: '星星', Param6: '问号', Param7: '闪耀', Param8: '问号WL',
  Param9: '思考', Param10: '招牌1', Param11: '招牌2', Param12: '手指',
  Param13: '秋千1', Param14: '秋千2', Param16: '绳子', Param17: '叉腰1', Param18: '叉腰2',
  Param19: '左腿摇晃', Param20: '右腿摇晃', Param21: '左鞋摇晃', Param22: '右鞋摇晃',
  Param23: '秋千摇晃1', Param24: '秋千摇晃2',
  Param25: '摆动WL1', Param26: '摆动WL2', Param27: '跟随WL1', Param28: '跟随WL2',
  Param29: '头发WL1', Param30: '头发WL2', Param31: '秋千特殊', Param32: '秋千开关',
  ParamEyeLOpen: '左眼开闭', ParamEyeROpen: '右眼开闭',
  ParamMouthOpenY: '嘴开闭', ParamAngleX: '角度X', ParamAngleZ: '角度Z', ParamBreath: '呼吸',
}

let sampler = null

function samplerBegin(durationMs) {
  sampler = { t0: performance.now(), durationMs, data: new Map(Object.keys(WATCH_PARAMS).map((k) => [k, []])) }
}

/** 在 beforeModelUpdate 里调用；顺手把状态参数也应用了 */
function samplerSample(core) {
  if (!sampler) return
  const t = performance.now() - sampler.t0
  for (const id of sampler.data.keys()) {
    let value
    try {
      value = core.getParameterValueById(id)
    } catch {
      value = undefined
    }
    sampler.data.get(id).push([t, value])
  }
}

function samplerFinish() {
  if (!sampler) return
  const { durationMs, data } = sampler
  const lines = []
  for (const [id, series] of data) {
    const valid = series.filter(([, v]) => typeof v === 'number')
    if (!valid.length) continue
    const values = valid.map(([, v]) => v)
    const min = Math.min(...values)
    const max = Math.max(...values)
    // 全程贴着 0 的参数没有信息量，跳过
    if (Math.abs(min) < 0.05 && Math.abs(max) < 0.05) continue
    // 找一个"明显的活动区间"：|v| 超过阈值的第一刻与最后一刻
    const threshold = Math.max(0.15, Math.max(Math.abs(min), Math.abs(max)) * 0.3)
    const active = valid.filter(([, v]) => Math.abs(v) >= threshold)
    const from = active.length ? (active[0][0] / 1000).toFixed(2) : '-'
    const to = active.length ? (active[active.length - 1][0] / 1000).toFixed(2) : '-'
    const steady = Math.abs(max - min) < 0.05
    lines.push(
      `  ${id.padEnd(16)} 「${WATCH_PARAMS[id]}」  范围 ${min.toFixed(2)}~${max.toFixed(2)}` +
        (steady ? ' 恒定' : `  活动 ${from}~${to}s`),
    )
  }
  state.log(`===== 参数采样（${(durationMs / 1000).toFixed(1)}s）=====`)
  for (const l of lines) state.log(l)
  state.log(`===== 采样结束，共 ${lines.length} 个有变化的参数 =====`)
  sampler = null
}

function applyState() {
  const mapped = STATE_MAP[state.currentState] ?? STATE_MAP.idle
  if (mapped.params && Object.keys(mapped.params).length) setParams(mapped.params)
  if (state.currentState === 'error') setParams(ERROR_FACE)
  // 道具渐变（两段式过渡）：位置在状态参数之后，才能盖过它们
  stepPropFade(performance.now())
  // ⚠️ **最后一步**：压掉"动作每帧会写回来"的参数。
  //    本函数就挂在 `beforeModelUpdate`（动作/表情/物理都跑完之后、提交渲染之前），
  //    所以这里的写入能压过动作。
  //    实机教训：秋千动作（Scene4）自己会把 `Param9`「思考」推到 1 →
  //    荡秋千时冒出一只"思考的手"，加上抓绳两只 = **三只手**。
  //    手部姿势优先走"两段式混合"（不跳变、也不重叠）；没在过渡时才直接写 force。
  const mixed = stepHandPoseMix(performance.now())
  if (mixed !== null) {
    setParams(mixed)
  } else if (mapped.force) {
    setParams(mapped.force)
    // ⚠️ **必须同步记下**：稳态也往这些参数里写值，不记的话
    //    下一次过渡会拿"动作的原始值"当起点 —— 于是第一帧先跳回动作值、再往下走 = **弹两下**
    //    （实机日志实测：`阶段0 p=0.00 9=0.987`，而稳态时它明明是 0）。
    lastHandValues = { ...mapped.force }
    lastForce = { ...mapped.force }
  }
  // 被弹的振荡：**最后叠加**（位置在动作/表情/物理之后），所以是在正常动作之上"颤一下" ✓
  const flicked = stepFlick(performance.now())
  if (flicked !== null) setParams(flicked)
  // 实验页的"试姿势"覆盖（只影响诊断；正常运行时不生效）
  applyDebugParamOverride()
  // 蚊香眼：只由状态表决定（目前只有 approval 带 dizzy:true）——
  // 放在这里是为了和状态切换同一帧生效/消失，不依赖额外的事件。
  setDizzyEyes(mapped.dizzy === true)
  // 眨眼也在这里输出 —— 位置在动作之后，才能压过被动作冻结的眼睛参数
  applyBlink(performance.now())
  // 视线追踪（眼神 + 轻微转头）：叠加在动作与眨眼之上，摸头/审批蚊香眼时自动平滑回正
  applyGaze(performance.now())
  // ⚠️ **最后一步**：分区互动的临时参数覆盖（摸头顶）。
  //    必须排在 `applyBlink()` 之后 —— 否则眨眼接管会把我们压下去的眼睑又顶回来 ✗
  applyPokeParams()
}

// ── 视线追踪（眼神 + 轻微转头）─────────────────────────────────────
let gazeTarget = { x: 0, y: 0 }
let gazeCurrent = { x: 0, y: 0 }
let gazeEnabled = true
let gazeLastAt = 0

export function setGaze(payload) {
  gazeEnabled = payload?.enabled !== false
  if (!gazeEnabled) {
    gazeTarget = { x: 0, y: 0 }
    return
  }
  const x = Number.isFinite(payload?.x) ? payload.x : 0
  const y = Number.isFinite(payload?.y) ? payload.y : 0
  gazeTarget = { x, y }
}

function applyGaze(now) {
  const dt = gazeLastAt > 0 ? now - gazeLastAt : 16
  gazeLastAt = now
  // 审批蚊香眼 / 摸头闭眼中 / 开关关闭时平滑回正，不与特殊动作打架
  const active = gazeEnabled && !dizzyActive() && pokeCfg === null
  const goal = active ? gazeTarget : { x: 0, y: 0 }
  gazeCurrent = stepGaze(gazeCurrent, goal, dt)
  if (Math.abs(gazeCurrent.x) < 0.001 && Math.abs(gazeCurrent.y) < 0.001) return

  const core = state.model?.internalModel?.coreModel
  if (!core) return
  const deltas = gazeParamDeltas(gazeCurrent)
  const clampRange = {
    ParamEyeBallX: [-1, 1],
    ParamEyeBallY: [-1, 1],
    ParamAngleX: [-30, 30],
    ParamAngleY: [-30, 30],
    ParamAngleZ: [-30, 30],
  }
  const out = {}
  for (const [id, delta] of Object.entries(deltas)) {
    let base = 0
    try {
      base = core.getParameterValueById(id) ?? 0
    } catch {
      continue
    }
    const [lo, hi] = clampRange[id] ?? [-30, 30]
    out[id] = Math.min(hi, Math.max(lo, base + delta))
  }
  setParams(out)
}

/**
 * 分区互动的**临时参数覆盖层**（"摸头顶"用）。
 *
 * 为什么需要它、而不是用现成表情：见 `motion-policy.js` 的 `HEAD_PAT` 注释
 * （`surprise` 实测几乎看不出来；`happy` 被 `done` 状态占着）。
 *
 * ⚠️ 它是**按时间推进**的，不是"贴上去再撤掉"：
 *    每帧用 `headPatEnvelope()` 算出 0..1 的包络，再喂给 `resolvePokeParams()`，
 *    所以"歪过去 → 停住 → 回正"是平滑的（用户实测反馈"没有过渡"就是这里改的）。
 *    到点后**不再写**任何值 —— 下一帧动作/眨眼自然接管，不存在"回弹"。
 */
let pokeCfg = null
let pokeStartAt = 0

/** 在 `applyState()` 的最后调用；返回是否真的写了东西 */
function applyPokeParams() {
  if (pokeCfg === null) return false
  const elapsed = performance.now() - pokeStartAt
  if (elapsed > pokeCfg.totalMs) {
    pokeCfg = null
    return false
  }
  const core = state.model?.internalModel?.coreModel
  if (!core) return false
  // ⚠️ 读的是"动作 + 眨眼刚写完"的当前值（本函数排在 applyBlink 之后），
  //    这样 `{to}` 混合的起点、`{add}` 叠加的基准都是**这一帧的真实值**
  const values = resolvePokeParams(pokeCfg, elapsed, (id) => {
    try {
      return core.getParameterValueById(id) ?? 0
    } catch {
      return 0
    }
  })
  if (!Object.keys(values).length) return false
  setParams(values)
  return true
}

/**
 * 开始一次「分区反应」：按 `cfg`（`HEAD_PAT` 那种形状）在 `cfg.totalMs` 内走完缓动包络。
 * @param {{params:object, riseMs:number, holdMs:number, fallMs:number, totalMs:number}} cfg
 */
export function pokeParams(cfg) {
  if (!state.ready || !state.model || !cfg) return false
  pokeCfg = cfg
  pokeStartAt = performance.now()
  return true
}

/** 摸头顶 → "舒服得闭上眼 + 轻轻歪头"（含缓动，参数表在 `motion-policy.js` 的 `HEAD_PAT`） */
export function patHead() {
  return pokeParams(HEAD_PAT)
}

/** 初始化：创建 PIXI 应用并加载模型 */
export async function init({ canvas, modelUrl, log, forceMotion, sampleMs, handDebug: handDebugFlag, qmarkTrace: qmarkTraceFlag, cachedFit, onFitReady }) {
  state.canvas = canvas
  state.log = log ?? (() => {})
  handDebug = handDebugFlag === true
  qmarkTrace = qmarkTraceFlag === true
  if (!window.PIXI?.live2d?.Live2DModel) {
    throw new Error('PIXI.live2d 未就绪 —— vendor 脚本没加载成功？')
  }
  if (typeof Live2DCubismCore === 'undefined') {
    throw new Error('Live2DCubismCore 未就绪 —— live2dcubismcore.min.js 没加载成功？')
  }

  const app = new PIXI.Application({
    view: canvas,
    width: canvas.clientWidth || 260,
    height: canvas.clientHeight || 300,
    backgroundAlpha: 0, // 透明窗，背景必须全透
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
    // 必须保留绘制缓冲：alpha 掩码要靠 drawImage(webglCanvas) 取样，
    // 默认 false 时在渲染循环之外读到的是空白（实测坑）。
    preserveDrawingBuffer: true,
  })
  state.app = app

  state.log(`Cubism Core 版本 = ${Live2DCubismCore.Version.csmGetVersion()}`)
  state.log(
    `Core 支持的最新 moc3 版本 = ${Live2DCubismCore.Version.csmGetLatestMocVersion()}（5 = Cubism 5.0）`,
  )

  // autoHitTest / autoFocus 关掉：命中测试我们自己用 alpha 掩码做，
  // 而且模型**没有声明 HitAreas**（实测），库的 hitTest 本来也测不出东西。
  // 注：v0.5.0 起 autoInteract 已废弃，拆成这两个选项。
  const model = await PIXI.live2d.Live2DModel.from(modelUrl, { autoHitTest: false, autoFocus: false })
  state.model = model
  app.stage.addChild(model)

  state.log(`模型已加载：${model.width.toFixed(0)}×${model.height.toFixed(0)}`)
  const groups = model.internalModel?.settings?.groups ?? []
  for (const g of groups) state.log(`  分组 ${g.Name}: ${(g.Ids ?? []).join(', ') || '(空)'}`)
  const exprs = model.internalModel?.settings?.expressions ?? []
  state.log(`  表达式 ${exprs.length} 个：${exprs.map((e) => e.Name).join(', ')}`)
  const motions = Object.entries(model.internalModel?.settings?.motions ?? {})
  for (const [g, arr] of motions) state.log(`  动作组 ${g}: ${arr.length} 个`)

  // 构图：优先套用缓存（立即可用，不会出现"打开一会突然变大"）；
  // 没有缓存才现场测量（约 3 秒，期间主进程不显示窗口）。
  state.onFitReady = onFitReady
  fit()
  if (cachedFit && cachedFit.w > 0 && cachedFit.h > 0) {
    contentLocal = cachedFit
    layoutFromContent()
    state.log(`构图：套用缓存（模型局部 ${cachedFit.w.toFixed(0)}×${cachedFit.h.toFixed(0)}）`)
    onFitReady?.(cachedFit, true)
  } else {
    state.log('构图：无缓存，开始现场测量（主进程会等测量完成后才显示窗口）')
    setTimeout(measureAndFitContent, 400)
  }

  // 包一层动作时钟，用来给开场手势减速（详见 setMotionTimeScale 注释）。
  // 只包 motionManager —— 表情/眨眼/物理仍走真实时间，不受影响。
  const mm = model.internalModel.motionManager
  const originalMotionUpdate = mm.update.bind(mm)
  mm.update = (coreModel, now) => originalMotionUpdate(coreModel, motionClock(now))

  // 状态参数 +（可选）参数采样，都挂在每帧的最后一个时机
  model.internalModel.on('beforeModelUpdate', () => {
    applyState()
    // 一次性找出"模型自带问号"的画层（之后每帧读它们的实时位置，DOM 问号贴过去）
    calibrateQuestionGlyph()
    // ⚠️ 镜像时必须把**模型自己的问号**盖掉（Param6 = 0）：
    //    只把表情换成 reset **不够** —— 状态动作 Scene2 自己会把 Param6 写成 1（实测：
    //    截图上一直有两个问号叠着，就是这个原因）。动作在 beforeModelUpdate 之前跑完，
    //    所以这里写 0 才是"最后一步"，能压过动作。
    //    不显示 DOM 问号时不动它，让状态/表情自己管。
    if (mirrorMode && questionMarkVisible()) setParams({ Param6: 0, Param8: 0 })
    // 镜像问号是 DOM 元素，位置必须**每帧**按模型变换重算，才能跟着她呼吸/动作一起动
    updateQuestionMarkPosition()
    // 蚊香眼贴片也要**每帧**按眼睛画层重定位（呼吸/动作/转头时才会跟着走）
    // 放在采样的**后面**：采样要读的是 applyState 写完之后的值
    debugSampleParams(model.internalModel.coreModel)
    updateDizzyEyes(model.internalModel.coreModel)
    // 自绘腮红也要每帧重定位（跟着呼吸/动作/镜像动）
    updateBlush(model.internalModel.coreModel)
    // 嘴闭合时藏掉"嘴"画层自带的白色底（张嘴时自动恢复）
    updateMouthWhite(model.internalModel.coreModel)
    samplerSample(model.internalModel.coreModel)
  })

  // 一次性动作播完 → 回基础动作。事件挂在 motionManager 上。
  model.internalModel.motionManager.on('motionFinish', () => {
    // 开场手势演完 → 落到待机（或应用排队中的状态）
    if (introPending) {
      finishIntro()
      return
    }

    // 决策抽在 motion-policy.js（纯函数）里，理由与踩坑见那个文件 ——
    // 关键点：**不能只看 state.currentState**。一次性状态（尤其 done）刻意保留
    // currentState 不切走（未读背板要一直显示），此时实际在播的已是待机动作；
    // 只看状态会走进 returnToBaseMotion()，而它那句
    // `if (currentMotion === BASE_MOTION) return` 会直接返回、**没人重开**
    // → 永远停在最后一帧（用户报的"长时间待机之后退出待机动作"）。
    const decision = decideOnMotionFinish({
      currentMotion,
      currentState: state.currentState,
      stateMap: STATE_MAP,
      baseMotion: BASE_MOTION,
    })

    if (decision.action === 'restart') {
      // ⚠️ setIsLoop(true) 在这个模型上**不生效**：标志设得上（日志可见），
      //    但库照样在时长结束后派发 motionFinish。待机动作 Scene[3] 长 180 秒，
      //    所以必须由我们重开 —— 否则"待机几分钟后就不动了"。
      state.log(`⚠️ 动作 Scene[${decision.index}] 播完（setIsLoop 未生效，${decision.why}）→ 重开`)
      startMotion(decision.index, true)
      return
    }
    if (decision.action === 'base') {
      returnToBaseMotion()
    }
  })

  /**
   * 动作巡检（每 3 秒）。
   *
   * ⚠️ 存在的理由：实机里她**退回默认坐姿**（双手空空、秋千消失）时，
   *    日志里**根本没有 motionFinish** —— 库在某条路径上把动作停掉却不派事件。
   *    所以"等 motionFinish 再重开"是等不到的，必须主动看动作管理器是否已空闲。
   *
   * 判空用 `motionManager.isFinished()`（库自己的语义：没有动作在播时为真）。
   * 巡检只在"该有动作在播"时动手：开场手势期间、以及一次性动作的预计时长内都不插手。
   *
   * 另外每 5 次巡检（约 15 秒）记一行心跳 —— 出问题时能直接看到
   * "动作是什么时候变成空闲的、当时是什么状态"。
   */
  clearInterval(motionWatchdog)
  motionWatchdog = setInterval(() => {
    try {
      const mm = model.internalModel?.motionManager
      if (mm === undefined) return
      watchdogTicks += 1
      const finished = mm.isFinished?.() === true
      if (watchdogTicks % 5 === 0) {
        state.log(
          `心跳 动作=Scene[${currentMotion}] 管理器空闲=${finished} 状态=${state.currentState}` +
            `${introPending ? '（开场手势中）' : ''}`,
        )
      }
      if (introPending) return // 开场手势优先演完
      if (Date.now() < oneShotUntil) return // 一次性动作的预计时长内不插手
      if (!finished) return // 有动作在播，正常
      const mapped = STATE_MAP[state.currentState] ?? STATE_MAP.idle
      // `motion === null` = 这个状态**本来就不播动作**（running）→ 巡检不许插手，
      // 否则会把秋千又开起来，跟 Param9 的手叠成三只手。
      if (mapped.motion === null) return
      // 一次性状态的动作已经演完（oneShotUntil 已过）→ 回基础动作；
      // 其余状态 → 重开它自己的动作。绝不让"空转"停留超过一个巡检周期。
      const index = mapped.once ? BASE_MOTION : (mapped.motion ?? BASE_MOTION)
      state.log(`⚠️ 动作管理器已空闲（没有 motionFinish 事件）→ 重开 Scene[${index}]（状态 ${state.currentState}）`)
      startMotion(index, true)
    } catch (error) {
      state.log(`动作巡检出错：${error?.message ?? error}`)
    }
  }, 3000)

  // 起始动作：默认荡秋千。调试时可用 PET_FORCE_MOTION=Scene:N 指定。
  // 注意记下"实际启动了哪个动作" —— 采样日志要用它。
  // （这里曾经引用重构时已删掉的 group/index：一开采样就抛 ReferenceError，
  //   init 中途失败 → state.ready 与构图测量都不执行。排查花了不少时间。）
  let startedMotion = BASE_MOTION
  if (typeof forceMotion === 'string' && forceMotion.includes(':')) {
    const [g, i] = forceMotion.split(':')
    const idx = Number(i) || 0
    startedMotion = idx
    state.log(`调试模式：指定动作 ${g}[${idx}]`)
    try {
      model.motion(g, idx, PIXI.live2d.MotionPriority.IDLE)
      // ⚠️ 必须自己记一下 currentMotion：调试分支绕过了 startMotion()，而
      // `applyBlink()` 靠 currentMotion 判断"这个动作要不要我们接管眨眼"。
      // 漏了这一行的后果：用 PET_FORCE_MOTION=Scene:3 抓帧时待机眼睛是闭的
      // —— 那是**截图假象**，不是产品行为（实机待机会眨眼）。
      currentMotion = idx
    } catch (error) {
      state.log(`启动调试动作失败 ${g}[${idx}]：${error.message}`)
    }
  } else {
    // 启动先演一次"比嘘"手势，演完自动落到待机（荡秋千）。
    // 放慢到 INTRO_SPEED 倍 —— 原速下手放得太快（用户反馈）。
    setMotionTimeScale(INTRO_SPEED)
    state.log(
      `开场动作 Scene[${INTRO_MOTION}]（招牌·只演一次，${INTRO_SPEED}x 慢放），之后落到待机 Scene[${BASE_MOTION}]`,
    )
    startMotion(INTRO_MOTION, false)
    // 兜底：万一循环没关掉（motionFinish 不触发），按时长强制结束。
    // 时长要按慢放后的实际用时算。
    setTimeout(
      () => {
        if (introPending) {
          state.log('开场手势未收到 motionFinish，按时长兜底结束')
          finishIntro()
        }
      },
      // 兜底：开场动作（比嘘 Scene[0]，3s）÷ 0.857 ≈ 3.5s，这里给到约 5.6s（留足余量）
    Math.round(4800 / INTRO_SPEED),
    )
  }

  if (sampleMs > 0) {
    samplerBegin(sampleMs)
    state.log(`开始参数采样 ${sampleMs}ms（动作 Scene[${startedMotion}]）`)
    setTimeout(samplerFinish, sampleMs)
  }

  state.ready = true
  return model
}

/**
 * 所有"道具开关"参数 id（`Param`/`Param2..Param32`）。
 * 模型的手/道具都是这些开关画上去的，切换状态时必须整组处理。
 */
const PROP_PARAM_IDS = Object.keys(WATCH_PARAMS).filter((id) => /^Param\d*$/.test(id))

/**
 * 道具渐变（两段式，共约 340ms）。
 *
 * ⚠️ 为什么是**两段**而不是交叉淡入淡出：道具里有**互斥的手/姿势**，
 *    同时淡出旧手 + 淡入新手会让**两只手同时可见** → 用户实测报"又有三只手了"。
 *    所以：先全部熄掉（`PROP_FADE_OUT_MS`），**再**点起本状态要的（`PROP_FADE_IN_MS`）。
 */
const PROP_FADE_OUT_MS = 140
const PROP_FADE_IN_MS = 200
let propFade = null

/**
 * 用**当前实际值**作为起点，开始一段道具渐变。
 * @param {Record<string, number>} targets
 * @param {number} durationMs
 * @param {(() => void)|null} then 本段结束后接着做的事（用于串第二段）
 */
function startPropFade(targets, durationMs, then = null) {
  const core = state.model?.internalModel?.coreModel
  const from = {}
  for (const id of Object.keys(targets)) {
    let value = 0
    try {
      value = core?.getParameterValueById?.(id) ?? 0
    } catch {
      value = 0
    }
    from[id] = value
  }
  propFade = { from, to: { ...targets }, t0: performance.now(), durationMs, then }
  return propFade
}

/** 每帧推进道具渐变；返回是否还在渐变中 */
function stepPropFade(now) {
  if (propFade === null) return false
  const progress = propFade.durationMs <= 0 ? 1 : (now - propFade.t0) / propFade.durationMs
  setParams(fadeProps(propFade.from, propFade.to, progress))
  if (progress >= 1) {
    const next = propFade.then
    propFade = null
    if (typeof next === 'function') next()
  }
  return true
}

/** 开始"两段式"道具过渡：先全熄，再点起本状态要的 */
function startPropTransition(mapped) {
  const [allOff, targets] = propFadePhases(mapped, PROP_PARAM_IDS)
  startPropFade(allOff, PROP_FADE_OUT_MS, () => startPropFade(targets, PROP_FADE_IN_MS))
}

/** 直接结束渐变（切到有动作的状态时用：接下来交给动作驱动） */
function cancelPropFade() {
  propFade = null
}

/**
 * 停掉所有动作（**不动参数**）—— 参数由调用方决定是渐变还是立即。
 */
function stopAllMotions() {
  try {
    state.model?.internalModel?.motionManager?.stopAllMotions?.()
  } catch (error) {
    state.log(`停动作失败：${error?.message ?? error}`)
  }
  currentMotion = null
}

/**
 * 启动某个动作。
 * @param {number} index   Scene 组里的动作下标
 * @param {boolean} loop   false = 只播一次（播完由 motionFinish / 兜底定时器接手）
 */
function startMotion(index, loop) {
  if (!state.model) return
  currentMotion = index
  try {
    // 用 FORCE 而不是 NORMAL：NORMAL 会被正在播放的动作挡住，
    // 状态切换是显式意图，应该立刻生效（FORCE 仍走模型自带的淡入淡出）。
    state.model.motion('Scene', index, PIXI.live2d.MotionPriority.FORCE)
  } catch (error) {
    state.log(`启动动作 Scene[${index}] 失败：${error.message}`)
    return
  }
  if (loop !== undefined) setMotionLoop(index, loop)
}

/**
 * 关/开某个动作的循环。
 *
 * 为什么需要重试：`motionManager.motionGroups[group][index]` 是**懒加载**的，
 * 刚调用 motion() 的那一刻往往还是 null（实测第一版就取不到，只能退回定时器）。
 * 而 `CubismMotion._isLoop` 是每帧读的，所以启动后几十毫秒内设上都来得及。
 *
 * 为什么要**双向**设置（而不只是关循环）：
 * Scene[0] 既当"启动手势"（只演一次）又当 `running` 的动作（要循环）。
 * 如果把它的循环永久关掉，running 时就会只播一遍然后冻在最后一帧。
 * 所以每次启动动作都显式声明这一次要循环还是不循环。
 *
 * token 用来作废过期的重试：同一动作被连续启动两次时，
 * 前一次的延迟重试不能把后一次的设置覆盖掉。
 */
let loopSetToken = 0

// ── 动作时钟缩放（库没有调速 API，见 setMotionTimeScale 注释）──────────
let motionTimeScale = 1
let scaleRealBase = null
let scaleVirtualBase = null

/**
 * 把"真实时间"换成"动作时钟"。速度倍率不等于 1 时，动作时钟走得更慢。
 *
 * ⚠️ 绝对时间**不能**直接乘系数：动作队列内部记的是 startTime，
 *    若时间轴整体缩放，已记录的 startTime 会与新时间对不上（动作会跳或直接结束）。
 *    所以用"重新基准"的方式：记录变速那一刻的真实/虚拟两个原点，之后线性外推。
 */
function motionClock(nowSeconds) {
  if (motionTimeScale === 1) return nowSeconds
  const realMs = nowSeconds * 1000
  if (scaleRealBase === null) {
    scaleRealBase = realMs
    scaleVirtualBase = realMs
  }
  return (scaleVirtualBase + (realMs - scaleRealBase) * motionTimeScale) / 1000
}

function setMotionTimeScale(next) {
  if (next === motionTimeScale) return
  // 清掉基准 → 下次调用时以当前位置重新锚定，变速瞬间不会跳
  scaleRealBase = null
  scaleVirtualBase = null
  motionTimeScale = next
  state.log(`动作速度 → ${next}x`)
}

function setMotionLoop(index, loop) {
  const token = ++loopSetToken
  const trySet = (attempt) => {
    if (token !== loopSetToken) return // 已被更新的调用取代
    const mm = state.model?.internalModel?.motionManager
    const motion = mm?.motionGroups?.['Scene']?.[index]
    if (motion && typeof motion.setIsLoop === 'function') {
      motion.setIsLoop(loop)
      state.log(`Scene[${index}] 循环=${loop}（第 ${attempt + 1} 次尝试）`)
      return
    }
    if (attempt < 20) {
      setTimeout(() => trySet(attempt + 1), 50)
    } else {
      state.log(`Scene[${index}] 始终取不到 motion 对象，循环设置未生效`)
    }
  }
  trySet(0)
}

/** 一次性动作结束后回到基础动作。
 *  ⚠️ 刻意**不**改 state.currentState —— 桌宠仍是 done（未读背板继续显示），
 *     只是动作不再重复播放。状态与动作是两件事。
 *  ⚠️ 但正因为 currentState 停在 done，这里的 `currentMotion === BASE_MOTION`
 *     判断**必须**保留 —— 它表示"此刻已经在播待机动作了，别重复开"。
 *     而"待机动作播完停住了"那种情况由 motionFinish 里的分支处理（见那里注释），
 *     不能指望这个函数兜底。 */
function returnToBaseMotion() {
  if (currentMotion === BASE_MOTION) return
  state.log(`一次性动作播完 → 回到基础动作 Scene[${BASE_MOTION}]（状态仍是 ${state.currentState}）`)
  startMotion(BASE_MOTION, true)

  const mapped = STATE_MAP[state.currentState]
  if (mapped?.lingerMs) {
    // 特效再保留一小段（目前没有状态用这条，机制留着备用）
    scheduleLinger()
  } else if (mapped?.once && !mapped.keepEffect) {
    // 演完就撤特效：否则回到待机了脸上还挂着笑（用户实测后明确要求撤掉）
    state.log(`一次性动作结束 → 撤掉特效「${mapped.expression}」`)
    setExpression('reset')
  }
}

/**
 * 让一次性状态的特效再保持一会儿再撤。
 *
 * 为什么不是动作一结束就撤：`done` 的笑眼（Param3 开心）是**表情**驱动的，
 * 与动作相互独立。动作 4 秒播完就立刻板起脸太突兀，
 * "笑着看你一眼再恢复"更像个活物。时长在 STATE_MAP 的 `lingerMs` 区间里随机取，
 * 免得每次都是同一个节拍（这个模型的动作本身也都带随机性）。
 */
function scheduleLinger() {
  clearTimeout(lingerTimer)
  const mapped = STATE_MAP[state.currentState]
  if (!mapped?.lingerMs) return
  const [min, max] = mapped.lingerMs
  const wait = Math.round(min + Math.random() * (max - min))
  const expected = state.currentState
  state.log(`特效「${mapped.expression}」再保持 ${wait}ms 后撤回`)
  lingerTimer = setTimeout(() => {
    // 期间状态变了就放弃这条（新状态已经在 playStateMotion 里清了定时器）
    if (state.currentState !== expected) return
    state.log(`特效撤回 → reset（桌宠状态仍是 ${expected}，未读语义不受影响）`)
    setExpression('reset')
  }, wait)
}

/** 开场手势结束（正常演完或超时兜底）→ 应用排队中的状态，没有就落到待机 */
function finishIntro() {
  if (!introPending) return
  introPending = false
  setMotionTimeScale(1) // 手势演完恢复常速，别把后续动作也拖慢
  const next = stateWaitingIntro
  const animate = stateWaitingIntroAnimate
  stateWaitingIntro = null
  stateWaitingIntroAnimate = true
  if (next) {
    state.log(`开场手势结束 → 应用等待中的状态 ${next}`)
    playStateMotion(next, animate)
  } else {
    state.log('开场手势结束 → 落到待机')
    returnToBaseMotion()
  }
}

/**
 * 启动后第一次拿到的状态是**"现状"**（主进程补发的 snapshot），不是一次状态转变。
 * 一次性入场动画（done 的叉腰 + 笑眼）不该为它重放 ——
 * 用户实测报的"比嘘手势后会接一次叉腰"，根源就是上一轮 agent 干完留下的 done 状态：
 * 桌宠刚启动就把一件旧事当成新完成来庆祝。
 * 非一次性状态（running/question…）不受影响，照常切换，
 * 否则启动时显示不出"正在干活"。
 */
let firstStatePending = true
/** 排队等开场手势的那个状态，是否要播入场动画 */
let stateWaitingIntroAnimate = true

/** 按状态切换动作 */
function playStateMotion(next, animate = true) {
  // 开场手势优先演完（这是用户明确要的开场动作）
  if (introPending) {
    if (INTRO_INTERRUPT.has(next)) {
      introPending = false
      state.log(`启动手势被紧急状态 ${next} 打断`)
    } else {
      stateWaitingIntro = next
      stateWaitingIntroAnimate = animate
      state.log(`状态 ${next} 在启动手势期间到达，等手势演完再应用`)
      return
    }
  }
  applyStateMotion(next, animate)
}

/**
 * 手部姿势的两段式**混合**（`running` 切入切出用）。
 *
 * 两个约束同时成立，所以不能简单处理：
 *  ① **手是互斥资源** —— 不能交叉淡化，否则"旧手没淡完、新手已淡入"→ 三只手（踩过）
 *  ② **必须有过渡** —— 直接切参数会跳变（用户："润一下，不要跳变"）
 *  ③ 秋千动作还在每帧写这些参数，所以混合要**跟着动作的当前值**走，不能写死绝对值
 *
 * 做法：
 *  - 第一段 `HAND_MIX_OUT_MS`：把**所有**手部姿势混向"全关"（把手卸掉）
 *  - 第二段 `HAND_MIX_IN_MS`：混向本状态的目标（running 的思考姿势），
 *    或者（离开 running 时）**混回动作自己的值**（让秋千的抓绳姿势自然回来）
 *
 * 每帧公式都是 `lerp(动作刚写下的值, 目标, 进度)` —— 在 `beforeModelUpdate` 里执行，
 * 动作/表情/物理都已跑完，所以读到的是动作本帧的值、写下去也能压住它。
 */
/**
 * 手部过渡的两段时长（**手感旋钮**，改这两个数就能调快慢）。
 *
 * ⚠️ 用户反馈演进：160/220 →"手会快速放下然后放到正确的位置" → 70/240 →"还是好快"
 *    → "把整体动作都放慢" → 260/420 → **"还是好快"** → 520/900 → **"再稍微慢一点"**
 *    → 现在 680/1170（总 ~1.85s）。
 *
 * 结论：**"先卸掉再上新"这两段是必须的**（手是互斥资源，同时出现 = 三只手），
 * 既然去不掉，就把它放慢到**读起来像一次自然挪手**的节奏 ——
 * 真人把手从绳子挪到下巴大约就是 1~1.5 秒 ✓
 */
const HAND_MIX_OUT_MS = 680
const HAND_MIX_IN_MS = 1170
/** "手部姿势全关"的中性值（第一段目标） */
const NEUTRAL_HANDS = {
  Param9: 0,
  Param16: 0,
  Param10: 0,
  Param11: 0,
  Param12: 0,
  Param13: 0,
  Param14: 0,
  Param17: 0,
  Param18: 0,
}
let handMix = null
/** 上一次"手部姿势特殊"的状态（决定要不要起过渡） */
let handState = null
/** 逐帧诊断开关（`PET_HAND_DEBUG=1`；见 stepHandPoseMix） */
let handDebug = false
/**
 * 我们**上一次真正写下去**的手部参数值。
 *
 * ⚠️ 这是"过渡会弹两下"的修复关键：
 *    原来每帧都写 `lerp(动作本帧的值, 目标, 进度)` —— 到了第二段，起点又变回"动作的值"，
 *    于是两段交界处会**弹回去一次**，一次过渡看起来就是弹两下（用户实测："手会很快速地弹两下"）。
 *    改成以"我们上一次写下的值"为起点后，第二段从第一段的终点接着走，全程单调、无回弹 ✓
 *    （读动作的值只在"从没写过"时用作兜底。）
 */
let lastHandValues = {}
/**
 * 上一个状态在稳态里**压过的参数值**。
 *
 * ⚠️ 这是"过渡第一帧会跳回去"的兜底：启动时状态可能在**第一帧之前**就到达
 *    （模型还没渲染过），此时 `lastHandValues` 还是空的 ✗
 *    若退回"读动作的原始值"，第一帧就会从动作值（实测 `Param9=0.993`）起算 →
 *    先跳一下再往下走 = 弹 ✓
 *    而"她当时实际显示的值"就是上一个状态压过的值 → 用它兜底才对。
 */
let lastForce = null

function readParamValue(id) {
  try {
    return state.model?.internalModel?.coreModel?.getParameterValueById?.(id) ?? 0
  } catch {
    return 0
  }
}

/**
 * 起一段两段式手部过渡。
 * @param {Record<string, number>|null} inTarget 第二段目标；null = 混回动作自己的值（离开 running）
 */
function startHandPoseMix(inTarget) {
  // 从稳态开始时，把"上一个状态压过的值"当作已知的显示值 —— 过渡才不会从动作原始值跳起
  if (handMix === null) lastHandValues = { ...(lastForce ?? {}) }
  const secondStep =
    inTarget === null ? { release: NEUTRAL_HANDS, durMs: HAND_MIX_IN_MS } : { to: inTarget, durMs: HAND_MIX_IN_MS }
  handMix = { steps: [{ to: NEUTRAL_HANDS, durMs: HAND_MIX_OUT_MS }, secondStep], step: 0, t0: performance.now() }
}

/** 推进手部过渡；返回本帧该写的参数（没在过渡则返回 null） */
function stepHandPoseMix(now) {
  if (handMix === null) return null
  const current = handMix.steps[handMix.step]
  const progress = current.durMs <= 0 ? 1 : Math.min(1, (now - handMix.t0) / current.durMs)
  // ⚠️ 用 **easeInOutCubic**（两头都缓），不是 easeOut：
  //    手的位移如果"急起"，看起来就像跳帧/闪动；两头缓才像一次自然的挪动。
  const eased = progress < 0.5 ? 4 * progress * progress * progress : 1 - Math.pow(-2 * progress + 2, 3) / 2
  const out = {}
  if (current.to) {
    // 混向目标：起点 = **我们上一次写下的值**（没有才退回动作本帧的值）
    for (const id of Object.keys(current.to)) {
      const start = lastHandValues[id] ?? readParamValue(id)
      out[id] = start + (current.to[id] - start) * eased
    }
  } else if (current.release) {
    // 混回动作：从"我们压住的值"回到动作本帧的值
    for (const id of Object.keys(current.release)) {
      const target = readParamValue(id)
      const start = lastHandValues[id] ?? target
      out[id] = start + (target - start) * eased
    }
  }
  lastHandValues = { ...out }
  // 每段只记**首末两帧**（4~6 行/次过渡）：这样"过渡有没有回弹"可以从用户那边的
  // 日志直接判定，不必让他盯动画数帧。逐帧全量打印另有 `PET_HAND_DEBUG=1`。
  if (handDebug || progress <= 0.08 || progress >= 0.99) {
    const fmt = (id) => (out[id] === undefined ? '—' : out[id].toFixed(3))
    state.log(
      `[手部过渡] 阶段${handMix.step}/${handMix.steps.length - 1} p=${progress.toFixed(2)} ` +
        `9=${fmt('Param9')} 16=${fmt('Param16')} 13=${fmt('Param13')} 17=${fmt('Param17')}`,
    )
  }
  if (progress >= 1) {
    handMix.step += 1
    handMix.t0 = now
    if (handMix.step >= handMix.steps.length) handMix = null
  }
  return out
}

/**
 * 构图（fit）给出的**基准**变换 —— "被弹"的位移是相对它的偏移。
 * ⚠️ 只能由 fit 更新；"弹"绝不能反过来改它（否则会累积漂移，实测踩过）。
 */
let fitBase = { x: 0, y: 0, rotation: 0 }

/**
 * 「被弹了一下」的当前状态（点秋千触发）。
 * 只存时间与预设 —— **不存基准位置**（基准由 fitBase 统一提供，避免漂移）。
 * @type {{t0:number, preset:object}|null}
 */
let flickState = null

/**
 * 弹她一下 —— **整个模型**被弹（用户原话："我希望整个模型被弹一下"）。
 *
 * 三层一起动，才像"被手指弹了一下"：
 *  1. **模型容器整体**位移/旋转（`model.position` / `model.rotation`）← 这是"整个模型"
 *  2. 身体/头部角度参数（内部跟着颤）
 *  3. 秋千与腿脚摇晃参数（挂着的部件跟着荡）
 *
 * ⚠️ 整体位移是 `fitBase + 偏移`，**每次都用 fitBase 重算**：
 *    这样重复点、弹到一半再点都不会累积漂移（踩过：漂到最后跑出窗口）。
 *
 * @param {'light'|'medium'|'strong'} level
 */
export function flick(level = 'light') {
  const model = state.model
  if (!model) return
  const preset = FLICK_PRESETS[level] ?? FLICK_PRESETS.light
  flickState = { t0: performance.now(), preset }
  // ⚠️ 文案必须走纯函数：`settle` 档的 `move` 是 null，
  //    直接拼 `preset.move.px` 会抛 TypeError → 整个 flick 崩掉（踩过）
  state.log(describeFlick(level, preset))
}

/**
 * 强制眨一下眼 —— 拖动松手"看你一眼"用。
 *
 * 直接把自动眨眼的计时起点拨到现在（`applyBlink` 下一帧就会开始闭-睁），
 * 并把下一次自动眨眼推后，免得紧接着又眨一次（看起来像抽了一下）。
 * ⚠️ 动作自己在演眼睛时（非 `EYE_IDLE_MOTIONS`）本来就不接管，那种情况下这眼神不出现 —— 可接受。
 */
export function blink() {
  blinkStartAt = performance.now()
  nextBlinkAt = blinkStartAt + BLINK_GAP_MIN_MS + Math.random() * (BLINK_GAP_MAX_MS - BLINK_GAP_MIN_MS)
  state.log('眨一下眼')
}

/**
 * 每帧推进"被弹/余摆"的振荡。
 *
 * ⚠️ 内部参数用 "读当前值 + 位移" 而不是覆盖：
 *    这些参数（身体角度、秋千摇晃）本来就是**动作在驱动**的，
 *    覆盖掉就等于把动作停了 ✗ 叠加才是"在正常动作之上被弹了一下" ✓
 *
 * @returns {Record<string, number>|null} 本帧要写的**参数**（整体变换直接写 model，不走这里）
 */
function stepFlick(now) {
  if (flickState === null) return null
  const model = state.model
  const elapsed = now - flickState.t0
  const { preset } = flickState
  const offset = elapsed > preset.durationMs ? 0 : flickOffset(elapsed, preset)
  if (elapsed > preset.durationMs) flickState = null

  if (model) {
    const move = preset.move
    if (move) {
      // ① 档位带整体位移（"被弹"）：横向来回 + 向上跳（用 |offset| 保证两次都是弹起来）+ 轻微倾斜。
      //    基准永远取 `fitBase`（构图给的），所以偏移不会累积。
      model.position.set(fitBase.x + offset * move.px, fitBase.y - Math.abs(offset) * move.up)
      model.rotation = fitBase.rotation + offset * move.rot
    } else {
      // ② 不带整体位移的档（"余摆"）：把模型放回构图基准，
      //    免得留着上一次"被弹"的偏移（基准永远只有一个来源 = 构图）
      model.position.set(fitBase.x, fitBase.y)
      model.rotation = fitBase.rotation
    }
  }
  if (elapsed > preset.durationMs) return null // 已复位，内部参数不用再写

  // 内部参数：身体/头/秋千跟着振荡
  const out = {}
  for (const [id, amp] of Object.entries(preset.amp)) {
    out[id] = readParamValue(id) + offset * amp
  }
  return out
}

/** 真正切动作。animate=false 表示"只是读到了现状"，不播入场动画 */
function applyStateMotion(next, animate) {
  const mapped = STATE_MAP[next] ?? STATE_MAP.idle
  clearTimeout(oneShotTimer)
  clearTimeout(lingerTimer) // 切状态时取消上一条待撤的特效

  // ── 手部姿势过渡 ─────────────────────────────────────────────
  // `running` 是唯一"手部姿势特殊"的状态（思考的手 + 不抓绳）。
  // 进/出它的时候要**两段式混合**：先把手卸掉、再上新姿势（或混回动作的抓绳姿势）。
  // ⚠️ 不能交叉淡化（手是互斥资源 → 会同时出现两只手），也不能直接切（跳变）。
  if (handState === 'running' && next !== 'running') {
    // ⚠️ 2026-11-09 用户："弹表情之前，会先把手放到秋千绳后再往下放，不需要中间这个动作"
    //    真因：离开 running 一律"混回动作自己的值"，而荡秋千动作的手部曲线就是**抓绳** →
    //    手先被动作带到绳子上，等过渡结束 force 才把手压下来 = 中间多了一次"抓绳再放下"。
    //    目标状态本身要求"双手放下"（approval 的 force === HANDS_DOWN）时，直接混向它，不绕路。
    const nextForce = STATE_MAP[next]?.force
    if (nextForce === HANDS_DOWN) {
      startHandPoseMix(HANDS_DOWN) // 先卸掉 → 再落到"手放下"（中间不经过抓绳）
      state.log('手部姿势：进入审批 → 直接混向"手放下"（不绕回抓绳）')
    } else if (next === 'question' && nextForce) {
      // 提问是"一手托腮"，也不该先绕回抓绳再变
      startHandPoseMix(nextForce)
      state.log('手部姿势：进入提问 → 直接混向"托腮"')
    } else {
      startHandPoseMix(null) // 其它状态：混回动作自己的值（秋千的抓绳姿势自然回来）
      state.log('手部姿势：离开 running → 两段式混回动作')
    }
  } else if (next === 'running' && handState !== 'running') {
    startHandPoseMix(STATE_MAP.running.force) // 进入：先卸掉所有手部姿势，再上思考姿势
    state.log('手部姿势：进入 running → 两段式混向思考姿势')
  }
  handState = next === 'running' ? 'running' : null

  // ⚠️ `motion === null` = **这个状态不播任何动作**（目前只有 running）。
  //    停掉当前动作，只留 `Param9`「思考」这类参数效果 —— 她保持"手放下巴"的姿势。
  //    为什么不能播动作：用 Scene[0]（内含右手比嘘）会一遍遍比嘘；
  //    用荡秋千又与 Param9 的手叠加成**三只手**（用户实测）。
  if (mapped.motion === null) {
    stopAllMotions()
    // ⚠️ **两段式**过渡：先把所有道具熄掉，**再**点起本状态自己的（如 Param9）。
    //    交叉淡入淡出会让"旧手 + 新手"同时可见 → 三只手（用户实测）。
    //    也不能瞬间清零（那样就是硬切，"荡秋千到思考中间没有衔接"）。
    startPropTransition(mapped)
    state.log(
      `状态 ${next}：不播动作（道具两段过渡 ${PROP_FADE_OUT_MS}+${PROP_FADE_IN_MS}ms，只保留 Param9「思考」）`,
    )
    oneShotUntil = 0
    return
  }

  // 切到"有动作"的状态：动作会自己驱动参数，先取消道具渐变免得打架
  cancelPropFade()

  // idle 与 running 之外的状态若共用同一动作：来回切时不要重开，避免"画面一顿"。
  // （万一它其实已经停了，巡检 3 秒内会重开，见 motionWatchdog。）
  if (!mapped.once && mapped.motion === currentMotion) {
    state.log(`状态 ${next} 与当前动作相同（Scene[${mapped.motion}]）→ 不重开，继续播`)
    oneShotUntil = 0
    return
  }

  if (!animate) {
    state.log(`启动时状态已是 ${next}：不重放一次性入场动画，停在基础动作`)
    startMotion(BASE_MOTION, true)
    oneShotUntil = 0
    return
  }

  startMotion(mapped.motion, !mapped.once)
  if (mapped.once) {
    // 兜底：即使 setLoop(false) 没生效，也按已知时长切回，避免一直循环。
    // 时长来自模型解析（Scene1=3s / Scene2=4s / Scene3=3s / Scene4=180s）。
    const wait = (mapped.durationMs ?? 4000) + 250
    // 巡检要避开这一段，否则会把正在演的叉腰/比嘘打断
    oneShotUntil = Date.now() + wait
    oneShotTimer = setTimeout(() => {
      if (state.currentState === next) returnToBaseMotion()
    }, wait)
  } else {
    oneShotUntil = 0
  }
}

/** 切换桌宠状态 */
export function setState(next) {
  if (next === state.currentState) return
  state.currentState = next
  const mapped = STATE_MAP[next] ?? STATE_MAP.idle

  // 启动后第一次 + 这是一次性状态 → 只读现状，不播入场动画。
  // 特效也一并撤掉（除非该状态本来就要求留着，如 approval 的 keepEffect）。
  const animate = !(firstStatePending && mapped.once)
  firstStatePending = false

  const onceLabel = mapped.once ? '，只播一次' : ''
  const effect = animate || mapped.keepEffect ? mapped.expression : 'reset'
  state.log(`状态 → ${next}（动作 Scene[${mapped.motion}]${onceLabel}，表情 ${effect}）`)

  playStateMotion(next, animate)
  setExpression(effect)
  // ⚠️ 切状态时要把"上次设过、这次不再设"的参数**清零**：
  //    `setParams` 只写指定参数、不会重置其它的，不这么做的话
  //    running 的 `Param9`「思考」会在离开 running 之后一直挂着
  //    （干完活还一脸"思考"）。见 planParamTransition。
  const plan = planParamTransition(appliedParams, mapped)
  for (const id of plan.clear) setParams({ [id]: 0 })
  if (Object.keys(plan.set).length > 0) setParams(plan.set)
  appliedParams = plan.set
}

/** 导出给 pet.js 用的接口 */
window.xilianLive2D = {
  init,
  setState,
  fit,
  /** 被弹一下（点秋千触发）；level = 'light' | 'medium' | 'strong' | 'settle' */
  flick,
  /** 强制眨一下眼（拖动松手"看你一眼"用） */
  blink,
  /** 部件级命中测试：返回 { zone, partId, partName, drawable } 或 null（左键分区互动用） */
  hitPart,
  /** 摸头顶的专属反应："舒服得闭上眼 + 轻轻歪头"，含缓动（参数表在 motion-policy.js 的 HEAD_PAT） */
  patHead,
  /** 开始一次分区反应：按 cfg 的缓动包络在 totalMs 内走完（{to}=混合，{add}=叠加） */
  pokeParams,
  /** 调试：列出有交互区的部件的画层包围盒（配合 PET_ZONE_DEBUG=1 和画面核对） */
  debugZoneBoxes,
  /** 调试：最前面命中的部件名（不管有没有配区），排查"点了没反应"用 */
  debugFrontPartName,
  /** 调试：列出模型里的全部部件（id + 我方表里的名字），用于对账 */
  debugAllParts,
  /** 读回渲染画布的 alpha 通道，供命中测试使用（{ alpha, width, height }） */
  readAlpha,
  /** 供 alpha 掩码取样用的渲染画布（空白表示不可交互） */
  getCanvas: () => state.canvas,
  get isReady() {
    return state.ready
  },
  get error() {
    return state.error
  },
  get info() {
    return {
      ready: state.ready,
      state: state.currentState,
      modelSize: state.model ? [state.model.width, state.model.height] : null,
    }
  },
}

/**
 * 秋千连点逻辑在 `motion-policy.js`（纯函数，自测能直接断言）。
 * 这里转出去，是因为 **`pet.js` 是普通 `<script>`，不能 `import`** ——
 * 它只能通过已经动态 import 到的 `live2d` 命名空间去拿 ✓
 */
export { createSwingCombo, swingComboClick } from './motion-policy.js'
