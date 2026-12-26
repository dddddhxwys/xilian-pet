/**
 * 开机自动启动（Windows）—— **纯函数层**，不碰 fs、不执行命令。
 *
 * 为什么要一个独立可测的纯函数层：注册表/脚本这套东西一旦写错，用户看到的只是
 * "开机没反应"，而 agent 这边没法重启验证。所以把"该写成什么"和"真的去写"分开：
 *   - 本文件：候选 node 路径、VBS 内容、reg 命令行、`reg query` 输出解析（全部纯函数）；
 *   - `main.js`：执行（写 VBS + 调 reg.exe），并回读注册表**自证**。
 *
 * 方案：**HKCU Run + wscript 隐藏启动**
 *   1. 用 `HKCU\...\CurrentVersion\Run`（当前用户，**不需要管理员**）；
 *   2. 值指向 `wscript.exe "<state>/autostart.vbs"`，而不是直接指 node.exe ——
 *      node 是控制台程序，从 Run 键拉起会**常驻一个黑框**；VBS 用 `Run(..., 0, False)`
 *      以隐藏窗口方式拉起，用户看不到任何窗口，只有桌宠自己出现；
 *   3. VBS 里拉起的是 `node.exe <package>/scripts/launch.mjs`（和 start-pet.cmd 同一条链：
 *      清 ELECTRON_RUN_AS_NODE、把 userData 放工作区、自动发现 DSH 地址）。
 *
 * ⚠️ 为什么 VBS 要写成 **UTF-16LE + BOM**：安装路径里可能有中文（本机就是
 *    `C:\Users\怒C大伟出奇迹\...`）。WSH 对无 BOM 的 .vbs 按 ANSI/OEM 解释 → 中文路径变乱码 → 启动失败。
 *    带 BOM 的 UTF-16 是 WSH 明确支持的写法，Node 写盘用 `utf16le` + 手动加 BOM 即可。
 *
 * ⚠️ 路径里**不许出现双引号**：VBS 字符串拼接里我们用的是 `Chr(34)`，路径本身若带 `"`
 *    会把命令行拼坏。遇到这种路径直接返回 error（现实中几乎不可能，但宁可明确失败）。
 */

import { join } from 'node:path'

/** 注册表位置：当前用户启动项（无需管理员权限） */
export const AUTOSTART_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
/** 注册表值名（同一个名字，重复写入 = 覆盖） */
export const AUTOSTART_VALUE_NAME = 'XilianPet'
/** VBS 文件名（放在 pet-shell/.state 下；随设置一起留在工作区） */
export const AUTOSTART_VBS_NAME = 'autostart.vbs'

/**
 * 候选 Node 可执行文件（优先级与 `tools/find-node.cmd` 一致），供调用方逐个 `existsSync` 试探。
 *
 * 为什么要这么长一串：这个项目在三种环境下跑过 —— 打包副本（自带 node）、
 * 只装了 DSH（node 在 DSH 运行时目录里）、以及系统 PATH 上的 node。
 * 开机自启时环境变量最不可靠（PET_NODE 是 start-pet.cmd 才有的），所以给足回退。
 *
 * @param {{rootDir?:string, dshHome?:string, envNode?:string}} input
 * @returns {string[]} 去重后的候选路径（顺序 = 优先级）
 */
export function nodeCandidates({ rootDir, dshHome, envNode } = {}) {
  const out = []
  const push = (p) => {
    if (typeof p === 'string' && p !== '' && !out.includes(p)) out.push(p)
  }
  push(envNode) // 从 start-pet.cmd 继承来的最准
  if (typeof rootDir === 'string' && rootDir !== '') {
    push(join(rootDir, 'node', 'node.exe')) // all-in-one 包
    push(join(rootDir, 'tools', 'node', 'node.exe'))
    push(join(rootDir, 'vendor', 'node', 'node.exe'))
  }
  if (typeof dshHome === 'string' && dshHome !== '') {
    // DSH 的运行时目录名带版本号，调用方自己展开通配（这里给的是"模板"）
    push(join(dshHome, 'dsh-runtimes', '*', 'dependencies', 'node', 'bin', 'node.exe'))
    push(join(dshHome, 'dsh-runtimes', '*', 'dependencies', 'node', 'node.exe'))
  }
  return out
}

/** VBS 里把路径安全地拼成字符串：用 `Chr(34)` 拼双引号，避免转义地狱 */
function vbsPathExpr(path) {
  return `q & "${path}" & q`
}

