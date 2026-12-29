/**
 * 桌宠「视线追踪（眼神 + 轻微转头）」纯函数数学层（零 DOM / Electron 依赖，可完整单测）。
 *
 * 坐标约定：
 *  - 屏幕坐标：x 向右增大，y 向下增大；
 *  - Live2D 参数：ParamEyeBallX / ParamAngleX > 0 朝画面右侧看；
 *                 ParamEyeBallY / ParamAngleY > 0 朝画面上方看（与屏幕 y 反向）；
 *  - 水平镜像（mirrored = true）：模型局部 X 轴已翻转，故 x 需取反，保证视线仍朝向真实光标。
 */

/** 默认柔和映射半径（DIP）：鼠标离脸部越远，tanh 柔和趋近 ±1 而不生硬撞墙 */
export const GAZE_RADIUS_X = 420
export const GAZE_RADIUS_Y = 300

/** 视线叠加权重：眼神为主 + 头部轻柔微转 */
export const GAZE_WEIGHTS = Object.freeze({
  eyeX: 0.88,
  eyeY: 0.85,
  headX: 12,
  headY: 9,
  headZ: -3.5,
})

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v))
}

/**
 * 将屏幕光标坐标转换为模型归一化视线目标 { x, y } ∈ [-1, 1]。
 *
 * @param {{
 *   cursorX: number,
 *   cursorY: number,
 *   anchorX: number,
 *   anchorY: number,
 *   radiusX?: number,
 *   radiusY?: number,
 *   mirrored?: boolean
 * }} input
 * @returns {{ x: number, y: number }}
 */
export function computeGazeTarget({
  cursorX,
  cursorY,
  anchorX,
  anchorY,
  radiusX = GAZE_RADIUS_X,
  radiusY = GAZE_RADIUS_Y,
  mirrored = false,
} = {}) {
  if (![cursorX, cursorY, anchorX, anchorY].every(Number.isFinite)) {
    return { x: 0, y: 0 }
  }
  const rx = Number.isFinite(radiusX) && radiusX > 0 ? radiusX : GAZE_RADIUS_X
  const ry = Number.isFinite(radiusY) && radiusY > 0 ? radiusY : GAZE_RADIUS_Y
  const dx = cursorX - anchorX
  const dy = cursorY - anchorY

  let x = Math.tanh(dx / rx)
  const y = -Math.tanh(dy / ry) // 屏幕 y 向下，Live2D 抬头/向上看为正
  if (mirrored === true) x = -x

  return {
    x: clamp(x, -1, 1) || 0,
    y: clamp(y, -1, 1) || 0,
  }
}

/**
 * 帧率无关的指数平滑推进（让眼神和转头跟手且不抽搐）。
 *
 * @param {{ x: number, y: number }} current
 * @param {{ x: number, y: number }} target
 * @param {number} dtMs
 * @param {{ smoothMs?: number }} [opts]
 * @returns {{ x: number, y: number }}
 */
export function stepGaze(current, target, dtMs, { smoothMs = 110 } = {}) {
  const cx = Number.isFinite(current?.x) ? current.x : 0
  const cy = Number.isFinite(current?.y) ? current.y : 0
  const tx = Number.isFinite(target?.x) ? clamp(target.x, -1, 1) : 0
  const ty = Number.isFinite(target?.y) ? clamp(target.y, -1, 1) : 0
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 250) : 16
  const tau = Number.isFinite(smoothMs) && smoothMs > 0 ? smoothMs : 110
  const alpha = 1 - Math.exp(-dt / tau)

  let nx = cx + (tx - cx) * alpha
  let ny = cy + (ty - cy) * alpha
  if (Math.abs(tx - nx) < 0.002) nx = tx
  if (Math.abs(ty - ny) < 0.002) ny = ty
  return { x: nx, y: ny }
}

/**
 * 将归一化视线 { x, y } 折算为叠加到 Live2D 参数上的增量表（眼神 + 轻微转头）。
 *
 * @param {{ x: number, y: number }} gaze
 * @param {Partial<typeof GAZE_WEIGHTS>} [weights]
 */
export function gazeParamDeltas(gaze, weights = GAZE_WEIGHTS) {
  const x = Number.isFinite(gaze?.x) ? clamp(gaze.x, -1, 1) : 0
  const y = Number.isFinite(gaze?.y) ? clamp(gaze.y, -1, 1) : 0
  const w = { ...GAZE_WEIGHTS, ...weights }
  return {
    ParamEyeBallX: x * w.eyeX,
    ParamEyeBallY: y * w.eyeY,
    ParamAngleX: x * w.headX,
    ParamAngleY: y * w.headY,
    ParamAngleZ: x * w.headZ,
  }
}
