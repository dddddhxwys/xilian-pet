/**
 * 窗口摆放的**纯函数层**：居中、夹进工作区。
 *
 * 为什么单独抽：多显示器 / DPI / 拔屏这些场景**在单测里能算**，
 * 实机只会让你看见"窗口跑到屏幕外了"——先用纯函数把坐标钉住。
 */

/**
 * 把 width×height 的窗口**居中**放到工作区。
 * 窗口比工作区还大时贴左上（不产生负的越界坐标）。
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {number} width
 * @param {number} height
 * @returns {{x:number,y:number}}
 */
export function centerInWorkArea(workArea, width, height) {
  const dx = Math.max(0, (workArea.width - width) / 2)
  const dy = Math.max(0, (workArea.height - height) / 2)
  return { x: Math.round(workArea.x + dx), y: Math.round(workArea.y + dy) }
}

/**
 * 把矩形**夹进**工作区（拖到屏幕外 / 拔掉显示器后恢复用）。
 * 右上角也不许超出：x ≤ workArea.x + (workArea.width − width)。
 *
 * ⚠️ 阶段 2 还没有调用方：阶段 4 改「大小」时窗口尺寸会变，
 * 重建尺寸前必须先用它把位置夹回工作区，否则会跑出屏幕。
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @returns {{x:number,y:number}}
 */
export function clampIntoWorkArea(workArea, bounds) {
  const maxX = workArea.x + Math.max(0, workArea.width - bounds.width)
  const maxY = workArea.y + Math.max(0, workArea.height - bounds.height)
  return {
    x: Math.round(Math.min(maxX, Math.max(workArea.x, bounds.x))),
    y: Math.round(Math.min(maxY, Math.max(workArea.y, bounds.y))),
  }
}

/**
 * 点是否落在「矩形外扩 radius 后」的范围内（含边界）。
 *
 * 用途：自动朝向的**互动死区** —— 光标在她附近时不要跟着鼠标翻，
 * 否则摸头/点击/拖拽的时候她会一直动来动去（用户明确要求）。
 *
 * radius 为 0 时就是普通的"点是否在矩形内（含边）"。
 *
 * @param {{x:number,y:number}} point
 * @param {{x:number,y:number,width:number,height:number}} rect
 * @param {number} radius
 * @returns {boolean}
 */
export function pointNearRect(point, rect, radius) {
  const r = Math.max(0, radius)
  return (
    point.x >= rect.x - r &&
    point.x <= rect.x + rect.width + r &&
    point.y >= rect.y - r &&
    point.y <= rect.y + rect.height + r
  )
}

/**
 * 改变窗口尺寸时**保住她的脚**：以「底边中点」为锚缩放，再夹回工作区。
 *
 * 为什么锚底边中点，而不是窗口中心：
 *  - 她的脚在画面底部、身体水平居中；锚中心放大会让她**往下掉**（脚离开桌面）；
 *  - 锚底边 = "原地长大/缩小"，桌面上的站位不变，拖动/构图缓存都不用跟着改。
 *
 * 为什么必须夹回工作区：放大到 1.6 倍时窗口可能顶出屏幕（尤其她本来就在屏幕边缘）。
 *
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {{x:number,y:number,width:number,height:number}} bounds 当前窗口矩形
 * @param {number} newWidth 新宽度（DIP）
 * @param {number} newHeight 新高度（DIP）
 * @returns {{x:number,y:number}} 新窗口左上角
 */
export function resizeAroundBottomCenter(workArea, bounds, newWidth, newHeight) {
  const centerX = bounds.x + bounds.width / 2
  const bottomY = bounds.y + bounds.height
  return clampIntoWorkArea(workArea, {
    x: Math.round(centerX - newWidth / 2),
    y: Math.round(bottomY - newHeight),
    width: newWidth,
    height: newHeight,
  })
}

/**
 * 计算桌宠「侧边气泡」的摆放位置（贴在她右侧，右边放不下自动翻到左侧，再夹进工作区）。
 *
 * 返回的 `side`（'right' | 'left'）同时供渲染端决定气泡小尖角朝向：
 *  - side === 'right'：气泡在她右侧，尖角在气泡左侧指着她；
 *  - side === 'left' ：气泡在她左侧，尖角在气泡右侧指着她。
 *
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {{x:number,y:number,width:number,height:number}} petBounds
 * @param {{width:number,height:number}} bubbleSize 卡片本身尺寸（不含阴影留白）
 * @param {{gap?:number, bodyCenterY?:number|null, margin?:number}} [opts]
 * @returns {{x:number, y:number, side:'right'|'left'}}
 */