/**
 * 生成 VBS 内容（每行用 CRLF，末尾保留换行）。
 *
 * @param {{nodePath:string, launchScript:string, workDir:string}} input
 * @returns {string|null} null = 入参不合法（调用方应视为失败，不要写盘）
 */
export function buildVbsContent({ nodePath, launchScript, workDir } = {}) {
  for (const p of [nodePath, launchScript, workDir]) {
    if (typeof p !== 'string' || p === '') return null
    if (p.includes('"')) return null // 见文件头注释
  }
  return [
    `' Xilian Pet - autostart helper (auto-generated; safe to delete)`,
    `' Launches the pet with no visible window: node.exe <package>/scripts/launch.mjs`,
    `Option Explicit`,
    `Dim q, sh`,
    `q = Chr(34)`,
    `Set sh = CreateObject("WScript.Shell")`,
    // ⚠️ CurrentDirectory 是**属性赋值**，要的是"裸路径"；这里不能像 Run 那样套 Chr(34)，
    //    否则路径两端带上引号 → WSH 报 "The filename, directory name, or volume label syntax is incorrect"。
    `sh.CurrentDirectory = "${workDir}"`,
    `sh.Run ${vbsPathExpr(nodePath)} & " " & ${vbsPathExpr(launchScript)}, 0, False`,
    ``,
  ].join('\r\n')
}

/**
 * 生成"开机自启"计划的**全部产物**（不落盘）。调用方照着执行即可。
 *
 * @param {object} input
 * @param {boolean} input.enabled 开或关
 * @param {string} [input.nodePath] 开启时必填：node.exe 绝对路径
 * @param {string} [input.launchScript] 开启时必填：packages/pet-shell/scripts/launch.mjs
 * @param {string} [input.workDir] 开启时必填：工作目录（VBS 的 CurrentDirectory）
 * @param {string} input.stateDir pet-shell/.state（VBS 放这里）
 * @param {string} [input.wscriptPath] wscript.exe 绝对路径（默认 System32）
 * @returns {{enabled:boolean, vbsPath:string, vbsContent:(string|null), runValue:(string|null), regArgs:(string[]|null), delArgs:string[], error?:string}}
 */
export function planAutostart({
  enabled,
  nodePath,
  launchScript,
  workDir,
  stateDir,
  wscriptPath = 'C:\\Windows\\System32\\wscript.exe',
} = {}) {
  const vbsPath = join(stateDir, AUTOSTART_VBS_NAME)
  // 关闭：删注册表值 + 删 VBS（删不存在的值/文件由调用方容错）
  const delArgs = ['delete', AUTOSTART_KEY, '/v', AUTOSTART_VALUE_NAME, '/f']
  if (!enabled) {
    return { enabled: false, vbsPath, vbsContent: null, runValue: null, regArgs: null, delArgs }
  }

  if (typeof wscriptPath !== 'string' || wscriptPath === '' || wscriptPath.includes('"')) {
    return { enabled: true, vbsPath, vbsContent: null, runValue: null, regArgs: null, delArgs, error: 'wscript 路径不合法' }
  }
  const content = buildVbsContent({ nodePath, launchScript, workDir })
  if (content === null) {
    return { enabled: true, vbsPath, vbsContent: null, runValue: null, regArgs: null, delArgs, error: 'node/launch/workDir 路径不合法（缺值或含双引号）' }
  }

  // Run 值 = "wscript.exe" "autostart.vbs"（两段都带引号，防止路径里有空格）
  const runValue = `"${wscriptPath}" "${vbsPath}"`
  const regArgs = ['add', AUTOSTART_KEY, '/v', AUTOSTART_VALUE_NAME, '/t', 'REG_SZ', '/d', runValue, '/f']
  return { enabled: true, vbsPath, vbsContent: content, runValue, regArgs, delArgs }
}

/**
 * 从 `reg query <key> /v <name>` 的输出里取值。
 *
 * 真实输出形如（缩进、多空格都见过）：
 * ```
 * HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run
 *     XilianPet    REG_SZ    "C:\Windows\System32\wscript.exe" "C:\...\autostart.vbs"
 * ```
 * @param {string} text reg.exe 的 stdout
 * @param {string} name 值名
 * @returns {string|null} 值内容；没有该值返回 null
 */
export function parseRegQueryValue(text, name) {
  if (typeof text !== 'string' || typeof name !== 'string' || name === '') return null
  const re = new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\s+REG_[A-Z_]+\\s+(.*)$`, 'm')
  const m = re.exec(text)
  if (!m) return null
  const value = m[1].trim()
  return value === '' ? null : value
}
