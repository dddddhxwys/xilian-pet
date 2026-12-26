/**
 * 将对应桌面 Agent 主窗口提到最前（Windows 专用，纯 Node 封装，规则部分可单测）。
 *
 * 为什么用 SwitchToThisWindow + ShowWindow(SW_RESTORE)：
 *  后台进程在 Windows 10/11 上直接调 SetForegroundWindow 经常只闪烁任务栏不切屏；
 *  先还原最小化窗口再 SwitchToThisWindow(hwnd, true) 能可靠把目标窗口拉到前台。
 */

import { spawn } from 'node:child_process'

const AGENT_WINDOW_RULES = {
  agy: {
    label: 'Antigravity',
    processPatterns: ['antigravity'],
    titlePatterns: ['antigravity'],
  },
  codex: {
    label: 'Codex',
    processPatterns: ['codex'],
    titlePatterns: ['codex'],
  },
  dsh: {
    label: 'DSH',
    processPatterns: ['deepseek harness', 'dsh'],
    titlePatterns: ['deepseek harness'],
  },
}

/**
 * 返回某个 Agent 来源的窗口匹配计划（纯函数，供自测断言）。
 * @param {string} source
 */
export function focusPlanFor(source) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return AGENT_WINDOW_RULES[key] ?? null
}

/** 构造用于置顶匹配窗口的 PowerShell 脚本（纯函数，只含安全字面量） */
export function buildFocusPsScript(plan) {
  const procExpr = plan.processPatterns.map((p) => `$_.ProcessName -imatch '${p}'`).join(' -or ')
  const titleExpr = plan.titlePatterns.map((p) => `$_.MainWindowTitle -imatch '${p}'`).join(' -or ')
  return [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class XilianWinFocus {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
    '}',
    '"@',
    `$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ((${procExpr}) -or (${titleExpr})) } | Select-Object -First 1`,
    'if ($null -eq $p) { exit 2 }',
    '$h = $p.MainWindowHandle',
    '[XilianWinFocus]::ShowWindow($h, 9) | Out-Null',
    '[XilianWinFocus]::SwitchToThisWindow($h, $true)',
    '[XilianWinFocus]::SetForegroundWindow($h) | Out-Null',
    'Write-Output $p.ProcessName',
  ].join('\n')
}

/**
 * 把对应 Agent 的主窗口提到前台。
 * @param {string} source
 * @param {{platform?: string, log?: Function}} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, label?: string}>}
 */
export function focusAgentWindow(source, { platform = process.platform, log = () => {} } = {}) {
  const plan = focusPlanFor(source)
  if (!plan) return Promise.resolve({ ok: false, reason: 'unknown-source' })
  if (platform !== 'win32') return Promise.resolve({ ok: false, reason: 'unsupported-platform', label: plan.label })

  const script = buildFocusPsScript(plan)
  return new Promise((resolve) => {
    let settled = false
    const done = (res) => {
      if (settled) return
      settled = true
      resolve(res)
    }
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        done({ ok: false, reason: 'timeout', label: plan.label })
      }, 4000)
      child.on('error', (err) => {
        clearTimeout(timer)
        log(`切回 ${plan.label} 窗口失败：${err?.message ?? err}`)
        done({ ok: false, reason: 'spawn-error', label: plan.label })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) done({ ok: true, label: plan.label })
        else if (code === 2) done({ ok: false, reason: 'window-not-found', label: plan.label })
        else done({ ok: false, reason: `exit-${code}`, label: plan.label })
      })
    } catch (err) {
      log(`切回 ${plan.label} 窗口异常：${err?.message ?? err}`)
      done({ ok: false, reason: 'exception', label: plan.label })
    }
  })
}