export function placeSideBubble(workArea, petBounds, bubbleSize, opts = {}) {
  const gap = Number.isFinite(opts.gap) ? opts.gap : 6
  const margin = Number.isFinite(opts.margin) ? opts.margin : 4
  const preferredSide = opts.preferredSide === 'left' ? 'left' : 'right'
  const width = Math.max(1, Math.round(bubbleSize?.width ?? 196))
  const height = Math.max(1, Math.round(bubbleSize?.height ?? 64))

  const rightX = petBounds.x + petBounds.width + gap
  const leftX = petBounds.x - width - gap
  const maxRight = workArea.x + workArea.width - margin
  const minLeft = workArea.x + margin

  let side = preferredSide
  let rawX = preferredSide === 'left' ? leftX : rightX
  if (preferredSide === 'left') {
    if (leftX >= minLeft) {
      side = 'left'
      rawX = leftX
    } else if (rightX + width <= maxRight) {
      side = 'right'
      rawX = rightX
    } else {
      const spaceRight = maxRight - (petBounds.x + petBounds.width)
      const spaceLeft = petBounds.x - minLeft
      side = spaceLeft >= spaceRight ? 'left' : 'right'
      rawX = side === 'left' ? leftX : rightX
    }
  } else if (rightX + width <= maxRight) {
    side = 'right'
    rawX = rightX
  } else if (leftX >= minLeft) {
    side = 'left'
    rawX = leftX
  } else {
    // 两侧都紧贴边界：看哪一侧剩余空间大，再夹进工作区
    const spaceRight = maxRight - (petBounds.x + petBounds.width)
    const spaceLeft = petBounds.x - minLeft
    side = spaceRight >= spaceLeft ? 'right' : 'left'
    rawX = side === 'right' ? rightX : leftX
  }

  // 竖直：对齐她上半身（避开头顶气泡和底部裙摆），再夹在工作区上下边界内
  const anchorY = Number.isFinite(opts.bodyCenterY)
    ? opts.bodyCenterY
    : petBounds.y + Math.round(petBounds.height * 0.36)
  const rawY = Math.round(anchorY - height / 2)

  const clamped = clampIntoWorkArea(
    {
      x: workArea.x + margin,
      y: workArea.y + margin,
      width: Math.max(1, workArea.width - margin * 2),
      height: Math.max(1, workArea.height - margin * 2),
    },
    { x: rawX, y: rawY, width, height },
  )

  return { x: clamped.x, y: clamped.y, side }
}

/**
 * 侧边思考气泡随桌宠大小（0.6–1.6）的缩放系数。
 * 伴随角色头侧的装饰性气泡直接 1:1 紧跟桌宠比例（夹在 0.65–1.5），保持头身视觉协调。
 *
 * @param {number} petScale
 * @returns {number}
 */
export function bubbleZoomForPetScale(petScale) {
  const s = Number.isFinite(petScale) && petScale > 0 ? petScale : 1
  return Math.round(Math.min(1.5, Math.max(0.65, s)) * 100) / 100
}

/**
 * 右键菜单随桌宠大小（0.6–1.6）的缩放系数。
 * 菜单含文字与按钮，采用温和阻尼曲线（0.82–1.25）：明显随桌宠变大变小，
 * 同时避免极小时文字不可读、极大时占满屏幕。
 *
 * @param {number} petScale
 * @returns {number}
 */
export function menuZoomForPetScale(petScale) {
  const s = Number.isFinite(petScale) && petScale > 0 ? petScale : 1
  const damped = 1 + (s - 1) * 0.45
  return Math.round(Math.min(1.25, Math.max(0.82, damped)) * 1000) / 1000
}

/**
 * 侧边文字台词气泡随桌宠大小（0.6–1.6）的缩放系数。
 * 介于纯图标水泡与菜单之间（0.72–1.4）：明显随桌宠变大变小，同时保住 6 句羽毛笔文案的可读性。
 *
 * @param {number} petScale
 * @returns {number}
 */
export function textBubbleZoomForPetScale(petScale) {
  const s = Number.isFinite(petScale) && petScale > 0 ? petScale : 1
  const damped = 1 + (s - 1) * 0.7
  return Math.round(Math.min(1.4, Math.max(0.72, damped)) * 1000) / 1000
}

