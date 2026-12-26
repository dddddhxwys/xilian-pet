/**
 * 托盘菜单的**纯函数层**：菜单项与快捷键都在这里定义，main.js 只负责把模板喂给 Electron。
 *
 * 为什么抽出来：Electron 的 `Menu`/`Tray` 在 Node 单测里 import 不了（要 app ready），
 * 而"菜单里有哪些项、显示隐藏的文案对不对、快捷键是什么"这些恰恰是**会被改坏**的地方。
 */

/** 显示/隐藏她的全局快捷键（与退出的 Q 配对；托盘菜单里也显示它） */
export const TOGGLE_SHORTCUT = 'CommandOrControl+Shift+H'
/** 已有的退出快捷键（保持原样，只是搬到这里当唯一来源） */
export const QUIT_SHORTCUT = 'CommandOrControl+Shift+Q'
/** 托盘悬浮提示 */
export const TRAY_TOOLTIP = '昔涟桌宠'

/**
 * 托盘菜单模板（不含 Electron API，纯数据）。
 * 用户确认精简为三项：勿扰模式（勾选开关）、设置、退出。
 * @param {{dnd?: boolean}} state 当前是否处于勿扰模式
 * @returns {Array<{ id?: string, type?: string, label?: string, checked?: boolean, accelerator?: string }>}
 */
export function buildTrayMenuTemplate(state) {
  const dnd = state?.dnd === true
  return [
    { id: 'dnd', type: 'checkbox', label: '勿扰模式', checked: dnd },
    { id: 'settings', label: '设置…' },
    { type: 'separator' },
    { id: 'quit', label: '退出', accelerator: QUIT_SHORTCUT },
  ]
}

/**
 * 点托盘里某一项之后要做什么 —— 也做成纯函数返回一个**动作名**，
 * main.js 拿到动作名再调对应的 Electron 操作（便于单测）。
 * @returns {'dnd'|'settings'|'quit'|null}
 */
export function trayActionFor(id) {
  return ['dnd', 'settings', 'quit'].includes(id) ? id : null
}
