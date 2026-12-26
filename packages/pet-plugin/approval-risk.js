/**
 * 审批「风险分级」—— **纯函数、零依赖、只做展示**（不改任何审批决策）。
 *
 * 设计边界（用户 2026-11-25 定）：
 *  - 只做**展示**：不同等级不同颜色；**不做**低危自动放行；
 *  - 未知工具/拿不到命令 **单独一档 `unknown`**（不并进高危，也不并进低危）；
 *  - 不改桌宠表情、不改"谁能决定审批"，只给审批卡片加一枚徽章 + 命中高亮。
 *
 * 为什么是"启发式"而不是"判定"：审批帧里只有 `toolName` / `command` / `reason`
 * （见 packages/pet-plugin/index.js 的 approvalAnswerer），看不到执行上下文。
 * 所以本模块的结论只能帮用户**看得更快**，不能替代他看命令原文。
 * 调参原则：**危险优先于安全**（`read …; rm -rf` 必须判高危），
 * 认不出来一律 `unknown`（而不是悄悄判低危）。
 */

/** 四个等级（顺序 = 从危险到未知；颜色映射在 renderer/approval.css） */
export const RISK_LEVELS = ['high', 'medium', 'low', 'unknown']

/** 等级 → 徽章文字 */
export const RISK_LABELS = {
  high: '高危',
  medium: '中危',
  low: '低危',
  unknown: '未知',
}

/**
 * 规则表：每条 `{ level, re, label }`。
 * `re` 不加 g 也行（内部会补 g 用来找全部命中位置）。
 * label 要写"人话"，因为它会出现在卡片的"分级依据"里 —— 用户要能据此否决分级。
 */
const RULES = [
  // ── 高危：删/格式化/注册表/关机/提权/外发/覆盖系统 ──────────────────
  { level: 'high', re: /\b(rm|del|erase|rmdir|rd|unlink)\b/i, label: '删除命令（rm/del/rd…）' },
  { level: 'high', re: /\bRemove-Item\b/i, label: 'Remove-Item（删除）' },
  { level: 'high', re: /\bformat\b\s+[a-z]:/i, label: 'format（格式化磁盘）' },
  { level: 'high', re: /\b(diskpart|mkfs|bcdedit|vssadmin)\b/i, label: '磁盘/引导级工具' },
  { level: 'high', re: /\breg\s+(add|delete|import|load)\b/i, label: '修改注册表（reg add/delete）' },
  { level: 'high', re: /\b(Set-ItemProperty|New-ItemProperty)\b.*\bHKLM\b/i, label: '改 HKLM 注册表' },
  { level: 'high', re: /\b(shutdown|Restart-Computer|Stop-Computer)\b/i, label: '关机/重启' },
  { level: 'high', re: /\b(schtasks|netsh|taskkill|sc\s+(delete|stop|config))\b/i, label: '系统服务/计划任务/网络配置' },
  { level: 'high', re: /\b(chmod|chown|takeown|icacls|Set-Acl)\b/i, label: '改权限/属主' },
  { level: 'high', re: /\bgit\s+push\b[^\n]*(--force|-f)\b/i, label: 'git push --force' },
  { level: 'high', re: /\b(npm|pnpm|yarn)\s+publish\b/i, label: '发布包（publish）' },
  { level: 'high', re: /\b(curl|wget|Invoke-WebRequest|iwr)\b[^\n]*\|\s*(bash|sh|powershell|pwsh)\b/i, label: '下载后直接执行（curl | sh）' },
  { level: 'high', re: /\b(iwr|irm|Invoke-WebRequest)\b[^\n]*\|\s*(iex|Invoke-Expression)\b/i, label: '下载后直接执行（iwr | iex）' },
  { level: 'high', re: /(?:>|>>)\s*[a-z]:\\(Windows|Program Files|ProgramData)/i, label: '覆盖写系统目录' },
  { level: 'high', re: /\bC:\\(Windows|Program Files|ProgramData)\b/i, label: '涉及系统目录路径' },
  { level: 'high', re: /\b(scp|rsync)\b[^\n]*\s(?!\.{1,2}[\\/]|[\w.-]+\.\w{1,5}\b)/i, label: '跨机复制（scp/rsync）' },
  { level: 'high', re: /\b(sudo|runas)\b/i, label: '提权执行' },
  { level: 'high', re: /\bgit\s+reset\s+--hard\b/i, label: 'git reset --hard（丢弃改动）' },
  { level: 'high', re: /\bgit\s+clean\s+-[a-z]*[fd]/i, label: 'git clean（删未跟踪文件）' },

  // ── 低危：只读工具/只读命令 ────────────────────────────────────────
  { level: 'low', re: /\b(reg\s+query|Get-Process|Get-ChildItem|Get-Content|Get-Item|Test-Path)\b/i, label: '只读查询命令' },
  { level: 'low', re: /\bgit\s+(status|diff|log|show|branch|remote)\b/i, label: 'git 只读子命令' },
  { level: 'low', re: /^\s*(dir|ls|cat|type|head|tail|pwd|cd|echo)\b/i, label: '只读 shell 命令' },
  { level: 'low', re: /\bnode\s+--version\b|\bnode\s+-v\b/i, label: '只读：查版本' },

  // ── 中危：写仓库/装依赖/移动文件 ──────────────────────────────────
  { level: 'medium', re: /\bgit\s+(push|commit|merge|rebase|tag|checkout|switch|restore)\b/i, label: 'git 写操作' },
  { level: 'medium', re: /\b(git|npm|pnpm|yarn|pip|uv)\s+(add|install|i|remove|uninstall|update)\b/i, label: '装/卸依赖' },
  { level: 'medium', re: /\b(mv|move|rename|Rename-Item|Move-Item)\b/i, label: '移动/改名' },
  { level: 'medium', re: /\b(cp|copy|Copy-Item|xcopy|robocopy)\b/i, label: '复制文件' },
  { level: 'medium', re: /\b(Set-Content|Add-Content|Out-File|New-Item)\b/i, label: '写文件' },
]

/** 工具名 → 风险（工具本身的语义；命令文本命中可以再抬级） */
const TOOL_LEVELS = {
  // 只读类
  read: 'low',
  list: 'low',
  grep: 'low',
  glob: 'low',
  web_search: 'low',
  web_fetch: 'low',
  // 写类
  write: 'medium',
  edit: 'medium',
  // 能执行任意命令的：默认按中危兜底，真正的危险靠命令文本判
  pwsh: 'medium',
  shell: 'medium',
  bash: 'medium',
}

const SEVERITY = { high: 3, medium: 2, low: 1, unknown: 0 }

/**
 * 给命令文本找所有命中位置（用于 UI 高亮）。
 * @returns {{start:number,end:number,label:string,level:string}[]}
 */
function findHits(command) {
  const hits = []
  for (const rule of RULES) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g'
    let re
    try {
      re = new RegExp(rule.re.source, flags)
    } catch {
      continue
    }
    let m
    let guard = 0
    while ((m = re.exec(command)) !== null && guard < 50) {
      guard += 1
      if (m[0] === '') break // 空匹配保护（避免死循环）
      hits.push({ start: m.index, end: m.index + m[0].length, label: rule.label, level: rule.level })
    }
  }
  // 合并重叠区间（保留等级更高的那段），并按位置排序
  hits.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = []
  for (const h of hits) {
    const last = merged[merged.length - 1]
    if (last && h.start < last.end) {
      if (SEVERITY[h.level] > SEVERITY[last.level]) last.level = h.level
      last.end = Math.max(last.end, h.end)
      continue
    }
    merged.push({ ...h })
  }
  return merged
}

/**
 * 给一条审批分类。
 *
 * @param {{toolName?:string|null, command?:string|null, reason?:string|null}} frame
 * @returns {{level:'high'|'medium'|'low'|'unknown', label:string, reasons:string[], hits:{start:number,end:number,label:string,level:string}[]}}
 */
export function classifyApproval({ toolName, command, reason } = {}) {
  const tool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  const cmd = typeof command === 'string' ? command : ''
  const why = []

  const toolLevel = TOOL_LEVELS[tool]
  const hits = cmd === '' ? [] : findHits(cmd)
  const hitMax = hits.reduce((acc, h) => (SEVERITY[h.level] > SEVERITY[acc] ? h.level : acc), 'unknown')

  let level
  if (tool === 'write' || tool === 'edit') {
    // 写文件工具：参数里带的是 `content`（文件正文），正文里出现 "rm" 不代表要执行它 →
    // 不能拿文本命中抬级，否则"写一段脚本内容"会被误判成高危。固定中危。
    level = 'medium'
    why.push('写入/修改文件（可回滚，但有覆盖风险）')
  } else if (toolLevel === 'low') {
    // 只读工具：参数里出现危险字样也不会执行（比如 grep 的 pattern 就是 "rm -rf"）→ 固定低危
    level = 'low'
    why.push(`工具 ${toolName} 是只读操作`)
  } else {
    // shell 类 / 未知工具：**以命令文本为准**（危险优先）
    level = hitMax !== 'unknown' ? hitMax : (toolLevel ?? 'unknown')
    if (toolLevel !== undefined) why.push(`工具 ${toolName} 属于${RISK_LABELS[toolLevel]}类`)
  }

  // 依据只取"和最终等级同级或更高"的命中标签（避免一堆无关噪音），最多 3 条
  const labels = []
  if (tool !== 'write' && tool !== 'edit') {
    for (const h of hits) {
      if (SEVERITY[h.level] < SEVERITY[level]) continue
      if (!labels.includes(h.label)) labels.push(h.label)
      if (labels.length >= 3) break
    }
  }
  why.push(...labels.map((l) => `命中「${l}」`))

  // ③ 什么信号都没有 → unknown（明确区别于低危）
  if (level === 'unknown' && why.length === 0) {
    why.push(
      tool === ''
        ? '拿不到工具名和命令内容'
        : `找不到能判断「${toolName}」有多危险的信息`,
    )
  }

  // ④ 兜底文案：任何等级都要有一句"依据"，否则用户会盲信徽章
  if (why.length === 0) why.push('按工具类型估算')

  return {
    level,
    label: RISK_LABELS[level],
    reasons: why.slice(0, 4),
    hits: tool === 'write' || tool === 'edit' ? [] : hits.slice(0, 30),
  }
}
