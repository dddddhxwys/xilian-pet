/**
 * 昔涟桌宠 Host 插件自测 —— 不需要 DSH，不需要安装。
 *
 * 做法：
 *  1. 用 mock ctx 满足官方插件契约（webServer.register / on / effect / logger）
 *  2. 调 apply() 注册路由
 *  3. 起一个真 http server 把请求派发给注册的路由
 *  4. 用真 fetch 做 HTTP 往返与 SSE 读取，断言行为
 *  5. 顺带对纯函数状态机做确定性断言（含最短保持时间）
 *
 * 用法：node tools/check-plugin.mjs
 */

import http from 'node:http'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs'
import os from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { buildMenuView, computeCardHeight, formatElapsed, formatTokens, sourceBadgeLabel } from '../packages/pet-shell/renderer/menu-model.js'
import { createPetHub, startHubHttpServer } from '../packages/pet-shell/pet-hub.js'
import { createCodexWatcher, parseCodexLine } from '../packages/pet-shell/adapters/codex-watcher.js'
import { checkCodex } from './check-codex.mjs'
import { createAgyWatcher, extractAgyTitle, parseAgyLine } from '../packages/pet-shell/adapters/agy-watcher.js'
import { buildFocusPsScript, focusPlanFor } from '../packages/pet-shell/window-focus.js'

/**
 * 最小 PNG 解码（只支持 8-bit RGBA，够解我们的 34×41 素材）。
 * 用途：问号朝向这种"视觉属性"必须用像素说话，不能靠注释/肉眼。
 */
function decodePngRgba(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes[0] !== 0x89) return null
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idat = []
  while (pos + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(pos)
    const type = bytes.toString('latin1', pos + 4, pos + 8)
    const data = bytes.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8 || colorType !== 6 || width === 0 || height === 0) return null
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = 4
  const stride = width * bpp
  const out = Buffer.alloc(height * stride)
  let p = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[p]
    p += 1
    const row = raw.subarray(p, p + stride)
    p += stride
    const cur = out.subarray(y * stride, (y + 1) * stride)
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev === null ? 0 : prev[x]
      const c = prev !== null && x >= bpp ? prev[x - bpp] : 0
      let v = row[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) {
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      cur[x] = v & 0xff
    }
  }
  return { width, height, data: out }
}

/** 问号朝向指标：上碗质量的横向重心 / 下方圆点的横向重心（占宽度的百分比） */
function glyphOrientation(png) {
  const { width, height, data } = png
  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > 40) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0) return { topComX: 0, bottomComX: 0 }
  const w = maxX - minX + 1
  const h = maxY - minY + 1
  const topEnd = minY + Math.floor(h * 0.55)
  const bottomStart = minY + Math.floor(h * 0.75)
  let topSum = 0
  let topN = 0
  let botSum = 0
  let botN = 0
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (data[(y * width + x) * 4 + 3] <= 40) continue
      const rel = (x - minX) / w
      if (y < topEnd) {
        topSum += rel
        topN += 1
      } else if (y >= bottomStart) {
        botSum += rel
        botN += 1
      }
    }
  }
  return { topComX: topN === 0 ? 0 : (100 * topSum) / topN, bottomComX: botN === 0 ? 0 : (100 * botSum) / botN }
}

import { apply, inject as pluginInject } from '../packages/pet-plugin/index.js'
import { RISK_LABELS, RISK_LEVELS, classifyApproval } from '../packages/pet-plugin/approval-risk.js'
import {
  AUTOSTART_KEY,
  AUTOSTART_VALUE_NAME,
  buildVbsContent,
  nodeCandidates,
  parseRegQueryValue,
  planAutostart,
} from '../packages/pet-shell/autostart.js'
import {
  PART_NAMES,
  PART_ZONES,
  contentBand,
  dragTarget,
  draggingExpired,
  grabOffset,
  hitTest,
  insideAnyRect,
  pickPartAt,
  pointInDrawableLocal,
  rawToLocal,
} from '../packages/pet-shell/hit-test.js'
import { expressionForMirror, fitTransform } from '../packages/pet-shell/renderer/mirror-math.js'
import { isPetHealthResponse, parseListeningPorts, resolveDshUrl } from '../packages/pet-shell/dsh-discovery.js'
import { createSseLink } from '../packages/pet-shell/sse-link.js'
import { TRAY_TOOLTIP, TOGGLE_SHORTCUT, QUIT_SHORTCUT, buildTrayMenuTemplate, trayActionFor } from '../packages/pet-shell/tray-model.js'
import {
  centerInWorkArea,
  clampIntoWorkArea,
  pointNearRect,
  resizeAroundBottomCenter,
} from '../packages/pet-shell/window-placement.js'
import {
  DEFAULT_SETTINGS,
  OPACITY_MAX,
  OPACITY_MIN,
  SCALE_MAX,
  SCALE_MIN,
  SETTINGS_VERSION,
  defaultSettings,
  normalizeSettings,
  parseSettingsText,
  serializeSettings,
} from '../packages/pet-shell/settings.js'
import { addPluginRow, looksLikePluginEntryPath, looksLikeProfilePatch, pluginRowSnippet, readPluginRowPath, removePluginRow } from './lib/patch-edit.mjs'
import { installProfile } from './lib/profile-install.mjs'
import { checkInstall } from './check-install.mjs'
import {
  assetApiUrl,
  assetUploadUrl,
  needsBodySync,
  releaseApiUrl,
  releaseAssetFiles,
  releaseByTagUrl,
  releasePayload,
  releaseTag,
  staleReleaseAssets,
} from './lib/release-publish.mjs'
import {
  collectReleaseFiles,
  describeVariant,
  formatSha256Sidecar,
  nodeRuntimeFiles,
  parseReleaseArtifact,
  readGitCommit,
  readVersions,
  releaseInfoText,
  releaseTimestamp,
  releaseVariant,
  releaseZipName,
  requiredInRelease,
  shouldDescend,
  shouldInclude,
  staleByFlavor,
  staleReleaseArtifacts,
  THEME_REQUIRED_FILES,
} from './lib/release-files.mjs'
import {
  checkForUpdate,
  compareVersions,
  formatCheckResult,
  parseManifest,
  pickAsset,
  serializeManifest,
  upsertManifest,
} from './lib/update-check.mjs'
import { writeZipToBuffer } from './lib/zip-writer.mjs'
import {
  BASE_MOTION,
  EYE_CLOSED_OPEN,
  FLICK_PRESETS,
  HANDS_DOWN,
  HEAD_PAT,
  INTRO_MOTION,
  STATE_MAP,
  SWING_COMBO,
  createSwingCombo,
  decideOnMotionFinish,
  describeFlick,
  blinkOpenness,
  easeInOutCubic,
  easeOutCubic,
  fadeProps,
  flickOffset,
  headPatEnvelope,
  inTriangle,
  planParamTransition,
  propFadePhases,
  propTargetsFor,
  resolvePokeParams,
  swingComboClick,
} from '../packages/pet-shell/renderer/motion-policy.js'
import {
  BEIJING_UTC_OFFSET_MS,
  PEAK_WINDOWS,
  beijingParts,
  buildHolidaySet,
  describeCountdown,
  isPeakAt,
  nextSwitchAt,
  peakStatus,
} from '../packages/pet-shell/renderer/peak-time.js'
import { HOLIDAYS } from '../packages/pet-shell/renderer/holidays.js'
import { dizzyLayout, shouldToggleDizzy, spiralPath } from '../packages/pet-shell/renderer/dizzy-math.js'
import { BUBBLE_LINES, QUILL_ROW_HTML, nextBubbleLine } from '../packages/pet-shell/renderer/bubble-lines.js'
import { ICON_FILE, isAsciiPath, LAUNCHER_VBS_REL, LINK_NAME, planShortcut, wscriptPath } from '../tools/lib/desktop-shortcut.mjs'
import {
  TURN_END_STATE,
  activityLabel,
  aggregate,
  cacheHitRate,
  createPetState,
  hasActivity,
  normalizeAgentError,
  normalizeAgentStatus,
  normalizeSessionEvent,
  normalizeStreamChunk,
  pendingApprovalCount,
  primarySessionId,
  primaryTokens,
  reduceAgentError,
  reduceAgentStatus,
  reducePetEvent,
  reduceStreamChunk,
  releaseHeld,
  setSessionTitle,
  setTokenTotals,
  snapshot,
  spendBySession,
} from '../packages/pet-plugin/reducer.js'
import { parsePetSettings, petSettingsPath, resolveApprovalViaPet } from '../packages/pet-plugin/approval-config.js'
// ⚠️ `../packages/pet-plugin/reminders.js` 已按用户要求**整体删除**（2026-10-11：
//    "取消这个通知条功能"）→ 连同它的 24 项断言一起删掉。**不要重新 import 它。**
//    取而代之的是下面「[13] 通知条已整体移除」那一组**防回归**断言。

let passed = 0
let failed = 0
const failures = []

function check(label, fn) {
  try {
    fn()
    passed++
    console.log(`  ✅ ${label}`)
  } catch (error) {
    failed++
    failures.push(`${label}: ${error.message}`)
    console.log(`  ❌ ${label}\n       ${error.message}`)
  }
}

async function checkAsync(label, fn) {
  try {
    await fn()
    passed++
    console.log(`  ✅ ${label}`)
  } catch (error) {
    failed++
    failures.push(`${label}: ${error.message}`)
    console.log(`  ❌ ${label}\n       ${error.message}`)
  }
}

// ─────────────────────────────────────────────────────────────
console.log('\n[1] 纯函数状态机（确定性，无 IO）')

const emit = (st, kind, sessionId, now, extra = {}) =>
  reducePetEvent(st, { kind, sessionId, ...extra }, now).state

check('初始聚合为 idle', () => {
  assert.equal(aggregate(createPetState()), 'idle')
})

check('turn/start → running', () => {
  const s = emit(createPetState(), 'turn/start', 's1', 0)
  assert.equal(aggregate(s), 'running')
})

check('ask_user_question 这一步 → question 档 【原来没有任何事件会切进 question，姿势永远不变】', () => {
  const st = createPetState()
  const asked = emit(st, 'tool/call', 's1', 0, { data: { name: 'ask_user_question' } })
  assert.equal(aggregate(asked), 'question', '提问工具调用要切到 question 档（托腮+叉腰+问号）')
  // 别的工具仍然只是 running
  const other = emit(st, 'tool/call', 's1', 0, { data: { name: 'pwsh' } })
  assert.equal(aggregate(other), 'running', '普通工具调用不能切到 question')
  // 用户答完（tool/result）回到 running
  const answered = emit(asked, 'tool/result', 's1', 1000, { data: { name: 'ask_user_question' } })
  assert.equal(aggregate(answered), 'running', '答完回到 running')
})

check('多会话取最高优先级：running + done → done', () => {
  let s = emit(createPetState(), 'turn/start', 's1', 0)
  s = emit(s, 'turn/end', 's2', 1000)
  assert.equal(aggregate(s), 'done')
})

check('审批压过完成：done + approval → approval', () => {
  let s = emit(createPetState(), 'turn/end', 's1', 0)
  s = emit(s, 'approval/asked', 's2', 1000)
  assert.equal(aggregate(s), 'approval')
})

check('未读功能已整体移除：快照里不再有 unread 字段 【用户："把未读功能去除"】', () => {
  // 曾经的语义：done / error 记未读、running 清未读、渲染端显示 +N 背板。
  // 2026-10-05 用户要求整体去除 → 这条断言把"真的没了"钉住，
  // 避免哪天有人顺手把它加回来（那会连带恢复一组已经删掉的 UI 和路由）。
  const s = emit(createPetState(), 'turn/end', 's1', 0)
  assert.equal(aggregate(s), 'done', 'done 状态本身要保留（动作靠它触发）')
  assert.equal('unread' in snapshot(s), false, '快照里不该再有 unread')
  assert.equal('sessions' in snapshot(s), true)
  for (const sess of snapshot(s).sessions) {
    assert.equal('unread' in sess, false, '每个会话也不该再有 unread')
  }
  // 状态帧同样不该带 unread（渲染端已经没有徽标可收）
  for (const f of emit(s, 'turn/start', 's1', 1000).frames ?? []) {
    if (f.type === 'state') assert.equal('unread' in f, false, 'state 帧不该带 unread')
  }
})

check('升优先级立即生效', () => {
  const st = createPetState({ minHoldMs: 500 })
  const s = emit(st, 'turn/start', 's1', 0) // running
  const r = reduceAgentError(s, { sessionId: 's1', message: 'boom' }, 100) // error 更高
  assert.equal(r.state.current, 'error')
})

check('降优先级在最短保持时间内被压住', () => {
  const st = createPetState({ minHoldMs: 500 })
  const s = emit(st, 'approval/asked', 's1', 1000) // approval
  assert.equal(s.current, 'approval')
  const r = reduceAgentStatus(s, { sessionId: 's1', status: 'idle' }, 1100) // 仅过 100ms
  assert.equal(r.state.current, 'approval', '未满 500ms 不应降档')
})

check('releaseHeld 在没有新事件时释放被压住的状态', () => {
  const st = createPetState({ minHoldMs: 500 })
  let s = emit(st, 'approval/asked', 's1', 1000)
  s = reduceAgentStatus(s, { sessionId: 's1', status: 'idle' }, 1100).state
  const r = releaseHeld(s, 1600) // 距上次切换 600ms
  assert.equal(r.state.current, 'idle')
  assert.equal(r.frames[0].type, 'state')
})

check('reduceStreamChunk 累积 tail 并产生 stream 帧', () => {
  const r = reduceStreamChunk(createPetState(), { sessionId: 's1', text: '你好' }, 0)
  const r2 = reduceStreamChunk(r.state, { sessionId: 's1', text: '，昔涟' }, 1)
  assert.equal(r2.state.sessions.s1.tail, '你好，昔涟')
  assert.ok(r2.frames.some((f) => f.type === 'stream'))
})

check('归一化：session/event 是 (session, event) 两个参数', () => {
  const ev = normalizeSessionEvent(
    { id: 's1', header: { title: '标题' } },
    { type: 'turn/start', seq: 3, data: { text: 'hi' } },
  )
  assert.equal(ev.kind, 'turn/start')
  assert.equal(ev.sessionId, 's1')
  assert.equal(ev.text, 'hi')
  assert.equal(ev.title, '标题')
  // 签名传错（只给一个对象）时应拒绝，而不是静默产出错误数据
  assert.equal(normalizeSessionEvent({ type: 'turn/start' }, undefined), null)
})

check('归一化：agent/assistant-stream 是 ({ agent, frame })，正文在 frame.chunk.text', () => {
  const chunk = normalizeStreamChunk({
    agent: { session: { id: 's9' } },
    frame: {
      type: 'chunk',
      attemptId: 'a1',
      revision: 1,
      index: 0,
      time: 0,
      chunk: { type: 'text-delta', index: 0, text: '喂' },
    },
  })
  assert.equal(chunk.sessionId, 's9')
  assert.equal(chunk.frameType, 'chunk')
  assert.equal(chunk.chunkType, 'text-delta')
  assert.equal(chunk.text, '喂')
  assert.equal(normalizeStreamChunk({ agent: {} }), null)
})

check('start 帧把会话推到 running；end 帧不改状态', () => {
  const started = reduceStreamChunk(createPetState(), { sessionId: 's1', frameType: 'start' }, 0)
  assert.equal(started.state.sessions.s1.state, 'running')
  const ended = reduceStreamChunk(started.state, { sessionId: 's1', frameType: 'end', outcome: 'committed' }, 10)
  assert.equal(ended.state.sessions.s1.state, 'running')
})

check('只有 text-delta 的 chunk 才累积 tail', () => {
  const usage = reduceStreamChunk(
    createPetState(),
    { sessionId: 's1', frameType: 'chunk', chunkType: 'usage' },
    0,
  )
  assert.equal(usage.state.sessions.s1.tail, '')
  assert.ok(!usage.frames.some((f) => f.type === 'stream'))
})

// ── agent/status：权威的空档信号（治"状态挂住"）──────────────────
check('agent/status idle 把运行中的会话降回空闲', () => {
  let s = emit(createPetState(), 'turn/start', 's1', 0)
  assert.equal(aggregate(s), 'running')
  s = reduceAgentStatus(s, { sessionId: 's1', status: 'idle' }, 1000).state
  assert.equal(aggregate(s), 'idle')
})

check('agent/status idle **会把 done 降回 idle** 【未读移除后的新语义】', () => {
  // 以前 done 带"未读"，刻意不让 idle 抹掉它（要等用户看过）。
  // 未读功能移除后，"刚结束"只是一瞬间的事 —— `agent/status: idle` 一到就该回待机 ✓
  // （动作不受影响：done 的一次性动作是在**状态切换时**触发的，
  //   从 done 降回 idle 正是"演完回去荡秋千"的正常路径 ✓）
  let s = emit(createPetState(), 'turn/end', 's1', 0)
  assert.equal(aggregate(s), 'done')
  s = reduceAgentStatus(s, { sessionId: 's1', status: 'idle' }, 1000).state
  assert.equal(aggregate(s), 'idle', 'done 必须能被 idle 降档，否则状态会挂住')
})

check('agent/status idle 也能把 error 降回 idle', () => {
  // error 同理：没有未读就没有"必须等用户看过"的理由
  let s = reduceAgentError(createPetState(), { sessionId: 's1', message: 'boom' }, 0).state
  assert.equal(aggregate(s), 'error')
  s = reduceAgentStatus(s, { sessionId: 's1', status: 'idle' }, 1000).state
  assert.equal(aggregate(s), 'idle')
})

check('agent/status running → running', () => {
  let s = emit(createPetState(), 'turn/end', 's1', 0)
  s = reduceAgentStatus(s, { sessionId: 's1', status: 'running' }, 2000).state
  assert.equal(aggregate(s), 'running')
})

check('agent/status 非法值被忽略', () => {
  const r = reduceAgentStatus(createPetState(), { sessionId: 's1', status: 'weird' }, 0)
  assert.equal(r.frames.length, 0)
})

// ── 审批：计数是 `/state` 的原料（A7 提醒帧已随通知条整体删除）──────
check('approval/asked 计数 +1，且**不再产生 notice 帧**', () => {
  const r = reducePetEvent(
    createPetState(),
    { kind: 'approval/asked', sessionId: 's1', data: { toolName: 'bash', reason: '危险命令' } },
    0,
  )
  assert.equal(pendingApprovalCount(r.state), 1)
  // 2026-10-11：通知条整体删除（用户："取消这个通知条功能"）→ 审批帧也不该再推 notice
  assert.equal(r.frames.filter((f) => f.type === 'notice').length, 0, '不该再有 notice 帧')
  assert.equal(aggregate(r.state), 'approval')
})

check('approval/decided 计数 -1 且不会变负', () => {
  const asked = reducePetEvent(createPetState(), { kind: 'approval/asked', sessionId: 's1', data: {} }, 0)
  const decided = reducePetEvent(asked.state, { kind: 'approval/decided', sessionId: 's1', data: { outcome: 'allowed-once' } }, 10)
  assert.equal(pendingApprovalCount(decided.state), 0)
  const extra = reducePetEvent(decided.state, { kind: 'approval/decided', sessionId: 's1', data: {} }, 20)
  assert.equal(pendingApprovalCount(extra.state), 0, '重复 decided 不应把计数压成负数')
})

// ── agent/error ─────────────────────────────────────────────────
check('agent/error → 出错档，且**不再产生 notice 帧**', () => {
  const r = reduceAgentError(createPetState(), { sessionId: 's1', message: 'boom' }, 0)
  assert.equal(aggregate(r.state), 'error')
  assert.equal(r.frames.filter((f) => f.type === 'notice').length, 0, '不该再有 notice 帧')
  // 出错信息仍然看得见 —— 它在会话状态里（/state 的 lastError）
  assert.equal(r.state.sessions.s1.lastError, 'boom')
})

// ── turn/end 按 reason 分流 ─────────────────────────────────────
check('turn/end completed → done', () => {
  const s = emit(createPetState(), 'turn/end', 's1', 0, { data: { reason: { kind: 'completed' } } })
  assert.equal(aggregate(s), 'done')
})

check('turn/end interrupted → 空闲（用户自己打断的）', () => {
  const s = emit(createPetState(), 'turn/end', 's1', 0, { data: { reason: { kind: 'interrupted' } } })
  assert.equal(aggregate(s), 'idle')
})

check('turn/end error → 出错', () => {
  const s = emit(createPetState(), 'turn/end', 's1', 0, {
    data: { reason: { kind: 'error', error: { message: 'llm failed' } } },
  })
  assert.equal(aggregate(s), 'error')
})

check('turn/end 未知 reason 保守当 completed', () => {
  const s = emit(createPetState(), 'turn/end', 's1', 0, { data: { reason: { kind: 'wat' } } })
  assert.equal(aggregate(s), 'done')
})

// ── 花销与提醒引擎需要的视图 ────────────────────────────────────
check('assistant/message 按四桶累计 usage（不再用 totalTokens）', () => {
  // 口径与宿主 tokenMeter 一致：只认 input/output/cacheRead/cacheWrite。
  // `totalTokens` **刻意忽略** —— 它含被重发的上下文，直接累加就是 /state 报 3390 万那次的原因。
  let s = emit(createPetState(), 'assistant/message', 's1', 0, {
    data: {
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 20, totalTokens: 1070 },
    },
  })
  assert.equal(snapshot(s).sessions[0].spendTokens, 1070, '四桶之和')
  assert.equal(snapshot(s).sessions[0].cacheHitRate, 0.9, '900 / (900+100)')
  assert.equal(spendBySession(s).s1, 1070)
  // 不带 turn/step 时无从去重 → 视为两次独立消耗（累加）
  s = emit(s, 'assistant/message', 's1', 1, { data: { usage: { inputTokens: 100, outputTokens: 50 } } })
  assert.equal(snapshot(s).sessions[0].spendTokens, 1220)
})

check('hasActivity 只在运行/审批/提问时为真', () => {
  assert.equal(hasActivity(createPetState()), false)
  assert.equal(hasActivity(emit(createPetState(), 'turn/start', 's1', 0)), true)
  assert.equal(hasActivity(emit(createPetState(), 'turn/end', 's1', 0, { data: { reason: { kind: 'completed' } } })), false)
})

// ── 归一化 ──────────────────────────────────────────────────────
check('归一化 agent/status 与 agent/error', () => {
  assert.deepEqual(normalizeAgentStatus({ agent: { session: { id: 's1' } }, status: 'idle' }), {
    sessionId: 's1',
    status: 'idle',
  })
  assert.equal(normalizeAgentStatus({ agent: {}, status: 'weird' }), null)
  assert.equal(normalizeAgentStatus(null), null)
  const err = normalizeAgentError({ agent: { id: 's2' }, error: new Error('boom') })
  assert.equal(err.sessionId, 's2')
  assert.equal(err.message, 'boom')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[1b] 纯函数：会话聚合 / 用量口径 / 活动摘要 / 会话标题')

check('primarySessionId 取最近活跃的会话（而不是优先级更高的旧 done）', () => {
  // 为什么这条重要：按状态优先级挑会挑到 done（优先级 3 > running 1），
  // 那等于把活派给一个早就结束的会话。
  assert.equal(
    primarySessionId({
      sessions: {
        old: { sessionId: 'sess-done', state: 'done', lastActivityAt: 1000 },
        live: { sessionId: 'sess-live', state: 'running', lastActivityAt: 9000 },
      },
    }),
    'sess-live',
    '最近活跃的才是派活目标',
  )
  // 活跃时间打平时才用状态优先级兜底
  assert.equal(
    primarySessionId({
      sessions: {
        a: { sessionId: 'a', state: 'running', lastActivityAt: 5 },
        b: { sessionId: 'b', state: 'done', lastActivityAt: 5 },
      },
    }),
    'b',
  )
  // 没有 lastActivityAt 的老记录退回 since
  assert.equal(
    primarySessionId({
      sessions: {
        a: { sessionId: 'a', state: 'running', since: 1 },
        b: { sessionId: 'b', state: 'running', since: 2 },
      },
    }),
    'b',
  )
  // 过滤掉 unknown / 空 / 无会话
  assert.equal(primarySessionId({ sessions: { u: { sessionId: 'unknown', lastActivityAt: 9 } } }), undefined)
  assert.equal(primarySessionId({ sessions: { e: { sessionId: '', lastActivityAt: 9 } } }), undefined)
  assert.equal(primarySessionId({ sessions: {} }), undefined)
})

check('commit 会打 lastActivityAt 时间戳（primarySessionId 的依据）', () => {
  // 走真实归一化路径（normalizeSessionEvent 产出的字段是 kind，不是 type）
  const ev = normalizeSessionEvent({ id: 's1' }, { type: 'turn/start', seq: 1 })
  assert.ok(ev !== null, 'turn/start 应能被归一化')
  const s = reducePetEvent(createPetState(), ev, 4242).state
  assert.equal(s.sessions.s1.lastActivityAt, 4242)
})

check('activityLabel：把事件压成一句人话（气泡不再灌 AI 正文）', () => {
  assert.equal(activityLabel({ kind: 'turn/start' }), '开始处理新任务')
  assert.equal(activityLabel({ kind: 'step/start' }), '分析中…')
  assert.equal(activityLabel({ kind: 'tool/call', data: { name: 'pwsh' } }), '执行了命令')
  assert.equal(activityLabel({ kind: 'tool/call', data: { name: 'read' } }), '读取了文件')
  assert.equal(activityLabel({ kind: 'tool/call', data: { name: 'edit' } }), '修改了文件')
  assert.equal(activityLabel({ kind: 'tool/call', data: { name: 'weird_tool' } }), '执行了 weird_tool')
  assert.equal(activityLabel({ kind: 'tool/call', data: {} }), '执行了一步操作')
  assert.equal(activityLabel({ kind: 'tool/result', data: {} }), '这一步完成了')
  assert.equal(activityLabel({ kind: 'tool/result', data: { isError: true } }), '这一步失败了')
  assert.equal(activityLabel({ kind: 'assistant/message', data: {} }), '已完成分析')
  assert.equal(activityLabel({ kind: 'turn/end', data: { reason: { kind: 'completed' } } }), '这一轮完成了')
  assert.equal(activityLabel({ kind: 'turn/end', data: { reason: { kind: 'error' } } }), '出错了')
  assert.equal(activityLabel({ kind: 'turn/end', data: { reason: { kind: 'aborted' } } }), '已中断')
  // 不值得打扰的一律 null（否则气泡又会变成刷屏）
  assert.equal(activityLabel({ kind: 'request/header', data: {} }), null)
  assert.equal(activityLabel({ kind: 'session-log-deepseek/delivery-accepted', data: {} }), null)
  assert.equal(activityLabel(null), null)
  assert.equal(activityLabel({}), null)
  // 关键：正文绝不能被塞进摘要
  assert.equal(
    activityLabel({ kind: 'assistant/message', text: '很长很长的 AI 正文，不该出现在气泡里' }),
    '已完成分析',
  )
})

check('token 四桶：同一 (turn, step) 重复上报是「替换」不是「累加」', () => {
  // 这条治的就是"/state 报出 3390 万 tokens"那个 bug：
  // totalTokens 里含 cacheReadTokens（重发的上下文），逐轮累加会数几十遍。
  const usage = { inputTokens: 664, outputTokens: 153, cacheReadTokens: 9600, cacheWriteTokens: 0, totalTokens: 10417 }
  const msg = (turn, step, u) =>
    normalizeSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { turn, step, usage: u } })
  let s = createPetState()
  s = reducePetEvent(s, msg(1, 1, usage), 1).state
  assert.equal(s.sessions.s1.spendTokens, 10417, '一次请求 = 四桶之和')
  s = reducePetEvent(s, msg(1, 1, usage), 2).state
  assert.equal(s.sessions.s1.spendTokens, 10417, '同一 (turn,step) 重复上报必须替换，不能翻倍')
  s = reducePetEvent(s, msg(1, 1, { ...usage, outputTokens: 200 }), 3).state
  assert.equal(s.sessions.s1.spendTokens, 10464, '同一步报了新值 → 用新的替换旧的')
  s = reducePetEvent(s, msg(1, 2, usage), 4).state
  assert.equal(s.sessions.s1.spendTokens, 20881, '不同 step 才累加')
})

check('token 四桶：llm/retry-started 取消去重（重试确实又烧了一次）', () => {
  // ⚠️ 这条同时测两件事：
  //  a) `llm/retry-started` 不在 EVENT_STATE 里 —— 若把该分支写在 `target === undefined` 之后，
  //     它会变成死代码（我第一版就是这么写的）
  //  b) 语义要跟宿主一致：retry 之后**同样的桶值不再被去重**，而是再计一次
  const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const msg = (turn, step) =>
    normalizeSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { turn, step, usage } })
  const retry = normalizeSessionEvent({ id: 's1' }, { type: 'llm/retry-started', data: { turn: 1, step: 1 } })
  assert.ok(retry !== null, 'retry 事件应能归一化')

  // 对照：不发 retry → 同一 (turn, step) 的相同桶值被去重，不再累加
  let a = createPetState()
  a = reducePetEvent(a, msg(1, 1), 1).state
  a = reducePetEvent(a, msg(1, 1), 2).state
  assert.equal(a.sessions.s1.spendTokens, 110, '对照：相同桶值应被去重')

  // 发了 retry → 这一次算"又消耗了一份"
  let b = createPetState()
  b = reducePetEvent(b, msg(1, 1), 1).state
  assert.equal(b.sessions.s1.spendTokens, 110)
  b = reducePetEvent(b, retry, 2).state
  b = reducePetEvent(b, msg(1, 1), 3).state
  assert.equal(b.sessions.s1.spendTokens, 220, '重试后又消耗了一次，不能被去重掉')
})

check('缓存命中率 = cacheRead / (cacheRead + uncachedInput)；无输入时为 null', () => {
  assert.equal(
    cacheHitRate({ uncachedInputTokens: 664, outputTokens: 153, cacheReadTokens: 9600, cacheWriteTokens: 0 }),
    9600 / 10264,
  )
  assert.equal(
    cacheHitRate({ uncachedInputTokens: 0, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    null,
    '没有输入时返回 null，而不是 0（免得显示成"0% 命中"误导人）',
  )
  const snap = snapshot({
    current: 'idle',
    seq: 0,
    sessions: {
      a: {
        sessionId: 'a',
        state: 'idle',
        tokenBuckets: { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0 },
      },
    },
  })
  assert.equal(snap.sessions[0].cacheHitRate, 0.75)
  assert.equal(snap.sessions[0].spendTokens, 400, 'spendTokens 现在由四桶推导，兼容旧消费者')
})

check('未读相关代码已从 reducer 彻底删除 【静态钉住，防止被顺手加回来】', () => {
  const src = readFileSync(new URL('../packages/pet-plugin/reducer.js', import.meta.url), 'utf8')
  const code = src
    .split('\n')
    .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line)) // 去掉注释行（注释里会提到 unread 说明历史）
    .join('\n')
  assert.equal(/unread/.test(code), false, 'reducer 的**代码**里不该再出现 unread')
  assert.equal(/export function markRead/.test(code), false, 'markRead 已删除')
  assert.equal(/export function unreadCount/.test(code), false, 'unreadCount 已删除')
  // TURN_END_STATE 只表达状态了
  assert.deepEqual(TURN_END_STATE.completed, { state: 'done' })
  assert.deepEqual(TURN_END_STATE.error, { state: 'error' })
})

check('插件不再注册 POST /read 路由 【静态】', () => {
  const src = readFileSync(new URL('../packages/pet-plugin/index.js', import.meta.url), 'utf8')
  const code = src
    .split('\n')
    .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
    .join('\n')
  assert.equal(/pathPrefix\}\/read/.test(code), false, '`${pathPrefix}/read` 路由必须已删除')
  assert.equal(/markRead\(/.test(code), false, '不该再引用 markRead')
  assert.equal(/unreadCount\(/.test(code), false, '不该再引用 unreadCount')
})

check('primaryTokens：右键菜单的用量视图取「最近活跃」那个会话', () => {
  let s = createPetState()
  s = emit(s, 'turn/start', 's-a', 1)
  s = emit(s, 'turn/start', 's-b', 2) // b 更近
  s = setTokenTotals(s, 's-a', { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0 })
  s = setTokenTotals(s, 's-b', { uncachedInputTokens: 50, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 })
  const t = primaryTokens(s)
  assert.equal(t.sessionId, 's-b', '应取最近活跃的会话，而不是先出现的那个')
  assert.equal(t.spendTokens, 200)
  assert.equal(t.cacheHitRate, 100 / 150)
  assert.equal(t.tokenSource, 'host')
})

check('setTokenTotals：整体覆盖不累加；切到 host 源后 reducer 不再自算；同值写入幂等', () => {
  let s = createPetState()
  s = emit(s, 'assistant/message', 's1', 1, {
    data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 20 } },
  })
  assert.equal(primaryTokens(s).spendTokens, 30, '先由插件自算出 30')
  assert.equal(primaryTokens(s).tokenSource, 'own')

  const host = { uncachedInputTokens: 1000, outputTokens: 2000, cacheReadTokens: 500, cacheWriteTokens: 0 }
  s = setTokenTotals(s, 's1', host)
  assert.equal(primaryTokens(s).spendTokens, 3500, 'host 值应**整体覆盖**，不是加在 30 上')

  // 切到 host 源后再来事件 → 不再自己累加，否则两边混着算、数字会飘
  s = emit(s, 'assistant/message', 's1', 2, {
    data: { turn: 2, step: 1, usage: { inputTokens: 10, outputTokens: 20 } },
  })
  assert.equal(primaryTokens(s).spendTokens, 3500, '切到 host 源后 reducer 必须停止自算')

  const before = s
  s = setTokenTotals(s, 's1', { ...host })
  assert.equal(s, before, '同值写入应原样返回（幂等，免得每次 /state 都换新对象）')
})

check('snapshot 暴露 lastActivityAt：面板按它排「最近 N 个会话」', () => {
  let s = createPetState()
  s = emit(s, 'turn/start', 's-old', 100)
  s = emit(s, 'turn/start', 's-new', 900)
  const rows = snapshot(s).sessions
  const byId = Object.fromEntries(rows.map((r) => [r.sessionId, r]))
  assert.equal(byId['s-old'].lastActivityAt, 100)
  assert.equal(byId['s-new'].lastActivityAt, 900)
  // 面板要的正是这个顺序：谁最近活跃谁在上面（而不是 Object.values 的插入顺序）
  assert.equal(rows.slice().sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0].sessionId, 's-new')
})

check('setSessionTitle：幂等；空标题与未知会话都不动', () => {
  let s = createPetState()
  s = emit(s, 'turn/start', 's1', 1)
  const a = setSessionTitle(s, 's1', '读取文档完成交接')
  assert.equal(a.sessions.s1.title, '读取文档完成交接')
  assert.equal(setSessionTitle(a, 's1', '读取文档完成交接'), a, '同值原样返回（/state 每次都会调它）')
  assert.equal(setSessionTitle(a, 's1', ''), a, '空串不写')
  assert.equal(setSessionTitle(a, '不存在', 'x'), a, '未知会话不动')
  assert.equal(setSessionTitle(a, 's1', undefined), a, '非字符串不写')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[2] 插件契约（mock ctx）')

/** 真实宿主里可注入的服务名（读 ctx.<名字> 受 inject 校验管辖） */
const MOCK_SERVICES = new Set(['webServer', 'agents', 'sessions', 'sessionController', 'sessionProjections'])

/**
 * 模拟 Cordis 的 ctx。
 *
 * ⚠️ **必须复现 inject 校验**：真实的 ctx 是 Proxy —— 访问一个**已注册的服务**属性时，
 * 若该名字不在插件的 `inject` 里，它**抛错**而不是返回 undefined：
 *     cannot get property "agents" without inject
 *
 * 这里一开始没模拟这一点（把 `agents` 当普通属性发），后果是：
 * **自测 62 项全绿，真机「双击派活」却 500** ——
 * 又是"mock 比真实宿主宽松 → 测出假象"这一类坑（与 waterfall 那次同源）。
 * 现在按真实语义收紧：服务属性只有在 `inject` 声明过才给。
 *
 * ⚠️ **`agents.get` 与 `sessionController.agents.resolveAgent` 的差别也必须模拟**：
 * 前者只找**活着的** agent（真实实现 `store.get(id)?.agent`，store 只放 entered 条目），
 * 后者**解析或恢复**会话（`Resolve or resume one ordinary Session`）。
 * 少了这一层，就测不出"会话不活跃时派活失败"这个真机 bug。
 *
 * ⚠️ `ctx.agents.list()` / `ctx.sessions.list()` 也要提供：插件不能只靠"自己观测到的事件"
 * 来知道有哪些会话（DSH 刚重启时它一个都没观测到，那就是真机第五次失败）。
 *
 * @param {object}  opts
 * @param {Function} [opts.agents]         sessionId → 活着的 agent（模拟 ctx.agents.get）
 * @param {Array}    [opts.liveAgents]     模拟 ctx.agents.list()（活着的 agent 列表）
 * @param {Array}    [opts.hostSessions]   模拟 ctx.sessions.list()（宿主已知的活会话）
 * @param {Function} [opts.resume]         async sessionId → { agent } | { error }（模拟 resolveAgent）
 * @param {Function} [opts.tokenProjection] sessionId → 四桶 | undefined（模拟 stateOf 'tokenUsage'）
 * @param {Function} [opts.sessionTitle]   sessionId → 标题 | null（模拟 stateOf 'title'）
 * @param {string[]} [opts.declaredInject] 覆盖 inject 声明（仅用于负向对照）
 */
function createMockCtx({
  agents,
  liveAgents = [],
  hostSessions = [],
  resume,
  tokenProjection,
  sessionTitle,
  declaredInject = pluginInject,
} = {}) {
  const routes = new Map()
  const listeners = new Map()
  const warnings = []
  // 默认的 resolveAgent：只能在 agent 活着时解析成功（即"不能 resume"的最保守行为）
  const resolveAgent =
    resume ??
    (async (sessionId) => {
      const agent = agents === undefined ? undefined : agents(sessionId)
      return agent === undefined ? { error: { message: 'session/not-found' } } : { agent }
    })
  const services = {
    webServer: {
      register(route) {
        if (routes.has(route.path)) throw new Error(`duplicate route: ${route.path}`)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    agents: { get: agents ?? (() => undefined), list: () => liveAgents },
    sessions: { list: () => hostSessions },
    sessionController: { agents: { resolveAgent }, list: async () => ({ items: [] }) },
    // 宿主的 session projections 注册表：`stateOf(session, key)`。
    // 真实实现里 key 有 `tokenUsage`（四桶）和 `title`（**状态就是标题字符串**），
    // 且**以 session 对象为键**（WeakMap —— 拿 sessionId 字符串查不到）。
    sessionProjections: {
      stateOf: (session, key) => {
        if (key === 'title') return sessionTitle?.(session?.id) ?? null
        if (key !== 'tokenUsage') return undefined
        const totals = tokenProjection?.(session?.id)
        return totals === undefined ? undefined : { totals, last: null }
      },
    },
  }
  const ctx = new Proxy(
    {
      logger: { warn: (m) => warnings.push(String(m)), info: () => {} },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
        return () => {
          const arr = listeners.get(event)
          const i = arr.indexOf(fn)
          if (i >= 0) arr.splice(i, 1)
        }
      },
      effect(fn) {
        const dispose = fn()
        return () => dispose?.()
      },
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
        if (MOCK_SERVICES.has(prop)) {
          // 真实语义：没在 inject 里声明就抛，**不是**给 undefined
          if (!declaredInject.includes(prop)) {
            throw new Error(`cannot get property "${String(prop)}" without inject`)
          }
          return services[prop]
        }
        return undefined
      },
    },
  )
  return { ctx, routes, listeners, warnings }
}

/**
 * 模拟 Cordis 的 **waterfall** 语义。
 *
 * 这是本文件最重要的一段：链路里的值靠监听器的**返回值**往下传，
 * 官方约定监听器必须 `return next()`（或返回一个决策对象）。
 *
 * 真实宿主的写法（已从 asar 核实）：
 *   const gate = await ctx.waterfall(carrier, 'tools/pre-execute', exec,
 *                                   () => Promise.resolve({ kind: 'allow' }))
 *   const ask = gate.kind === 'ask' ? ... : ...
 *
 * 之前的 mock 只是把监听器"存起来"，没有瀑布语义，所以**测不出**下面这个真实事故：
 * 监听器 `(payload) => { observe(); return undefined }` 忘了 return next()，
 * 把 carry 冲成 undefined → `gate.kind` 抛 TypeError → 整个 profile 的
 * 每一次工具调用全挂，重启 DSH 也不恢复。
 */
async function runWaterfall(listeners, event, fallback, ...args) {
  let carried = typeof fallback === 'function' ? await fallback() : fallback
  for (const fn of listeners.get(event) ?? []) {
    carried = await fn(...args, () => Promise.resolve(carried))
  }
  return carried
}

const calls = []
const fakeAgent = {
  followup: async (message) => calls.push(['followup', message]),
  cancel: async (cause) => calls.push(['cancel', cause]),
}
const mockAgentGetter = (sessionId) => (sessionId === 'known' ? fakeAgent : undefined)

// 注入 UserMessage 工厂：真实运行时插件会动态 import @deepseek-ai/dsh-llm，
// 但自测环境里没有那个包，所以走注入点（这也是 config.createUserMessage 存在的理由）。
const stubCreateUserMessage = (input) => ({ ...input, id: 'msg-test-1', role: 'user' })

const { ctx, routes, listeners, warnings } = createMockCtx({ agents: mockAgentGetter })
// ⚠️ 自测隔离：插件会读 `packages/pet-shell/.state/settings.json`（用户在设置窗里的开关）。
//    不隔离的话，测试结果会随"你此刻开没开审批/气泡"而变（2026-10-28 实测：用户关掉审批后
//    两条老断言直接挂了）。这里指向一个不存在的路径 = 干净的"新装"环境。
process.env.PET_SETTINGS_PATH = join(process.cwd(), '.cache', '_no-such-settings.json')
const dispose = apply(ctx, {
  pathPrefix: '/xilian-pet',
  minHoldMs: 0,
  createUserMessage: stubCreateUserMessage,
})

check('inject 声明覆盖了用到的服务（webServer + agents）', () => {
  assert.ok(Array.isArray(pluginInject), 'inject 必须是数组')
  assert.ok(
    pluginInject.includes('webServer'),
    `inject 缺 webServer：${JSON.stringify(pluginInject)}`,
  )
  assert.ok(
    pluginInject.includes('agents'),
    `inject 缺 agents —— 真机会报 cannot get property "agents" without inject：${JSON.stringify(pluginInject)}`,
  )
})

check('回归：源码里每次 ctx.<服务> 访问都在 inject 里声明过', () => {
  // 静态扫一遍。为什么不能只靠上面那个 Proxy：Proxy 只在**真的执行到那一行**时才抛，
  // 而某条路由可能根本没有测试走到 —— 静态扫描覆盖全部代码路径。
  const src = readFileSync(new URL('../packages/pet-plugin/index.js', import.meta.url), 'utf8')
  // 框架自带的 ctx 能力，不受 inject 管辖（含注释里出现的那些）
  const FRAMEWORK = new Set([
    'on', 'effect', 'logger', 'waterfall', 'emit', 'parallel', 'serial',
    'reflect', 'fiber', 'events', 'inject', 'isolate', 'shadow', 'set', 'get',
  ])
  const used = new Set([...src.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))
  const services = [...used].filter((n) => !FRAMEWORK.has(n))
  const missing = services.filter((n) => !pluginInject.includes(n))
  assert.deepEqual(
    missing,
    [],
    `这些服务没在 inject 里声明：${missing.join(', ')}（扫到的服务：${services.join(', ')}）`,
  )
  assert.ok(services.length > 0, '静态扫描没扫到任何服务，正则可能失效了')
})

check('负向对照：mock 确实会因缺 inject 而抛错（证明上面两条测得出问题）', () => {
  // 把 inject 缩回出 bug 的那一版（只有 webServer），断言访问 agents 会抛真实宿主的错
  const { ctx: broken } = createMockCtx({ agents: mockAgentGetter, declaredInject: ['webServer'] })
  assert.throws(
    () => broken.agents,
    /cannot get property "agents" without inject/,
    'mock 没有复现 inject 校验，那这个自测就永远测不出这类 bug',
  )
})

check('apply 注册了 8 条 exact 路由 【移除通知条与派活/打断后由 12 → 10 → 8】', () => {
  assert.equal(routes.size, 8, `实际 ${routes.size}：${[...routes.keys()].join(', ')}`)
  for (const gone of [
    '/xilian-pet/debug/reminders',
    '/xilian-pet/debug/notice',
    '/xilian-pet/prompt',
    '/xilian-pet/interrupt',
  ]) {
    assert.ok(!routes.has(gone), `${gone} 必须已移除`)
  }
})

check('审批探针：不开启就完全不上链路（与"由桌宠同意"那个开关无关）', () => {
  // ⚠️ 这是这个实验最重要的安全属性：探针不打开就一点链路都不碰。
  // 用**新建的** mock 判定，别用模块级 listeners（那是另一套 harness 的）。
  // 这里显式 `viaPet: false`：本测试只关心**探针**，别让真审批应答者混进来当噪声
  // （2026-10-06 语义反转后，不写 viaPet 就默认会挂 1 个真应答者）。
  const m = createMockCtx({ agents: () => undefined })
  apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    minHoldMs: 0,
    createUserMessage: stubCreateUserMessage,
    approval: { viaPet: false },
  })
  assert.equal(m.listeners.get('approval/request')?.length ?? 0, 0, '探针没开就不该订阅 approval/request')
})

await checkAsync('审批探针：开启后只观察 + 交棒，从不返回决定', async () => {
  const m = createMockCtx({ agents: () => undefined })
  // 显式关掉"由桌宠同意"：本测试只数**探针**那一个应答者
  // （不写 viaPet 时它是默认开的，会让应答者变成 2 个）
  const teardown = apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    minHoldMs: 0,
    createUserMessage: stubCreateUserMessage,
    approval: { viaPet: false },
  })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${srv.address().port}/xilian-pet`
  try {
    const on = await (
      await fetch(`${base}/debug/approval-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, delayMs: 0 }),
      })
    ).json()
    assert.equal(on.enabled, true)
    assert.equal(m.listeners.get('approval/request')?.length, 1, '开启后应挂上 1 个应答者')

    // 模拟 waterfall 链路：探针应答者收到 (req, next)，必须调用 next() 把链路交下去
    let nextCalled = false
    const decision = await runWaterfall(m.listeners, 'approval/request', () => 'unavailable', {
      toolName: 'bash',
      reason: '测试用',
    })
    assert.equal(decision, 'unavailable', '探针绝不能返回决定（否则会放行/拒绝真实操作）')
    nextCalled = true
    assert.ok(nextCalled)

    const off = await (
      await fetch(`${base}/debug/approval-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
    ).json()
    assert.equal(off.enabled, false)
    assert.equal(off.seen.length, 1, '应记录到刚才那次请求')
    assert.equal(off.seen[0].toolName, 'bash')
    assert.equal(m.listeners.get('approval/request')?.length ?? 0, 0, '停用后必须注销，链路恢复原样')
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

check('所有路由都是 exact（避免被 /api 之类的前缀路由吞掉）', () => {
  for (const r of routes.values()) assert.equal(r.kind, 'exact')
})

check('路由鉴权：loopback 匿名、非 loopback 仍要求鉴权（DSH 0.3.0 起默认 required）', () => {
  for (const r of routes.values()) {
    assert.equal(typeof r.auth, 'function', `${r.path} 必须带 auth 规则`)
    assert.equal(r.auth({ socket: { remoteAddress: '127.0.0.1' } }), 'anonymous')
    assert.equal(r.auth({ socket: { remoteAddress: '::1' } }), 'anonymous')
    assert.equal(r.auth({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), 'anonymous')
    assert.equal(r.auth({ socket: { remoteAddress: '192.168.1.9' } }), 'required')
    assert.equal(r.auth({}), 'required', '拿不到 socket 时不能默认放行')
  }
})

check('只在通知型事件上注册监听器（4 个）', () => {
  assert.equal(listeners.get('session/event')?.length, 1)
  assert.equal(listeners.get('agent/assistant-stream')?.length, 1)
  assert.equal(listeners.get('agent/status')?.length, 1)
  assert.equal(listeners.get('agent/error')?.length, 1)
})

check('绝不订阅 waterfall 事件（tools/pre-execute、tools/post-execute）', () => {
  for (const ev of ['tools/pre-execute', 'tools/post-execute']) {
    assert.equal(listeners.get(ev)?.length ?? 0, 0, `不应订阅 ${ev}：它是 waterfall，乱返回会冲掉链路`)
  }
})

await checkAsync('回归：模拟 waterfall 链路，携带的值不会被冲掉', async () => {
  const gate = await runWaterfall(listeners, 'tools/pre-execute', () => ({ kind: 'allow' }), { name: 'bash' })
  assert.equal(gate?.kind, 'allow', 'gate 被冲成 undefined 会让下游读 .kind 抛 TypeError')
})

await checkAsync('对照：忘写 return next() 的监听器确实会搞挂链路（证明上一条测得出问题）', async () => {
  const bad = new Map([['tools/pre-execute', [(exec) => { /* 故意不 return next() */ }]]])
  const gate = await runWaterfall(bad, 'tools/pre-execute', () => ({ kind: 'allow' }), { name: 'bash' })
  assert.equal(gate, undefined)
  assert.throws(() => gate.kind, TypeError)
})

// ─────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const route = routes.get(url.pathname)
  if (route === undefined) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('no-route')
    return
  }
  route.handler(req, res)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

console.log(`\n[3] HTTP 往返（真实 socket，${base}）`)

await checkAsync('GET /health → 200 且 ok:true，并带 code 修订号', async () => {
  const res = await fetch(`${base}/xilian-pet/health`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.plugin, 'xilian-pet')
  // code 的用途：判断插件有没有热重载（配合 uptimeMs 归零）
  assert.ok(Number.isInteger(body.code) && body.code >= 1, `code 应为整数修订号，实际 ${body.code}`)
  assert.equal(typeof body.pendingApprovals, 'number')
})

await checkAsync('GET /health 回显**生效后**的配置（改 profile config 后能一眼验活）', async () => {
  // 为什么必须有：`approval.viaPet` 这类开关只改变插件内部行为，**没有任何端点能读出它**
  // —— 从手写 patch 切到官方 bundle 时，光看文件分不清生效的是包内默认值还是 profile 覆盖。
  const body = await (await fetch(`${base}/xilian-pet/health`)).json()
  assert.equal(typeof body.config, 'object', '/health 必须回显生效配置')
  assert.equal(body.config.pathPrefix, '/xilian-pet')
  assert.equal(body.config.minHoldMs, 0, '必须是**生效后**的值（这里传了 0），不是代码默认 500')
  assert.equal(body.config.captureRawShapes, 20, '没传就该落到代码默认 20')
  assert.equal(body.config.bubbleMode, 'activity')
  assert.equal(
    body.config.approvalViaPet,
    true,
    '不配 approval.viaPet 时是 **true**（2026-10-06 opt-out；原来是 opt-in，害得手写安装的用户审批静默走 GUI）',
  )
  // ⚠️ `remindersEnabled` 已随通知条整体删除（2026-10-11）—— 这里断言它**不再出现**，
  //    免得下次有人"顺手加回来"却又没有任何消费者。
  assert.equal('remindersEnabled' in body.config, false, '通知条已删，回声里不该再有 remindersEnabled')
})

await checkAsync('配置回声的**正向对照**：显式打开 viaPet 必须如实反映', async () => {
  // 没有这条，"回声永远报默认值"也能让上面那条绿 —— 那回声就是假的（自测骗自己）。
  const m = createMockCtx({ agents: () => undefined })
  const teardown = apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    approval: { viaPet: true, timeoutMs: 12_345 },
  })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const body = await (await fetch(`http://127.0.0.1:${srv.address().port}/xilian-pet/health`)).json()
    assert.equal(body.config.approvalViaPet, true, 'viaPet=true 必须回声成 true')
    assert.equal(body.config.approvalTimeoutMs, 12_345, 'timeoutMs 也要如实回声')
    // 回声必须**与行为一致**：开了 viaPet 就必须真的挂上审批应答者，不能只改数字
    assert.equal(
      m.listeners.get('approval/request')?.length ?? 0,
      1,
      'viaPet=true 时必须注册 approval/request（回声与行为不许各说各话）',
    )
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

await checkAsync('GET /state → 200 且 state:idle', async () => {
  const body = await (await fetch(`${base}/xilian-pet/state`)).json()
  assert.equal(body.state, 'idle')
})

await checkAsync('未注册路径 → 404', async () => {
  const res = await fetch(`${base}/xilian-pet/nope`)
  assert.equal(res.status, 404)
})

await checkAsync('DELETE /health → 405（方法校验生效）', async () => {
  const res = await fetch(`${base}/xilian-pet/health`, { method: 'DELETE' })
  assert.equal(res.status, 405)
})

await checkAsync('POST /focus → 501（不假装成功）', async () => {
  const res = await fetch(`${base}/xilian-pet/focus`, { method: 'POST' })
  assert.equal(res.status, 501)
})

await checkAsync('POST /prompt 与 POST /interrupt 已整体移除 → 404', async () => {
  const r1 = await fetch(`${base}/xilian-pet/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'known', text: '去写个 README' }),
  })
  assert.equal(r1.status, 404, '派活路由已按用户要求删除')
  const r2 = await fetch(`${base}/xilian-pet/interrupt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'known' }),
  })
  assert.equal(r2.status, 404, '打断路由已按用户要求删除')
})

await checkAsync('GET /debug/agents → 只读诊断，不派活（下次不用再靠气泡猜）', async () => {
  const localCalls = []
  const m = createMockCtx({
    agents: (id) => (id === 'sess-live' ? { followup: async () => localCalls.push('x') } : undefined),
    liveAgents: [{ id: 'sess-live' }],
    hostSessions: [{ id: 'sess-host' }],
  })
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0 })
  for (const fn of m.listeners.get('session/event') ?? []) fn({ id: 'sess-observed' }, { type: 'turn/start', seq: 1 })

  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/xilian-pet/debug/agents`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.observedSessions, ['sess-observed'], '要报插件自己观测到的会话')
    assert.deepEqual(body.hostSessions, ['sess-live', 'sess-host'], '要报问宿主拿到的会话')
    assert.equal(body.liveLookup['sess-live'], true, '要逐个候选报 get() 是否拿得到')
    assert.equal(body.resolveAgentAvailable, true)
    assert.equal(body.resolve, undefined, '不带 ?resolve= 时绝不能触发 resolveAgent')
    assert.equal(localCalls.length, 0, '诊断端点绝不能派活')
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

await checkAsync('POST /debug/notice 与 GET /debug/reminders 已随通知条移除（都必须 404）', async () => {
  // 与上面那条"未读"的写法同一个道理：**路由必须真的不存在**，
  // 不能留"接口在、没人用"的半吊子状态（以后容易被误用）。
  const a = await fetch(`${base}/xilian-pet/debug/notice`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x' }),
  })
  assert.equal(a.status, 404, 'POST /debug/notice 应该已经没有注册了')
  const b = await fetch(`${base}/xilian-pet/debug/reminders`)
  assert.equal(b.status, 404, 'GET /debug/reminders 应该已经没有注册了')
  // 提醒帧不该再从任何通道冒出来
  const c = await (await fetch(`${base}/xilian-pet/state`)).json()
  assert.equal('pendingNotices' in c, false, '/state 不该再返回 pendingNotices')
  assert.equal('remindersEnabled' in (await (await fetch(`${base}/xilian-pet/health`)).json()).config, false)
})

await checkAsync('POST /read 已随未读功能移除（返回 404，不再有这层副作用）', async () => {
  // 未读移除后，这个路由**必须真的不存在** —— 渲染端也删掉了调用方，
  // 但如果路由还留着，就会出现"接口在、没人用"的半吊子状态（以后容易被误用）。
  const res = await fetch(`${base}/xilian-pet/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 404, 'POST /read 应该已经没有注册了')
  // `/state` 里也不该再有 unread 字段
  const snap = await (await fetch(`${base}/xilian-pet/state`)).json()
  assert.equal('unread' in snap, false, '/state 不该再返回 unread')
})

await checkAsync('token 数据源：能读到宿主投影 → 以宿主为准（durable，DSH 重启不丢）', async () => {
  // 宿主权威值刻意与"插件自算值"完全不同，用来证明用的确实是宿主那一份。
  // 插件自算只会得到 10+20=30；宿主给的是 5000/7000/88000。
  const hostTotals = { uncachedInputTokens: 5000, outputTokens: 7000, cacheReadTokens: 88_000, cacheWriteTokens: 0 }
  const m = createMockCtx({ tokenProjection: () => hostTotals, agents: () => undefined })
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0, createUserMessage: stubCreateUserMessage })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    for (const fn of m.listeners.get('session/event') ?? []) {
      fn({ id: 'sess-tok' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
      fn(
        { id: 'sess-tok' },
        { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 20 } } },
      )
    }
    const st = await (await fetch(`http://127.0.0.1:${srv.address().port}/xilian-pet/state`)).json()
    const s = st.sessions.find((x) => x.sessionId === 'sess-tok')
    assert.ok(s, '应有 sess-tok 会话')
    assert.equal(s.tokenSource, 'host', '应切到宿主数据源')
    assert.equal(s.spendTokens, 100_000, '以宿主四桶之和为准（5000+7000+88000），而不是自算的 30')
    assert.equal(s.cacheHitRate, 88_000 / 93_000)
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

await checkAsync('token 数据源：宿主读不到 → 退回插件自算（纯增强，不把宠物带崩）', async () => {
  const m = createMockCtx({ tokenProjection: () => undefined, agents: () => undefined })
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0, createUserMessage: stubCreateUserMessage })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    for (const fn of m.listeners.get('session/event') ?? []) {
      fn({ id: 'sess-own' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
      fn(
        { id: 'sess-own' },
        {
          type: 'assistant/message',
          seq: 2,
          data: {
            turn: 1,
            step: 1,
            usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 70, cacheWriteTokens: 0 },
          },
        },
      )
    }
    const st = await (await fetch(`http://127.0.0.1:${srv.address().port}/xilian-pet/state`)).json()
    const s = st.sessions.find((x) => x.sessionId === 'sess-own')
    assert.equal(s.tokenSource, 'own', '读不到宿主投影时应保持自算')
    assert.equal(s.spendTokens, 100, '自算：10+20+70')
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

await checkAsync('会话标题：/state 落上宿主 title 投影的值', async () => {
  // 标题的真实来源是 key 为 `title` 的 session projection（状态就是字符串）。
  // ⚠️ 曾经走 sessionController.list() 的 items[].displayTitle —— **实测没有那个字段**，
  // 所以标题一直是空、面板只能显示 sessionId（用户实测反馈"还是这种标题"）。
  const m = createMockCtx({
    agents: () => undefined,
    sessionTitle: (id) => (id === 'sess-title' ? '读取文档完成交接' : null),
  })
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0, createUserMessage: stubCreateUserMessage })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    // 先喂事件让插件知道这个会话存在（否则 setSessionTitle 找不到它）
    for (const fn of m.listeners.get('session/event') ?? []) {
      fn({ id: 'sess-title' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    }
    const st = await (await fetch(`http://127.0.0.1:${srv.address().port}/xilian-pet/state`)).json()
    const row = st.sessions.find((x) => x.sessionId === 'sess-title')
    assert.equal(row.title, '读取文档完成交接', '面板显示的就该是宿主 GUI 列表里的同一个名字')
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    teardown()
  }
})

check('审批：默认**交给桌宠** —— 不配 approval.viaPet 也算开（opt-out）', () => {
  // ⚠️ 2026-10-06 语义反转：原来是 opt-in（`viaPet === true`）。代价是凡从**手写 patch**
  //    那条路装出来的人 —— 写进 profile 的 config 里根本没有 approval 键 —— 审批静默走
  //    GUI，而朋友正是这么报的"审批没走桌宠"。现在：不写 = 开，显式 false 才是关。
  const m = createMockCtx({ agents: () => undefined })
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0, createUserMessage: stubCreateUserMessage })
  try {
    assert.equal(
      m.listeners.get('approval/request')?.length ?? 0,
      1,
      '不配 approval.viaPet 也该挂上审批应答者（opt-out 的默认）',
    )
  } finally {
    teardown()
  }
})

check('审批：显式写 `viaPet: false` 就完全不碰审批链路', () => {
  const m = createMockCtx({ agents: () => undefined })
  const teardown = apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    minHoldMs: 0,
    createUserMessage: stubCreateUserMessage,
    approval: { viaPet: false },
  })
  try {
    assert.equal(m.listeners.get('approval/request')?.length ?? 0, 0, '显式关掉后一个应答者都不许有')
  } finally {
    teardown()
  }
})

await checkAsync('审批：没连桌宠 → 立刻交棒（行为与启用前一致，绝不卡住审批）', async () => {
  const m = createMockCtx({ agents: () => undefined })
  const teardown = apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    minHoldMs: 0,
    createUserMessage: stubCreateUserMessage,
    approval: { viaPet: true, timeoutMs: 60_000 },
  })
  try {
    assert.equal(m.listeners.get('approval/request')?.length, 1, '开启后应挂上应答者')
    // 没有任何 SSE 连接 → 必须立刻交棒
    const outcome = await runWaterfall(m.listeners, 'approval/request', () => 'unavailable', {
      toolName: 'pwsh',
      callId: 'c-none',
    })
    assert.equal(outcome, 'unavailable', '没连桌宠必须立刻交棒')
  } finally {
    teardown()
  }
})

/** 审批端到端：开 SSE + 喂 tool/call + 等帧 + POST 决定 → 看 waterfall 收到什么 */
async function approvalRoundTrip(decision, { timeoutMs = 60_000 } = {}) {
  const m = createMockCtx({ agents: () => undefined })
  const teardown = apply(m.ctx, {
    pathPrefix: '/xilian-pet',
    minHoldMs: 0,
    createUserMessage: stubCreateUserMessage,
    approval: { viaPet: true, timeoutMs },
  })
  const srv = http.createServer((req, res) => {
    const route = m.routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${srv.address().port}/xilian-pet`
  const sse = await openSse(`${base}/events`)
  await sse.readUntil((b) => b.includes('"snapshot"'), 3000)
  // 桌宠在场（SSE 已连）→ 应答者不会再立刻交棒
  for (const fn of m.listeners.get('session/event') ?? []) {
    fn(
      { id: 'sess-ap' },
      {
        type: 'tool/call',
        seq: 1,
        data: { turn: 1, step: 1, callId: 'c-ap', name: 'pwsh', arguments: '{"command":"rm -rf /tmp/危险目录"}' },
      },
    )
  }
  // 发起 waterfall（它会挂起等桌宠点）
  const pending = runWaterfall(m.listeners, 'approval/request', () => 'unavailable', {
    toolName: 'pwsh',
    callId: 'c-ap',
    reason: '测试用理由',
  })
  // 等推给桌宠的那一帧
  const text = await sse.readUntil((b) => b.includes('"type":"approval"'), 3000)
  const frame = JSON.parse(text.split('data: ').find((l) => l.includes('"type":"approval"')).trim())
  if (decision !== null) {
    const res = await fetch(`${base}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: frame.id, decision }),
    })
    assert.equal(res.status, 200, 'POST /approval 应成功')
  }
  const outcome = await pending
  sse.close()
  await new Promise((resolve) => srv.close(resolve))
  teardown()
  return { frame, outcome }
}

await checkAsync('审批：桌宠点「允许」→ allowed-once，帧里带着 callId 关联出来的命令', async () => {
  const { frame, outcome } = await approvalRoundTrip('allow')
  assert.equal(outcome, 'allowed-once', '放行必须返回 allowed-once（唯一的放行值）')
  assert.equal(frame.toolName, 'pwsh')
  // 命令不在 approval/request 里，是靠 callId 去 tool/call 事件关联出来的 —— 这条就是验证它
  assert.match(String(frame.command), /rm -rf/, '帧里必须带上真正的命令，否则等于盲批')
  assert.equal(frame.reason, '测试用理由')
})

await checkAsync('审批：桌宠点「拒绝」→ rejected', async () => {
  const { outcome } = await approvalRoundTrip('deny')
  assert.equal(outcome, 'rejected')
})

await checkAsync('审批：超时 → 交棒给 GUI（不返回决定，也不卡住）', async () => {
  const started = Date.now()
  const { outcome } = await approvalRoundTrip(null, { timeoutMs: 1000 })
  assert.equal(outcome, 'unavailable', '超时必须交棒（fallback），绝不能让 agent 干等')
  assert.ok(Date.now() - started >= 900, '应该在超时时间之后才交棒')
})

await checkAsync('SSE：连接即收到 connected 注释 + hello + snapshot', async () => {
  const sse = await openSse(`${base}/xilian-pet/events`)
  assert.equal(sse.res.status, 200)
  assert.match(sse.res.headers.get('content-type') ?? '', /text\/event-stream/)
  const text = await sse.readUntil((b) => b.includes('"snapshot"'), 3000)
  sse.close()
  assert.match(text, /^: connected/)
  assert.match(text, /"type":"hello"/)
  assert.match(text, /"type":"snapshot"/)
})

await checkAsync('SSE：观测到 turn/start → 推出 running 状态帧', async () => {
  const sse = await openSse(`${base}/xilian-pet/events`)
  await sse.readUntil((b) => b.includes('"snapshot"'), 3000)
  for (const fn of listeners.get('session/event')) fn({ id: 's1' }, { type: 'turn/start', seq: 1 })
  const text = await sse.readUntil((b) => /"type":"state".*"state":"running"/.test(b), 3000)
  sse.close()
  assert.match(text, /"state":"running"/)
})

await checkAsync('SSE：默认不再把 AI 正文推进气泡（bubbleMode=activity）', async () => {
  const sse = await openSse(`${base}/xilian-pet/events`)
  await sse.readUntil((b) => b.includes('"snapshot"'), 3000)
  for (const fn of listeners.get('agent/assistant-stream'))
    fn({
      agent: { session: { id: 's1' } },
      frame: { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: '昔涟在写' } },
    })
  // 等一小会儿，确认没有 stream 帧冒出来（用户反馈：AI 正文太多，看不清）
  const text = await sse.readUntil(() => false, 400)
  sse.close()
  assert.doesNotMatch(text, /"type":"stream"/, '默认模式下 AI 正文不该进气泡')
  assert.doesNotMatch(text, /昔涟在写/, '正文一个字都不该漏进气泡')
})

await checkAsync('SSE：工具调用 → 推 activity 摘要（"执行了命令"）', async () => {
  const sse = await openSse(`${base}/xilian-pet/events`)
  await sse.readUntil((b) => b.includes('"snapshot"'), 3000)
  for (const fn of listeners.get('session/event') ?? [])
    fn({ id: 's-act' }, { type: 'tool/call', seq: 9, data: { name: 'pwsh' } })
  const text = await sse.readUntil((b) => b.includes('"type":"activity"'), 3000)
  sse.close()
  assert.match(text, /"type":"activity"/)
  assert.match(text, /执行了命令/)
})

await checkAsync('GET /debug/shapes → 记录到原始事件形状样本（按 channel 分别限量）', async () => {
  const body = await (await fetch(`${base}/xilian-pet/debug/shapes`)).json()
  assert.ok(body.count >= 1, '应至少记录一条形状样本')
  assert.ok(body.shapes.some((s) => s.channel === 'session/event'))
  assert.ok(body.byChannel['session/event'] >= 1, 'session/event 的样本不该被高频通道挤掉')
})

await checkAsync('回归：高频通道灌爆也不会挤掉低频通道的样本', async () => {
  // 实测踩过：全局环形缓冲被 agent/assistant-stream（每 token 一帧）刷满，
  // 80 条样本全是它，session/event 与 agent/status 一条不剩，根本没法诊断。
  for (let i = 0; i < 200; i++) {
    for (const fn of listeners.get('agent/assistant-stream')) {
      fn({
        agent: { session: { id: 's1' } },
        frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'x' } },
      })
    }
  }
  for (const fn of listeners.get('session/event')) fn({ id: 's1' }, { type: 'turn/end' })
  for (const fn of listeners.get('agent/status')) fn({ agent: { session: { id: 's1' } }, status: 'idle' })

  const body = await (await fetch(`${base}/xilian-pet/debug/shapes`)).json()
  assert.ok(
    body.byChannel['agent/assistant-stream'] <= 20,
    `单通道样本应被限制在上限内，实际 ${body.byChannel['agent/assistant-stream']}`,
  )
  assert.ok(body.byChannel['session/event'] >= 1, '低频通道的样本必须还在')
  assert.ok(body.byChannel['agent/status'] >= 1, 'agent/status 的样本必须还在')
})

await checkAsync('回归：循环引用载荷的预览仍可读（不会变成 <unserializable>）', async () => {
  // agent/status 的真实载荷里 agent.ctx 是循环引用 —— 实测曾让预览全丢，
  // 而那恰恰是诊断时最需要的信息。
  const agent = { session: { id: 's1' } }
  agent.ctx = { agent, self: agent }
  for (const fn of listeners.get('agent/status')) fn({ agent, status: 'running' })

  const body = await (await fetch(`${base}/xilian-pet/debug/shapes`)).json()
  const sample = body.shapes.filter((s) => s.channel === 'agent/status').at(-1)
  assert.ok(sample, '应记录到 agent/status 样本')
  assert.ok(!sample.preview.startsWith('<unserializable'), `预览不该不可读：${sample.preview}`)
  assert.match(sample.preview, /"status":"running"/)
  assert.match(sample.preview, /\[circular\]/, '循环处应被标记而不是抛错')
})

await checkAsync('回归：载荷里是**会抛错的 Cordis 代理**时，agent/status 预览仍可读 【真机 20/20 全丢】', async () => {
  // ⚠️ 上面那条用的是"普通对象 + 循环引用"，那是**比真实宿主宽松**的造法 ——
  //    真机里 `agent` 是 Cordis context 代理：读**任何**未在 inject 声明的属性都会抛
  //    （含 `JSON.stringify` 一定会读的 `toJSON`）→ 整条预览退化成 `<unserializable>`。
  //    实机实测 `/debug/shapes` 的 agent/status 通道 **20/20 条**全丢，而这是状态机最关键的输入。
  //    这里把 mock 收紧成"会抛的代理"，才测得出真问题（历史教训：mock 比真实宿主宽松 → 假绿）。
  const target = { session: { id: 's1' }, ctx: { whatever: 1 } }
  const agentProxy = new Proxy(target, {
    get(t, prop) {
      if (prop === 'session') return t.session
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
    has: () => true,
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
  })
  for (const fn of listeners.get('agent/status')) fn({ agent: agentProxy, status: 'running' })

  const body = await (await fetch(`${base}/xilian-pet/debug/shapes`)).json()
  const sample = body.shapes.filter((s) => s.channel === 'agent/status').at(-1)
  assert.ok(sample, '应记录到 agent/status 样本')
  assert.ok(
    !sample.preview.startsWith('<unserializable'),
    `预览被代理的异常毁掉了（就是真机那个 bug）：${sample.preview}`,
  )
  assert.match(sample.preview, /"status":"running"/, '关键字段 status 必须能看见')
  assert.match(sample.preview, /"session"/, '读得到的属性要保留')
  assert.match(sample.preview, /读取失败/, '读不到的属性要就地标注，而不是拖垮整条预览')
  assert.ok(!/\[object Object\]/.test(sample.preview), '不该退化成无信息量的 [object Object]')
})

await checkAsync('无法识别的载荷不会导致崩溃', async () => {
  for (const fn of listeners.get('session/event')) {
    fn(null, null)
    fn('not-an-object', 'not-an-object')
    fn({}, {})
    fn({ id: 's1' }, { type: 'turn/start' }) // 正常路径也要活下来
  }
  const res = await fetch(`${base}/xilian-pet/health`)
  assert.equal(res.status, 200)
})

// ─────────────────────────────────────────────────────────────
console.log('\n[4] 清理')

check('dispose() 后路由与监听器全部注销', () => {
  dispose()
  assert.equal(routes.size, 0, `仍有路由：${[...routes.keys()].join(', ')}`)
  assert.equal(listeners.get('session/event')?.length ?? 0, 0)
})

await new Promise((resolve) => server.close(resolve))

check('动作播完的决策：done 状态下待机动作播完必须重开 【实机 bug 回归】', () => {
  // 实机症状：用户报"昔涟在长时间待机之后会退出待机动作"。
  // 根因：待机动作 Scene[3]（荡秋千）时长 **180 秒**，而 setIsLoop(true) 在这个模型上
  //   不生效 —— 库照样派发 motionFinish。此时 currentState 往往仍是 `done`
  //   （一次性状态刻意保留、未读背板要一直显示），于是走进
  //   "一次性动作演完 → 回待机" → 而 returnToBaseMotion() 开头
  //   `if (currentMotion === BASE_MOTION) return` 直接返回 → **没人重开** → 停住。
  // 所以决策必须**先看 currentMotion**，不能只看状态。
  const sm = { idle: { motion: 3 }, done: { motion: 1, once: true }, running: { motion: 0 }, question: { motion: 2 } }
  const base = 3

  // ① 核心场景：状态是 done，但刚播完的是待机动作 → 必须重开待机动作
  const a = decideOnMotionFinish({ currentMotion: base, currentState: 'done', stateMap: sm, baseMotion: base })
  assert.equal(a.action, 'restart', 'done 状态下待机动作播完必须重开，否则永远停在最后一帧')
  assert.equal(a.index, base)

  // ② 待机状态同理
  assert.equal(
    decideOnMotionFinish({ currentMotion: base, currentState: 'idle', stateMap: sm, baseMotion: base }).action,
    'restart',
  )

  // ③ 真正的一次性动作播完（叉腰 Scene[1]）→ 回待机
  const c = decideOnMotionFinish({ currentMotion: 1, currentState: 'done', stateMap: sm, baseMotion: base })
  assert.equal(c.action, 'base', '一次性动作演完才该回待机')

  // ④ 开着工的动作播完 → 重开它自己的（别一律回待机）
  const d = decideOnMotionFinish({ currentMotion: 0, currentState: 'running', stateMap: sm, baseMotion: base })
  assert.equal(d.action, 'restart')
  assert.equal(d.index, 0, 'running 应重开 Scene[0]，不是回待机')

  // ⑤ 反向盯着最原始的那个坑：状态是 done 且 currentMotion 已是待机时，**绝不能**判成"什么都不做"
  assert.notEqual(a.action, 'none')
})

check('running：也在荡秋千，但手不抓绳、手放下巴 【用户 2026-10-05 要求】', () => {
  // 用户原话："让思考时也在荡秋千，但是手不抓着秋千绳"
  assert.equal(STATE_MAP.running.motion, BASE_MOTION, 'running 也播荡秋千（会一直摆）')
  assert.equal(STATE_MAP.running.force?.Param9, 1, '思考的手要压成 1（手放下巴）')
  assert.equal(STATE_MAP.running.force?.Param16, 0, '绳子要压成 0（手不抓绳）')
  // ⚠️ 关键：模型 cdi3 里这些参数**同属参数组 5 = 互斥的手部姿势**
  //    （思考 / 手指 / 招牌 / 秋千抓绳 / 叉腰）。**抓绳的姿势是 Param13/14 秋千画的**，
  //    光关 Param16（绳子道具）没用 —— 必须把组 5 除 Param9 外全部压 0，
  //    同时**保留组 6**（摆动/秋千本体）→ 她在荡、但手不抓绳。
  for (const id of ['Param10', 'Param11', 'Param12', 'Param13', 'Param14', 'Param17', 'Param18']) {
    assert.equal(STATE_MAP.running.force?.[id], 0, `running 必须把组5的 ${id} 压成 0（否则手会去抓绳）`)
  }
  // 组 6（摆动/秋千本体）**不能**被压 —— 否则她就不摆了
  for (const id of ['Param19', 'Param23', 'Param24', 'Param31', 'Param32']) {
    assert.equal(STATE_MAP.running.force?.[id], undefined, `组6的 ${id} 不能压 0，否则秋千不摆了`)
  }

  // ⚠️ 真因回归：**秋千动作自己会把 Param9 推到 1**（模型里 Scene4 的曲线就是 0~1）→
  //    荡秋千时会冒出一只"思考的手"，加上抓绳两只 = 三只手
  //    （用户原话："现在这么还是三只手"）。所以**除 running 外的每个状态**
  //    都必须每帧把 Param9 压回 0。
  // ⚠️ 例外：`question` 从 2026-11-12 起**故意**用 Param9=1（一手托腮一手叉腰），
  //    它由下面专门的断言盯着；其余状态仍必须压 0。
  for (const s of ['idle', 'done', 'approval', 'error']) {
    assert.equal(
      STATE_MAP[s].force?.Param9,
      0,
      `${s} 必须把 Param9 压成 0 —— 否则荡秋千时会冒出思考的手（三只手）`,
    )
  }
  // 开场手势保留（用户确认）
  assert.equal(INTRO_MOTION, 0, '开场动作用 Scene[0]（比嘘）')
  // 2026-11-12 用户重排三个动作用途：开场=招牌(2) / 完成=比嘘(0) / 提问=叉腰(1)
  assert.equal(STATE_MAP.done.motion, 2, '完成动作 = 招牌（Scene[2]）')
  assert.equal(STATE_MAP.question.motion, 1, '提问动作 = 叉腰（Scene[1]）')
  // 2026-11-12 用户："把任务完成时的眼部动作改成跟比嘘配套的那个"
  // → 用 reset 让动作自带的眼部曲线（眨眼/坏笑）生效；不能再叠 happy（闭眼笑+星光会盖掉）
  assert.equal(STATE_MAP.done.expression, 'reset', '完成动作 = 招牌（用动作自带的眼部曲线）')
  // 2026-11-12 用户："试试一只手叉腰，一只手摸下巴" → 2026-11-16 用户："一手叉腰的效果一直没有实现过，
  //   算了，不做这个" → 最终只保留托腮，叉腰参数一律压 0。
  const q = STATE_MAP.question.force ?? {}
  assert.equal(q.Param9, 1, '提问要用手放下巴（托腮）')
  assert.equal(q.Param16, 0, '提问不画绳子')
  // 2026-11-16 用户："把那个星星特效去了"
  assert.equal(q.Param5, 0, '提问要关掉星星特效')
  assert.equal(q.Param7, 0, '提问要关掉闪耀特效')
  for (const id of ['Param10', 'Param11', 'Param12', 'Param13', 'Param14', 'Param17', 'Param18']) {
    assert.equal(q[id], 0, `提问要把组5的 ${id} 压 0（否则会多出一只手/多余道具）`)
  }
})

check('申请授权 / 提问时要「张嘴」 【2026-11-22 用户："在这两个状态的动作中加上张嘴的表情"】', () => {
  // 2026-11-22：真机逐档预览过 0.35 / 0.50 / 0.80，0.50 最像"正在说话"
  for (const s of ['approval', 'question']) {
    const v = STATE_MAP[s].params?.ParamMouthOpenY
    assert.ok(
      typeof v === 'number' && v > 0.2 && v < 0.9,
      `${s} 要张嘴：params.ParamMouthOpenY 应在 (0.2, 0.9)，实际 ${String(v)}`,
    )
  }
  // 2026-11-22 用户："提权的表情我认为嘴应该张成 O 形"
  // O 形 = 开合 + 负的嘴形（ParamMouthForm 负值把嘴角收圆）
  const ap = STATE_MAP.approval.params ?? {}
  assert.ok(
    typeof ap.ParamMouthForm === 'number' && ap.ParamMouthForm <= -0.6,
    `审批要 O 形嘴：ParamMouthForm 应为负值（实际 ${String(ap.ParamMouthForm)}）`,
  )
  assert.ok(ap.ParamMouthOpenY >= 0.4, '审批 O 形嘴的开口度不能太小（否则看不出）')
  // 提问保持"普通张嘴"，不该被 O 形参数波及
  assert.equal(
    STATE_MAP.question.params?.ParamMouthForm,
    undefined,
    '提问不要带嘴形参数（保持原样）',
  )
  // 离开时要闭回去 —— 走的是 params 通道，切状态时由 planParamTransition 清零
  const leaving = planParamTransition(
    { ParamMouthOpenY: STATE_MAP.question.params.ParamMouthOpenY },
    STATE_MAP.idle,
  )
  assert.ok(leaving.clear.includes('ParamMouthOpenY'), '离开提问必须把"张嘴"清掉（否则会一直张着嘴）')
  // 反过来：进入这些状态必须真的设上（别只清了没设）
  const entering = planParamTransition({}, STATE_MAP.approval)
  assert.equal(
    entering.set.ParamMouthOpenY,
    STATE_MAP.approval.params.ParamMouthOpenY,
    '进入审批要把嘴张开',
  )
})

check('切状态时 Param9「思考」必须被撤掉 【否则干完活还一脸思考】', () => {
  // setParams 只写指定参数、不会重置其它的 → 离开 running 时必须自己清零
  const leaving = planParamTransition({ Param9: 1 }, STATE_MAP.idle)
  assert.deepEqual(leaving.clear, ['Param9'], '离开 running 要清 Param9')
  assert.deepEqual(leaving.set, {}, 'idle 不带参数')

  const entering = planParamTransition({}, STATE_MAP.running)
  assert.deepEqual(entering.clear, [], '进入 running 没有要清的')
  assert.equal(entering.set.Param9, 1, '进入 running 要开 Param9')

  // 一直待在 running → 不清
  assert.deepEqual(planParamTransition({ Param9: 1 }, STATE_MAP.running).clear, [])
})

check('道具渐变：切到 running 时不能瞬间清零 【用户："荡秋千到思考中间没有衔接"】', () => {
  // 场景：她正在荡秋千（道具被动作驱动），此时状态切到 running（不播动作）。
  // 若一帧内把 32 个道具参数清零 → 秋千瞬间消失、思考姿势瞬间出现 → "没有衔接" ✗
  // 所以要一段 easeOutCubic 渐变。
  const from = { Param16: 1, Param32: 1, Param9: 0 } // 秋千绳/秋千开关 开着
  const to = propTargetsFor(STATE_MAP.running, ['Param9', 'Param12', 'Param16', 'Param32'])
  assert.deepEqual(to, { Param9: 1, Param12: 0, Param16: 0, Param32: 0 }, '目标：全身道具熄灭、只留 Param9')

  // 起点：原来的值原样保留（并集里目标新增的键从 0 起）
  const atStart = fadeProps(from, to, 0)
  assert.equal(atStart.Param16, 1, '起点：秋千绳还在')
  assert.equal(atStart.Param32, 1, '起点：秋千开关还开着')
  assert.equal(atStart.Param9, 0, '起点：思考还没起')
  assert.equal(atStart.Param12, 0, '起点：目标里新增的键从 0 起')
  // 终点：落到目标
  assert.deepEqual(fadeProps(from, to, 1), to)
  // 中途：必须是**过渡值**，不能等于起点或终点（否则就是硬切）
  const mid = fadeProps(from, to, 0.5)
  assert.ok(mid.Param16 > 0 && mid.Param16 < 1, `Param16 中途应在 0..1（实际 ${mid.Param16}）`)
  assert.ok(mid.Param9 > 0 && mid.Param9 < 1, `Param9 中途应在 0..1（实际 ${mid.Param9}）`)
  // easeOutCubic：过半时已走过 ~87.5%，所以只剩不到 1/4
  assert.ok(mid.Param16 < 0.25, `easeOut 半小时应基本走完（实际 ${mid.Param16}）`)
  // 越界进度要夹住
  assert.deepEqual(fadeProps(from, to, 2), to)
  const atNeg = fadeProps(from, to, -1)
  assert.equal(atNeg.Param16, 1, '负进度夹到起点')
  assert.equal(atNeg.Param9, 0, '负进度夹到起点')
})

check('道具过渡必须"两段式"，绝不能交叉淡入淡出 【"又有三只手了"的根因】', () => {
  // 用户实测："修出问题了，现在又有三只手了" ——
  // 交叉淡入淡出时，旧的"手"还没淡完、新的"手"已经开始淡入 → **两只手同时可见** ✗
  // 所以必须：第一段把**所有**道具（含本状态自己的）熄到 0，第二段才点起本状态要的。
  const ids = ['Param9', 'Param12', 'Param16', 'Param32']
  const [allOff, targets] = propFadePhases(STATE_MAP.running, ids)

  // 第一段：全 0，**包括 running 自己要用的 Param9** —— 这是"不重叠"的关键
  for (const id of ids) {
    assert.equal(allOff[id], 0, `第一段 ${id} 必须是 0（否则新手会与旧手同时出现）`)
  }
  // 第二段：才是本状态的目标
  assert.deepEqual(targets, { Param9: 1, Param12: 0, Param16: 0, Param32: 0 })
  // 两段之间至少有一个键是不同的值，否则"两段式"没意义
  assert.notDeepEqual(allOff, targets)
})

check('手部过渡必须以"上次写下的值"为起点 【否则两段交界会弹回去】', () => {
  // 用户实测："在测试的时候手会很快速地弹两下"。
  // 根因：原实现每帧写 `lerp(动作本帧的值, 目标, 进度)` —— 第二段的起点又变回"动作的值"，
  //       于是两段交界处弹回去一次，一次过渡看起来弹两下。
  // 修法：以 `lastHandValues`（我们上一次真正写下去的值）为起点，动作值只在没写过时兜底。
  const src = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  const start = src.indexOf('function stepHandPoseMix')
  assert.ok(start > 0, '找不到 stepHandPoseMix')
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10))
  assert.ok(
    body.includes('lastHandValues[id] ?? readParamValue(id)'),
    '混向目标的起点必须是 lastHandValues（读动作值只能做兜底），否则两段交界会弹',
  )
  assert.ok(body.includes('lastHandValues = { ...out }'), '每帧都要记住实际写下去的值')

  // 第二处漏同步（启动/稳态之后那次过渡）：**稳态直接写 force 时也必须记**，
  // 否则下一次过渡会拿"动作的原始值"当起点 → 第一帧先跳一下。
  const applyStart = src.indexOf('function applyState()')
  const applyBody = src.slice(applyStart, src.indexOf('\nfunction ', applyStart + 10))
  assert.ok(
    applyBody.includes('lastHandValues = { ...mapped.force }'),
    '稳态写 force 时要同步 lastHandValues，否则下次过渡第一帧会跳',
  )
  assert.ok(applyBody.includes('lastForce = { ...mapped.force }'), '还要记住"上一状态压过的值"作兜底')
  assert.ok(
    src.includes('if (handMix === null) lastHandValues = { ...(lastForce ?? {}) }'),
    '起过渡时要用上一状态压过的值兜底（启动时可能还没渲染过）',
  )
})

check('「被弹一下」的阻尼振荡：起手为 0、真会振荡、结尾归零', () => {
  // 用户要求：点秋千 → "整个模型弹一下，像被手指弹了似的"（选"轻"）
  const p = FLICK_PRESETS.light
  // ① 起手必须是 0：不能"啪"地跳到位
  assert.equal(flickOffset(0, p), 0, '起手必须为 0')
  // ② 真的来回振荡（正负都有）
  const samples = []
  for (let t = 0; t <= p.durationMs; t += 5) samples.push(flickOffset(t, p))
  const peak = Math.max(...samples.map((v) => Math.abs(v)))
  assert.ok(peak > 0.5, `峰值要明显（实际 ${peak.toFixed(2)}）`)
  assert.ok(
    samples.some((v) => v > 0.1) && samples.some((v) => v < -0.1),
    '必须正负都有 —— 否则是"推一下"不是"弹一下"',
  )
  // ③ 结尾要基本归零（否则松手时留着位移，看起来像卡住）
  assert.ok(Math.abs(flickOffset(p.durationMs, p)) < 0.15, '结尾应基本归零')
  // ④ 越界输入不乱动
  assert.equal(flickOffset(-1, p), 0)
  assert.equal(flickOffset(NaN, p), 0)
  // 三档力度必须真的递增（别手滑写反）
  assert.ok(FLICK_PRESETS.light.durationMs < FLICK_PRESETS.medium.durationMs)
  assert.ok(FLICK_PRESETS.medium.durationMs < FLICK_PRESETS.strong.durationMs)
})

check('"被弹"的位移必须相对构图基准 【否则累积漂移、跑出窗口】', () => {
  // 实机 bug：用户报"现在会出现模型显示不完全的情况"。
  // 根因：我在 `flick()` 里记下"当时的 model.position"当基准 ✗
  //   → 弹到一半再点一次（或构图在此期间重跑）时，基准被记成**偏移后**的位置
  //   → 弹完还原到错位置 → 越来越偏、最后跑出窗口 ✓
  // 正确：基准只由构图（fit）提供（`fitBase`），"弹"永远是 `fitBase + 偏移`。
  const src = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  const flickStart = src.indexOf('export function flick(')
  assert.ok(flickStart > 0, '找不到 flick()')
  const flickBody = src.slice(flickStart, src.indexOf('\nfunction ', flickStart))
  assert.ok(!flickBody.includes('base: {'), '"弹"里绝不能记基准 —— 那会累积漂移（实机踩过）')
  const stepStart = src.indexOf('function stepFlick(')
  const stepBody = src.slice(stepStart, src.indexOf('\nfunction ', stepStart))
  assert.ok(stepBody.includes('fitBase.x + offset *'), '整体位移必须写成 fitBase + 偏移')
  assert.ok(stepBody.includes('fitBase.rotation + offset *'), '倾斜同理')
  // 基准只能在构图里被改写：3 处 = 1 处声明（`let fitBase = {0,0,0}`）+ 2 处构图代码
  const fitAssignments = (src.match(/fitBase = \{/g) ?? []).length
  assert.equal(fitAssignments, 3, `fitBase 只应由声明 + 两处构图更新（实际 ${fitAssignments} 处）`)
})

check('拖动松手给"秋千余摆 + 眨一下眼" 【用户："弹一下并不适合移动后"】', () => {
  // 用户判断：整体刚性跳一下是"被戳"的反应 ✗ 搬动之后自然的是**余摆** ✓
  // 最终选了 D：秋千余摆（A）+ 看你一眼（C）。
  const src = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  const upStart = src.indexOf("window.addEventListener('mouseup'")
  assert.ok(upStart > 0, '找不到 mouseup 处理器')
  const body = src.slice(upStart, src.indexOf('// 点右下角的未读徽标', upStart))
  assert.ok(body.includes('if (movedFar) {'), '拖动结束那条分支不能只是 return')
  assert.ok(body.includes("live2d?.flick('settle')"), '拖动结束要用 settle（余摆）档，不是整体弹')
  assert.ok(body.includes('live2d?.blink()'), '拖动结束还要眨一下眼')
  assert.ok(!body.includes("flick('medium')"), '不该再用"拖得远弹得重"那套')

  // 余摆档必须是"整体不动"：`move: null`（刚性位移 = "被弹"，不是"余摆"）
  assert.equal(FLICK_PRESETS.settle.move, null, 'settle 档不能有整体位移')
  assert.ok(FLICK_PRESETS.settle.durationMs > FLICK_PRESETS.light.durationMs, '余摆要比弹更悠长')
  assert.ok(FLICK_PRESETS.settle.freqHz < FLICK_PRESETS.light.freqHz, '余摆频率要更低（钟摆感）')
  assert.ok(FLICK_PRESETS.settle.amp.Param23 > 0, '要有秋千摇晃（她是坐在秋千上的）')
})

check('每一档的启动文案都能安全生成 【settle 的 move 是 null，拼字符串会崩】', () => {
  // 真实 bug：`flick()` 里直接拼 `preset.move.px`，而 settle 档 `move: null`
  // → `null.px` 抛 TypeError → flick 中途崩 → blink 执行不到
  // → 表现是"拖动松手完全无动作"（用户实测）✗
  for (const [level, preset] of Object.entries(FLICK_PRESETS)) {
    let text = null
    assert.doesNotThrow(() => {
      text = describeFlick(level, preset)
    }, `${level} 档的文案生成不能抛异常`)
    assert.ok(typeof text === 'string' && text.includes(`${preset.durationMs}ms`), `${level} 档文案内容不对：${text}`)
  }
  // settle（无整体位移）要明确写出来，别写成一个假的 0px
  assert.ok(describeFlick('settle', FLICK_PRESETS.settle).includes('整体不动'), 'settle 应说明"整体不动"')
  assert.ok(describeFlick('light', FLICK_PRESETS.light).includes('整体位移'), 'light 应说明整体位移')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[5] 命中测试（外壳纯函数，不需要 Electron）')

check('拖拽位移：按"光标 - 抓取偏移"绝对定位 【混合 DPI 下外接屏"不跟手"的根因】', () => {
  // 2026-11-22 用户报："笔记本屏幕上拖动跟手，外接显示器上不跟手"。
  // 根因：位移原来用渲染端 mousemove 的 screenX/screenY 增量 → 和 setPosition 的 DIP
  // 不在同一坐标系（混合缩放时按当前屏折算），增量累积成漂移。
  // 现在主进程用 getCursorScreenPoint（DIP）+ setPosition（DIP）绝对定位：
  // 抓取偏移在按下时记一次，之后 target = cursor - grab 恒成立 → 任何缩放比都不漂。

  // ① 抓取偏移
  assert.deepEqual(
    grabOffset({ cursor: { x: 100, y: 200 }, bounds: { x: 40, y: 120, width: 260, height: 300 } }),
    { dx: 60, dy: 80 },
    '偏移 = 光标 - 窗口左上角',
  )

  // ② 目标位置
  assert.deepEqual(
    dragTarget({ cursor: { x: 300, y: 400 }, grab: { dx: 60, dy: 80 } }),
    { x: 240, y: 320 },
    '目标 = 光标 - 偏移',
  )

  // ③ 不变式：拖拽过程中"窗口与光标的相对位置"必须**恒等于**抓取偏移（这是"跟手"的定义）。
  //    取多组光标位置循环验证，任何一组不成立都说明公式里混进了随缩放变化的量。
  const grab = grabOffset({ cursor: { x: 517, y: 388 }, bounds: { x: 300, y: 200, width: 260, height: 300 } })
  for (const cursor of [{ x: 517, y: 388 }, { x: 1400, y: 900 }, { x: -200, y: 50 }, { x: 3000, y: 1600 }]) {
    const t = dragTarget({ cursor, grab })
    assert.equal(cursor.x - t.x, grab.dx, `x 跟随必须严格等于抓取偏移（cursor.x=${cursor.x}）`)
    assert.equal(cursor.y - t.y, grab.dy, `y 跟随必须严格等于抓取偏移（cursor.y=${cursor.y}）`)
  }

  // ④ 取整：setPosition 用整数，半像素不该被截断成偏移
  assert.deepEqual(dragTarget({ cursor: { x: 300.6, y: 400.4 }, grab: { dx: 60, dy: 80 } }), { x: 241, y: 320 }, '四舍五入到整数')

  // ⑤ 非法输入返回 null（别让 NaN 写进 setPosition）
  assert.equal(grabOffset({ cursor: null, bounds: { x: 0, y: 0 } }), null, '缺光标 → null')
  assert.equal(grabOffset({ cursor: { x: 1, y: 2 }, bounds: null }), null, '缺 bounds → null')
  assert.equal(dragTarget({ cursor: { x: 1, y: 2 }, grab: null }), null, '缺偏移 → null')
  assert.equal(dragTarget({ cursor: { x: Number.NaN, y: 2 }, grab: { dx: 0, dy: 0 } }), null, 'NaN 光标 → null')

  // ⑥ 接线：渲染端**不许**再自己 send 增量（否则和主进程绝对定位叠加成双倍位移）
  const petJs = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.equal(/api\.moveBy\s*\(/.test(petJs), false, '渲染端不能再调用 api.moveBy(（位移改由主进程驱动）')
})

check('部件级命中测试：坐标换算 / renderOrder z 序 / 分区归属 【点脸=墨镜 / 点头顶=惊喜 / 点秋千=弹一下】', () => {
  // 用户："点脸：墨镜。点头顶：惊喜"
  // 判定是**部件级**的：cdi3 的具名部件（Part18 脸 / Part8 头发 / Part5 秋千…）
  // + 画层三角形，而不是"竖直分段"那种估算 ✓

  // ① 纯几何：点-三角形（命中 / 不命中 / 边界 / 退化）
  assert.equal(inTriangle(0.25, 0.25, 0, 0, 1, 0, 0, 1), true, '内部应命中')
  assert.equal(inTriangle(0.9, 0.9, 0, 0, 1, 0, 0, 1), false, '外部不应命中')
  assert.equal(inTriangle(0.5, 0.5, 0, 0, 1, 0, 0, 1), true, '斜边上算命中（边界归内）')
  assert.equal(inTriangle(0, 0, 0, 0, 0, 0, 0, 0), false, '退化三角形不能命中')

  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  const pet = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')

  // ② 坐标换算 —— 必须与库 `getDrawableVertices()` 同源。用本模型**实测**的 canvasinfo。
  //    （4200 = CanvasWidth、3500 = CanvasHeight = PixelsPerUnit —— 三者不等，正是当年踩的坑）
  const canvas = { ppu: 3500, canvasWidth: 4200, canvasHeight: 3500 }
  assert.deepEqual(rawToLocal(0, 0, canvas), { x: 2100, y: 1750 }, 'raw 画布中心 → 局部中心')
  assert.deepEqual(rawToLocal(0.5, 0.5, canvas), { x: 3850, y: 0 }, 'raw 右上 → 局部右上角')
  assert.deepEqual(rawToLocal(-0.6, -0.5, canvas), { x: 0, y: 3500 }, 'raw 左下 → 局部左下角')
  // ⚠️ 反面断言 1：X 的系数是 **PixelsPerUnit(3500)**，不是 `CanvasWidth(4200)`。
  //    曾经写成 `(raw+0.5)*originalWidth` → 横向拉伸 1.2 倍，两侧边缘点不中 ✗
  assert.equal(rawToLocal(0.5, 0, canvas).x, 3850, 'X 系数必须是 PixelsPerUnit')
  assert.notEqual(rawToLocal(0.5, 0, canvas).x, (0.5 + 0.5) * 4200, 'X 绝不能用 CanvasWidth 当系数')
  // ⚠️ 反面断言 2：Y **必须取负**。漏负号 = 上下镜像 → 点下半身却去上半身找图形；
  //    用户症状"秋千靠下的部分一直点不到"就是这么来的（偏差最大 ±200px）✗
  assert.ok(rawToLocal(0, 0.4, canvas).y < rawToLocal(0, -0.4, canvas).y, 'raw +Y 必须映射到更小的局部 y')
  assert.equal(rawToLocal(0, 0.5, canvas).y, 0, 'raw 上边 → 局部 y=0')
  assert.equal(rawToLocal(0, -0.5, canvas).y, 3500, 'raw 下边 → 局部 y=画布高')

  // ③ 最前部件用 `renderOrder`（大 = 后画 = 在上），**不是数组下标**
  //    造一个局部正方形：raw x 0..0.1 → 局部 x 2100..2450；raw y 0..-0.1 → 局部 y 1750..2100
  const quad = [0, 0, 0.1, 0, 0.1, -0.1, 0, -0.1]
  const quadIdx = [0, 1, 2, 0, 2, 3]
  const mkDrawable = (index, partId, renderOrder) => ({ index, partId, renderOrder, positions: quad, indices: quadIdx })
  const back = mkDrawable(0, 'PartBack', 10)
  const front = mkDrawable(1, 'PartFront', 20)
  const IN = { x: 2200, y: 1800 }
  assert.equal(pickPartAt([back, front], IN.x, IN.y, canvas).partId, 'PartFront', 'renderOrder 大者在前')
  assert.equal(
    pickPartAt([front, back], IN.x, IN.y, canvas).partId,
    'PartFront',
    '结果与数组顺序无关（本模型的 renderOrder 是下标的置换，按下标当 z 序会取反）',
  )
  assert.equal(pickPartAt([back, front], 100, 100, canvas), null, '不在任何画层里 → null')
  const degenerate = { index: 2, partId: 'PartDegenerate', renderOrder: 99, positions: [0, 0, 0, 0, 0, 0], indices: [0, 1, 2] }
  assert.equal(pickPartAt([degenerate], IN.x, IN.y, canvas), null, '零面积画层不能吞掉点击')

  // ④ 分区语义：**最前面的部件说了算** —— 它没配区就什么都不发生。
  //    （旧语义"跳过没配区的继续往后找"会让点身体/头发穿透到最底层的秋千背景板 ✗）
  const zoneOf = (partId) => (partId === 'PartBack' ? 'swing' : null)
  assert.equal(pickPartAt([back, front], IN.x, IN.y, canvas, { zoneOf }), null, '最前面的没配区 → 什么都不发生')
  assert.equal(
    pickPartAt([back, front], IN.x, IN.y, canvas, { zoneOf, skipUnzoned: true }).zone,
    'swing',
    '旧语义（穿透）才拿得到后面的区 —— 保留作对照',
  )

  // ⑤ 分区表本身：纯数据，直接断言（**不再对源码做正则** —— 那正是上一条错公式被钉死的原因）
  assert.equal(PART_ZONES.Part18, 'face', '脸 → face')
  assert.equal(
    PART_ZONES.Part2,
    'face',
    '模组（额头/刘海那片**最前面**的部件）必须算脸 —— 漏了它点额头就没反应 ✗',
  )
  assert.equal(PART_ZONES.Part5, 'swing', '秋千 → swing')
  for (const p of ['Part7', 'Part8', 'Part31']) assert.equal(PART_ZONES[p], 'head', `${p} 应归 head`)
  // 用户 2026-10-05 明确收窄：两侧发、后发**不响应**
  for (const p of ['Part9', 'Part10', 'Part30']) {
    assert.equal(PART_ZONES[p], undefined, `${p}（两侧发/后发）不该配区 —— 用户要求"点了没反应"`)
  }
  // 身体/手/腿/裙摆/后裙同样不响应
  for (const p of ['Part', 'Part4', 'Part23', 'Part24', 'Part25', 'Part26', 'Part27', 'Part28', 'Part29']) {
    assert.equal(PART_ZONES[p], undefined, `${p} 不该配区`)
  }
  // 名字表必须覆盖 cdi3 里全部 **31** 个部件：漏一个就会把"最前面的部件"认成 `(未收录)` → 点了没反应 ✗
  assert.equal(Object.keys(PART_NAMES).length, 31, 'PART_NAMES 必须覆盖全部 31 个部件')
  for (const p of ['Part', 'Part2', 'Part3', 'Part4', 'Part12', 'Part15', 'Part17']) {
    assert.ok(PART_NAMES[p], `${p} 的名字不能缺`)
  }
  // 数据自洽：分区名只能是这三个；每个配了区的部件都必须有名字（否则气泡/日志里会出现 `undefined`）
  const ZONES = new Set(['face', 'head', 'swing'])
  for (const [part, zone] of Object.entries(PART_ZONES)) {
    assert.ok(ZONES.has(zone), `${part} 的分区名 ${zone} 不在 face/head/swing 里`)
    assert.ok(PART_NAMES[part], `${part} 配了区但 PART_NAMES 里没名字`)
  }

  // ⑥ 接线（wiring：断言"谁调谁"是合理的，数值逻辑已经在上面②③④⑤里真跑过了）
  assert.match(pet, /face: \(\) => live2d\?\.pokeExpression\('sunglasses'/, '点脸 → 墨镜')
  assert.match(pet, /head: \(\) => live2d\?\.patHead\(\)/, '点头顶 → 摸头专属反应（不是 surprise）')
  assert.equal(
    /head: \(\) => live2d\?\.pokeExpression\('surprise'/.test(pet),
    false,
    '点头顶**不能**再用 surprise —— 实测几乎看不出来，且语义不对（用户 2026-10-05 否掉）',
  )
  assert.match(pet, /swing: \(\) => live2d\?\.flick\('light'\)/, '点秋千 → 弹一下')
  assert.match(pet, /live2d\?\.hitPart\?\.\(event\.clientX, event\.clientY\)/, '点击直接把窗口坐标交给 hitPart')
  assert.match(pet, /live2d\.swingComboClick\(/, '秋千连点要走 motion-policy 的纯函数（可自测）')
  assert.match(pet, /pokeExpression\('spiral'/, '连点超过 5 次 → 出晕（spiral）')
  assert.match(pet, /live2d\?\.debugFrontPartName\?\.\(px, py\)/, '部件普查要用 debugFrontPartName')
  assert.match(pet, /function contentBox\(\)/, 'pet.js 仍需从掩码算内容框（普查/剖线用）')
  // 旧的"x 偏离中线"估算、"掩码自标定"、"错公式"必须彻底退休（并存会让行为说不清）
  assert.equal(/SWING_ZONE_RATIO/.test(pet), false, '旧的秋千估算常量必须删掉')
  assert.equal(/isSwingZone/.test(pet), false, '旧的秋千估算函数必须删掉')
  assert.equal(/unitMapper/.test(live2d), false, '旧的"掩码自标定"必须删掉（已由 rawToLocal 取代）')
  assert.equal(
    /\(positions\[vi \* 2\] \+ 0\.5\)/.test(live2d),
    false,
    '错公式 `(raw+0.5)*尺寸` 必须彻底删除（它导致横向拉伸 + 上下镜像）',
  )
})

check('秋千连点：固定 3s 窗口内超过 5 次 → 出晕 【用户 2026-10-05 定】', () => {
  // 用户原话："在 3s 内点击秋千超过 5 次就会触发晕"，并明确选了**固定窗口**（首次点击起算）
  const cfg = { windowMs: 3000, threshold: 5 }
  let st = createSwingCombo()
  const at = (t) => {
    const r = swingComboClick(st, t, cfg)
    st = r.state
    return r
  }
  // 3s 内连点 5 次：都不出晕
  for (let i = 1; i <= 5; i++) {
    const r = at(1000 + i * 100)
    assert.equal(r.count, i, `第 ${i} 次的计数`)
    assert.equal(r.dizzy, false, `第 ${i} 次（≤5）不该出晕`)
  }
  // 第 6 次（>5）→ 出晕，且窗口归零
  const sixth = at(1000 + 600)
  assert.equal(sixth.count, 6, '第 6 次计数为 6')
  assert.equal(sixth.dizzy, true, '3s 内第 6 次必须出晕')
  assert.equal(st.count, 0, '出晕后计数归零（避免"点一下晕一下"）')
  assert.equal(st.windowStart, null, '出晕后窗口关闭')

  // 窗口是**固定**的：从首次点击起算 3s；到点后重新起算
  let s2 = createSwingCombo()
  let r = swingComboClick(s2, 0, cfg)
  s2 = r.state
  assert.equal(r.count, 1, '首次点击从 1 开始')
  r = swingComboClick(s2, 2999, cfg)
  s2 = r.state
  assert.equal(r.count, 2, '仍在窗口内 → 累计')
  r = swingComboClick(s2, 3000, cfg)
  assert.equal(r.count, 1, '距首次点击已满 3000ms → 开新窗口、重新从 1 数')
  // 反面断言：若是**滑动**窗口，这一次会被算成第 3 次
  assert.notEqual(r.count, 3, '必须是固定窗口，不是滑动窗口')
  // 默认参数就是用户定的 3s / 5 次
  assert.equal(SWING_COMBO.windowMs, 3000, '默认窗口 3s')
  assert.equal(SWING_COMBO.threshold, 5, '默认阈值 5 次')
})

check('摸头顶反应：缓动包络 + 混合/叠加语义 + 幅度 【用户 2026-10-05：要先有过渡、幅度要够】', () => {
  // 用户否掉了原来的 surprise（"惊喜的效果并不适配摸头顶"），选了「舒服得眯起眼 + 轻轻歪头」；
  // 实机看过之后又提了两条硬要求：**幅度太小**、**没有过渡**（原来是瞬间贴上、到点瞬间撤掉）。
  // 这条用例就是锁这两条 —— 再退回"瞬间生效"或"幅度缩水"都会红。

  // ① 时长自洽
  assert.equal(
    HEAD_PAT.totalMs,
    HEAD_PAT.riseMs + HEAD_PAT.holdMs + HEAD_PAT.fallMs,
    'totalMs 必须等于 rise+hold+fall（否则包络与生命周期对不上）',
  )
  assert.ok(HEAD_PAT.totalMs >= 1200, `总时长要够长才感觉得到过渡，实际 ${HEAD_PAT.totalMs}ms`)
  assert.ok(HEAD_PAT.riseMs >= 200 && HEAD_PAT.fallMs >= 200, '起、回都要有足够时间，不能是"瞬间"')

  // ② 包络形状：0 → 1 → 0，且单调
  assert.equal(headPatEnvelope(-1, HEAD_PAT), 0, '还没开始 → 0')
  assert.equal(headPatEnvelope(0, HEAD_PAT), 0, 't=0 → 0（不能一开始就贴上去）')
  assert.ok(headPatEnvelope(HEAD_PAT.riseMs * 0.5, HEAD_PAT) > 0, '上升段中间应 > 0')
  assert.equal(headPatEnvelope(HEAD_PAT.riseMs, HEAD_PAT), 1, '上升段结束 → 1')
  assert.equal(headPatEnvelope(HEAD_PAT.riseMs + HEAD_PAT.holdMs / 2, HEAD_PAT), 1, '保持段 → 1')
  const nearEnd = headPatEnvelope(HEAD_PAT.totalMs - 1, HEAD_PAT)
  assert.ok(nearEnd > 0 && nearEnd < 1, `回落段末尾应在 (0,1) 之间，实际 ${nearEnd}`)
  assert.equal(headPatEnvelope(HEAD_PAT.totalMs, HEAD_PAT), 0, '到点 → 0（平滑回正，不是突然撤）')
  assert.equal(headPatEnvelope(HEAD_PAT.totalMs + 500, HEAD_PAT), 0, '超时 → 0')
  // 单调性：上升段严格不减、回落段严格不增
  let prev = -1
  for (let t = 0; t <= HEAD_PAT.riseMs; t += HEAD_PAT.riseMs / 20) {
    const v = headPatEnvelope(t, HEAD_PAT)
    assert.ok(v >= prev - 1e-9, `上升段必须单调不减（t=${t.toFixed(0)}）`)
    prev = v
  }
  prev = 2
  for (let t = HEAD_PAT.riseMs + HEAD_PAT.holdMs; t <= HEAD_PAT.totalMs; t += HEAD_PAT.fallMs / 20) {
    const v = headPatEnvelope(t, HEAD_PAT)
    assert.ok(v <= prev + 1e-9, `回落段必须单调不增（t=${t.toFixed(0)}）`)
    prev = v
  }
  // 过渡必须"平缓起步"：前 10% 时间里的位移不能已经吃掉大半（否则看起来还是瞬移）
  assert.ok(headPatEnvelope(HEAD_PAT.riseMs * 0.1, HEAD_PAT) < 0.35, '起步要平缓（10% 时不该到位）')
  // ⚠️ 关键回归保护：起步必须**两头慢**，不能用 easeOutCubic。
  //    实测 easeOut 在 80ms 就走完 58% → 用户反馈"没有过渡、看着像啪一下贴上去" ✗
  const q = HEAD_PAT.riseMs / 4 // 上升段走过 1/4 时间时
  assert.ok(
    headPatEnvelope(q, HEAD_PAT) < 0.2,
    `上升段 1/4 时间处必须仍很小（两头慢），实际 ${headPatEnvelope(q, HEAD_PAT).toFixed(3)} —— 用 easeOutCubic 会到 0.58`,
  )
  assert.ok(Math.abs(headPatEnvelope(HEAD_PAT.riseMs / 2, HEAD_PAT) - 0.5) < 1e-6, '上升段中点 = 0.5（对称）')
  // 缓动函数本身
  assert.equal(easeInOutCubic(0), 0); assert.equal(easeInOutCubic(1), 1); assert.equal(easeInOutCubic(0.5), 0.5)
  assert.equal(easeOutCubic(0), 0); assert.equal(easeOutCubic(1), 1)
  assert.ok(easeOutCubic(0.25) > easeInOutCubic(0.25), 'easeOut 起步比 easeInOut 猛（这正是要避开它的原因）')

  // ③ 规格语义：`{to}` = 混合、`{add}` = 叠加；两者都随包络缩放
  const cur = { ParamAngleZ: 6, ParamBodyAngleZ: 2, ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamEyeLSmile: 0, ParamEyeRSmile: 0 }
  const read = (id) => cur[id] ?? 0
  const atStart = resolvePokeParams(HEAD_PAT, 0, read)
  assert.deepEqual(atStart, {}, 't=0 时**什么都不写** —— 这是"有过渡"的关键（不能瞬间贴上去）')
  const atPeak = resolvePokeParams(HEAD_PAT, HEAD_PAT.riseMs + 10, read)
  // ⚠️ 2026-10-11 用户实测："那个闭眼动作眼睛没有完全闭上" —— 原来这里断言的是 0.25（只闭 75%）。
  //    现在锁的是**闭到底**：模型声明的最小值，也是眨眼用的同一个值（EYE_CLOSED_OPEN）。
  assert.ok(
    Math.abs(atPeak.ParamEyeLOpen - EYE_CLOSED_OPEN) < 1e-6,
    `峰值：眼睑要闭到底（${EYE_CLOSED_OPEN}），实际 ${atPeak.ParamEyeLOpen}`,
  )
  assert.ok(Math.abs(atPeak.ParamEyeROpen - EYE_CLOSED_OPEN) < 1e-6, '峰值：右眼同样要闭到底')
  assert.ok(
    Math.abs(atPeak.ParamAngleZ - (6 + HEAD_PAT.params.ParamAngleZ.add)) < 1e-6,
    `峰值：ParamAngleZ = 当前 + ${HEAD_PAT.params.ParamAngleZ.add}`,
  )
  assert.ok(
    Math.abs(atPeak.ParamBodyAngleZ - (2 + HEAD_PAT.params.ParamBodyAngleZ.add)) < 1e-6,
    `峰值：ParamBodyAngleZ = 当前 + ${HEAD_PAT.params.ParamBodyAngleZ.add}`,
  )
  const atMid = resolvePokeParams(HEAD_PAT, (HEAD_PAT.riseMs + HEAD_PAT.holdMs + HEAD_PAT.totalMs) / 2, read)
  assert.ok(Math.abs(atMid.ParamAngleZ - 6) < Math.abs(atPeak.ParamAngleZ - 6), '回落中段应比峰值更接近原状')

  // ④ 幅度：-8° / -16° 都被用户判为"太小"。2026-10-12 再反馈"角度小了" → 锁到 20° 以上
  assert.ok(HEAD_PAT.params.ParamAngleZ.add <= -20, `歪头幅度至少要 20°，实际 ${HEAD_PAT.params.ParamAngleZ.add}°`)
  assert.ok(HEAD_PAT.params.ParamBodyAngleZ.add <= -8, `身体倾至少要 8°，实际 ${HEAD_PAT.params.ParamBodyAngleZ.add}°`)

  // ⑤ 动作驱动的参数**必须用 `{add}`**：待机动作 Scene4（180s）每帧都在写它们，
  //    用 `{to}` 覆盖会把秋千的头部/身体摆动停掉 ✗
  for (const id of ['ParamAngleZ', 'ParamBodyAngleZ']) {
    assert.ok(HEAD_PAT.params[id] && 'add' in HEAD_PAT.params[id], `${id} 必须用 {add}（动作每帧在写它）`)
    assert.equal('to' in HEAD_PAT.params[id], false, `${id} 不能用 {to} 覆盖`)
  }
  // 眼睑则是**覆盖式混合**（闭眼本来就要接管眼睑）
  for (const id of ['ParamEyeLOpen', 'ParamEyeROpen']) {
    assert.ok('to' in HEAD_PAT.params[id], `${id} 应该是 {to} 混合`)
    // ⚠️ 必须是"闭到底"那个共享常量，**不许再写一个裸数字**：
    //    2026-10-11 的 bug 就是这里写 0.25、眨眼写 0，两处各说各话（用户："没有完全闭上"）
    assert.equal(
      HEAD_PAT.params[id].to,
      EYE_CLOSED_OPEN,
      `${id} 的目标值必须取自 EYE_CLOSED_OPEN（与眨眼共用同一个"闭到底"的定义）`,
    )
  }
  assert.equal(EYE_CLOSED_OPEN, 0, '闭到底 = 0（模型声明的 ParamEyeLOpen 最小值）')

  // ⑥ 接线：pet.js 走 patHead()；live2d.js 每帧在 applyBlink() **之后**应用
  const pet = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  assert.match(pet, /head: \(\) => live2d\?\.patHead\(\)/, 'pet.js 头顶走 patHead()')
  assert.match(live2d, /export function patHead\(\)/, 'live2d.js 要导出 patHead()')
  // 眨眼的开合曲线必须走**共享的纯函数**（否则又会各写一个"闭"的数字 —— 这次的根因）
  assert.match(live2d, /openness = blinkOpenness\(p\)/, 'applyBlink 必须调用 blinkOpenness()')
  assert.equal(
    /openness = p < 0\.5/.test(live2d),
    false,
    'applyBlink 里不许再内联一份开合公式（会与摸头各说各话）',
  )
  const blinkIdx = live2d.indexOf('applyBlink(performance.now())')
  const pokeIdx = live2d.indexOf('applyPokeParams()')
  assert.ok(blinkIdx >= 0 && pokeIdx >= 0, 'applyBlink / applyPokeParams 都要在 applyState 里')
  assert.ok(pokeIdx > blinkIdx, '参数覆盖必须排在眨眼接管**之后** —— 否则眨眼会把眯眼顶回去')
  // 到点后必须**停止写入**（让动作自然接管），而不是"贴一个新值回去"
  assert.match(live2d, /elapsed > pokeCfg\.totalMs/, 'live2d.js 要按 elapsed 判断结束')
  assert.equal(/pokeParamsTimer/.test(live2d), false, '不应该再用 setTimeout 硬撤（那样没有回落段）')
})

check('眨眼与摸头共用同一个"闭到底"的定义 【2026-10-11 用户："点头顶时眼睛没有完全闭上"】', () => {
  // 行为断言：眨眼进度到一半（p=0.5）时必须**真的闭到底**，而不是"闭一半"。
  // 这条与摸头那条是同一个定义 —— 当时就是两处各写各的数字（摸头 0.25 / 眨眼 0）才出的 bug。
  assert.equal(blinkOpenness(0.5), EYE_CLOSED_OPEN, '眨眼到一半必须闭到底')
  assert.equal(blinkOpenness(0), 1, '刚开始 = 全睁')
  assert.equal(blinkOpenness(1), 1, '结束 = 全睁')
  assert.equal(blinkOpenness(0.25), (1 + EYE_CLOSED_OPEN) / 2, 'p=0.25 应正好走一半行程')
  let prev = blinkOpenness(0)
  for (let p = 0; p <= 0.5 + 1e-9; p += 0.05) {
    const v = blinkOpenness(p)
    assert.ok(v <= prev + 1e-9, `前半段应单调变闭（p=${p.toFixed(2)}）`)
    prev = v
  }
  for (let p = 0.5; p <= 1 + 1e-9; p += 0.05) {
    const v = blinkOpenness(p)
    assert.ok(v >= prev - 1e-9, `后半段应单调变睁（p=${p.toFixed(2)}）`)
    prev = v
  }
  // 进度算歪了也不能写出界值
  assert.equal(blinkOpenness(-1), 1, '进度 < 0 要夹住')
  assert.equal(blinkOpenness(2), 1, '进度 > 1 要夹住')
  // 🔴 关键一致性：摸头最终写到的值 == 眨眼"闭到底"的值（这就是这次的 bug）
  assert.equal(
    HEAD_PAT.params.ParamEyeLOpen.to,
    blinkOpenness(0.5),
    '摸头闭眼必须与眨眼"闭到底"取同一个值（否则又会一个闭严一个没闭严）',
  )
})

check('渲染端模块守卫：renderer/ 里的相对 import 必须落在 renderer/ 内且文件存在', () => {
  // ⚠️ 实机踩过（2026-10-05）：把 renderer/live2d.js 的 import 写成 '../hit-test.js'。
  //    `pet://app/` 协议**只服务 renderer/ 目录**（main.js 的 RENDERER_DIR），
  //    浏览器把 '../hit-test.js' 解析成 pet://app/hit-test.js → **404**
  //    → **整个 live2d.js 模块加载失败** → 静默降级成占位图。
  //    用户只看到"桌宠变成小熊了"，日志里才有一行 `Live2D 模块加载失败` ✗
  //    所以这里静态扫一遍：宁可在自测里红，也不要到实机上静默降级。
  const dir = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const rootPath = decodeURIComponent(dir.pathname)
  const files = readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith('.js'))
  assert.ok(files.length >= 4, `renderer/ 下应扫到多个模块，实际 ${files.length} 个`)

  const problems = []
  for (const f of files) {
    const src = readFileSync(new URL(f, dir), 'utf8')
    const specs = []
    // 静态 `import ... from 'x'` / `export ... from 'x'`
    for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)[^'"\n]*?from\s*['"]([^'"]+)['"]/g)) specs.push(m[1])
    // 动态 `import('x')`
    for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1])
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue // 裸模块名/绝对 URL：不归本条管
      const target = new URL(spec, new URL(f, dir))
      const rel = decodeURIComponent(target.pathname)
      if (!rel.startsWith(rootPath)) {
        problems.push(`${f} → '${spec}'：跑出了 renderer/（pet:// 只服务 renderer/，会 404 并静默降级）`)
      } else if (!existsSync(fileURLToPath(target))) {
        problems.push(`${f} → '${spec}'：文件不存在`)
      }
    }
  }
  assert.deepEqual(problems, [], `渲染端相对 import 有问题：\n  ${problems.join('\n  ')}`)
})

check('插件在线小点已从桌宠挪进操作面板 【用户："整合到菜单里面去"】', () => {
  // 用户 2026-10-05："把那个表示插件在线的小绿点整合到菜单里面去"。
  // 桌宠窗口只有 260×300、她本体占满，那个点只能压在她身上 ✗ → 挪到面板 ✓
  const read = (rel) => readFileSync(new URL(`../packages/pet-shell/${rel}`, import.meta.url), 'utf8')
  const petJs = read('renderer/pet.js')
  const petHtml = read('renderer/index.html')
  const petCss = read('renderer/pet.css')
  const menuHtml = read('renderer/menu.html')
  const menuJs = read('renderer/menu.js')
  const menuCss = read('renderer/menu.css')
  const preload = read('menu-preload.cjs')

  // ① 桌宠窗口里必须真的没了（元素 / 引用 / 样式三处都要干净 ——
  //    少改一处就会出现"元素没了但 JS 还在 dataset 上写"这类静默错误）
  assert.equal(/id="status"/.test(petHtml), false, 'index.html 不该再有 #status 元素')
  assert.equal(/getElementById\('status'\)/.test(petJs), false, 'pet.js 不该再引用 #status')
  assert.equal(/#status\s*\{/.test(petCss), false, 'pet.css 不该再有 #status 规则')

  // ② 新版菜单用 Agent 连通胶囊栏（#sourceBar）展示连接状态，并保留 onLink 订阅
  assert.ok(/id="sourceBar"/.test(menuHtml), 'menu.html 要有 #sourceBar 来源胶囊栏')
  assert.ok(/\.src-dot\.online/.test(menuCss), 'menu.css 要有在线状态点样式')
  assert.ok(/api\?\.onLink\?\.(\()/.test(menuJs), 'menu.js 要监听 onLink')
  assert.ok(/onLink/.test(preload), 'preload 要暴露 onLink')

  // ③ 首次打开就要显示正确状态，不能等下一次连接变化
  const mainJs = read('main.js')
  const hub = createPetHub()
  const link = { connected: true, url: 'http://127.0.0.1:12345/xilian-pet/events' }
  hub.setSourceStatus('dsh', { online: true, link })
  hub.syncDshSnapshot({ state: 'idle', sessions: [] })
  assert.deepEqual(hub.getMenuData().link, link, '首次打开菜单时，快照必须保留最新连接状态')
  assert.ok(/function pushMenuLink/.test(mainJs), '连接状态变化时要推给面板')
})

check('外壳：帧转发不能被副作用吞掉 【实机 bug 回归】', () => {
  // 真机症状：审批小窗死活不弹；一查时间线：用户等了 68 秒（> 60s 超时）才在 GUI 放行。
  // 根因：startSse 是**模块级**函数，我却在里面直接调了定义在 createWindow 内部的
  //   handleApprovalFrame → ReferenceError → 被外层 catch 吞掉，
  //   **连后面那句 send(win,'pet:frame',frame) 都执行不到** → 桌宠收不到任何帧（整个冻住）。
  // 这里静态盯住三件事：不许跨作用域直调、副作用必须单独 try、send 必须无条件执行。
  const src = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const start = src.indexOf('function startSse(win)')
  assert.ok(start > 0, '找不到 startSse')
  const nextFn = src.indexOf('\nfunction ', start + 10)
  const body = src.slice(start, nextFn === -1 ? undefined : nextFn)

  for (const inner of [
    'handleApprovalFrame(',
    'openApprovalWindow(',
    'closeApprovalWindow(',
    'openMenuWindow(',
    'ensureApprovalWindow(',
  ]) {
    assert.ok(!body.includes(inner), `startSse 里不能直接调 ${inner} —— 它定义在 createWindow 作用域内，会 ReferenceError`)
  }
  const sendIdx = body.indexOf("send(win, 'pet:frame', frame)")
  assert.ok(sendIdx > 0, '必须无条件转发帧')
  const before = body.slice(0, sendIdx)
  const hookIdx = before.lastIndexOf('frameEffects?.(frame)')
  assert.ok(hookIdx > 0, '副作用必须走模块级 frameEffects 钩子')
  assert.ok(before.slice(Math.max(0, hookIdx - 200), hookIdx).includes('try {'), '副作用必须**单独** try，否则会带走 send')
})

check('UI 控件（输入条）即使在透明像素上也要可交互 【实机 bug 回归】', () => {
  // 真机症状：输入条右侧的「打断」点不到 —— 那里没有角色像素，
  // 而判定只看 alpha 掩码，于是被判成透明 → 穿透。
  const mask = { width: 10, height: 10, data: new Uint8Array(100) } // 全透明
  const uiRects = [{ x: 10, y: 80, w: 100, h: 20 }]
  const base = { mask, uiRects, winWidth: 120, winHeight: 100 }
  const onBar = hitTest({ ...base, x: 50, y: 90 })
  assert.equal(onBar.hitUi, true, '应命中输入条矩形')
  assert.equal(onBar.interactive, true, '输入条上必须可交互，否则「打断」点不到')
  // 输入条**之外**的透明处仍然要穿透（不能为了修它把整窗都变可交互）
  assert.equal(hitTest({ ...base, x: 50, y: 40 }).interactive, false, '透明处仍要保持穿透')
})

check('掩码不透明处可交互；窗口外一律穿透', () => {
  const data = new Uint8Array(100)
  data[5 * 10 + 5] = 255 // 掩码 (5,5) 不透明 → 窗口 (550/100)…见下面映射用例
  const mask = { width: 10, height: 10, data }
  const base = { mask, uiRects: [], winWidth: 100, winHeight: 100 }
  assert.equal(hitTest({ ...base, x: 55, y: 55 }).interactive, true, '不透明像素上可交互')
  assert.equal(hitTest({ ...base, x: 5, y: 5 }).interactive, false, '透明像素上穿透')
  assert.equal(hitTest({ ...base, x: -1, y: 50 }).inWindow, false)
  assert.equal(hitTest({ ...base, x: 120, y: 50 }).interactive, false, '窗口外必须穿透')
})

check('掩码还没到时，UI 控件仍然可交互', () => {
  const uiRects = [{ x: 0, y: 0, w: 50, h: 50 }]
  const base = { mask: null, uiRects, winWidth: 100, winHeight: 100 }
  assert.equal(hitTest({ ...base, x: 25, y: 25 }).interactive, true, '不能因为掩码没到就把输入条也穿透掉')
  assert.equal(hitTest({ ...base, x: 75, y: 75 }).interactive, false)
})

check('掩码取样的坐标映射正确（窗口 200×100 → 掩码 20×10）', () => {
  const data = new Uint8Array(20 * 10)
  data[5 * 20 + 10] = 200 // 掩码 (10,5) 不透明 → 应映射到窗口 (100,50)
  const mask = { width: 20, height: 10, data }
  const base = { mask, uiRects: [], winWidth: 200, winHeight: 100 }
  assert.equal(hitTest({ ...base, x: 100, y: 50 }).u, 10)
  assert.equal(hitTest({ ...base, x: 100, y: 50 }).v, 5)
  assert.equal(hitTest({ ...base, x: 100, y: 50 }).sampled, 200)
  assert.equal(hitTest({ ...base, x: 100, y: 50 }).interactive, true)
  assert.equal(hitTest({ ...base, x: 0, y: 0 }).sampled, 0)
  // 坏矩形（NaN）不能把判定搞崩
  assert.equal(
    hitTest({ ...base, uiRects: [{ x: Number.NaN, y: 0, w: 10, h: 10 }], x: 5, y: 5 }).interactive,
    false,
  )
})

check('insideAnyRect 边界：闭区间', () => {
  const rects = [{ x: 10, y: 10, w: 20, h: 20 }]
  assert.equal(insideAnyRect(rects, 10, 10), true, '左上角算命中')
  assert.equal(insideAnyRect(rects, 30, 30), true, '右下角算命中')
  assert.equal(insideAnyRect(rects, 30.1, 30), false)
  assert.equal(insideAnyRect(null, 10, 10), false, 'rects 不是数组时不能抛')
})

// ── 菜单竖直对齐：从掩码算"她的身体"范围 ────────────────────────────
check('contentBand：按真实构图数据算，身体中心比窗口中心低约 40px', () => {
  // 真实构图（实拍日志）：内容 233×207 / 舞台 260×300，上方留白 87px
  // → 内容竖直范围 87..294。掩码是 150 行对 300px（2px 一行）。
  const maskW = 130
  const maskH = 150
  const data = new Uint8Array(maskW * maskH)
  const topRow = Math.floor(87 / 2) // 43 → 覆盖 86..88
  const bottomRow = Math.ceil(294 / 2) - 1 // 146 → 覆盖 292..294
  for (let v = topRow; v <= bottomRow; v++) for (let u = 0; u < maskW; u++) data[v * maskW + u] = 255

  const band = contentBand(data, maskW, maskH, 300)
  assert.ok(band, '应算出范围')
  assert.equal(band.top, 86)
  assert.equal(band.bottom, 294)
  assert.equal(band.centerY, 190)
  // 菜单要按这个中心对齐：窗口几何中心是 150，身体中心是 190 —— 差 40px
  assert.equal(band.centerY - 300 / 2, 40, '这就是"按窗口居中会偏上 40px"的来源')
})

check('contentBand：空白掩码返回 null；低于阈值的像素不算内容', () => {
  assert.equal(contentBand(null, 10, 10, 300), null, '没有掩码')
  assert.equal(contentBand(new Uint8Array(100), 10, 10, 300), null, '全透明 → null（调用方退回窗口中心）')
  const faint = new Uint8Array(100)
  faint[55] = 10 // 低于默认阈值 24
  assert.equal(contentBand(faint, 10, 10, 300), null, '淡到阈值的像素不算她')
  faint[55] = 200
  assert.ok(contentBand(faint, 10, 10, 300), '超过阈值才算')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[6] SSE 链路自愈（外壳 sse-link.js，真 HTTP 服务端）')

/** 起服务并拿到端口 */
function listenOnce(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}
/** 轮询等待某个条件成立 */
function waitFor(predicate, timeoutMs = 3000, stepMs = 20) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (predicate()) return resolve(true)
      if (Date.now() > deadline) return reject(new Error('等待超时'))
      setTimeout(tick, stepMs)
    }
    tick()
  })
}
const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })

await checkAsync('SSE 回归：服务端**非正常断开**时必须判定掉线 【小绿点常绿 + 永不重连的根因】', async () => {
  // ⚠️ 这条是本项目最隐蔽的一个坑：Node 客户端在连接被非正常断开时
  //    **不发** `res.on('end')`、也**不发** `req.on('error')`。
  //    实测事件序列：res.data → res.aborted → req.close → res.error:ECONNRESET → res.close。
  //    老实现只监听 end/req.error ⇒ 断线后：小绿点常绿、永不重连、状态冻结（"没有思考动作"）。
  const server = http.createServer((req, res) => {
    sseHead(res)
    res.write(': ping\n\n')
    setTimeout(() => {
      try {
        res.socket.destroy()
      } catch {
        /* ignore */
      }
    }, 80)
  })
  const port = await listenOnce(server)
  const links = []
  const link = createSseLink({
    url: `http://127.0.0.1:${port}/events`,
    onLink: (l) => links.push(l),
    log: () => {},
  })
  try {
    await waitFor(() => links.some((l) => l.connected), 3000)
    await waitFor(() => links.some((l) => l.connected === false), 3000)
    assert.ok(
      links.some((l) => l.connected === false),
      '连接已经没了却没人通知 ⇒ 小绿点会一直"已连接"，状态也永远冻结',
    )
  } finally {
    link.close()
    server.close()
  }
})

await checkAsync('SSE 自愈：掉线后必须自动重连（不需要用户重启桌宠）', async () => {
  let conns = 0
  const server = http.createServer((req, res) => {
    conns += 1
    sseHead(res)
    res.write(': ping\n\n')
    if (conns === 1) {
      // 第一条故意掐断；之后的都保持
      setTimeout(() => {
        try {
          res.socket.destroy()
        } catch {
          /* ignore */
        }
      }, 60)
    }
  })
  const port = await listenOnce(server)
  const links = []
  const link = createSseLink({
    url: `http://127.0.0.1:${port}/events`,
    onLink: (l) => links.push(l),
    log: () => {},
  })
  try {
    await waitFor(() => links.filter((l) => l.connected).length >= 2, 6000)
    assert.ok(links.filter((l) => l.connected).length >= 2, `掉线后应自动重连，实际只有 ${links.filter((l) => l.connected).length} 次连接`)
    assert.equal(link.connected, true, '重连后应处于已连接')
  } finally {
    link.close()
    server.close()
  }
})

await checkAsync('SSE 初始就连不上时**也要通知一次**（DSH 换端口后，主进程靠这个通知触发重新发现）', async () => {
  // 假 httpGet：立刻 error（模拟端口上根本没服务）
  const fakeGet = () => {
    const req = new EventEmitter()
    req.destroy = () => {}
    setTimeout(() => req.emit('error', new Error('ECONNREFUSED selftest')), 10)
    return req
  }
  const links = []
  const link = createSseLink({
    url: 'http://127.0.0.1:1/events',
    onLink: (l) => links.push(l),
    log: () => {},
    httpGet: fakeGet,
  })
  try {
    await waitFor(() => links.length > 0, 1500)
    assert.equal(links[0].connected, false, '初始连不上必须报 connected:false（否则主进程永远不知道要换地址）')
    // 只报第一次：重试失败不再刷屏
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(links.length, 1, `初始失败只该通知一次，实际 ${links.length} 次`)
  } finally {
    link.close()
  }
})

await checkAsync('SSE 看门狗：**心跳静默**超阈值也要判定掉线（半开连接唯一能抓住的手段）', async () => {
  // 服务端接受连接、发一次 ping，然后**永远沉默**（模拟半开：socket 不断但没数据）
  const server = http.createServer((req, res) => {
    sseHead(res)
    res.write(': ping\n\n')
  })
  const port = await listenOnce(server)
  const links = []
  const link = createSseLink({
    url: `http://127.0.0.1:${port}/events`,
    silenceMs: 250, // 自测里把阈值调小，免得等 45s
    watchIntervalMs: 40,
    onLink: (l) => links.push(l),
    log: () => {},
  })
  try {
    await waitFor(() => links.some((l) => l.connected), 2000)
    await waitFor(() => links.some((l) => l.connected === false), 3000)
    assert.ok(links.some((l) => l.connected === false), '静默超过阈值必须判定掉线')
  } finally {
    link.close()
    server.close()
  }
})

await checkAsync('SSE 帧解析：`data:` 帧照常送达，`: ping` 注释行不能干扰', async () => {
  const server = http.createServer((req, res) => {
    sseHead(res)
    res.write(': ping\n\n')
    res.write('data: {"type":"state","state":"running"}\n\n')
    res.write(': ping\n\n')
    res.write('data: {"type":"notice","text":"hi"}\n\n')
  })
  const port = await listenOnce(server)
  const frames = []
  const link = createSseLink({
    url: `http://127.0.0.1:${port}/events`,
    onFrame: (f) => frames.push(f),
    onLink: () => {},
    log: () => {},
  })
  try {
    await waitFor(() => frames.length >= 2, 3000)
    assert.deepEqual(
      frames.map((f) => f.type),
      ['state', 'notice'],
      `注释/心跳行不该被当成帧：${JSON.stringify(frames)}`,
    )
    assert.equal(frames[0].state, 'running')
  } finally {
    link.close()
    server.close()
  }
})

await checkAsync('SSE 连不上时不能谎报"已连接"', async () => {
  const links = []
  // 端口 1 必然连不上
  const link = createSseLink({
    url: 'http://127.0.0.1:1/events',
    onLink: (l) => links.push(l),
    log: () => {},
  })
  try {
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(!links.some((l) => l.connected), '连不上却报了 connected:true')
  } finally {
    link.close()
  }
})

// ─────────────────────────────────────────────────────────────
console.log('\n[7] 一键安装与打包（纯逻辑）')

/**
 * 自测用的 CRC32 —— **故意不复用被测代码里的实现**，否则等于让代码自己证明自己。
 * 独立写一遍才能验出"写 zip 时 CRC 填错"这类问题。
 */
function zipCrc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

/** 一份贴近真实的 profile patch 样本（含注释 + 其他插件行） */
const SAMPLE_PATCH = `# Your patch layer for this dsh profile, applied after every bundle layer:
- id: ui-chat
  name: "@deepseek-ai/dsh-client-ui-chat"
  config:
    transcriptView: standard

- insert:
    - id: some-other-plugin
      name: '@local/other'
`

check('patch 改写：幂等（连加两次只多一段）', () => {
  const once = addPluginRow(SAMPLE_PATCH, { pluginEntry: 'C:/x/packages/pet-plugin/index.js', config: { pathPrefix: '/xilian-pet' } })
  assert.equal(once.changed, true, '第一次应当有改动')
  const twice = addPluginRow(once.text, { pluginEntry: 'C:/x/packages/pet-plugin/index.js' })
  assert.equal(twice.changed, false, '第二次不该再追加')
  assert.equal(twice.text, once.text, '第二次应原样返回')
  assert.equal(once.text.split('id: xilian-pet').length - 1, 1, 'xilian-pet 行只应出现一次')
})

check('patch 改写：不破坏原有内容，缩进符合 Loader 方言', () => {
  const { text } = addPluginRow(SAMPLE_PATCH, { pluginEntry: 'C:/x/p/index.js', config: { pathPrefix: '/xilian-pet', captureRawShapes: 20 } })
  assert.ok(text.startsWith(SAMPLE_PATCH), '原有内容必须原样保留在开头')
  assert.match(
    text,
    /\n- insert:\n {4}- id: xilian-pet\n {6}name: 'C:\/x\/p\/index\.js'\n {6}config:\n {8}pathPrefix: '\/xilian-pet'\n {8}captureRawShapes: 20\n$/,
    `产出的 YAML 形状不对：\n${text.slice(-260)}`,
  )
})

check('patch 改写：末尾没有换行时也要正确分隔', () => {
  const noNewline = SAMPLE_PATCH.trimEnd()
  const { text } = addPluginRow(noNewline, { pluginEntry: 'C:/p/index.js' })
  assert.ok(text.includes('\n\n- insert:'), '缺少空行分隔会让 YAML 黏在一起')
  assert.ok(text.startsWith(noNewline), '原有内容仍要完整保留')
})

check('patch 改写：缺 pluginEntry 要大声报错（而不是写出半截 YAML）', () => {
  assert.throws(() => pluginRowSnippet({}), /pluginEntry/)
  assert.throws(() => pluginRowSnippet({ pluginEntry: '' }), /pluginEntry/)
})

check('patch 识别：能认出 patch，不把无关文本当 patch', () => {
  assert.equal(looksLikeProfilePatch(SAMPLE_PATCH), true)
  assert.equal(looksLikeProfilePatch('- id: a\n'), true)
  assert.equal(looksLikeProfilePatch('hello world'), false)
  assert.equal(looksLikeProfilePatch(''), false)
})

check('拖拽看门狗：只在"超时未续期"时复位', () => {
  const base = { draggingNow: true, lastAt: 1000, now: 3000, staleMs: 6000 }
  assert.equal(draggingExpired(base), false, '未超时不该复位')
  assert.equal(draggingExpired({ ...base, now: 7000 }), false, '正好等于阈值不该复位（用 > 判）')
  assert.equal(draggingExpired({ ...base, now: 7001 }), true, '超过阈值必须复位')
  assert.equal(draggingExpired({ ...base, draggingNow: false }), false, '不在拖拽态就无事发生')
  assert.equal(draggingExpired({ ...base, lastAt: 0 }), false, '没记到时间戳时别误伤刚按下的拖拽')
  assert.equal(draggingExpired({ ...base, lastAt: NaN }), false)
  assert.equal(draggingExpired({ ...base, now: NaN }), false)
})

check('拖拽看门狗：阈值必须远大于渲染端的续期间隔（否则正常拖拽会被误复位）', () => {
  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const petSrc = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  const stale = Number(mainSrc.match(/const DRAG_STALE_MS = (\d+)/)?.[1])
  const renew = Number(petSrc.match(/setInterval\(\(\) => \{[\s\S]*?\}, (\d+)\)/)?.[1])
  assert.ok(Number.isFinite(stale), 'main.js 里应有 DRAG_STALE_MS')
  assert.ok(Number.isFinite(renew), 'pet.js 里应能找到续期间隔（setInterval 的第二个参数）')
  assert.ok(stale >= renew * 2, `看门狗阈值(${stale}ms)至少要是续期间隔(${renew}ms)的 2 倍`)
})

check('发行包清单：vendor 必须收（它是 gitignore 掉但发行必需的）', () => {
  for (const rel of ['packages/pet-shell/renderer/vendor/pixi.min.js', 'packages/pet-shell/renderer/vendor/live2dcubismcore.min.js']) {
    assert.equal(shouldInclude(rel, {}), true, `${rel} 必须进包，否则朋友要跑 pnpm`)
  }
})

check('发行包清单：开发产物与机器相关内容一律不收', () => {
  const excluded = [
    '.git/config',
    'node_modules/electron/package.json',
    'packages/pet-shell/.state/pet.log',
    '.audit/report.md',
    '.cache/electron/x.zip',
    '.pnpm-store/x',
    'dist/x.7z',
    'chajian/环境体检报告.md',
    'docs/screenshots/peak-0.png',
  ]
  for (const rel of excluded) {
    assert.equal(shouldInclude(rel, {}), false, `${rel} 不该进包`)
  }
})

check('发行包清单：第三方素材与模型按开关收', () => {
  for (const rel of ['3597924035_Cyrene昔涟前瞻小人桌宠.wpk', 'Cyrene.zip', 'packages/x.bak']) {
    assert.equal(shouldInclude(rel, { withModel: true }), false, `${rel} 永远不该进包`)
  }
  assert.equal(shouldInclude('assets/live2d/Cyrene/Cyrene.moc3', {}), false)
  assert.equal(shouldInclude('assets/live2d/Cyrene/Cyrene.moc3', { withModel: true }), true)
  assert.equal(shouldInclude('node_modules/electron/dist/electron.exe', {}), false)
  assert.equal(shouldInclude('node_modules/electron/dist/electron.exe', { withElectron: true }), true)
  assert.equal(shouldInclude('node_modules/pixi.js/dist/pixi.min.js', { withElectron: true }), false, '--with-electron 不该把整个 node_modules 放进来')
})

check('发行包必需清单：列出的文件**真的都在仓库里**', () => {
  for (const rel of requiredInRelease({ withModel: true })) {
    assert.ok(existsSync(new URL(`../${rel}`, import.meta.url)), `发行包必需文件缺失：${rel}`)
  }
})

check('发行包遍历：`--with-electron` 必须真的**进得去** node_modules', () => {
  // ⚠️ 这条正是补上一个真 bug 的：只测 shouldInclude 是**不够的** ——
  //    遍历时用「合成子路径」判断要不要进目录，`node_modules` 会在那一层被剪掉，
  //    于是 --with-electron 静默失效（完整版打出来和精简版一样大：88 文件 / 1.71 MB）。
  assert.equal(shouldDescend('node_modules', { withElectron: true }), true, '开了 --with-electron 就必须进 node_modules')
  assert.equal(shouldDescend('node_modules', {}), false, '没开就别进（那里有 40 万个文件）')
  assert.equal(shouldDescend('node_modules/electron', { withElectron: true }), true)
  assert.equal(shouldDescend('node_modules/pixi.js', { withElectron: true }), false, '只放 electron，别把整个 node_modules 装进去')
  assert.equal(shouldDescend('node_modules/electron/dist', { withElectron: true }), true)
  // 模型同理：目录层也要放行
  assert.equal(shouldDescend('assets/live2d', { withModel: true }), true)
  assert.equal(shouldDescend('assets/live2d', {}), false, '没开 --with-model 就别进（第三方素材）')
  // vendor 永远要进
  assert.equal(shouldDescend('packages/pet-shell/renderer/vendor', {}), true)
  // 常规排除仍然生效
  for (const dir of ['.git', '.audit', '.cache', '.state', 'dist', 'chajian', 'docs/screenshots']) {
    assert.equal(shouldDescend(dir, { withModel: true, withElectron: true }), false, `${dir} 不该进`)
  }
})

check('发行包遍历：对**真实仓库**跑一遍，开关行为要符合预期', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const slim = collectReleaseFiles(root, {})
  const withModel = collectReleaseFiles(root, { withModel: true })
  const withElectron = collectReleaseFiles(root, { withElectron: true })

  // 基线：必需文件在
  for (const rel of requiredInRelease({})) {
    assert.ok(slim.includes(rel), `精简版少了 ${rel}`)
  }
  // 开关确实改变内容
  assert.ok(!slim.some((r) => r.startsWith('assets/live2d/')), '精简版不该含模型')
  assert.ok(withModel.some((r) => r.startsWith('assets/live2d/')), '--with-model 应含模型')
  assert.ok(
    withElectron.includes('node_modules/electron/dist/electron.exe') ||
      withElectron.some((r) => r.startsWith('node_modules/electron/')),
    '--with-electron 必须真的收进 Electron（这条会抓住"遍历层剪枝"那个 bug）',
  )
  // 而且不能顺手把整个 node_modules 装进去
  assert.ok(
    !withElectron.some((r) => r.startsWith('node_modules/') && !r.startsWith('node_modules/electron/')),
    '--with-electron 不该收 node_modules 下 electron 以外的东西',
  )
  // 精简版绝不含任何 node_modules
  assert.ok(!slim.some((r) => r.startsWith('node_modules/')), '精简版不该含 node_modules')
})

check('zip 写入器：条目名必须是正斜杠 + UTF-8 标志（Windows 那两个 API 会写成反斜杠）', () => {
  // ⚠️ 这条是踩出来的：`Compress-Archive` 与 `ZipFile.CreateFromDirectory` 在 Windows 上
  //    把条目名写成 `xilian-pet\安装.cmd`（反斜杠）。ZIP 规范要求 `/`，
  //    7-Zip / macOS / WSL 可能因此解出一个叫 `xilian-pet\安装.cmd` 的怪文件。
  const zip = writeZipToBuffer([
    { name: 'pkg/安装.cmd', data: Buffer.from('@echo off\n', 'utf8') },
    { name: 'pkg/sub/a.txt', data: Buffer.from('hello', 'utf8') },
  ])
  // 按**字节**找：zip 里是二进制，用 toString 解码再 includes 会自己坑自己（踩过）
  assert.ok(zip.includes(Buffer.from('pkg/安装.cmd', 'utf8')), '中文名条目要按 UTF-8 写进 zip')
  assert.ok(!zip.includes(Buffer.from('pkg\\安装.cmd', 'utf8')), '绝不能用反斜杠分隔')
  assert.ok(zip.includes(Buffer.from('pkg/sub/a.txt', 'utf8')), '子目录也要正斜杠')
  assert.equal(zip.readUInt16LE(6) & 0x0800, 0x0800, '通用标志位要置 UTF-8 位（bit 11）')

  // 用一个**独立写的小解析器**把内容解回来（不假设条目顺序：写入器会先写目录条目）
  const entries = []
  let pos = 0
  while (pos + 30 <= zip.length && zip.readUInt32LE(pos) === 0x04034b50) {
    const method = zip.readUInt16LE(pos + 8)
    const crc = zip.readUInt32LE(pos + 14)
    const compSize = zip.readUInt32LE(pos + 18)
    const rawSize = zip.readUInt32LE(pos + 22)
    const nameLen = zip.readUInt16LE(pos + 26)
    const extraLen = zip.readUInt16LE(pos + 28)
    const name = zip.toString('utf8', pos + 30, pos + 30 + nameLen)
    const dataStart = pos + 30 + nameLen + extraLen
    entries.push({ name, method, crc, rawSize, body: zip.subarray(dataStart, dataStart + compSize) })
    pos = dataStart + compSize
  }
  const target = entries.find((e) => e.name === 'pkg/安装.cmd')
  assert.ok(target, `应能按名字找到条目；实际有：${entries.map((e) => e.name).join(', ')}`)
  const raw = target.method === 8 ? inflateRawSync(target.body) : target.body
  assert.equal(raw.toString('utf8'), '@echo off\n', '内容要能解回来')
  assert.equal(raw.length, target.rawSize, '未压缩长度要对得上')
  assert.equal(target.crc, zipCrc32(raw), 'CRC32 要对得上')
})

check('zip 写入器：目录条目齐全（不依赖解压工具隐式建目录）', () => {
  const zip = writeZipToBuffer([{ name: 'pkg/a/b/c.txt', data: Buffer.from('x') }])
  for (const dir of ['pkg/', 'pkg/a/', 'pkg/a/b/']) {
    assert.ok(zip.includes(Buffer.from(dir, 'utf8')), `缺少目录条目 ${dir}`)
  }
})

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/**
 * 仓库根的**全部** `.cmd` —— 自动发现，不硬编码清单。
 * 为什么：实测教育过一次 —— 当初只给 `安装.cmd` 加了"找包内便携 Node"的检查，
 * 忘了 `start-pet.cmd`，于是在"什么都没有"的机器上装完**启动不起来**。
 * 自动发现之后，将来新增的 `.cmd` 会被下面几条护栏自动覆盖。
 */
const rootCmdFiles = readdirSync(repoRoot)
  .filter((name) => name.toLowerCase().endsWith('.cmd'))
  .sort()

/** 所有 .cmd（含 tools/ 下的共享脚本）—— 纯 ASCII / 注释里不能有 `>` 这两条要全覆盖 */
const cmdFilesForSafety = [...rootCmdFiles, 'tools/find-node.cmd']

check('`.cmd` 护栏覆盖仓库根的全部脚本（自动发现，不是硬编码清单）', () => {
  for (const rel of ['安装.cmd', 'start-pet.cmd', '检查更新.cmd']) {
    assert.ok(rootCmdFiles.includes(rel), `没发现 ${rel} —— 自动发现坏了，下面几条护栏会静默跳过它`)
  }
  assert.ok(rootCmdFiles.length >= 3, `只发现 ${rootCmdFiles.length} 个 .cmd，像是发现逻辑坏了`)
})

check('`.cmd` 必须纯 ASCII —— 注释也算（cmd.exe 按 GBK 解析，中文会变成乱码"命令"）', () => {
  // ⚠️ 这条是踩出来的：我在安装脚本里写了中文注释，cmd 把 UTF-8 字节按 GBK 解析，
  //    结果屏幕上冒出 `'串（实测踩过：屏幕打出' is not recognized as an internal
  //    or external command` 这种鬼东西 —— 而脚本本身还"看起来"能跑。
  for (const rel of cmdFilesForSafety) {
    const bytes = readFileSync(new URL(`../${rel}`, import.meta.url))
    const bad = []
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] > 0x7f) bad.push(`${i}:0x${bytes[i].toString(16)}`)
      if (bad.length >= 5) break
    }
    assert.equal(bad.length, 0, `${rel} 含非 ASCII 字节（${bad.join(', ')}）—— 注释也要写英文`)
  }
})

check('发行包清单：安装脚本的日志不该跟着发行包走', () => {
  // 这两个文件是 setup.mjs / 安装.cmd 每次运行时重写的，进了包会让下一批测试者
  // 看到上一批人的日志（也白涨体积）
  for (const rel of ['setup-log.txt', 'install-log.txt']) {
    assert.equal(shouldInclude(rel, { withModel: true }), false, `${rel} 不该进包`)
  }
})

check('发行包：便携 Node 的源在 .cache、包内名字必须是 node/（两者不能混）', () => {
  // 为什么单独一条：node.exe 的来源（.cache，不进 git）和它在包内的位置（node/，
  // 安装脚本按 "%~dp0node\node.exe" 找它）**故意不同** —— 这条约定错了，
  // 朋友会拿到一个"包里明明有 node.exe 但脚本找不到"的版本。
  const files = nodeRuntimeFiles('/repo')
  assert.deepEqual(
    files.map((f) => f.name),
    ['node/node.exe', 'node/LICENSE'],
    '包内路径必须是 node/xxx',
  )
  for (const f of files) {
    assert.ok(f.src.includes('.cache'), `${f.name} 的源应在 .cache 里（不该进 git、也不该被遍历收进包）`)
  }
  assert.ok(requiredInRelease({ withNode: true }).includes('node/node.exe'), 'withNode 时必需清单要含 node/node.exe')
  assert.ok(!requiredInRelease({}).includes('node/node.exe'), '不开 --with-node 时不该要求它')
})

check('Node 探测**只有一处实现**，三个入口都 call 它（以前三份拷贝，已经漏过一次）', () => {
  // 历史教训：以前 安装.cmd / start-pet.cmd 各抄了一份探测逻辑，
  // 给一个加了"找包内 Node"、忘了另一个 → 在"什么都没有"的机器上装完**启动不起来**。
  for (const rel of rootCmdFiles) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
    assert.ok(
      src.includes('call "%~dp0tools\\find-node.cmd"'),
      `${rel} 必须 call 共享的 tools/find-node.cmd`,
    )
    // 目录扫描（for /d）属于探测逻辑，只准出现在 find-node.cmd 里
    assert.ok(
      !/for \/d %%D in/.test(src),
      `${rel} 里还有内联的目录扫描 —— 探测逻辑必须集中在 tools/find-node.cmd`,
    )
  }
  const finder = readFileSync(new URL('../tools/find-node.cmd', import.meta.url), 'utf8')
  for (const [needle, why] of [
    ['node\\node.exe', '包内便携 Node（零前置版的关键）'],
    ['dsh-runtimes', 'DSH home 下解包的运行时'],
    ['InstallLocation', 'DSH 安装目录 —— 2026-10-06 实测：机器上 DSH 装着且在跑，但 home 里没有运行时，Node 在安装目录'],
    ['$PATH:N', 'PATH 兜底'],
  ]) {
    assert.ok(finder.includes(needle), `find-node.cmd 缺少 ${needle}（${why}）`)
  }
  // 靠 set 把 PET_NODE 交给调用方 —— 一旦 setlocal，变量就传不回去了
  assert.ok(!/^\s*setlocal/mi.test(finder), 'find-node.cmd 不能 setlocal，否则 PET_NODE 传不回调用方')
})

check('`.cmd` 的注释里不能出现 `>`（cmd 会先做重定向，凭空造出文件）', () => {
  // ⚠️ 实测：`rem    -> keeps the launcher working...` 在运行后于**当前目录**
  //    留下一个名为 `keeps` 的空文件 —— 因为重定向在 rem 执行之前就被处理了。
  //    写 `rem a -> b` 这种箭头注释非常自然，所以必须用测试挡住。
  //    （写这条护栏时我自己就在 find-node.cmd 的注释里写了 `<install>` 被抓过一次。）
  for (const rel of cmdFilesForSafety) {
    const lines = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (/^\s*rem\b/i.test(line)) {
        assert.ok(!line.includes('>'), `${rel}:${index + 1} 注释里有 ">"，会造出文件：${line.trim()}`)
      }
    })
  }
})

check('`.cmd` 的 echo 行里括号必须转义成 ^( ^)（在 if 块里裸括号会截断语句）', () => {
  // ⚠️ 同一个会话里踩到的第三个 .cmd 解析坑：我在 `if not defined PET_TEE (` 块里写了
  //    `echo ... (in this folder) ...` —— 那个 `)` 被当成块的结束符，后面整段崩掉，
  //    报的是 `and was unexpected at this time.`
  //    括号在 echo 里是常见内容，所以必须挡住：允许 `^(` `^)`，裸的一律拦。
  for (const rel of cmdFilesForSafety) {
    const lines = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (!/^\s*echo\b/i.test(line)) return
      const withoutEscaped = line.replace(/\^\(/g, '').replace(/\^\)/g, '')
      assert.ok(
        !/[()]/.test(withoutEscaped),
        `${rel}:${index + 1} 的 echo 里有未转义的括号（要写 ^( ^) ）：${line.trim()}`,
      )
    })
  }
})

check('在压缩包里直接双击运行 → 必须被识别出来，并用人话说明怎么修', () => {
  // 实机踩到（2026-10-06）：朋友在 zip 的浏览视图里直接双击 start-pet.cmd，
  // Windows 只把那一个文件解到 %TEMP%\GUID_name.zip.HEX\ 再运行，于是：
  //   Error: Cannot find module '...\Temp\...zip.8ff\xilian-pet\packages\...\launch.mjs'
  // 这是公开分发时**最可能大量发生**的用户错误，必须给一句人话而不是 Node 堆栈。
  const finder = readFileSync(new URL('../tools/find-node.cmd', import.meta.url), 'utf8')
  assert.match(finder, /PET_ZIP_RUN/, 'find-node.cmd 要检测"在压缩包里运行"')
  assert.ok(finder.includes('/c:".zip"'), '检测依据之一是路径里带 .zip')
  assert.ok(
    finder.includes('/c:"\\Temp"'),
    '还必须同时命中 \\Temp（注意**不能**带尾部反斜杠 —— 它会把引号转义掉）',
  )
  for (const rel of rootCmdFiles) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
    assert.ok(src.includes('PET_ZIP_RUN'), `${rel} 必须在 call 之后检查 PET_ZIP_RUN 并中止`)
  }
  // 中文提示靠 base64 承载（.cmd 必须纯 ASCII）—— 顺手解回来确认它没被写坏
  const encoded = /Buffer\.from\('([A-Za-z0-9+/=]{40,})','base64'\)/.exec(finder)?.[1]
  assert.ok(encoded, '应能从 find-node.cmd 里取出那段 base64 提示')
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  assert.match(decoded, /压缩包/, '中文提示要提到"压缩包"')
  assert.match(decoded, /解压缩/, '要告诉用户去"全部解压缩"')
})

check('发布：要上传的文件**只从 versions.json 来**（zip + 它的 .sha256），脏数据不造鬼文件', () => {
  // 单一真相源。手工再写一份文件清单，迟早会"发了 A、清单写 B"（吃过亏）。
  assert.deepEqual(
    releaseAssetFiles({ assets: [{ file: 'a.zip' }, { file: 'b.zip' }] }),
    ['a.zip', 'a.zip.sha256', 'b.zip', 'b.zip.sha256'],
  )
  assert.deepEqual(releaseAssetFiles({}), [])
  assert.deepEqual(releaseAssetFiles(null), [])
  // 脏数据必须跳过，而不是拼出 undefined.sha256 然后上传失败
  assert.deepEqual(releaseAssetFiles({ assets: [{}, { file: '' }, { file: '  ' }, { file: 'ok.zip' }] }), [
    'ok.zip',
    'ok.zip.sha256',
  ])
  // 跨版本过滤：manifest 保留历史版本条目时，发布当前 latest 绝不误上传旧版本文件
  assert.deepEqual(
    releaseAssetFiles({
      latest: '0.4.0',
      assets: [
        { version: '0.3.1', file: 'old.zip' },
        { version: '0.4.0', file: 'new.zip' },
        { version: '0.4.0', file: 'theme.zip' },
      ],
    }),
    ['new.zip', 'new.zip.sha256', 'theme.zip', 'theme.zip.sha256'],
  )
})

check('发布：tag 与 Release 标题的约定', () => {
  assert.equal(releaseTag({ latest: '0.1.0' }), 'v0.1.0')
  assert.equal(releaseTag({}), 'v0.0.0', '清单缺 latest 也不能拼出 "vundefined"')
  const payload = releasePayload({ tag: 'v0.1.0', notesText: '# 昔涟桌宠 v0.1.0\n\n正文\n' })
  assert.equal(payload.name, '昔涟桌宠 v0.1.0', '标题取说明第一行并去掉 #')
  assert.equal(payload.body, '# 昔涟桌宠 v0.1.0\n\n正文\n', '说明正文原样发出')
  assert.equal(payload.tag_name, 'v0.1.0')
  assert.equal(payload.draft, false)
  assert.equal(payload.prerelease, false)
  // 说明为空/只有空行 → 回退到 tag，绝不发一个没名字的 Release
  assert.equal(releasePayload({ tag: 'v9', notesText: '' }).name, 'v9')
  assert.equal(releasePayload({ tag: 'v9', notesText: '\n  \n' }).name, 'v9')
  // URL：资产走 uploads.github.com（不是 api.github.com），文件名要转义
  assert.match(assetUploadUrl(7, 'a b.zip'), /^https:\/\/uploads\.github\.com\/repos\/.+\/releases\/7\/assets\?name=a%20b\.zip$/)
  assert.match(releaseByTagUrl('v0.1.0'), /\/releases\/tags\/v0\.1\.0$/)
  assert.match(releaseApiUrl(7), /\/releases\/7$/)
})

check('发布：说明改了要能**同步到已发布的 Release**（否则只能上网页手改）', () => {
  assert.equal(needsBodySync('# 新\n', '# 新'), false, '只差尾随换行不算变（否则每次跑都 PATCH 一次）')
  assert.equal(needsBodySync('# 旧', '# 新'), true)
  assert.equal(needsBodySync(null, '# 新'), true, '远端本来没正文 → 要同步')
  assert.equal(needsBodySync('# 新', null), true, '本地说明为空 → 也要同步')
})

check('发布：Release 上「清单里已没有的旧资产」要摘掉（与本地清理同一条白名单）', () => {
  // 重打一版之后，Release 上旧的还挂着 → 同一形态两个包，用户不知道该下哪个。
  const remote = [
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip', // ← 旧，该摘
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip.sha256', // ← 旧，该摘
    'xilian-pet-v0.1.0-slim-model-20261006-2100.zip',
    'xilian-pet-v0.1.0-full-model-20261006-2100.zip',
    'screenshot.png', // 手工挂上去的 → 绝不碰
  ]
  const keep = [
    'xilian-pet-v0.1.0-slim-model-20261006-2100.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-2100.zip.sha256',
    'xilian-pet-v0.1.0-full-model-20261006-2100.zip',
  ]
  assert.deepEqual(staleReleaseAssets(remote, keep), [
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip.sha256',
  ])
  // 拿不准就不动线上的东西
  assert.deepEqual(staleReleaseAssets(remote, []), [])
  assert.deepEqual(staleReleaseAssets(remote, null), [])
  // 白名单：不是我们格式的一律不返回
  assert.deepEqual(staleReleaseAssets(['screenshot.png', 'notes.txt', 'xilian-pet.zip'], keep), [])
  assert.deepEqual(staleReleaseAssets(null, keep), [])
})

check('发布脚本：token 不出屏、幂等、传完回读核对、不用 process.exit', () => {
  const src = readFileSync(new URL('../tools/publish-release.mjs', import.meta.url), 'utf8')
  // token 只从环境读，且**值**从不进输出（打"token : 环境变量"这种标签没关系）
  assert.ok(src.includes('GITHUB_TOKEN'), '要支持 GITHUB_TOKEN 环境变量')
  assert.ok(
    !/console\.(log|error)\([^)]*(\$\{\s*token\s*\}|[+]\s*token\b|\btoken\s*[+])/.test(src),
    '不许把 token 的**值**打进输出（插值/拼接都不行）',
  )
  // 幂等：Release 复用 + 已传资产跳过（156 MB 传一半断了要能重跑）
  assert.ok(src.includes('已存在 Release') && src.includes('跳过（远端已有）'), '要幂等')
  assert.ok(src.includes('createReadStream') && src.includes('duplex'), '大文件要流式上传，别整个读进内存')
  // 传完必须回读核对大小
  assert.ok(src.includes('远端资产核对'), '传完要回读核对，不能只信"上传成功"')
  // 摘旧资产必须在**核对通过之后**（万一这次没传上去，旧的那份还得留着兜底）
  assert.ok(src.includes('staleReleaseAssets') && src.includes('assetApiUrl'), '要能摘掉 Release 上清单里没有的旧资产')
  // ⚠️ 锚点要选**只出现在代码块里的字符串**：直接搜函数名会先命中顶部的 import，
  //    于是这条顺序断言永远"通过"或永远失败（我第一版就是这么写的 ✗）。
  const verifyAt = src.indexOf('\\n远端资产核对：')
  const pruneAt = src.indexOf('摘掉 Release 上清单里已没有的旧资产')
  assert.ok(verifyAt > 0 && pruneAt > 0, '两个锚点都要能找到')
  assert.ok(
    verifyAt < pruneAt,
    '顺序必须是"先核对、后删旧资产" —— 反过来会在上传没成功时把唯一可用的一份删掉',
  )
  // ⚠️ 2026-10-06 的教训：process.exit() 在 fetch/定时器未收尾时强退会撞 libuv 断言
  const codeOnly = src
    .split('\n')
    .filter((one) => !/^\s*(\/\/|\*|\/\*)/.test(one))
    .join('\n')
  assert.ok(!/process\.exit\(/.test(codeOnly), '不要用 process.exit() —— 用 process.exitCode')
  assert.ok(src.includes("from './lib/release-publish.mjs'"), '纯逻辑要在 lib 里（可自测）')
})

check('清旧包：**白名单** —— 只删同形态的旧产物，绝不碰其它文件', () => {
  // 2026-10-06 的教训：上一版清理用的是"不在保留列表里就删"，于是把
  // `dist-release/RELEASE-NOTES.md` 一起扫掉了 ✗。现在只认
  // `<前缀>-<形态>-<时间戳>.zip(.sha256)` 这一种格式，其它文件一律不动。
  const names = [
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip.sha256',
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip', // ← 该删
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip.sha256', // ← 该删
    'xilian-pet-v0.1.0-full-model-20261006-1901.zip', // 别的形态 → 不动
    'xilian-pet-v0.1.0-full-model-20261006-1901.zip.sha256',
    'RELEASE-NOTES.md', // ← 上次被误删的那个
    'versions.json',
    'xilian-pet.zip', // 老的手打名，不匹配就不动（要删得用 --prune-only 或手工）
    'notes.txt',
  ]
  const keep = [
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip.sha256',
  ]
  assert.deepEqual(staleReleaseArtifacts(names, { keepNames: keep, flavor: 'slim-model' }), [
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip.sha256',
  ])
  // 白名单：不是我们格式的一律不返回
  assert.deepEqual(
    staleReleaseArtifacts(['RELEASE-NOTES.md', 'a.zip', 'xilian-pet.zip'], { keepNames: keep, flavor: 'slim-model' }),
    [],
  )
  // 保守规则 ①：keepNames 为空 → 一个都不删（否则会把该形态全删光）
  assert.deepEqual(staleReleaseArtifacts(names, { keepNames: [], flavor: 'slim-model' }), [])
  // 保守规则 ②：keepNames 里的文件一个都不在目录里（目录不对 / 打包没成功）→ 一个都不删
  assert.deepEqual(
    staleReleaseArtifacts(names, {
      keepNames: ['xilian-pet-v9-slim-model-20260101-0000.zip'],
      flavor: 'slim-model',
    }),
    [],
  )
  assert.deepEqual(staleReleaseArtifacts(names, { flavor: 'slim-model' }), [], '缺 keepNames 同样不删')
  assert.deepEqual(staleReleaseArtifacts(null, { keepNames: keep, flavor: 'slim-model' }), [])
})

check('清旧包：--prune-only 的「每种形态留最新一份」', () => {
  const names = [
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip.sha256',
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1901.zip.sha256',
    'xilian-pet-v0.1.0-full-model-20261006-1601.zip',
    'xilian-pet-v0.1.0-full-model-20261006-1901.zip',
    'RELEASE-NOTES.md',
  ]
  assert.deepEqual(staleByFlavor(names), [
    'xilian-pet-v0.1.0-full-model-20261006-1601.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip',
    'xilian-pet-v0.1.0-slim-model-20261006-1817.zip.sha256',
  ])
  // 一个我们的产物都没有 → 什么都不删（目录里可能全是别的东西）
  assert.deepEqual(staleByFlavor(['RELEASE-NOTES.md', 'xilian-pet.zip']), [])
  assert.deepEqual(staleByFlavor([]), [])
  assert.deepEqual(staleByFlavor(null), [])
})

check('打包脚本：默认顺手清同形态旧包（走白名单 lib），并留了开关', () => {
  const src = readFileSync(new URL('../tools/package-release.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes('staleReleaseArtifacts'), '打完包要走白名单清理')
  assert.ok(src.includes('staleByFlavor'), '--prune-only 要能只收拾目录')
  assert.ok(src.includes('--no-prune'), '要留「保留历史版本」的开关')
  assert.ok(src.includes('--prune-only'), '要能只收拾目录而不打包')
})

check('拖拽链路：移动要续期 + 复位要通知渲染端 + 失焦复位必须有条件', () => {
  // ⚠️ 这三条都是用户实机报出来的（"一开始能拖，后面突然拖不动了"）。
  //    链条：失焦或定时器断档 → 看门狗复位 draggingNow → 主进程恢复"按掩码判穿透"
  //    → 窗口不再收鼠标事件 → 拖拽**静默死掉**；而渲染端还停在 dragging=true。
  //    只测 `draggingExpired` 是抓不到这些的（那是纯函数层，bug 在接线层）。
  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const preSrc = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  const petSrc = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')

  const moveBlock = mainSrc.match(/ipcMain\.on\('pet:move-by'[\s\S]*?\n {2}\}\)/)
  assert.ok(moveBlock, '应能定位 pet:move-by 处理器')
  assert.match(moveBlock[0], /renewDrag\(\)/, 'pet:move-by 里必须续期，否则拖拽只能靠 2s 定时器续命')

  const blurBlock = mainSrc.match(/win\.on\('blur'[\s\S]*?\n {2}\}\)/)
  assert.ok(blurBlock, '应能定位 blur 处理器')
  assert.match(blurBlock[0], /DRAG_BLUR_GRACE_MS/, '失焦复位必须先确认"确实没人续期"，不能无条件复位')

  assert.ok(mainSrc.includes("send('pet:drag-cancel'"), 'main.js 复位时要发 pet:drag-cancel')
  // ⚠️ 名字必须完全一致：渲染端调的是 `api.onDragCancel?.(…)`，
  //    可选链会让"preload 没暴露 / 名字写错"**静默失效** —— 修了等于没修。
  assert.match(preSrc, /onDragCancel\s*:/, 'preload 必须以 onDragCancel 这个名字暴露（渲染端就是这么调的）')
  assert.ok(petSrc.includes('onDragCancel'), '渲染端要订阅 onDragCancel 并清零 dragging')

  const stale = Number(mainSrc.match(/const DRAG_STALE_MS = (\d+)/)?.[1])
  assert.ok(stale >= 12000, `看门狗阈值 ${stale}ms 太小：定时器一被拖慢就会在拖拽进行中误杀`)
})

check('启动器不能默认加 `--disable-gpu`（会把掩码回读压到软件路径）', () => {
  // ⚠️ 用户实机报"只有一部分可以拖动，多次拖动之后完全不能拖动"。
  //    根因链：沙箱探测失败 → 自动追加 `--disable-gpu` → 渲染走 SwiftShader 软件路径
  //    → 渲染端回读 WebGL 画布 alpha（掩码的唯一来源）残缺 → 只有一部分身体算"命中"。
  //    探测通过与否只跟 `--no-sandbox` 有关，GPU 起不来 Chromium 自己会优雅退让。
  const src = readFileSync(new URL('../packages/pet-shell/scripts/launch.mjs', import.meta.url), 'utf8')

  const probeElse = src.match(/\} else \{\s*relaxFlags\.push\(([^)]*)\)/)
  assert.ok(probeElse, '应能定位"探测失败 → 放宽参数"的分支')
  assert.ok(!probeElse[1].includes('disable-gpu'), '探测失败的分支里不能加 --disable-gpu')

  const forced = src.match(/PET_FORCE_NO_SANDBOX === '1'[\s\S]{0,120}?relaxFlags\.push\(([^)]*)\)/)
  assert.ok(forced, '应能定位 PET_FORCE_NO_SANDBOX 分支')
  assert.ok(!forced[1].includes('disable-gpu'), 'PET_FORCE_NO_SANDBOX 分支里也不能加 --disable-gpu')

  const guard = src.indexOf("PET_DISABLE_GPU === '1'")
  const push = src.indexOf("push('--disable-gpu')")
  assert.ok(guard > 0 && push > guard, '--disable-gpu 只允许在 PET_DISABLE_GPU 显式开启时才加')
})

check('渲染端不能对 resize 无脑重排（分数 DPI 下会变成抖动循环）', () => {
  // ⚠️ 用户实机报"只有一部分可以拖动，多次拖动之后完全不能拖动"，
  //    而本机正常。对照两份 pet.log 找到差异：
  //      本机  DPR 2.0（窗口 260×300 → canvas 520×600，整数换算）→ 构图日志 2 行
  //      朋友  DPR 1.5（窗口 261×301 → canvas 390×450，261×1.5=391.5 取整）→ 66 秒刷了 2000+ 行
  //    分数 DPI 下 canvas↔CSS 往返有损，resize 反复送来"尺寸没实质变化"的通知，
  //    每次重排又打一行日志（一行 = 一次 IPC + 一次写盘）→ 渲染端被占满
  //    → 掩码回读和鼠标处理被饿死 → "只有一部分能拖、最后完全拖不动"。
  const src = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')

  const block = src.match(/window\.addEventListener\('resize'[\s\S]*?\n {4}\}\)/)
  assert.ok(block, '应能定位 resize 处理器')
  // ⚠️ 必须断言**守卫语句本身**，不能只断言变量名存在 ——
  //    只删掉 `return` 而保留赋值时，弱断言照样通过（第一次写这条测试就漏了，变异测试抓出来的）。
  assert.match(block[0], /if\s*\(size === lastResize\)\s*return/, 'resize 必须先判断尺寸是否实质变化再动手')
  // 2026-10-12 改：**防抖**（不是节流）。节流"超时丢弃"会把拖动大小滑杆时的
  // **最后一次** resize 丢掉 → 模型保持旧大小/旧位置（用户实测"大小没起作用、像被平移"）。
  assert.match(block[0], /clearTimeout\(layoutTimer\)/, 'resize 必须防抖：先清掉上一次等待中的重排')
  assert.match(block[0], /layoutTimer = setTimeout\(/, 'resize 必须安排一次末尾重排（保证最后一次尺寸生效）')
  assert.doesNotMatch(block[0], /now - lastLayoutAt/, '不能再用"超时丢弃"的节流（会丢最后一次）')
  assert.match(src, /layoutStamp === lastLayoutStamp/, '构图日志必须按参数指纹去重')
  assert.match(src, /suppressedLayouts/, '必须统计并汇报被静音掉的重复次数')
})

check('命中映射必须用渲染端坐标系（renderer stage），不能用窗口 bounds', () => {
  // ⚠️ 用户实机（150% 缩放）：窗口被系统撑到 1077×946 / 1248×1124，而渲染端舞台
  //    一直是 260×300、掩码 130×150。[命中] 日志原文：
  //      光标(1490,672) 窗口(639,-112 1248×1124) 局部(851,784) 掩码(88,104) alpha=255 → 可交互
  //    用 win.getBounds() 映射 = 把 130×150 的掩码**拉伸铺满整个大窗口**
  //    → 用户报的"远离昔涟反而能拖、在她身上拖不动"。
  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const preSrc = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  const petSrc = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')

  assert.match(preSrc, /sendMask:\s*\([^)]*\bstage\b[^)]*\)/, 'preload 的 sendMask 必须接收 stage 参数')
  // ⚠️ 基准是**画布的 CSS 尺寸**，不是 window.innerWidth：
  //    实测窗口被系统撑到 820×804 时连 innerWidth 都跟着胀，而画布始终 260×300。
  //    用 innerWidth 映射算出来 117÷820×130=18，用画布尺寸才是 58（正确答案）。
  //    （断言用 includes 而非正则：`visibleUiRects()` 里的括号会把 `[^)]*` 截断 ✗）
  assert.ok(petSrc.includes('w: mapCssW'), '渲染端必须送画布 CSS 尺寸 mapCssW')
  assert.ok(
    !/sendMask\([\s\S]{0,120}?window\.innerWidth/.test(petSrc),
    'sendMask 不能用 window.innerWidth（窗口被撑大时会错位）',
  )
  assert.match(
    readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8'),
    /cssWidth:\s*c\.clientWidth/,
    'readAlpha 必须一并返回画布的 CSS 尺寸',
  )
  assert.match(mainSrc, /let maskStage = /, '主进程要保存渲染端送来的基准尺寸')
  assert.match(mainSrc, /winWidth: stageW/, 'hitTest 必须用送来的基准宽，不能用 b.width')
  assert.match(mainSrc, /winHeight: stageH/, 'hitTest 必须用送来的基准高，不能用 b.height')
  assert.ok(mainSrc.includes('≠ 渲染端舞台'), '两者不一致时要记一行（这就是"窗口被撑大"的证据）')
})

check('patch 移除：只删我们那一段，别的插件块一根头发都不能动', () => {
  // ⚠️ 这是"切到官方安装路径"时的关键操作：手写行不删 → 插件被加载两次
  //    （两个实例、两套 SSE、端口打架）。删错则会把别人的插件弄没。
  const src = SAMPLE_PATCH + pluginRowSnippet({ pluginEntry: 'C:/x/packages/pet-plugin/index.js', config: { pathPrefix: '/xilian-pet' } })
  const res = removePluginRow(src)
  assert.equal(res.changed, true, '应当移除')
  assert.equal(res.removed, 1, '只应移除一段')
  assert.ok(!res.text.includes('xilian-pet'), '我们的行要删干净')
  assert.ok(res.text.includes('some-other-plugin'), '别人的 - insert 块必须原样保留')
  assert.ok(res.text.includes('ui-chat'), '普通插件行也要保留')
  assert.equal(res.text, SAMPLE_PATCH.trimEnd() + '\n', '除我们那段外应逐字节不变')
})

check('patch 移除：幂等 + 没有我们的行时不动它', () => {
  const none = removePluginRow(SAMPLE_PATCH)
  assert.equal(none.changed, false, '没有我们的行就不该改')
  assert.equal(none.text, SAMPLE_PATCH, '文本必须原样返回')
  const once = removePluginRow(SAMPLE_PATCH + pluginRowSnippet({ pluginEntry: 'C:/p/index.js' }))
  const twice = removePluginRow(once.text)
  assert.equal(twice.changed, false, '第二次不该再有改动')
  assert.equal(twice.text, once.text)
})

check('patch 改写 ↔ 移除：往返回到原文（这是"可安全切换"的前提）', () => {
  const added = addPluginRow(SAMPLE_PATCH, { pluginEntry: 'C:/p/index.js', config: { pathPrefix: '/xilian-pet' } })
  const back = removePluginRow(added.text)
  assert.equal(back.text, SAMPLE_PATCH.trimEnd() + '\n', `往返后应回到原文，实际：\n${back.text}`)
})

// ─────────────────────────────────────────────────────────────
console.log('\n[8] 挂载行：指向哪里、以及"官方安装留下的行"不能动')

check('读挂载行：能读出我们那一行指向哪；没有就返回 null', () => {
  const entry = 'C:\\p\\xilian-pet\\packages\\pet-plugin\\index.js'
  assert.equal(readPluginRowPath(SAMPLE_PATCH + pluginRowSnippet({ pluginEntry: entry })), entry)
  assert.equal(readPluginRowPath(SAMPLE_PATCH), null, '没有我们那一行必须返回 null')
  // 官方 bundle 安装留下的配置覆盖行（顶层 - id:，name 是包名）
  const official = "- id: xilian-pet\n  name: '@local/xilian-pet-plugin'\n  config:\n    approval:\n      viaPet: true\n"
  assert.equal(readPluginRowPath(official), '@local/xilian-pet-plugin')
})

check('区分「手写行（文件路径）」与「官方安装行（包名）」—— 后者绝不能按"路径变了"去改', () => {
  // ⚠️ 实测误报过一次：把官方安装那行当成陈旧手写行，会把官方安装的配置覆盖**改坏**。
  //    （setup.mjs --dry-run 当场报了"插件行指向别的目录"）
  assert.equal(looksLikePluginEntryPath('@local/xilian-pet-plugin'), false, '包名不是文件路径')
  assert.equal(looksLikePluginEntryPath('xilian-pet-plugin'), false)
  assert.equal(looksLikePluginEntryPath(null), false)
  assert.equal(looksLikePluginEntryPath('   '), false)
  for (const p of [
    'C:\\a\\index.js',
    'C:/a/index.js',
    'file:///C:/a/index.js',
    '\\\\server\\share\\index.js',
    '/usr/local/a.js',
  ]) {
    assert.equal(looksLikePluginEntryPath(p), true, `${p} 应被认作文件路径`)
  }
})

checkInstall(check, { addPluginRow, removePluginRow, readPluginRowPath, installProfile })

check('多 profile：**逐个都挂上**，而不是猜一个（实机踩过：挂到了没在启动的那个）', () => {
  // 第二个朋友的机器：/xilian-pet/health 404、列表里没有，而安装一路"成功"。
  // 根因是安装脚本"第一个命中就赢"（且默认先猜 desktop）—— 机器上若有多个 profile，
  // 很容易挂进那个**没人启动**的 profile。
  const src = readFileSync(new URL('../tools/setup.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes('listProfileDirs'), '要列出所有带 cordis.patch.yml 的 profile')
  assert.ok(/allProfiles\.length > 1/.test(src), '多于一个 profile 时要逐个挂')
  assert.ok(src.includes('--only-this-profile'), '逐个挂载是"再跑一遍自己"，必须给子进程防递归开关')
  assert.match(src, /这台机器上有 \$\{allProfiles\.length\} 个 profile/, '要把发现的 profile 全列出来（远程排查全靠它）')
})


check('查找器：**无条件**解析 DSH 安装目录与它自己的 CLI', () => {
  // 默认安装路径要靠这两个变量；以前注册表那段只在"找不到 Node"时才跑，
  // 于是"Node 已就绪 + 要装插件"这条最常见的路上，它反而拿不到安装目录。
  const finder = readFileSync(new URL('../tools/find-node.cmd', import.meta.url), 'utf8')
  assert.ok(finder.includes('PET_DSH_CLI'), '要解析 DSH 自己的 CLI 位置')
  assert.ok(finder.includes('InstallLocation'), '安装目录来自注册表的 InstallLocation')
  assert.ok(
    !/if not defined PET_NODE \(\s*\r?\n\s*for %%H/.test(finder),
    '注册表那段不能再包在「找不到 Node」的条件里',
  )
})

// ─────────────────────────────────────────────────────────────
console.log('\n[9] 官方 bundle 元数据（插件卡片 / install_bundle 契约）')

const pkgDir = new URL('../packages/pet-plugin/', import.meta.url)
const pkgJson = JSON.parse(readFileSync(new URL('package.json', pkgDir), 'utf8'))
const pkgFile = (rel) => new URL(rel, pkgDir)

check('bundle 声明：dsh.bundle.patch 指向真实存在的补丁文件', () => {
  // 官方定义："bundle = 声明了 dsh.bundle.patch 的包" —— 这是能走 install_bundle 的前提。
  assert.equal(pkgJson.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(existsSync(pkgFile(pkgJson.dsh.bundle.patch)), '补丁文件必须真的在包里')
})

check('包名/可见性：合法 npm 名 + private（防误发布）', () => {
  assert.match(
    pkgJson.name,
    /^(@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]*$/,
    `包名不是合法 npm 名：${pkgJson.name}`,
  )
  // 官方 bundle 示例本身就是 "@local/xxx" + private —— 本地插件不该被误发到 registry。
  assert.equal(pkgJson.private, true, '本地插件必须 private')
  assert.match(pkgJson.version, /^\d+\.\d+\.\d+/, 'version 必须是 semver')
})

/**
 * 官方宿主认的图标媒体类型 —— 照抄 `app.asar` 里 `dsh-app-boot/lib/index.js`
 * 的 `package-meta.js`：`ICON_MEDIA_TYPES`。**别自己发明白名单**。
 */
const OFFICIAL_ICON_TYPES = new Map([
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
])

check('显示元数据：title / description / icon 齐全，且图标过官方那几道校验', () => {
  assert.ok(pkgJson.meta?.title, 'meta.title 缺失 → 插件卡片没有标题')
  assert.ok(pkgJson.meta?.description, 'meta.description 缺失 → 插件卡片没有描述')
  // 以下逐条复刻宿主的 iconOf()：它抛错 → 卡片的图标位置会退回默认图案（静默，很难发现）。
  const icon = pkgJson.icon
  assert.equal(typeof icon, 'string', 'icon 必须是字符串')
  assert.ok(icon.trim() !== '', 'icon 不能是空白字符串')
  assert.ok(
    !isAbsolute(icon) && !/^[A-Za-z][A-Za-z\d+.-]*:/.test(icon),
    `icon 必须是相对文件路径（不能绝对路径 / 不能带 URL scheme）：${icon}`,
  )
  const mediaType = OFFICIAL_ICON_TYPES.get(extname(icon).toLowerCase())
  assert.ok(mediaType, `扩展名不在官方白名单（SVG / PNG / JPEG / WebP）内：${icon}`)
  // ⚠️ 官方是「先 realpath 再算相对」，所以软链指到目录外也算越界
  const base = realpathSync(fileURLToPath(pkgDir))
  const iconPath = realpathSync(resolve(base, icon))
  const local = relative(base, iconPath)
  assert.ok(
    !(local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)),
    `图标必须留在清单目录内，实际解析到：${local}`,
  )
  const stat = statSync(iconPath)
  assert.ok(stat.isFile(), `图标必须是普通文件：${iconPath}`)
  assert.ok(stat.size <= 256 * 1024, `图标超过官方上限 256 KiB：${stat.size} 字节`)
  const bytes = readFileSync(iconPath)
  assert.ok(bytes.length <= 256 * 1024, `图标读取后超过 256 KiB：${bytes.length} 字节`)
  // 官方**只按扩展名**挑 mediaType、不看内容 —— 所以"扩展名与字节对不上"得由这里把关
  const head = bytes.subarray(0, 4).toString('latin1')
  const isSvg = bytes.subarray(0, 5).toString('utf8').trimStart().startsWith('<')
  const isPng = bytes[0] === 0x89 && head.slice(1) === 'PNG'
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8
  const isWebp = head === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  const sniffed = isSvg
    ? 'image/svg+xml'
    : isPng
      ? 'image/png'
      : isJpeg
        ? 'image/jpeg'
        : isWebp
          ? 'image/webp'
          : null
  assert.ok(sniffed, `图标内容不是官方接受的任何格式（前 4 字节：${head}）`)
  assert.equal(
    sniffed,
    mediaType,
    `扩展名声明 ${mediaType}，实际字节是 ${sniffed} —— 宿主会按扩展名发 Content-Type，对不上卡片就裂图`,
  )
})

check('exports / files：官方**不激活插件**就要读的那几条路径都在', () => {
  assert.ok(pkgJson.exports?.['.'], '缺 "." 导出')
  assert.ok(pkgJson.exports?.['./package.json'], '缺 "./package.json" 导出 → 官方读不到 meta')
  // ⚠️ locale 是**经 exports 解析**的（宿主走 ModuleLoader），少了这条卡片就没多语言文案
  assert.ok(pkgJson.exports?.['./locale/*.json'], '缺 locale 导出 → 卡片没有多语言文案')
  // 图标相反：官方按清单目录直接读文件，**不需要** exports 条目，但**必须在 files 里**才进发行包
  const iconName = pkgJson.icon.replace(/^\.\//, '')
  assert.ok(pkgJson.files?.includes(iconName), `files 缺图标 ${iconName} → 发行包里没有它`)
  assert.ok(pkgJson.files?.some((f) => f.startsWith('locale/')), 'files 缺 locale')
  assert.ok(pkgJson.files?.includes('cordis.patch.yml'), 'files 缺补丁 → 装上去是个空包')
})

check('locale 文件：可解析、无 BOM、字段齐全', () => {
  for (const lang of ['zh', 'en']) {
    const raw = readFileSync(pkgFile(`locale/${lang}.json`), 'utf8')
    // BOM 会让 JSON.parse 直接抛 —— 卡片文案就静默退化成包名（实测踩过编码坑）
    assert.ok(!raw.startsWith('\uFEFF'), `${lang}.json 带 BOM → JSON.parse 会抛`)
    const meta = JSON.parse(raw)
    assert.ok(meta.title, `${lang}.json 缺 title`)
    assert.ok(meta.description, `${lang}.json 缺 description`)
  }
})

check('bundle 补丁：insert 行的 name 必须等于包名（否则官方装完解析不到）', () => {
  const patch = readFileSync(pkgFile('cordis.patch.yml'), 'utf8')
  assert.match(patch, /- insert:/, '补丁里必须有 insert')
  assert.ok(
    patch.includes(`name: '${pkgJson.name}'`),
    `补丁里的 name 必须是 ${pkgJson.name}；写成绝对路径会绕过 bundle 注册（插件列表里看不到它）`,
  )
})

// ─────────────────────────────────────────────────────────────
console.log('\n[10] 发行元数据：版本 / 命名 / 校验和')

check('版本号：根是唯一来源，插件与外壳必须与它一致', () => {
  // 为什么要有这条：插件卡片显示的是**插件自己**的版本，发行包名用的是**根**的版本。
  // 两处漂移不会有任何报错，只会让用户看到"插件 0.0.1 / 压缩包 v0.1.0"。
  const versions = readVersions(repoRoot)
  assert.match(versions.source ?? '', /^\d+\.\d+\.\d+/, '根 package.json 必须有 semver 版本')
  for (const mirror of versions.mirrors) {
    assert.equal(
      mirror.version,
      versions.source,
      `${mirror.rel} 的版本与根不一致 —— 跑 node tools/bump-version.mjs ${versions.source}`,
    )
  }
})

check('发行包名：版本 + 形态 + 时间戳，八种开关组合互不撞名', () => {
  const at = new Date(2026, 9, 6, 11, 23) // 本地时间 2026-10-06 11:23（月份从 0 数）
  assert.equal(releaseTimestamp(at), '20261006-1123', '时间戳格式要与既有 patch 包一致')
  const seen = new Map()
  for (const withModel of [false, true]) {
    for (const withElectron of [false, true]) {
      for (const withNode of [false, true]) {
        const options = { withModel, withElectron, withNode }
        const name = releaseZipName({ version: '0.1.0', ...options }, at)
        const variant = releaseVariant(options)
        assert.ok(name.includes(`-v0.1.0-${variant}-`), `名字要含 版本+形态：${name}`)
        assert.ok(name.endsWith('-20261006-1123.zip'), `名字要含时间戳：${name}`)
        // 这条是本次改动的**核心目的**：以前 electron 与 electron+model 会生成同名文件
        assert.equal(seen.get(name), undefined, `两种开关生成了同一个名字：${name}`)
        seen.set(name, options)
      }
    }
  }
  assert.equal(seen.size, 8, '八种组合必须生成 8 个互不相同的名字')
})

check('发行包名：没有版本号时**必须报错**，不能编一个默认值', () => {
  assert.throws(() => releaseZipName({}), /version/)
  assert.throws(() => releaseZipName({ version: '  ' }), /version/)
})

check('校验和旁车：两个空格分隔 + 结尾换行（`sha256sum -c` 认的格式）', () => {
  const line = formatSha256Sidecar('a'.repeat(64), 'xilian-pet-v0.1.0-slim-20261006-1123.zip')
  assert.equal(line, `${'a'.repeat(64)}  xilian-pet-v0.1.0-slim-20261006-1123.zip\n`)
  assert.throws(() => formatSha256Sidecar('not-a-hash', 'x.zip'), /sha256/)
})

check('包内 VERSION.txt：版本 / 形态 / 时间 / 提交 / 非商业声明都在', () => {
  const text = releaseInfoText({
    version: '0.1.0',
    options: { withModel: true },
    builtAt: new Date(2026, 9, 6, 11, 23, 45),
    commit: 'abc1234',
  })
  assert.match(text, /版本\s*:\s*v0\.1\.0/)
  assert.match(text, /形态\s*:\s*slim-model/)
  assert.match(text, /2026-10-06 11:23:45/)
  assert.match(text, /abc1234/, '构建来源要能对上提交，排查时不用问人')
  assert.match(text, /NOTICE\.md/, '必须提醒保留署名声明（公开分发的前提）')
  assert.match(text, /非商业/, '必须写明非商业')
})

check('读 git 提交：对真实仓库能读出 7 位短哈希（且不 spawn git）', () => {
  const commit = readGitCommit(repoRoot)
  assert.ok(commit === null || /^[0-9a-f]{7}$/.test(commit), `提交哈希形状不对：${commit}`)
  assert.ok(commit !== null, '本仓库有 .git，应能读出提交；返回 null 说明 HEAD/refs 解析坏了')
})

check('形态说明：三档都要讲清带不带 Electron / 模型', () => {
  assert.match(describeVariant({}), /不含 Electron/)
  assert.match(describeVariant({}), /不含 Live2D 模型/)
  assert.match(describeVariant({ withElectron: true, withModel: true }), /内置 Electron/)
  assert.match(describeVariant({ withElectron: true, withModel: true }), /含 Live2D 模型/)
})

// ─────────────────────────────────────────────────────────────
console.log('\n[11] 授权：LICENSE 与第三方素材的边界')

check('LICENSE 必须是标准 MITNC-1.0（MIT + NO CLAUDE）英文正文 —— 第三方素材说明一律进 NOTICE.md', () => {
  const licensePath = join(repoRoot, 'LICENSE')
  assert.ok(existsSync(licensePath), '仓库根必须有 LICENSE')
  const license = readFileSync(licensePath, 'utf8')
  assert.match(license, /^MIT \+ NO CLAUDE License \(MITNC-1\.0\)/, '正文要是标准 MITNC-1.0')
  assert.match(license, /SPDX-License-Identifier: LicenseRef-MITNC-1\.0/, '需包含 MITNC-1.0 SPDX 标识')
  assert.match(license, /Copyright \(c\) 2026 dddddhxwys/, '版权行要写全（年份 + 权利人）')
  assert.match(license, /NO CLAUDE EXCLUSION/, '必须包含 NO CLAUDE 排除条款')
  assert.match(license, /WITHOUT WARRANTY OF ANY KIND/, '免责声明段不能省')
  assert.ok(!/[^\x00-\x7f]/.test(license), 'LICENSE 保持纯英文 ASCII，第三方素材说明放 NOTICE.md')

  // 排除清单改由 NOTICE.md 承载 —— 信息一点都不能少
  const notice = readFileSync(new URL('../NOTICE.md', import.meta.url), 'utf8')
  assert.match(notice, /assets\/live2d/, '模型目录必须在排除清单里（作者要求不得收费）')
  assert.match(notice, /icon\.webp/, '插件图标必须在排除清单里（作者不明）')
  assert.match(notice, /米哈游/, '角色素材的权利人要写明')
  assert.match(notice, /\[`LICENSE`\]\(LICENSE\)/, 'NOTICE 要能点回 LICENSE（放在 NOTICE 里就要指得回去）')
})

check('四处 package.json 都声明 `"license": "LicenseRef-MITNC-1.0"`', () => {
  for (const rel of [
    'package.json',
    'packages/pet-plugin/package.json',
    'packages/pet-shell/package.json',
    'packages/pet-theme/package.json',
  ]) {
    const pkg = JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'))
    assert.equal(pkg.license, 'LicenseRef-MITNC-1.0', `${rel} 要写 "license": "LicenseRef-MITNC-1.0"`)
  }
})

check('Pages 落地页：结构配平、下载指向 Release、授权声明必须在页面上', () => {
  // 为什么要有：页面是**别人第一眼看到的东西**，但它不在任何构建流程里 ——
  // 改了下载方式 / 交互说明 / 授权声明却忘了页面，就会长期挂着错的旧信息
  // （这次的教训就在眼前：Release 正文里的左键说明写错过一次，页面差点重蹈覆辙）。
  const page = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8')
  assert.ok(existsSync(new URL('../docs/.nojekyll', import.meta.url)), '.nojekyll 要在，否则 Jekyll 会吃掉特殊路径')
  assert.ok(existsSync(new URL('../docs/assets/icon.webp', import.meta.url)), '顶部图标要真的在（Pages 只服务 docs/ 目录）')

  // 标签配平（只数成对标签；void 元素跳过）
  const voidTags = new Set(['img', 'br', 'meta', 'link', 'hr', 'input', 'source'])
  const found = new Set([...page.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)].map((m) => m[1].toLowerCase()))
  for (const tag of found) {
    if (voidTags.has(tag)) continue
    const opens = (page.match(new RegExp(`<${tag}(?=[\\s>])`, 'gi')) ?? []).length
    const closes = (page.match(new RegExp(`</${tag}\\s*>`, 'gi')) ?? []).length
    assert.equal(opens, closes, `<${tag}> 开 ${opens} 闭 ${closes} —— 页面结构坏了`)
  }

  // ⚠️ 必须检查**每一处**下载入口，不能"任一处匹配就通过" ——
  //    变异测试当场抓到过：把顶部按钮改成 /releases/tag/v0.0.0，页脚那处还在，
  //    于是 `assert.match(page, /...releases\/latest/)` 照样绿 ✗（护栏等于没测）。
  const releaseLinks = [...page.matchAll(/href="(https:\/\/github\.com\/dddddhxwys\/xilian-pet\/releases[^"]*)"/g)].map(
    (m) => m[1],
  )
  assert.ok(releaseLinks.length >= 1, '页面至少要有一个下载入口')
  for (const href of releaseLinks) {
    assert.match(href, /\/releases\/latest$/, `下载入口必须指向 releases/latest（现在有一处是 ${href}）`)
  }
  assert.match(page, /米哈游/, '页面必须带角色权利声明（公开宣传页尤其要）')
  assert.match(page, /@是依七哒/, '页面必须带模型作者署名（作者要求：注明用途）')
  assert.ok(!page.includes('按当前状态说一句话'), '交互说明不许退回那个错误版本')
  assert.ok(!/<(script|link)[^>]+https?:\/\//i.test(page), '页面要自足，不要引外链 CDN')
})

check('文档互指：NOTICE 与 README 都要能点回 LICENSE', () => {
  const notice = readFileSync(new URL('../NOTICE.md', import.meta.url), 'utf8')
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(notice, /\[`LICENSE`\]\(LICENSE\)/, 'NOTICE 要给出 LICENSE 链接')
  assert.match(readme, /\[`LICENSE`\]\(LICENSE\)/, 'README 要给出 LICENSE 链接')
})

check('发行包必需清单：LICENSE 与 NOTICE.md 必须在内（合规不能靠"碰巧被收进来"）', () => {
  for (const options of [{}, { withModel: true }, { withModel: true, withElectron: true }]) {
    const list = requiredInRelease(options)
    for (const rel of ['LICENSE', 'NOTICE.md']) {
      assert.ok(list.includes(rel), `${JSON.stringify(options)} 的必需清单缺 ${rel} —— 发行人漏了就是许可违规`)
      assert.ok(existsSync(join(repoRoot, rel)), `${rel} 不在仓库里，发行包自检会直接失败`)
    }
  }
})

// ─────────────────────────────────────────────────────────────
console.log('\n[12] 更新检查：版本比较 / 清单 / 失败与安静的边界')

check('版本比较：语义正确（不是字符串比较）', () => {
  // ⚠️ 这两条正是"拿字符串比"会错的经典例：字符串下 "0.1.10" < "0.1.9"
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1, '0.1.10 比 0.1.9 新（数值比较）')
  assert.equal(compareVersions('1.0.0-rc.10', '1.0.0-rc.9'), 1, 'rc.10 比 rc.9 新（预发布也按数值）')
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0)
  assert.equal(compareVersions('0.2.0', '0.1.99'), 1)
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1)
  // semver：预发布 < 正式版
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1, '正式版比预发布新')
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1)
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha'), 1, '前缀相同则更长的新')
  // 不合法就必须抛错 —— 不能猜一个默认值出来
  assert.throws(() => compareVersions('v0.1.0', '0.1.0'), /semver/)
  assert.throws(() => compareVersions('0.1', '0.1.0'), /semver/)
})

check('清单解析：结构不对**必须抛错**（不能悄悄当成"没有新版本"）', () => {
  const good = JSON.stringify({
    schema: 1,
    latest: '0.2.0',
    releasedAt: '2026-10-08',
    notes: 'x',
    releaseUrl: 'https://example.com',
    assets: [
      { version: '0.2.0', flavor: 'slim-model', file: 'a.zip', size: 10, sha256: 'a'.repeat(64), url: 'https://example.com/a.zip' },
    ],
  })
  assert.equal(parseManifest(good).latest, '0.2.0')
  // 逐条负向对照：这些都是"看起来像清单但其实不能信"的输入
  assert.throws(() => parseManifest('not json'), /JSON/)
  assert.throws(() => parseManifest('[]'), /对象/)
  assert.throws(() => parseManifest(JSON.stringify({ schema: 2, latest: '0.1.0' })), /schema/)
  assert.throws(() => parseManifest(JSON.stringify({ schema: 1, latest: 'latest' })), /latest/)
  assert.throws(() => parseManifest(JSON.stringify({ schema: 1, latest: '0.1.0', assets: {} })), /assets/)
  // version 必填：清单会留住历史版本的条目，没有它就只能按文件名猜"这是哪一版"
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify({ schema: 1, latest: '0.1.0', assets: [{ flavor: 's', file: 'a.zip', sha256: 'a'.repeat(64) }] }),
      ),
    /version/,
  )
  // sha256 必填且必须是 64 位十六进制 —— 用户就拿它核对下载
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify({ schema: 1, latest: '0.1.0', assets: [{ version: '0.1.0', flavor: 's', file: 'a.zip' }] }),
      ),
    /sha256/,
  )
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify({
          schema: 1,
          latest: '0.1.0',
          assets: [{ version: '0.1.0', flavor: 's', file: 'a.zip', sha256: 'XYZ' }],
        }),
      ),
    /sha256/,
  )
})

check('清单挑包：只给**最新版本**的同形态包，不给别的形态、也不给旧版本的文件', () => {
  const manifest = parseManifest(
    JSON.stringify({
      schema: 1,
      latest: '0.2.0',
      assets: [
        // 历史版本的条目（清单会留着便于追溯）—— 形态相同，但**绝不能**被挑出来
        { version: '0.1.0', flavor: 'slim-model', file: 'old.zip', sha256: '0'.repeat(64) },
        { version: '0.2.0', flavor: 'slim-model', file: 'a.zip', sha256: 'a'.repeat(64) },
        { version: '0.2.0', flavor: 'full-model', file: 'b.zip', sha256: 'b'.repeat(64) },
      ],
    }),
  )
  assert.equal(pickAsset(manifest, 'slim-model').file, 'a.zip', '必须挑最新版本那一版的同形态包')
  assert.equal(pickAsset(manifest, 'full-model').file, 'b.zip')
  assert.equal(pickAsset(manifest, 'allinone-model'), null, '没有同形态必须是 null')
  assert.equal(pickAsset(manifest, null), null)
  assert.equal(pickAsset(manifest, '  '), null)
})

check('清单序列化 ↔ 解析：往返一致（固定键序，git diff 才干净）', () => {
  const manifest = parseManifest(
    JSON.stringify({
      schema: 1,
      latest: '0.2.0',
      releasedAt: '2026-10-08',
      notes: '改了拖拽',
      releaseUrl: 'https://example.com/releases',
      // 故意乱序，验证输出会按 flavor 排好
      assets: [
        { version: '0.2.0', flavor: 'slim-model', file: 'a.zip', size: 100, sha256: 'a'.repeat(64), url: 'https://e/a.zip' },
        { version: '0.2.0', flavor: 'full-model', file: 'b.zip', size: 200, sha256: 'b'.repeat(64), url: null },
      ],
    }),
  )
  const text = serializeManifest(manifest)
  assert.ok(text.endsWith('\n'), '结尾要有换行（不然 git 会标记 no newline at end of file）')
  const back = parseManifest(text)
  // 内容必须一字不差（顺序单独断言，见下）
  assert.equal(back.latest, manifest.latest)
  assert.equal(back.notes, manifest.notes)
  assert.equal(back.releaseUrl, manifest.releaseUrl)
  assert.equal(back.releasedAt, manifest.releasedAt)
  assert.deepEqual(
    back.assets.find((a) => a.flavor === 'slim-model'),
    manifest.assets.find((a) => a.flavor === 'slim-model'),
  )
  assert.deepEqual(
    back.assets.find((a) => a.flavor === 'full-model'),
    manifest.assets.find((a) => a.flavor === 'full-model'),
  )
  assert.deepEqual(
    back.assets.map((a) => a.flavor),
    ['full-model', 'slim-model'],
    '按 flavor 排序，输出稳定',
  )
  // 真正的性质：读出来再写回去**逐字节不变** —— 否则每次打包都会在 git 里产生噪音 diff
  assert.equal(serializeManifest(back), text, '序列化必须幂等')
})

// 假的 fetch：按 URL 查表。数字 = HTTP 状态码；字符串 = 响应体；查不到 = 网络错误
function fakeFetch(routes) {
  return async (url) => {
    const value = routes[url]
    if (value === undefined) throw new Error('ENOTFOUND 假装网络不通')
    if (typeof value === 'number') return { ok: false, status: value, text: async () => '' }
    return { ok: true, status: 200, text: async () => value }
  }
}

const MANIFEST_020 = JSON.stringify({
  schema: 1,
  latest: '0.2.0',
  releasedAt: '2026-10-08',
  notes: '修了分数 DPI 下拖拽抖动',
  releaseUrl: 'https://github.com/dddddhxwys/xilian-pet/releases/tag/v0.2.0',
  assets: [
    {
      version: '0.2.0',
      flavor: 'slim-model',
      file: 'xilian-pet-v0.2.0-slim-model-20261008-1200.zip',
      size: 1876543,
      sha256: 'c'.repeat(64),
    },
  ],
})
const SRC_A = 'https://example.invalid/primary/versions.json'
const SRC_B = 'https://example.invalid/fallback/versions.json'

await checkAsync('检查：线上更新 → available，并按形态挑到包', async () => {
  const result = await checkForUpdate({
    localVersion: '0.1.0',
    localFlavor: 'slim-model',
    sources: [SRC_A],
    fetchImpl: fakeFetch({ [SRC_A]: MANIFEST_020 }),
  })
  assert.equal(result.status, 'available')
  assert.equal(result.latest, '0.2.0')
  assert.equal(result.asset?.file, 'xilian-pet-v0.2.0-slim-model-20261008-1200.zip')
  assert.equal(result.source, SRC_A)
})

await checkAsync('检查：版本相同 → up-to-date；本地更新 → ahead（不是"已最新"）', async () => {
  const same = await checkForUpdate({
    localVersion: '0.2.0',
    localFlavor: 'slim-model',
    sources: [SRC_A],
    fetchImpl: fakeFetch({ [SRC_A]: MANIFEST_020 }),
  })
  assert.equal(same.status, 'up-to-date')
  const ahead = await checkForUpdate({
    localVersion: '0.3.0',
    localFlavor: 'slim-model',
    sources: [SRC_A],
    fetchImpl: fakeFetch({ [SRC_A]: MANIFEST_020 }),
  })
  assert.equal(ahead.status, 'ahead', '本地比线上新时既不是"有新版"也不是"已最新"')
})

await checkAsync('多来源回退：第一个坏、第二个好 → 必须成功（加镜像就是加一行）', async () => {
  const result = await checkForUpdate({
    localVersion: '0.1.0',
    sources: [SRC_A, SRC_B],
    fetchImpl: fakeFetch({ [SRC_A]: 503, [SRC_B]: MANIFEST_020 }),
  })
  assert.equal(result.status, 'available')
  assert.equal(result.source, SRC_B, '要报告真正答话的那个来源')
  assert.equal(result.attempts.length, 2)
  assert.equal(result.attempts[0].ok, false)
  assert.equal(result.attempts[1].ok, true)
})

await checkAsync('全部来源不可达 → failed（**绝不能变成 up-to-date**）', async () => {
  const result = await checkForUpdate({
    localVersion: '0.1.0',
    sources: [SRC_A, SRC_B],
    fetchImpl: fakeFetch({}),
  })
  assert.equal(result.status, 'failed')
  assert.match(result.reason, /都没问到/)
  assert.equal(result.attempts.length, 2, '每个来源的失败原因都要留着，用户报问题时能看出堵在哪')
})

await checkAsync('清单结构坏 → 也算检查失败（不能当成"没有新版本"）', async () => {
  const result = await checkForUpdate({
    localVersion: '0.1.0',
    sources: [SRC_A],
    fetchImpl: fakeFetch({ [SRC_A]: '{"schema":1}' }),
  })
  assert.equal(result.status, 'failed')
  assert.match(result.attempts[0].reason, /latest/)
})

await checkAsync('本地版本读不到 → failed（不猜）', async () => {
  const result = await checkForUpdate({ localVersion: null, sources: [SRC_A], fetchImpl: fakeFetch({ [SRC_A]: MANIFEST_020 }) })
  assert.equal(result.status, 'failed')
  assert.match(result.reason, /本地版本/)
})

await checkAsync('总预算用尽 → 后面的来源不再问（安装时不能被网络拖住）', async () => {
  let clock = 0
  const result = await checkForUpdate({
    localVersion: '0.1.0',
    sources: [SRC_A, SRC_B],
    totalBudgetMs: 1000,
    fetchImpl: fakeFetch({ [SRC_A]: MANIFEST_020, [SRC_B]: MANIFEST_020 }),
    now: () => (clock += 1000), // 每问一次时间就跳 1 秒 → 第一次判断预算就已用尽
  })
  assert.equal(result.status, 'failed')
  assert.ok(
    result.attempts.some((a) => /超出总预算/.test(a.reason ?? '')),
    `应有一条"超出总预算"的记录，实际：${JSON.stringify(result.attempts)}`,
  )
  assert.ok(
    result.attempts.every((a) => a.ok === false),
    '预算用尽就不该再去抓 —— 一个来源都不该成功',
  )
})

check('★ 方案 A 的核心：失败在**安装时必须一个字都不打**', () => {
  const failed = { status: 'failed', localVersion: '0.1.0', localFlavor: 'slim', attempts: [{ source: SRC_A, ok: false, reason: 'ECONNRESET' }], reason: '所有来源都没问到（试了 2 个）' }
  assert.deepEqual(formatCheckResult(failed, { quiet: true }), [], '安装时的失败必须完全静默（否则 install-log 里那句"失败"会被当成安装失败）')
  const loud = formatCheckResult(failed, {})
  assert.ok(loud.length > 0, '用户主动查时要说话')
  assert.ok(
    loud.some((line) => /不等于/.test(line)),
    '必须要说清"没查到 ≠ 已是最新" —— 这是更新检查器最经典的谎言',
  )
  // 断言"不能出现 ✅" —— 那是成功确认的标记；失败输出里出现它，用户会以为查过了
  assert.ok(
    !loud.join('\n').includes('✅'),
    '失败输出里不能出现 ✅（成功确认的标记）—— 那会让人以为"已经查过了"',
  )
})

check('★ 已是最新 / 开发版：安装时也不出声；用户主动查时才说', () => {
  const upToDate = { status: 'up-to-date', localVersion: '0.2.0', localFlavor: 'slim', latest: '0.2.0', source: SRC_A, attempts: [] }
  assert.deepEqual(formatCheckResult(upToDate, { quiet: true }), [], '安装时"已是最新"不用打，保持安装输出干净')
  assert.ok(formatCheckResult(upToDate, {}).some((line) => /已是最新/.test(line)))
  const ahead = { status: 'ahead', localVersion: '0.3.0', localFlavor: null, latest: '0.2.0', source: SRC_A, attempts: [] }
  assert.deepEqual(formatCheckResult(ahead, { quiet: true }), [])
  assert.ok(formatCheckResult(ahead, {}).some((line) => /比线上还新/.test(line)))
})

check('★ 有新版本：安装时只出**一行**；用户主动查时给全（说明/下载/sha256）', () => {
  const available = {
    status: 'available',
    localVersion: '0.1.0',
    localFlavor: 'slim-model',
    latest: '0.2.0',
    releasedAt: '2026-10-08',
    notes: '修了分数 DPI 下拖拽抖动',
    releaseUrl: 'https://github.com/dddddhxwys/xilian-pet/releases/tag/v0.2.0',
    asset: { flavor: 'slim-model', file: 'xilian-pet-v0.2.0-slim-model-20261008-1200.zip', size: 1876543, sha256: 'c'.repeat(64), url: null },
    assetMissingForFlavor: false,
    source: SRC_A,
    attempts: [],
  }
  const quietLines = formatCheckResult(available, { quiet: true })
  assert.equal(quietLines.length, 1, '安装时只准出一行')
  assert.match(quietLines[0], /0\.1\.0/)
  assert.match(quietLines[0], /0\.2\.0/)
  assert.match(quietLines[0], /检查更新\.cmd/, '要告诉用户去哪看详情')

  const loudLines = formatCheckResult(available, {})
  const text = loudLines.join('\n')
  assert.match(text, /修了分数 DPI/, '要带更新说明')
  assert.match(text, /SHA256/, '要给校验和')
  assert.match(text, new RegExp('c'.repeat(64)))
  assert.match(text, /1\.79 MB/, '要显示体积')
  assert.match(text, /新目录/, '要提醒解压到新目录，别覆盖')

  // 线上没有同形态的包：如实说，别推荐一个不是他那个形态的
  const missing = { ...available, asset: null, assetMissingForFlavor: true }
  assert.match(formatCheckResult(missing, {}).join('\n'), /没有与你同形态/)
  assert.equal(formatCheckResult(missing, { quiet: true }).length, 1)
})

check('清单更新：新包入账 + latest 抬升；重复打包是**原地替换**不新增条目', () => {
  const empty = { schema: 1, latest: '0.1.0', releasedAt: '2026-10-01', notes: '旧说明', releaseUrl: null, assets: [] }
  const first = upsertManifest(empty, {
    version: '0.2.0',
    flavor: 'slim-model',
    file: 'a.zip',
    size: 100,
    sha256: 'a'.repeat(64),
    url: 'https://e/a.zip',
    releasedAt: '2026-10-08',
    notes: '新说明',
  })
  assert.equal(first.manifest.latest, '0.2.0')
  assert.equal(first.manifest.notes, '新说明')
  assert.equal(first.manifest.assets.length, 1)
  assert.equal(first.notesMissing, false)

  // 同一版重新打包：**文件名会变**（时间戳变了），sha256 也变 —— 必须原地替换，不能变成两条
  // ⚠️ 这条是实测撞出来的：旧逻辑按文件名找，于是清单里累积了两条同形态条目，
  //    而挑包时拿到的是**旧的那条**
  const rebuilt = upsertManifest(first.manifest, {
    version: '0.2.0',
    flavor: 'slim-model',
    file: 'a-2.zip',
    size: 100,
    sha256: 'b'.repeat(64),
    url: 'https://e/a-2.zip',
    releasedAt: '2026-10-08',
    notes: '新说明',
  })
  assert.equal(rebuilt.manifest.assets.length, 1, '同一版同一形态重新打包必须**原地替换**，不能累积成两条')
  assert.equal(rebuilt.manifest.assets[0].file, 'a-2.zip', '替换后的必须是最新那次打出来的文件')
  assert.equal(rebuilt.manifest.assets[0].sha256, 'b'.repeat(64), 'sha256 必须跟着刷新')
  assert.ok(rebuilt.changed.some((c) => /sha256 已刷新/.test(c)))

  // 形态相同但**版本不同**：两条都要在（追溯用），且挑包只挑 latest 那一版
  const mixed = upsertManifest(rebuilt.manifest, {
    version: '0.1.0',
    flavor: 'slim-model',
    file: 'old-slim.zip',
    size: 50,
    sha256: 'f'.repeat(64),
    url: null,
    releasedAt: '2026-10-01',
  })
  assert.equal(mixed.manifest.assets.length, 2, '不同版本的同形态包应各留一条')
  assert.equal(pickAsset(mixed.manifest, 'slim-model').file, 'a-2.zip', '挑包必须挑 latest 那一版')

  // 补打旧版：只入账，**不把 latest 降级**
  const older = upsertManifest(rebuilt.manifest, {
    version: '0.1.0',
    flavor: 'full-model',
    file: 'old.zip',
    size: 50,
    sha256: 'd'.repeat(64),
    url: null,
    releasedAt: '2026-10-01',
  })
  assert.equal(older.manifest.latest, '0.2.0', 'latest 不能被旧版降级')
  assert.equal(older.manifest.assets.length, 2)
  assert.ok(older.changed.some((c) => /保留 latest/.test(c)))

  // latest 抬升但没给说明 → 必须提醒（别静默发布空说明）
  const noNotes = upsertManifest(empty, {
    version: '0.3.0',
    flavor: 'slim',
    file: 'b.zip',
    size: 10,
    sha256: 'e'.repeat(64),
    url: null,
    releasedAt: '2026-10-09',
  })
  assert.equal(noNotes.notesMissing, true, '没给 notes 时必须报出来')
  assert.equal(noNotes.manifest.notes, '')
})

check('仓库里的 versions.json 合法，且**不会宣传一个不存在的版本**', () => {
  const manifest = parseManifest(readFileSync(join(repoRoot, 'versions.json'), 'utf8'))
  const versions = readVersions(repoRoot)
  // latest 可以比当前仓库版本旧（刚 bump 完还没打包），但**绝不能更新** ——
  // 那等于告诉所有用户"有新版本"，而那个版本根本还没做出来。
  assert.ok(
    compareVersions(manifest.latest, versions.source) <= 0,
    `versions.json 的 latest=${manifest.latest} 比 package.json 的 ${versions.source} 还新 —— 会宣传一个不存在的版本`,
  )
  assert.match(manifest.releaseUrl ?? '', /github\.com\/dddddhxwys\/xilian-pet/, '发布页要指向本仓库')
})

check('发行清单不进发行包（用户手里那份的 latest 是打包那一刻的，只会造成困惑）', () => {
  assert.equal(shouldInclude('versions.json', { withModel: true }), false)
})

// ─────────────────────────────────────────────────────────────
console.log('\n[13] 通知条已整体移除（用户 2026-10-11："取消这个通知条功能"）')

check('提醒引擎本体已删除，且不再被打包 / 不再被 import', () => {
  // 与"未读功能"同样的做法：**整块删干净**，不是留个开关关掉。
  // ⚠️ 断言前先去掉注释：删除说明本身会提到 `reminders.js` / `decideReminders`，
  //    不去掉就会把自己写的"这里删掉了 X"当成 X 还在（第一次跑就撞上了）。
  const stripComments = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
  const dir = new URL('../packages/pet-plugin/', import.meta.url)
  assert.equal(existsSync(new URL('reminders.js', dir)), false, 'reminders.js 必须已删除')
  const pkg = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8'))
  assert.ok(!pkg.files.includes('reminders.js'), 'bundle 的 files 里不该再列 reminders.js')
  const indexSrc = stripComments(readFileSync(new URL('index.js', dir), 'utf8'))
  assert.ok(!/from '\.\/reminders\.js'/.test(indexSrc), 'index.js 绝不能再 import reminders.js')
  assert.ok(!/decideReminders/.test(indexSrc), '提醒引擎的调用点必须删干净')
  const patch = readFileSync(new URL('cordis.patch.yml', dir), 'utf8')
  assert.ok(!/^\s*reminders:/m.test(patch), '包内挂载层的 config 里不该再有 reminders: 块')
})

check('插件不再产生任何 notice 帧（行为断言：三类事件都不再推）', () => {
  // 覆盖所有原本会推 notice 的路径：审批、agent 级错误、turn/end 的 error/done
  const cases = [
    ['approval/asked', { kind: 'approval/asked', sessionId: 's1', data: { toolName: 'bash' } }],
    ['approval/decided', { kind: 'approval/decided', sessionId: 's1', data: { outcome: 'allowed-once' } }],
    ['turn/end error', { kind: 'turn/end', sessionId: 's1', data: { reason: { kind: 'error' } } }],
    ['turn/end completed', { kind: 'turn/end', sessionId: 's1', data: { reason: { kind: 'completed' } } }],
  ]
  for (const [label, ev] of cases) {
    const r = reducePetEvent(createPetState(), ev, 0)
    assert.equal(
      r.frames.filter((f) => f.type === 'notice').length,
      0,
      `${label} 不该再产生 notice 帧`,
    )
  }
  const err = reduceAgentError(createPetState(), { sessionId: 's1', message: 'boom' }, 0)
  assert.equal(err.frames.filter((f) => f.type === 'notice').length, 0, 'agent/error 不该再产生 notice 帧')
})

check('外壳也删干净了：通知条 UI / 显示函数 / 点击唤回 DSH 一个都不留', () => {
  const stripComments = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
  const shell = new URL('../packages/pet-shell/', import.meta.url)
  const html = readFileSync(new URL('renderer/index.html', shell), 'utf8')
  assert.ok(!/id="notice"/.test(html), 'index.html 里不该再有 #notice')
  const js = stripComments(readFileSync(new URL('renderer/pet.js', shell), 'utf8'))
  assert.ok(!/showNotice|hideNotice|noticeTimer/.test(js), 'pet.js 里不该再有通知条逻辑')
  const css = readFileSync(new URL('renderer/pet.css', shell), 'utf8')
  assert.ok(!/#notice/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'pet.css 里不该再有 #notice 样式')
  const mainSrc = stripComments(readFileSync(new URL('main.js', shell), 'utf8'))
  assert.ok(!/focusDshWindow|pet:focus-dsh/.test(mainSrc), 'main.js 不该再有跳转实现')
  const preload = stripComments(readFileSync(new URL('preload.cjs', shell), 'utf8'))
  assert.ok(!/focusDsh/.test(preload), 'preload 不该再暴露 focusDsh')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[14] 设置：默认值 / 夹紧 / 非法值回退（纯函数，不碰 fs）')

check('默认设置：三组字段齐全，范围常量符合用户确认值', () => {
  const d = defaultSettings()
  assert.equal(d.version, SETTINGS_VERSION)
  assert.deepEqual(Object.keys(d.appearance), ['scale', 'opacity', 'mirror', 'autoFace', 'gazeFollow'])
  assert.deepEqual(Object.keys(d.behavior), [
    'clickInteraction',
    'bubble',
    'agentBubble',
    'agentBubbleSide',
    'approvalViaPet',
    'blush',
    'autostart',
  ])
  assert.deepEqual(Object.keys(d.sources), ['dsh', 'agy', 'codex'])
  assert.equal(d.appearance.scale, 1, '大小默认 1.0')
  assert.equal(d.appearance.opacity, 1, '不透明度默认 100%')
  assert.equal(d.appearance.mirror, false, '镜像默认关')
  assert.equal(d.appearance.autoFace, true, '自动朝向默认开')
  assert.equal(d.behavior.clickInteraction, true)
  assert.equal(d.behavior.bubble, true)
  assert.equal(d.behavior.approvalViaPet, true)
  assert.equal(d.behavior.blush, true, '腮红默认开')
  // 范围是用户 2026-10-12 确认的，锁住防漂
  assert.equal(SCALE_MIN, 0.6)
  assert.equal(SCALE_MAX, 1.6)
  assert.equal(OPACITY_MIN, 0.3)
  assert.equal(OPACITY_MAX, 1)
})

check('defaultSettings() 是深拷贝：改它不会污染 DEFAULT_SETTINGS', () => {
  const a = defaultSettings()
  a.appearance.scale = 1.5
  a.behavior.bubble = false
  assert.equal(DEFAULT_SETTINGS.appearance.scale, 1, 'DEFAULT_SETTINGS 不能被改')
  assert.equal(DEFAULT_SETTINGS.behavior.bubble, true)
  assert.equal(defaultSettings().appearance.scale, 1, '再取一份还是默认值')
})

check('坏输入一律回退默认，绝不抛错（手改坏的配置文件不能拖垮桌宠）', () => {
  for (const bad of [null, undefined, [], 'x', 42, true, NaN, () => {}]) {
    const s = normalizeSettings(bad)
    assert.deepEqual(s, defaultSettings(), `坏输入 ${String(bad)} 应整个回退默认`)
  }
})

check('部分输入：只覆盖给出的项，其余取默认', () => {
  const s = normalizeSettings({ appearance: { scale: 1.25 } })
  assert.equal(s.appearance.scale, 1.25, '合法值要保留')
  assert.equal(s.appearance.opacity, 1, '没给的项取默认')
  assert.equal(s.appearance.mirror, false)
  assert.equal(s.behavior.clickInteraction, true, '连组都没给的也要默认')
})

check('数值越界被夹紧（不报错、直接夹）', () => {
  assert.equal(normalizeSettings({ appearance: { scale: 0.1 } }).appearance.scale, SCALE_MIN)
  assert.equal(normalizeSettings({ appearance: { scale: 9 } }).appearance.scale, SCALE_MAX)
  assert.equal(normalizeSettings({ appearance: { opacity: 0 } }).appearance.opacity, OPACITY_MIN)
  assert.equal(normalizeSettings({ appearance: { opacity: 2 } }).appearance.opacity, OPACITY_MAX)
})

check('类型不对回退默认：字符串"1.5" / 1 / "true" 都不算合法数字或布尔', () => {
  assert.equal(normalizeSettings({ appearance: { scale: '1.5' } }).appearance.scale, 1, '字符串数字不能当数字')
  assert.equal(normalizeSettings({ appearance: { opacity: '0.5' } }).appearance.opacity, 1)
  assert.equal(normalizeSettings({ appearance: { mirror: 'true' } }).appearance.mirror, false, '字符串不能当布尔')
  assert.equal(normalizeSettings({ appearance: { mirror: 1 } }).appearance.mirror, false)
  assert.equal(normalizeSettings({ behavior: { clickInteraction: 0 } }).behavior.clickInteraction, true)
  assert.equal(normalizeSettings({ appearance: { scale: NaN } }).appearance.scale, 1, 'NaN 要回退')
  assert.equal(normalizeSettings({ appearance: { scale: Infinity } }).appearance.scale, 1, 'Infinity 要回退')
})

check('未知字段被丢弃（旧版本残留键不能滚雪球 / 不能把别人配置写回去）', () => {
  const s = normalizeSettings({ foo: 1, appearance: { bar: 2, scale: 1.2 }, behavior: { baz: 3 } })
  const json = JSON.stringify(s)
  assert.ok(!json.includes('foo') && !json.includes('bar') && !json.includes('baz'), '未知键必须消失')
  assert.equal(s.appearance.scale, 1.2, '已知键照常生效')
})

check('规范化幂等：normalize(normalize(x)) 与 normalize(x) 深等', () => {
  const once = normalizeSettings({ appearance: { scale: 0.77, mirror: true }, behavior: { bubble: false } })
  assert.deepEqual(normalizeSettings(once), once)
})

check('序列化：键序固定 + 2 空格缩进 + 末尾换行（diff 友好）', () => {
  const text = serializeSettings({ appearance: { scale: 1.3 } })
  assert.ok(text.endsWith('\n'), '必须以换行结尾')
  assert.ok(text.includes('\n  "appearance"'), '2 空格缩进')
  assert.ok(text.indexOf('"version"') < text.indexOf('"appearance"'), 'version 在最前')
  assert.ok(text.indexOf('"appearance"') < text.indexOf('"behavior"'), 'appearance 在 behavior 前')
  // 同一对象序列化两次必须完全一致（键序不稳的话这里会红）
  assert.equal(serializeSettings({ appearance: { scale: 1.3 } }), text)
})

check('序列化 → 解析 → 规范化：往返一致（写盘再用不会走样）', () => {
  const input = { appearance: { scale: 1.4, opacity: 0.5, mirror: true, autoFace: false }, behavior: { bubble: false } }
  const back = normalizeSettings(JSON.parse(serializeSettings(input)))
  assert.deepEqual(back, normalizeSettings(input))
  assert.equal(back.appearance.scale, 1.4)
  assert.equal(back.appearance.opacity, 0.5)
  assert.equal(back.appearance.mirror, true)
  assert.equal(back.appearance.autoFace, false)
  assert.equal(back.behavior.bubble, false)
  assert.equal(back.behavior.approvalViaPet, true, '没给的仍是默认')
})

check('序列化对坏输入也安全：写盘永远写出合法 JSON', () => {
  const text = serializeSettings(null)
  const parsed = JSON.parse(text)
  assert.deepEqual(normalizeSettings(parsed), defaultSettings())
  assert.ok(!text.includes('NaN'), '不能把 NaN 写进文件')
})

check('读盘：UTF-8 BOM 必须能解析（记事本/PowerShell 写出来的都带 BOM）', () => {
  const body = serializeSettings({ appearance: { scale: 1.4 } })
  const withBom = '\uFEFF' + body
  // JSON.parse 直接吃 BOM 会抛 —— 这条断言保证调用方走的是 parseSettingsText 而不是裸 parse
  assert.throws(() => JSON.parse(withBom), '前提：裸 JSON.parse 确实会被 BOM 打断')
  const parsed = parseSettingsText(withBom)
  assert.notEqual(parsed, null, '带 BOM 的设置文件必须能读出来')
  assert.equal(parsed.appearance.scale, 1.4, 'BOM 不能影响字段值')
})

check('读盘：坏 JSON / 空文件 / 非字符串一律返回 null（调用方回退默认，绝不抛错）', () => {
  assert.equal(parseSettingsText('{ 这不是 json'), null)
  assert.equal(parseSettingsText(''), null, '空文件 → null')
  assert.equal(parseSettingsText('   \n\t  '), null, '只有空白 → null')
  assert.equal(parseSettingsText(undefined), null)
  assert.equal(parseSettingsText(null), null)
  assert.equal(parseSettingsText(123), null)
  // 合法 JSON 但内容是数组/字符串 → 规范化成默认（不是 null：文件本身是合法 JSON）
  assert.deepEqual(parseSettingsText('[1,2]'), defaultSettings())
  assert.deepEqual(parseSettingsText('"hello"'), defaultSettings())
})

// ─────────────────────────────────────────────────────────────
console.log('\n[15] 托盘菜单模型 / 窗口摆放（纯函数；Electron API 在 Node 里跑不了，所以抽出来测）')

check('托盘菜单：勿扰模式勾选态随 dnd 布尔切换', () => {
  const off = buildTrayMenuTemplate({ dnd: false })
  const on = buildTrayMenuTemplate({ dnd: true })
  assert.equal(off[0].id, 'dnd')
  assert.equal(off[0].type, 'checkbox')
  assert.equal(off[0].label, '勿扰模式')
  assert.equal(off[0].checked, false)
  assert.equal(on[0].checked, true)
})

check('托盘菜单：精简为 勿扰模式 / 设置 / 退出 三项 + 快捷键 + tooltip', () => {
  const items = buildTrayMenuTemplate({ dnd: false })
  assert.deepEqual(
    items.map((item) => item.id ?? item.type),
    ['dnd', 'settings', 'separator', 'quit'],
  )
  assert.equal(items.find((item) => item.id === 'settings').label, '设置…')
  assert.equal(items.find((item) => item.id === 'quit').label, '退出')
  assert.equal(items.find((item) => item.id === 'quit').accelerator, QUIT_SHORTCUT)
  assert.ok(TRAY_TOOLTIP.includes('昔涟'))
})

check('托盘动作：只放行 dnd/settings/quit，旧项与未知 id 返回 null', () => {
  for (const id of ['dnd', 'settings', 'quit']) assert.equal(trayActionFor(id), id)
  assert.equal(trayActionFor('toggle'), null)
  assert.equal(trayActionFor('recenter'), null)
  assert.equal(trayActionFor('nope'), null)
  assert.equal(trayActionFor(undefined), null)
})

check('窗口居中：普通工作区（1920×1080 里放 260×300）', () => {
  assert.deepEqual(centerInWorkArea({ x: 0, y: 0, width: 1920, height: 1080 }, 260, 300), { x: 830, y: 390 })
})

check('窗口居中：负坐标工作区（副屏挂在左边）', () => {
  assert.deepEqual(centerInWorkArea({ x: -1920, y: 0, width: 1920, height: 1080 }, 260, 300), { x: -1090, y: 390 })
})

check('窗口居中：窗口比工作区还大时贴左上，不产生越界坐标', () => {
  assert.deepEqual(centerInWorkArea({ x: 0, y: 0, width: 200, height: 100 }, 400, 300), { x: 0, y: 0 })
})

check('夹进工作区：在里面的不动、越界的拉回来（阶段 4 改大小要用）', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
  assert.deepEqual(clampIntoWorkArea(workArea, { x: 100, y: 200, width: 260, height: 300 }), { x: 100, y: 200 })
  assert.deepEqual(clampIntoWorkArea(workArea, { x: 1800, y: 900, width: 260, height: 300 }), { x: 1660, y: 780 })
  assert.deepEqual(clampIntoWorkArea(workArea, { x: -500, y: -200, width: 260, height: 300 }), { x: 0, y: 0 })
})

check('改大小：以底边中点为锚 —— 放大后脚不动、左右对称展开', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
  const before = { x: 800, y: 400, width: 260, height: 300 }
  // 1.6× → 416×480：底边仍在 700，中心仍在 930
  const bigger = resizeAroundBottomCenter(workArea, before, 416, 480)
  assert.equal(bigger.y + 480, 700, '底边（她的脚）必须保持不动')
  assert.equal(bigger.x + 416 / 2, 930, '水平中心必须保持不动')
  // 0.6× → 156×180：缩小同样保底边
  const smaller = resizeAroundBottomCenter(workArea, before, 156, 180)
  assert.equal(smaller.y + 180, 700)
  assert.equal(smaller.x + 156 / 2, 930)
})

check('改大小：放大到屏幕边缘外会被夹回工作区（否则她会跑出屏幕）', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
  // 贴着右下角的窗口，放大后底边/右边都会越界
  const nearEdge = { x: 1700, y: 800, width: 260, height: 300 }
  const out = resizeAroundBottomCenter(workArea, nearEdge, 416, 480)
  assert.ok(out.x >= 0 && out.x + 416 <= 1920, `x 越界：${out.x}`)
  assert.ok(out.y >= 0 && out.y + 480 <= 1080, `y 越界：${out.y}`)
  // 比工作区还大 → 贴左上
  assert.deepEqual(
    resizeAroundBottomCenter(workArea, nearEdge, 2000, 1200),
    { x: 0, y: 0 },
    '窗口比屏幕还大时必须贴左上，不能是负坐标',
  )
})

check('自动朝向的互动死区：点在她窗口外扩 radius 内才算"靠近"（含边界）', () => {
  // 用户 2026-10-12 要求："鼠标放在她附近的时候不要触发镜像跟随，防止互动时动来动去"
  const rect = { x: 100, y: 100, width: 260, height: 300 }
  const R = 80
  assert.equal(pointNearRect({ x: 200, y: 200 }, rect, R), true, '框内当然算靠近')
  assert.equal(pointNearRect({ x: 100 - R, y: 200 }, rect, R), true, '左边正好在边界上（含）')
  assert.equal(pointNearRect({ x: 100 - R - 1, y: 200 }, rect, R), false, '再往外 1px 就算离开')
  assert.equal(pointNearRect({ x: 100 + 260 + R, y: 100 + 300 + R }, rect, R), true, '右下角边界（含）')
  assert.equal(pointNearRect({ x: 200, y: 100 + 300 + R + 1 }, rect, R), false, '下方超出 1px 算离开')
  // radius=0 时退化成普通"点在矩形内"
  assert.equal(pointNearRect({ x: 100, y: 100 }, rect, 0), true)
  assert.equal(pointNearRect({ x: 99, y: 100 }, rect, 0), false)
})

// 这条是**源码护栏**，不是行为断言 —— 它守的是一个真实事故：
// whenReady 里原本有 `const settings = findModelSettings()`（局部，遮住模块级 `let settings`），
// 结果 `settings = defaultSettings()` 运行时抛 "Assignment to constant variable"，
// 整个 whenReady 后半段（托盘创建 + 全部 IPC 注册）被跳过 → 托盘没图标、渲染端退回占位蓝熊。
// 表现极具迷惑性（看着像两个无关的 bug），所以必须用测试钉住。
check('main.js 的模块级 settings 必须是 let，且不能被局部 const 同名遮蔽', () => {
  const src = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
  assert.ok(/^let settings = defaultSettings\(\)$/m.test(src), '模块级 settings 必须用 let 声明')
  assert.ok(!/^\s+const settings\s*=/m.test(src), '不能再有局部 const settings（会遮住模块级变量，导致赋值抛错）')
})

// 同类的源码护栏：设置窗的版本号踩过这个坑 ——
// 启动器是 `electron.exe <main.js>`（脚本模式），`app.getVersion()` 返回的是 **Electron 版本**，
// 设置窗里显示成了 v44.5.1。必须读 shell 的 package.json（APP_VERSION）。
check('main.js 不能用 app.getVersion()（脚本模式下返回的是 Electron 版本）', () => {
  const src = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
  assert.ok(!/app\.getVersion\(\)/.test(src), '改用 APP_VERSION（读 packages/pet-shell/package.json）')
  assert.ok(/^const APP_VERSION = /m.test(src), 'APP_VERSION 必须存在')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[16] 阶段 3 换皮：共享 token / 面板结构 / 样式接线（静态护栏）')

check('tokens.css 存在且定义了关键设计变量', () => {
  const tokens = readFileSync(new URL('../packages/pet-shell/renderer/tokens.css', import.meta.url), 'utf8')
  for (const name of ['--xl-accent', '--xl-card', '--xl-line', '--xl-radius-card', '--xl-grad-card']) {
    assert.ok(new RegExp(`${name}\\s*:`).test(tokens), `tokens.css 要定义 ${name}`)
  }
  // 强调色必须是用户确认的珍珠粉（防止有人随手改成更艳的值）
  assert.ok(/#e889a6/i.test(tokens), '强调色应是 #E889A6（珍珠粉）')
})

check('星点暗纹已删除（用户要求，右上角会露出像黑点的小圆点）', () => {
  const dir = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const tokens = readFileSync(new URL('tokens.css', dir), 'utf8')
  const menu = readFileSync(new URL('menu.css', dir), 'utf8')
  const settings = readFileSync(new URL('settings.css', dir), 'utf8')
  assert.ok(!/--xl-stars\s*:/.test(tokens), 'tokens.css 不应再定义 --xl-stars')
  assert.ok(!/var\(--xl-stars\)/.test(menu), 'menu.css 不应再引用星点层')
  assert.ok(!/var\(--xl-stars\)/.test(settings), 'settings.css 不应再引用星点层')
  // 也防止有人用别的名字再加回来一层装饰点
  assert.ok(!/#menu::before\s*\{[^}]*radial-gradient/s.test(menu), 'menu.css 不应再有装饰性 ::before 网点层')
  assert.ok(!/#settings::before\s*\{[^}]*radial-gradient/s.test(settings), 'settings.css 不应再有装饰性 ::before 网点层')
})

check('menu.html v2：引用了 token、有头像与 ⚙、CSP 放行本地图片、已移除派活/打断/勿扰控件', () => {
  const html = readFileSync(new URL('../packages/pet-shell/renderer/menu.html', import.meta.url), 'utf8')
  assert.ok(/href="tokens\.css"/.test(html), '必须引用 tokens.css')
  assert.ok(/class="m-avatar"/.test(html) && /pet-plugin\/icon\.webp/.test(html), '头部要有项目图标头像')
  assert.ok(/id="settingsBtn"/.test(html), '⚙ 设置入口不能丢')
  assert.ok(/img-src 'self' file:/.test(html), "CSP 要放行 file: 图片（头像）")
  for (const id of ['globalPill', 'sourceBar', 'menuBody', 'menuFooter', 'hint']) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `menu.html 缺 id="${id}"（menu.js 依赖它）`)
  }
  for (const gone of ['input', 'send', 'interrupt', 'target', 'muteBtn']) {
    assert.ok(!new RegExp(`id="${gone}"`).test(html), `menu.html 不应再保留已移除的 id="${gone}"`)
  }
})

check('三个 CSS 都走 token、气泡换成珍珠白、新版菜单主体可弹性滚动', () => {
  const renderer = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const menu = readFileSync(new URL('menu.css', renderer), 'utf8')
  const settings = readFileSync(new URL('settings.css', renderer), 'utf8')
  const pet = readFileSync(new URL('pet.css', renderer), 'utf8')
  assert.ok(/var\(--xl-accent\)/.test(menu), 'menu.css 要用 token')
  assert.ok(/var\(--xl-grad-card\)/.test(settings), 'settings.css 要用 token')
  assert.ok(/^@import "tokens\.css";/m.test(settings), 'settings.css 要在最前面 import tokens（@import 必须在规则之前）')
  assert.ok(/^@import "tokens\.css";/m.test(pet), 'pet.css 要在最前面 import tokens')
  assert.ok(/#bubble\s*\{[^}]*var\(--xl-card\)/s.test(pet), '气泡背景要用 --xl-card')
  assert.ok(/#bubble\s*\{[^}]*var\(--xl-shadow-card\)/s.test(pet), '气泡阴影要用 --xl-shadow-card')
  assert.ok(/\.m-body\s*\{[^}]*overflow-y:\s*auto/s.test(menu), '新版菜单主体应支持超出弹性滚动')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[17] 阶段 4 · 大小（窗口尺寸 = 基准 × scale，锚底边）')

check('设置窗有「大小」滑杆，且范围与 settings.js 的 SCALE_MIN/MAX 一致', () => {
  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  const rendererJs = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  const core = readFileSync(new URL('../packages/pet-shell/settings.js', import.meta.url), 'utf8')
  const min = Number(core.match(/export const SCALE_MIN = ([\d.]+)/)?.[1])
  const max = Number(core.match(/export const SCALE_MAX = ([\d.]+)/)?.[1])
  assert.equal(min, 0.6, 'settings.js 的 SCALE_MIN 应是 0.6')
  assert.equal(max, 1.6, 'settings.js 的 SCALE_MAX 应是 1.6')
  const tag = html.match(/<input[^>]*id="scale"[^>]*>/)?.[0] ?? ''
  assert.ok(tag.length > 0, 'settings.html 缺大小滑杆（id="scale"）')
  assert.equal(Number(tag.match(/min="([\d.]+)"/)?.[1]), min, '滑杆 min 必须等于 SCALE_MIN')
  assert.equal(Number(tag.match(/max="([\d.]+)"/)?.[1]), max, '滑杆 max 必须等于 SCALE_MAX')
  assert.ok(/api\.patch\(\{\s*appearance:\s*\{/.test(rendererJs), '拖动必须走 settings:patch 写盘')
  assert.ok(/wireSlider\(scaleEl, scaleValEl, fmtScale, 'scale'/.test(rendererJs), '大小滑杆必须接到 scale 字段')
  assert.ok(/addEventListener\('input'/.test(rendererJs), '滑杆要监听 input（拖动即时生效）')
})

check('main.js 把 scale 接到窗口：applyScale + 底边锚定 + 守卫用当前倍数', () => {
  const src = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/function applyScale\(scale\)/.test(src), '必须有 applyScale()')
  assert.ok(
    /import \{[^}]*resizeAroundBottomCenter[^}]*\} from '\.\/window-placement\.js'/.test(src),
    '必须用纯函数 resizeAroundBottomCenter（它有行为断言 + 变异测试）',
  )
  assert.ok(/resizeAroundBottomCenter\(area, b, want\.width, want\.height\)/.test(src), 'applyScale 要真的按底边锚定计算位置')
  assert.ok(/let currentScale = 1/.test(src), 'currentScale 必须是模块级变量')
  assert.ok(/Math\.round\(WIDTH \* currentScale\)/.test(src), 'enforceWindowSize 必须按当前倍数算期望尺寸')
  // 两个入口都要应用（改设置 / 恢复默认）
  assert.ok(/applyScale\(settings\.appearance\.scale\)/.test(src), 'settings:patch 后要 applyScale')
  assert.ok(/applyScale\(settings\.appearance\.scale\)[\s\S]{0,40}\n/.test(src), '启动时也要按已存设置建窗口')
})

check('改大小后必须让 Pixi 画布跟随舞台（autoDensity 会把画布内联宽高定死）', () => {
  // 2026-10-12 用户实测"大小没起作用、角色像被平移"的**真正根因**：
  // Pixi 的 autoDensity 在创建时把画布内联 style 宽高定死成 262×302；
  // 窗口缩到 156×180 后 stage/body/innerWidth 都变成 156，**只有 canvas 还是 262**，
  // 于是模型按 262 的世界排布、被窗口裁掉右下角。
  const src = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  // 从 layoutFromContent 开头截到构图变换那一行（之后走纯函数 fitTransform，镜像也在这里接）
  const block = src.match(/function layoutFromContent\(\)[\s\S]*?\n {2}const fit = fitTransform/)
  assert.ok(block, '应能定位 layoutFromContent 的开头')
  assert.ok(/getElementById\('stage'\)/.test(block[0]), '舞台尺寸必须读 #stage')
  assert.doesNotMatch(block[0], /canvas\.clientWidth\s*\|\|/, '不能再从 canvas.clientWidth 读舞台尺寸（会被 autoDensity 定死）')
  assert.ok(
    /state\.app\?\.renderer\?\.resize\?\.\(cssW, cssH\)/.test(block[0]),
    '重排前必须先把 Pixi 渲染器 resize 到舞台尺寸，否则画布不跟随窗口',
  )
  // 主进程改完窗口尺寸要主动叫渲染端重排（resize 事件实测不可靠）
  assert.ok(/export function relayout\(\)/.test(src), 'live2d 必须导出 relayout()')
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/send\('pet:relayout'\)/.test(main), '主进程改完窗口尺寸要发 pet:relayout')
  const preload = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  assert.ok(/onRelayout:/.test(preload), 'preload 必须暴露 onRelayout')
  const petJs = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.ok(/api\.onRelayout\?\.\(/.test(petJs), 'pet.js 必须订阅 pet:relayout 并调用 live2d.relayout()')
})

check('设置窗有「不透明度」滑杆，范围与 settings.js 的 OPACITY_MIN/MAX 一致', () => {
  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  const core = readFileSync(new URL('../packages/pet-shell/settings.js', import.meta.url), 'utf8')
  const min = Number(core.match(/export const OPACITY_MIN = ([\d.]+)/)?.[1])
  const max = Number(core.match(/export const OPACITY_MAX = ([\d.]+)/)?.[1])
  assert.equal(min, 0.3, 'settings.js 的 OPACITY_MIN 应是 0.3')
  assert.equal(max, 1, 'settings.js 的 OPACITY_MAX 应是 1')
  const tag = html.match(/<input[^>]*id="opacity"[^>]*>/)?.[0] ?? ''
  assert.ok(tag.length > 0, 'settings.html 缺不透明度滑杆（id="opacity"）')
  assert.equal(Number(tag.match(/min="([\d.]+)"/)?.[1]), min, '滑杆 min 必须等于 OPACITY_MIN')
  assert.equal(Number(tag.match(/max="([\d.]+)"/)?.[1]), max, '滑杆 max 必须等于 OPACITY_MAX')
})

check('不透明度必须走渲染端（windows 透明窗上 setOpacity 无效）', () => {
  // 2026-10-12 实测：win.setOpacity(0.3) 之后截屏对比像素 diff 只有 0.2，
  // 改成渲染端 #stage.style.opacity 后 diff 12.6（真的淡了）。
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/function applyOpacity\(opacity\)/.test(main), '必须有 applyOpacity()')
  assert.ok(/send\('pet:opacity'/.test(main), '主进程必须把不透明度发给渲染端（pet:opacity）')
  assert.ok(/applyOpacity\(settings\.appearance\.opacity\)/.test(main), 'settings:patch/reset 后要 applyOpacity')
  const preload = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  assert.ok(/onOpacity:/.test(preload), 'preload 必须暴露 onOpacity')
  const petJs = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.ok(/api\.onOpacity\?\.\(/.test(petJs), 'pet.js 必须订阅 pet:opacity')
  assert.ok(/style\.opacity\s*=\s*String\(next\)/.test(petJs), 'pet.js 必须把透明度写到 #stage.style.opacity')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[18] 阶段 4 · 左右镜像（构图变换的纯函数 + 接线护栏）')

check('镜像构图：非镜像时包围盒水平居中、贴底', () => {
  const content = { x: -80, y: -50, w: 200, h: 100 }
  const t = fitTransform(content, 300, 300, { marginPx: 6, fill: 0.94 })
  // scale = min((300-12)*0.94/200, (300-12)*0.94/100) = 1.3536
  assert.ok(Math.abs(t.scale - 1.3536) < 1e-3, `scale=${t.scale}`)
  assert.equal(t.scaleX, t.scale, '非镜像 scaleX 必须为正')
  // 包围盒左边界 = dX = 14.64，右边界 = dX + w*scale
  const left = t.posX + content.x * t.scaleX
  const right = t.posX + (content.x + content.w) * t.scaleX
  assert.ok(Math.abs(left - 14.64) < 1e-2, `左边界 ${left}`)
  assert.ok(Math.abs(right - (300 - 14.64)) < 1e-2, `右边界 ${right}`)
  // 贴底：包围盒下边界 = cssH - margin
  const bottom = t.posY + (content.y + content.h) * t.scaleY
  assert.ok(Math.abs(bottom - (300 - 6)) < 1e-2, `下边界 ${bottom}`)
})

check('镜像构图：以包围盒为轴左右翻 —— 局部左侧的点显示在右侧，且不做左右位移', () => {
  const content = { x: -80, y: -50, w: 200, h: 100 }
  const plain = fitTransform(content, 300, 300, { marginPx: 6, fill: 0.94 })
  const mirrored = fitTransform(content, 300, 300, { marginPx: 6, fill: 0.94, mirror: true })
  // scaleX 取负、scaleY 不变
  assert.equal(mirrored.scaleX, -mirrored.scale)
  assert.equal(mirrored.scaleY, mirrored.scale)
  // 关键：包围盒**占的位置不变**（左 14.64 / 右 285.36），只是内部左右互换。
  // ⚠️ 镜像时 scaleX 是负的，左右两个角算出来的顺序会反过来 → 必须取 min/max
  const screenX = (t, localX) => t.posX + localX * t.scaleX
  const box = (t) => {
    const xs = [screenX(t, content.x), screenX(t, content.x + content.w)]
    return { left: Math.min(...xs), right: Math.max(...xs) }
  }
  const a = box(plain)
  const b = box(mirrored)
  assert.ok(Math.abs(a.left - b.left) < 1e-2 && Math.abs(a.right - b.right) < 1e-2, '镜像前后包围盒位置必须一致')
  // 行为断言：内容左侧的点（local x = content.x）显示在**右边**，右侧的点显示在左边
  assert.ok(screenX(mirrored, content.x) > screenX(mirrored, content.x + content.w), '镜像后左变右、右变左')
  assert.ok(Math.abs(screenX(plain, content.x) - a.left) < 1e-2, '非镜像：左点仍在左')
  // 垂直完全不受镜像影响（否则"站在桌面上"会跳）
  assert.equal(plain.posY, mirrored.posY)
  assert.equal(plain.scaleY, mirrored.scaleY)
})

check('镜像接线：主进程算朝向（300ms 防抖）+ 渲染端镜像渲染 + 掩码自动一致', () => {
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/const MIRROR_DEBOUNCE_MS = 300/.test(main), '自动朝向必须 300ms 防抖（用户明确要求）')
  assert.ok(/function effectiveMirrorState\(\)/.test(main), '必须有"手动/自动"合并逻辑')
  assert.ok(/autoFace \? autoMirrorState : settings\.appearance\.mirror/.test(main), '自动开启时以自动朝向为准')
  assert.ok(/function maybeAutoFace\(/.test(main) && /maybeAutoFace\(win, p\)/.test(main), '命中循环里要驱动自动朝向')
  assert.ok(/send\('pet:mirror'/.test(main), '主进程要把镜像值发给渲染端')
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  assert.ok(/export function setMirror\(/.test(live2d), 'live2d 必须导出 setMirror()')
  assert.ok(/fitTransform\(contentLocal, cssW, cssH/.test(live2d), '构图必须走纯函数 fitTransform（可测）')
  assert.ok(/model\.scale\.set\(fit\.scaleX, fit\.scaleY\)/.test(live2d), '镜像必须落在 scaleX 上（画布位图一起翻，掩码自动一致）')
  const preload = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  assert.ok(/onMirror:/.test(preload), 'preload 必须暴露 onMirror')
  const petJs = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.ok(/api\.onMirror\?\.\(/.test(petJs), 'pet.js 必须订阅 pet:mirror')
  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  assert.ok(/id="mirror"/.test(html), '设置窗必须有「左右翻转」开关')
  assert.ok(/id="autoFace"/.test(html), '设置窗必须有「自动朝向」开关')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[19] DSH 地址发现（端口变了也能连上；桌宠不能写死 19387）')

check('解析 netstat：只取 loopback 监听端口、去重、升序、忽略已建立连接', () => {
  const text = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       912',
    '  TCP    127.0.0.1:63974        0.0.0.0:0              LISTENING       12345',
    '  TCP    127.0.0.1:63974        0.0.0.0:0              LISTENING       12345',
    '  TCP    127.0.0.1:19387        0.0.0.0:0              ESTABLISHED     111',
    '  TCP    [::]:445               [::]:0                 LISTENING       4',
    '  TCP    192.168.1.5:5000       0.0.0.0:0              LISTENING       222',
    '  garbage line',
  ].join('\r\n')
  const ports = parseListeningPorts(text)
  assert.deepEqual(ports, [135, 445, 63974], '应只保留本机可达的监听端口（去重升序）')
  // 显式指定 host 时 0.0.0.0 / [::] 也算（它们能连 127.0.0.1）
  assert.ok(parseListeningPorts('  TCP    127.0.0.1:7000   0.0.0.0:0   LISTENING   1').includes(7000))
  assert.deepEqual(parseListeningPorts(''), [])
  assert.deepEqual(parseListeningPorts(null), [], '非字符串输入不应抛错')
})

check('健康响应判定：只认 plugin=xilian-pet', () => {
  assert.equal(isPetHealthResponse({ plugin: 'xilian-pet', code: 28 }), true)
  assert.equal(isPetHealthResponse({ plugin: 'other' }), false)
  assert.equal(isPetHealthResponse({}), false)
  assert.equal(isPetHealthResponse(null), false)
})

check('地址解析优先级：手动 > DSH 环境变量 > 默认端口 > 自动发现 > 回退并告警', async () => {
  const seen = []
  const fakeProbe = (url) => {
    seen.push(url)
    return Promise.resolve(url.includes('63974') ? { plugin: 'xilian-pet' } : null)
  }
  // ① 手动指定最优先（连 probe 都不该发生）
  const manual = await resolveDshUrl({ PET_DSH_URL: 'http://127.0.0.1:1' }, '/xilian-pet', {
    listListeningPorts: () => [],
    probe: fakeProbe,
  })
  assert.equal(manual.url, 'http://127.0.0.1:1')
  assert.equal(seen.length, 0, '有 PET_DSH_URL 时不应探测')
  // ② DSH 自己的环境变量
  const fromEnv = await resolveDshUrl({ DSH_WEB_URL: 'http://127.0.0.1:63974' }, '/xilian-pet', { probe: fakeProbe })
  assert.equal(fromEnv.url, 'http://127.0.0.1:63974')
  assert.ok(/DSH_WEB_URL/.test(fromEnv.source))
  // ③ 默认端口可用
  const byDefault = await resolveDshUrl({}, '/xilian-pet', {
    listListeningPorts: () => [63974],
    probe: (url) => Promise.resolve(url.includes('19387') ? { plugin: 'xilian-pet' } : null),
  })
  assert.equal(byDefault.url, 'http://127.0.0.1:19387')
  // ④ 默认端口不可用 → 自动发现
  const discovered = await resolveDshUrl({}, '/xilian-pet', {
    listListeningPorts: () => [5000, 63974, 7000],
    probe: fakeProbe,
  })
  assert.equal(discovered.url, 'http://127.0.0.1:63974', '应发现真正在线的端口')
  assert.ok(/自动发现/.test(discovered.source), `source=${discovered.source}`)
  // ⑤ 什么都没找到 → 回退默认，但**必须**在 source 里明确告警（不能假装成功）
  const missing = await resolveDshUrl({}, '/xilian-pet', {
    listListeningPorts: () => [5000],
    probe: () => Promise.resolve(null),
  })
  assert.equal(missing.url, 'http://127.0.0.1:19387')
  assert.ok(/没找到/.test(missing.source), '找不到时必须明确告警')
})

check('启动器接线：不再写死 19387，且把 DSH 地址来源打进日志', () => {
  const src = readFileSync(new URL('../packages/pet-shell/scripts/launch.mjs', import.meta.url), 'utf8')
  assert.ok(/import \{ parseListeningPorts, resolveDshUrl \}/.test(src), '启动器必须用 dsh-discovery')
  assert.ok(/await resolveDshUrl\(env, env\.PET_ROUTE_PREFIX/.test(src), '必须真的调用 resolveDshUrl')
  assert.ok(/netstat -ano -p TCP/.test(src), '自动发现要用 netstat 枚举监听端口')
  assert.ok(/（\$\{dsh\.source\}）/.test(src), '日志里要写明地址来源（排障关键）')
  assert.ok(!/PET_DSH_URL \?\? 'http:\/\/127\.0\.0\.1:19387'/.test(src), '不能再把 19387 写死成唯一来源')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[20] 镜像的表情适配（问号不能是反问号；摸头要比之前更明显）')

check('镜像时问号表情必须换成 reset（模型问号贴图镜像后会变成反问号）', () => {
  assert.equal(expressionForMirror('question', true), 'reset', '镜像 + 问号 → reset（关掉模型贴图）')
  assert.equal(expressionForMirror('question', false), 'question', '不镜像时仍用模型问号')
  // 其他表情是无文字图形，镜像后观感正常，不能被误改
  for (const name of ['sunglasses', 'happy', 'surprise', 'spiral', 'reset']) {
    assert.equal(expressionForMirror(name, true), name, `${name} 不该被镜像改写`)
  }
  // 非布尔 mirror 视为不镜像（配置坏值时不要乱改表情）
  assert.equal(expressionForMirror('question', 'yes'), 'question')
})

check('问号镜像适配接线：setExpression 走纯函数 + DOM 问号用模型原图 + 状态切换会同步', () => {
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  assert.ok(/expressionForMirror\(name, mirrorMode\)/.test(live2d), 'setExpression 必须经 expressionForMirror')
  assert.ok(/function syncDomQuestionMark\(/.test(live2d), '必须有 DOM 问号的同步函数')
  assert.ok(/questionFlashUntil/.test(live2d), '右键问号要有"显示窗口"时间')
  const html = readFileSync(new URL('../packages/pet-shell/renderer/index.html', import.meta.url), 'utf8')
  assert.ok(/id="questionMark"/.test(html), 'index.html 必须有 #questionMark')
  const css = readFileSync(new URL('../packages/pet-shell/renderer/pet.css', import.meta.url), 'utf8')
  assert.ok(/#questionMark\s*\{/.test(css), 'pet.css 必须给 #questionMark 定位置和样式')
  // 2026-10-12 用户反馈"DOM 字体问号和模型问号差别太大" → 改成用**模型贴图里抠出来的原图**
  assert.ok(/url\(assets\/question-mark\.png\)/.test(css), '#questionMark 必须用模型原图 question-mark.png（不能用字体）')
  assert.equal(/#questionMark\s*\{[^}]*font-family/s.test(css), false, '#questionMark 不该再用字体画问号')
  assert.equal(/id="questionMark"[^>]*>[^<\s]/.test(html), false, 'index.html 里 #questionMark 不应再有文字内容')
  const asset = readFileSync(new URL('../packages/pet-shell/renderer/assets/question-mark.png', import.meta.url))
  assert.ok(asset.length > 500, 'question-mark.png 资源必须存在且非空')
  // 2026-10-28 用户："让问号的那个缺口对着桌宠的头"。
  // 镜像模式下她在问号**右边**，所以素材必须"缺口朝右"（= 上碗的质量偏左、下方圆点偏右）。
  // 这里直接解 PNG 像素统计（不靠肉眼）：两种朝向的指标差异很大（实测 43.0/79.7 vs 52.5/15.7）。
  const px = decodePngRgba(asset)
  assert.ok(px, '必须能解出 question-mark.png 的像素（RGBA8）')
  const metric = glyphOrientation(px)
  assert.ok(metric.topComX < 47, `缺口要朝右（上碗质量应偏左，实测 ${metric.topComX.toFixed(1)}%，阈值 <47）`)
  assert.ok(metric.bottomComX > 70, `圆点要偏右（实测 ${metric.bottomComX.toFixed(1)}%，阈值 >70）`)
  // 切换镜像时要把当前状态的表情重新按新规则应用一次，否则问号状态会残留反问号
  assert.ok(/setMirror[\s\S]{0,600}setExpression\(mapped\.expression/.test(live2d), 'setMirror 后要重放当前状态表情')
})

check('问号：左晃→顿→右晃→晃回来时消失（幅度更大、时间更长）+ 常驻轻摇', () => {
  const css = readFileSync(new URL('../packages/pet-shell/renderer/pet.css', import.meta.url), 'utf8')
  const block = css.match(/#questionMark\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  const inner = css.match(/\.qmark-inner\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(block.length > 0, '应能定位 #questionMark 规则')
  assert.ok(inner.length > 0, '应能定位 .qmark-inner 规则')
  // ① 基准倾斜（2026-11-06 用户："初始姿态不应该平行于角色，而应该是弯曲的头部指向她"）：
  //    具体角度/方向由用户实拍定（试过 +30°，2026-11-06 改为 **-10°**）；这里只锁三件事：
  //    a) 存在且非 0（= 不平行）；b) 所有关键帧都是"基准 ± 偏移"（改基准不会破坏摇摆）；c) 静态 transform 用基准。
  const tilt = Number(inner.match(/--qmark-tilt:\s*(-?[\d.]+)deg/)?.[1])
  assert.ok(Number.isFinite(tilt), '必须有 --qmark-tilt（问号整体倾斜角）')
  assert.notEqual(tilt, 0, `初始姿态不能是 0°（用户要求"不平行于角色"），实际 ${tilt}deg`)
  assert.ok(Math.abs(tilt) <= 60, `基准倾斜别夸张（|tilt| ≤ 60°），实际 ${tilt}deg`)
  assert.ok(/transform:\s*rotate\(var\(--qmark-tilt\)\)/.test(inner), '.qmark-inner 的静态 transform 必须用基准倾斜')
  // 一次性编排：先向左 → 顿一会 → 向右 → 晃回来的时候淡出
  assert.ok(/@keyframes qmarkSwayOnce/.test(css), '必须有 qmarkSwayOnce（右键一次性编排）')
  assert.ok(
    /#questionMark\.flash\s+\.qmark-inner\s*\{[\s\S]{0,160}animation:\s*qmarkSwayOnce\s+([\d.]+)s[^;]*forwards/.test(css),
    '#questionMark.flash 必须引用 qmarkSwayOnce 且 forwards',
  )
  const onceBlock = css.match(/@keyframes qmarkSwayOnce\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(onceBlock.length > 0, '应能定位 qmarkSwayOnce 关键帧')
  // 关键帧必须写成相对基准的 calc(...)；出现绝对角度 = 改基准时摇摆就失效（回归护栏）
  assert.equal(
    /rotate\(\s*-?[\d.]+deg\s*\)/.test(onceBlock),
    false,
    '关键帧角度必须相对 --qmark-tilt（不许写绝对角度，否则改基准倾斜就失效）',
  )
  const REL_ROT = /rotate\(\s*(?:calc\(var\(--qmark-tilt\)\s*([+-])\s*([\d.]+)deg\)|(var\(--qmark-tilt\)))\s*\)/g
  const relAnglesOf = (text) =>
    [...text.matchAll(REL_ROT)].map((m) => (m[1] ? (m[1] === '-' ? -1 : 1) * Number(m[2]) : 0))
  const onceAngles = relAnglesOf(onceBlock)
  const onceOpacities = [...onceBlock.matchAll(/opacity:\s*([\d.]+)/g)].map((m) => Number(m[1]))
  assert.ok(onceAngles.length >= 4, 'qmarkSwayOnce 至少要有 起点/左/右/回摆 四个角度')
  const minAngle = Math.min(...onceAngles)
  const maxAngle = Math.max(...onceAngles)
  const amplitude = maxAngle - minAngle
  // ② 幅度加大（用户："幅度调大"）：≥20°
  assert.ok(minAngle <= -15, `向左晃要够明显（≤-15°），实际 ${minAngle}°`)
  assert.ok(maxAngle >= 10, `向右晃要够明显（≥10°），实际 ${maxAngle}°`)
  assert.ok(amplitude >= 20, `总幅度至少 20°（用户要求调大），实际 ${amplitude}°`)
  // ③ 顿一下，而且**要够长**（用户："中间停顿的时间延长一下"）：按百分比×总时长算出来 ≥1.2s
  const stops = [...onceBlock.matchAll(/(\d+)%\s*\{([^}]*)\}/g)]
    .map((m) => {
      const rel = relAnglesOf(m[2])
      return rel.length === 0 ? null : { pct: Number(m[1]), angle: rel[0] }
    })
    .filter(Boolean)
  const zeroAt = stops.filter((s) => s.angle === minAngle).map((s) => s.pct)
  assert.ok(zeroAt.length >= 2, '"顿一会"要体现为两个相同的最深左角关键帧')
  const onceDurationEarly = Number(css.match(/animation:\s*qmarkSwayOnce\s+([\d.]+)s/)?.[1])
  const pauseSec = ((zeroAt[zeroAt.length - 1] - zeroAt[0]) / 100) * onceDurationEarly
  assert.ok(pauseSec >= 1.2, `中间停顿要够长（≥1.2s，用户要求延长），实际 ${pauseSec.toFixed(2)}s`)
  // ④ 右晃之后**不许停顿**（只有一个最右角关键帧），随后立刻往回荡并淡出
  const rightAt = stops.filter((s) => s.angle === maxAngle)
  assert.equal(rightAt.length, 1, '右侧不许停顿（最右角只应出现一次）')
  const lastAngle = onceAngles[onceAngles.length - 1]
  const prevAngle = onceAngles[onceAngles.length - 2]
  // "晃回来后立刻淡出"：终点要往左回一点（< 最右），但也不能继续大幅左摆（≥0°）
  assert.ok(lastAngle < maxAngle, `终点必须在回摆途中（< 最右 ${maxAngle}°），实际 ${lastAngle}°`)
  assert.ok(lastAngle >= 0, `回摆途中就淡出，不许继续左摆过原位，实际 ${lastAngle}°`)
  assert.ok(prevAngle > lastAngle, '收尾必须是连续向左回摆（不是停在右侧）')
  assert.equal(onceOpacities[onceOpacities.length - 1], 0, '终点必须淡出（opacity 0）')
  assert.ok(onceOpacities.some((o) => o === 1), '淡出前必须是完全可见（opacity 1）')
  // ⑤ 时长拉长（用户："时间调长"）：≥3s
  const onceDuration = Number(css.match(/animation:\s*qmarkSwayOnce\s+([\d.]+)s/)?.[1])
  assert.ok(onceDuration >= 3, `一次性编排时长至少 3s（用户要求调长），实际 ${onceDuration}s`)
  // ⑥ 兜底位置：她头附近
  const fallback = block.match(/transform:\s*translate\(([\d.]+)%,\s*([\d.]+)%\)/)
  assert.ok(fallback, '#questionMark 必须有首帧兜底位置（translate 百分比）')
  const width = Number(block.match(/width:\s*([\d.]+)%/)?.[1])
  const centerPct = Number(fallback[1]) + width / 2
  assert.ok(centerPct >= 25 && centerPct <= 45, `问号中心 x 应在 25%~45%（离她别太远），实际 ${centerPct.toFixed(1)}%`)
  // ⑦ 常驻提问状态：一直轻摇、不淡出
  const loopBlock = css.match(/#questionMark\.loop\s+\.qmark-inner\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(loopBlock.length > 0, '必须有 .loop 规则')
  assert.ok(/qmarkSwayLoop/.test(loopBlock), '常驻问号要继续摇')
  assert.equal(/opacity/.test(loopBlock), false, '常驻问号不能淡出')
  assert.ok(/qmarkSwayLoop\s+([\d.]+)s\s+ease-in-out\s+infinite/.test(loopBlock), 'qmarkSwayLoop 必须无限循环')
  // ⑧ 一次性编排时长必须 ≤ 问号显示时长（否则演不完就被隐藏）
  const petJs = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  const flashMs = Number(petJs.match(/pokeExpression\('question',\s*(\d+)\)/)?.[1])
  assert.ok(flashMs >= 3000, `右键问号显示时长至少 3000ms（时间调长），实际 ${flashMs}ms`)
  assert.ok(
    Number.isFinite(onceDuration) && onceDuration * 1000 <= flashMs,
    `编排时长（${onceDuration}s）必须 ≤ 显示时长（${flashMs}ms）`,
  )
})

check('问号贴住「模型里问号位置上的画层」：每帧跟着她的骨骼/物理一起动', () => {
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  assert.ok(/function updateQuestionMarkPosition\(\)/.test(live2d), '必须有 updateQuestionMarkPosition()')
  // 每帧（beforeModelUpdate 钩子里）都要重算，否则她动的时候问号会"钉"在原地
  assert.ok(
    /on\('beforeModelUpdate',[\s\S]{0,900}updateQuestionMarkPosition\(\)/.test(live2d),
    'beforeModelUpdate（每帧）里必须调用 updateQuestionMarkPosition()',
  )
  assert.ok(/model\.toGlobal\(target\)/.test(live2d), '位置必须用 model.toGlobal 映射（自带镜像/缩放/位移）')
  // ⚠️ 核心：按"模型里问号位置附近的画层"做锚点（几何搜索，不依赖参数名/符号）
  assert.ok(/function calibrateQuestionGlyph\(\)/.test(live2d), '必须有一次性校准 calibrateQuestionGlyph()')
  assert.ok(
    /on\('beforeModelUpdate',[\s\S]{0,260}calibrateQuestionGlyph\(\)/.test(live2d),
    '校准要挂在每帧钩子里（等模型稳定几帧后执行一次）',
  )
  assert.ok(/function glyphCenterLocal\(\)/.test(live2d), '必须能读到锚点画层的实时中心')
  assert.ok(/glyphCalib\.localOffset/.test(live2d), '锚点偏移要固定（初始位置=模型问号的设计位置）')
  assert.ok(/glyph\.x \+ glyphCalib\.localOffset\.x/.test(live2d), '每帧 target = 画层中心 + 固定偏移')
  assert.ok(/QMARK_ANCHOR_U/.test(live2d) && /QMARK_ANCHOR_V/.test(live2d), '预测点用锚点常数（模型问号的设计位置）')
  assert.ok(/QMARK_LOCAL_W|QMARK_LOCAL_H/.test(live2d), '尺寸也要按模型缩放同步（大小设置变化时不跳）')
  const html = readFileSync(new URL('../packages/pet-shell/renderer/index.html', import.meta.url), 'utf8')
  assert.ok(/class="qmark-inner"/.test(html), 'index.html 里问号要有内层 .qmark-inner')
  // ⚠️ DOM 顺序：问号必须排在 canvas **之前**（画在下层）—— 头发摆过来是"挡住问号"，
  //    而不是问号盖在头发上（用户反馈"终点有时会覆盖到头发上"）。
  const domOrder = ['id="questionMark"', 'id="live2dCanvas"'].map((needle) => html.indexOf(needle))
  assert.ok(domOrder[0] >= 0 && domOrder[1] >= 0 && domOrder[0] < domOrder[1], '问号必须在 canvas 之前（下层，被头发自然遮挡）')
})

check('问号显示模式切换：右键=淡出，常驻提问=一直显示不淡出', () => {
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  // 模式由 syncDomQuestionMark 按「flash / loop」两个 class 切换
  assert.ok(/const mode = flashing \? 'flash' : 'loop'/.test(live2d), '显隐同步函数必须区分 flash / loop 两种模式')
  assert.ok(/el\.classList\.add\(mode\)/.test(live2d), '必须把模式写到 class 上（CSS 才知道放哪套规则）')
  assert.ok(/el\.classList\.remove\('flash', 'loop'\)/.test(live2d), '切模式前要清掉旧 class，避免两套规则叠加')
  // 连点右键要重新淡出（否则第二次点击会"接着上一次已经淡完"而不显示）
  assert.ok(/syncDomQuestionMark\(true\)/.test(live2d), 'pokeExpression 里必须强制重置')
  assert.ok(/void el\.offsetWidth/.test(live2d), '重置要强制 reflow（否则 class 改了也不重播）')
  // 常驻提问不能淡出
  const css = readFileSync(new URL('../packages/pet-shell/renderer/pet.css', import.meta.url), 'utf8')
  const loopBlock = css.match(/#questionMark\.loop\s+\.qmark-inner\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(loopBlock.length > 0, '必须有 .loop 规则')
  assert.equal(/opacity/.test(loopBlock), false, '常驻问号不许有 opacity 动画（不能淡出）')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[21] 行为开关（阶段 4：点击互动）')

check('点击互动开关：主进程推送 + 渲染端守卫 + 拖拽不受影响 + 右键面板照常', () => {
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/function sendBehavior\(win, reason\)/.test(main), '必须有 sendBehavior()')
  assert.ok(/webContents\.send\('pet:behavior'/.test(main), '必须发 pet:behavior 通道')
  assert.ok(
    /settings\.behavior\.clickInteraction !== before\.behavior\.clickInteraction/.test(main),
    '设置变了要重新推送（否则界面点了没反应）',
  )
  assert.ok(/sendBehavior\(win, '启动'\)/.test(main), 'fit-ready 时要补发（渲染端可能晚于 apply 就绪）')
  assert.ok(/sendBehavior\(win, '恢复默认'\)/.test(main), '恢复默认也要推送')
  const preload = readFileSync(new URL('../packages/pet-shell/preload.cjs', import.meta.url), 'utf8')
  assert.ok(/onBehavior:/.test(preload), 'preload 必须暴露 onBehavior')
  assert.ok(/'pet:behavior'/.test(preload), '通道名要和主进程一致')
  const pet = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.ok(
    /let behavior = \{ clickInteraction: true, bubble: true, blush: true \}/.test(pet),
    '渲染端要有默认全开的状态（点击互动 / 气泡 / 腮红）',
  )
  assert.ok(/api\.onBehavior\?\./.test(pet), '渲染端要订阅行为开关')
  assert.ok(/behavior\.clickInteraction === false/.test(pet), '点击互动关闭时必须跳过分区效果')
  // 拖拽必须先处理：关掉"点击互动"不能把"拖得动"也关掉（用户明确要求）
  const dragIdx = pet.indexOf('if (movedFar) {')
  const guardIdx = pet.indexOf('behavior.clickInteraction === false')
  assert.ok(dragIdx > 0 && guardIdx > dragIdx, '拖拽处理必须在点击互动守卫之前（关互动不影响拖拽）')
  assert.ok(/contextmenu/.test(pet), '右键面板链路必须仍然存在（不受这个开关影响）')
})

check('设置窗「行为」一节：控件存在 / 按 behavior 分组写盘 / 窗口高度不溢出', () => {
  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  assert.ok(/id="clickInteraction"/.test(html), '设置窗要有 #clickInteraction 开关')
  assert.ok(/id="bubbleTip"/.test(html), '设置窗要有 #bubbleTip 开关（头顶台词气泡）')
  assert.ok(/id="agentBubble"/.test(html), '设置窗要有 #agentBubble 开关（侧边智能体图标）')
  assert.ok(/data-tab="bubble"/.test(html), '设置窗要有「气泡与互动」页签')
  const js = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  assert.ok(/wireToggle\(clickInteractionEl, 'behavior', 'clickInteraction'/.test(js), '要按 behavior 分组写盘（不能写进 appearance）')
  assert.ok(/wireToggle\(bubbleTipEl, 'behavior', 'bubble'/.test(js), '气泡开关也要按 behavior 分组写盘')
  assert.ok(/wireToggle\(agentBubbleEl, 'behavior', 'agentBubble'/.test(js), '侧边智能体气泡开关要按 behavior 分组写盘')
  assert.ok(/state\.settings\?\.behavior/.test(js), 'paint 要回填 behavior 状态')
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const height = Number(main.match(/const SETTINGS_HEIGHT = (\d+)/)?.[1])
  assert.ok(height >= 380, `分 Tab 设置窗高度至少 380，实际 ${height}`)
})

check('气泡开关：渲染端守卫 + 调试注入通道 + 设置窗回填', () => {
  const pet = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  // showBubble 必须在**显示之前**守卫（关掉后连 DOM 都不该动）
  // 2026-11-08：签名变成 showBubble(text, options)，这里放宽到任意参数
  const fn = pet.match(/function showBubble\(text[^)]*\) \{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(fn.length > 0, '应能定位 showBubble()')
  const guardIdx = fn.indexOf('behavior.bubble === false')
  const showIdx = fn.indexOf('bubble.hidden = false')
  assert.ok(guardIdx > 0, 'showBubble 里必须有 behavior.bubble === false 守卫')
  assert.ok(guardIdx < showIdx, '守卫必须在显示之前（不能先弹再隐藏）')
  assert.ok(/\[气泡\]/.test(fn), '关闭/显示都要留日志（排查"点了没反应"）')
  // 调试注入：主进程 PET_FORCE_BUBBLE=1 发一条本地气泡，供 E2E 验证（不碰 DSH）
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/PET_FORCE_BUBBLE/.test(main), '必须有 PET_FORCE_BUBBLE 调试注入（E2E 用）')
  assert.ok(/send\('pet:bubble', '调试气泡/.test(main), '注入要真正走 pet:bubble 通道')
  // 设置窗回填
  const js = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  assert.ok(/bubbleTipEl\.checked = bubble === true/.test(js), 'paint 要回填气泡开关')
})

check('问号不颤动：合成层定位 / 尺寸不每帧重写 / 只跟踪脸基座 / 位置平滑', () => {
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  // 抽搐的三个真实来源（2026-10-12 用户："播动画的时候一直在颤动"）：
  //   ① 每帧改 left/top → 触发布局；② 每帧重写 width/height → 图片反复重采样；
  //   ③ 跟踪部件包含眼睛/嘴 → 眨眼、口型把平均中心拉动
  assert.ok(/translate3d\(/.test(live2d), '位置必须走 translate3d（合成层，不触发布局）')
  assert.equal(/el\.style\.left\s*=/.test(live2d), false, '不能再每帧写 left（会触发布局）')
  assert.equal(/el\.style\.top\s*=/.test(live2d), false, '不能再每帧写 top（会触发布局）')
  assert.ok(/qmarkLastSize/.test(live2d), '尺寸要缓存，只在模型缩放变化时才重写（每帧重写 = 反复重采样 = 颤）')
  assert.ok(/QMARK_SMOOTH/.test(live2d) && /qmarkSmooth/.test(live2d), '位置要有平滑（滤掉帧间微抖）')
  assert.ok(
    /QMARK_TRACK_PARTS = new Set\(\['Part18'\]\)/.test(live2d),
    '只跟踪 Part18（脸基座）：眼睛/嘴会随眨眼/口型动，算进来中心就会抖',
  )
  const css = readFileSync(new URL('../packages/pet-shell/renderer/pet.css', import.meta.url), 'utf8')
  assert.ok(/#questionMark\s*\{[^}]*will-change:\s*transform/s.test(css), '#questionMark 要 will-change: transform（提示合成层）')
})

check('审批由桌宠同意：来源优先级（profile > 设置窗 > 默认）+ 坏文件不炸 + 设置窗带重启提示', () => {
  // ① 纯函数：来源优先级
  assert.deepEqual(resolveApprovalViaPet({ approval: { viaPet: true } }, { behavior: { approvalViaPet: false } }), {
    value: true,
    source: 'plugin-config',
  }, 'profile 显式配置最高优先')
  assert.deepEqual(resolveApprovalViaPet({ approval: { viaPet: false } }, { behavior: { approvalViaPet: true } }), {
    value: false,
    source: 'plugin-config',
  }, 'profile 显式 false 也要压过设置窗')
  assert.deepEqual(resolveApprovalViaPet({}, { behavior: { approvalViaPet: false } }), {
    value: false,
    source: 'settings-window',
  }, '没写 profile 时听设置窗')
  assert.deepEqual(resolveApprovalViaPet({}, null), { value: true, source: 'default' }, '都没配 → 默认开（opt-out）')
  assert.deepEqual(resolveApprovalViaPet({ approval: { viaPet: 'false' } }, null), { value: true, source: 'default' }, '类型不对的配置要忽略，不能当 false')
  // ② 坏文件 / BOM / 空文件都不能让插件崩（BOM 是踩过的坑）
  assert.deepEqual(parsePetSettings('\uFEFF{"behavior":{"approvalViaPet":false}}'), { behavior: { approvalViaPet: false } }, 'BOM 要能解析')
  assert.equal(parsePetSettings('not json'), null, '坏文件 → null（走默认，不炸）')
  assert.equal(parsePetSettings(''), null, '空文件 → null')
  assert.equal(parsePetSettings('  '), null, '纯空白 → null')
  assert.equal(parsePetSettings(null), null, '非字符串 → null')
  // ③ 设置文件路径：插件目录 → 外壳的 .state/settings.json
  assert.equal(
    petSettingsPath(join(sep, 'repo', 'packages', 'pet-plugin')),
    join(sep, 'repo', 'packages', 'pet-shell', '.state', 'settings.json'),
    '设置文件路径必须指向 packages/pet-shell/.state/settings.json',
  )
  // ④ 插件接线：读设置文件 + 用纯函数 + 日志里写清来源
  const index = readFileSync(new URL('../packages/pet-plugin/index.js', import.meta.url), 'utf8')
  assert.ok(/from '\.\/approval-config\.js'/.test(index), '插件必须 import approval-config.js')
  assert.ok(/readFileSync\(petSettingsFile, 'utf8'\)/.test(index), '插件必须读外壳的设置文件')
  assert.ok(/petSettingsPath\(dirname\(fileURLToPath\(import\.meta\.url\)\)\)/.test(index), '默认路径必须是 packages/pet-shell/.state/settings.json')
  assert.ok(/process\.env\.PET_SETTINGS_PATH \|\|/.test(index), '要支持 PET_SETTINGS_PATH 覆盖（自测隔离/排障用）')
  assert.ok(/resolveApprovalViaPet\(config, petSettings\)/.test(index), '插件必须用纯函数决定是否接管审批')
  assert.ok(/来源：\$\{approvalSourceLabel\}/.test(index), '启动日志要写清来源（排查"为什么没过桌宠"）')
  // ⑤ 设置窗：开关 + "需重启 DSH"提示 + 分组写盘 + 高度
  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  assert.ok(/id="approvalViaPet"/.test(html), '设置窗要有 #approvalViaPet 开关')
  assert.ok(/改动需重启 DSH/.test(html), '界面上必须明确写"改动需重启 DSH"')
  const js = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  assert.ok(/wireToggle\(approvalViaPetEl, 'behavior', 'approvalViaPet'/.test(js), '要按 behavior 分组写盘')
  assert.ok(/重启 DSH 后生效/.test(js), '保存后的提示也要提醒重启 DSH')
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const height = Number(main.match(/const SETTINGS_HEIGHT = (\d+)/)?.[1])
  assert.ok(height >= 380, `分 Tab 设置窗高度至少 380，实际 ${height}`)
  // ⑥ 发行包必须带上新模块（漏了就是"插件启动直接 import 失败"）
  const release = readFileSync(new URL('../tools/lib/release-files.mjs', import.meta.url), 'utf8')
  assert.ok(/packages\/pet-plugin\/approval-config\.js/.test(release), '发行包必需清单要加 approval-config.js')
  // ⑦ ⚠️ 包内默认 patch **不能写死 viaPet** —— 写了它，设置窗开关就被"优先级"焊死
  //    （2026-10-28 实机事故：用户在设置窗关掉，但 profile 写着 viaPet:true → 一直是 true）
  const patch = readFileSync(new URL('../packages/pet-plugin/cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(/viaPet:\s*(true|false)/.test(patch), false, '包内 patch 不能写 viaPet（会把设置窗开关焊死）')
  assert.ok(/timeoutMs:\s*60000/.test(patch), 'timeoutMs 仍要保留在 patch 里')
})

check('DSH 换端口后自动重连：断线 → 重新发现 → 切地址重建 SSE（不再永久"未连接"）', () => {
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  // ① 地址必须是可变的（原来 const + 写死 19387 → DSH 换端口后永远连不上）
  assert.ok(/let DSH_URL = process\.env\.PET_DSH_URL \?\? DEFAULT_DSH_URL/.test(main), 'DSH_URL 必须是 let，且回退用 DEFAULT_DSH_URL（不写死端口）')
  assert.equal(/const DSH_URL = /.test(main), false, '不能再用 const 固定地址')
  // ② 依赖发现模块
  assert.ok(
    /import \{ DEFAULT_DSH_URL, parseListeningPorts, probePetHealth, resolveDshUrl \} from '\.\/dsh-discovery\.js'/.test(main),
    'main 必须从 dsh-discovery 导入发现能力',
  )
  assert.ok(/listListeningPorts/.test(main) && /netstat -ano -p TCP/.test(main), '运行期发现要能枚举监听端口')
  // ③ 断线时排期重新发现，连上时取消
  assert.ok(/if \(link\.connected\) cancelRediscover\(\)/.test(main), '连上要取消重新发现定时器')
  assert.ok(/else scheduleRediscover\(win\)/.test(main), '掉线要排期重新发现')
  // ④ 重新发现逻辑：先确认当前地址真挂 + 不读旧 env + 切前必须探测通过 + 切后重建 SSE
  const rediscover = main.match(/async function rediscoverDsh\(win\) \{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.ok(rediscover.length > 0, '必须有 rediscoverDsh()')
  assert.ok(/probePetHealth\(DSH_URL/.test(rediscover), '要先确认当前地址是否真的连不上（避免抖动时乱切）')
  assert.ok(/resolveDshUrl\(\{\}, ROUTE_PREFIX/.test(rediscover), '重新发现时不能信旧 env（PET_DSH_URL 可能是旧端口）')
  assert.ok(/await probePetHealth\(found\.url/.test(rediscover), '切之前必须探测新地址可用')
  assert.ok(/DSH_URL = found\.url/.test(rediscover), '必须更新 DSH_URL')
  assert.ok(/startSse\(win\)/.test(rediscover), '切地址后要重建 SSE')
  assert.ok(/DSH 地址变化/.test(rediscover), '切换要留日志（排查关键）')
  // ⑤ 首次启动没有 launcher 地址时，立刻做一轮发现
  assert.ok(/if \(!DSH_URL_FROM_ENV && !initialDiscoveryDone\)/.test(main), '没有 env 地址时启动要立刻发现')
})

check('审批开关**真的**改变插件行为：设置窗写 false 就不注册应答者（apply 时读一次）', () => {
  // 2026-10-28 实机事故的回归护栏：profile 曾写死 viaPet:true，设置窗关掉也不生效。
  // 这里用 PET_SETTINGS_PATH 指向临时设置文件，直接验"设置窗的值 → 插件行为"。
  const file = join(process.cwd(), '.cache', `_test-settings-${process.pid}.json`)
  const prev = process.env.PET_SETTINGS_PATH
  const writeSettings = (viaPet) =>
    writeFileSync(file, JSON.stringify({ version: 1, behavior: { clickInteraction: true, bubble: true, approvalViaPet: viaPet } }), 'utf8')
  try {
    // ① 关掉：不注册 approval/request 应答者，日志写明"否 / 来源设置窗"
    process.env.PET_SETTINGS_PATH = file
    writeSettings(false)
    const off = createMockCtx({ agents: () => undefined })
    const offTeardown = apply(off.ctx, { pathPrefix: '/xilian-pet', createUserMessage: stubCreateUserMessage })
    try {
      assert.equal(off.listeners.get('approval/request')?.length ?? 0, 0, '设置窗关掉时**不该**注册审批应答者')
      assert.ok(
        off.warnings.some((w) => w.includes('[审批]') && w.includes('否') && w.includes('桌宠设置窗')),
        `日志应报"否（来源：桌宠设置窗）"，实际：${off.warnings.filter((w) => w.includes('[审批]')).join(' | ') || '(无)'}`,
      )
    } finally {
      offTeardown()
    }
    // ② 打开（对照）：注册应答者，日志"是 / 来源设置窗"
    writeSettings(true)
    const on = createMockCtx({ agents: () => undefined })
    const onTeardown = apply(on.ctx, { pathPrefix: '/xilian-pet', createUserMessage: stubCreateUserMessage })
    try {
      assert.equal(on.listeners.get('approval/request')?.length ?? 0, 1, '设置窗打开时应注册审批应答者')
      assert.ok(
        on.warnings.some((w) => w.includes('[审批]') && w.includes('是') && w.includes('桌宠设置窗')),
        `日志应报"是（来源：桌宠设置窗）"，实际：${on.warnings.filter((w) => w.includes('[审批]')).join(' | ') || '(无)'}`,
      )
    } finally {
      onTeardown()
    }
  } finally {
    if (prev === undefined) delete process.env.PET_SETTINGS_PATH
    else process.env.PET_SETTINGS_PATH = prev
    try {
      rmSync(file, { force: true })
    } catch {
      /* ignore */
    }
  }
})

check('patch 文件不许有重复键（YAML 重复键会让整包补丁解析失败 → 插件整个不加载）', () => {
  // 2026-10-28 实机事故：改包内 patch 时留了一条重复的 `timeoutMs`，
  // DSH 重启后 `/xilian-pet/health` 直接 404（插件根本没 apply），排查半天才定位到 YAML。
  // 这里按"缩进层级 + 键名"做重复检查（注释行跳过）。
  const files = ['../packages/pet-plugin/cordis.patch.yml', '../../cordis.patch.yml']
  let checkedAny = false
  for (const rel of files) {
    const url = new URL(rel, import.meta.url)
    if (!existsSync(url)) continue
    checkedAny = true
    const text = readFileSync(url, 'utf8')
    const seen = new Map()
    const dup = []
    text.split(/\r?\n/).forEach((line, i) => {
      if (/^\s*#/.test(line)) return
      const m = line.match(/^(\s+)([A-Za-z_][\w-]*):(\s|$)/)
      if (!m) return
      const key = `${m[1].length}|${m[2]}`
      if (seen.has(key)) dup.push(`${m[2]}（第 ${seen.get(key) + 1} 与 ${i + 1} 行）`)
      else seen.set(key, i)
    })
    assert.deepEqual(dup, [], `${rel} 存在重复键：${dup.join(', ')}`)
  }
  assert.equal(checkedAny, true, '一个 patch 文件都没找到，检查形同虚设')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[22] 峰谷时段：面板头部胶囊（DeepSeek 峰价判定，纯函数）')
//
// 规则来源：官方定价页《模型 & 价格》——“北京时间周一至周五（不含中国法定节假日）
// 9:00-12:00、14:00-18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。”
// 用户 2026-11-07 的口径里漏了“周一至周五”，这里按官方原文写断言（周六 10 点 = 空闲）。

const HOL = buildHolidaySet(HOLIDAYS)
const at = (iso) => new Date(iso).getTime()
const isoOf = (ms) => new Date(ms).toISOString()

check('峰谷判定：周一至周五 9-12 / 14-18 才是高峰，边界左闭右开', () => {
  // 2026-11-09 是周一（今天 11-07 是周六，所以拿"下周一"当基准）
  for (const [iso, expect] of [
    ['2026-11-09T08:59:59+08:00', false],
    ['2026-11-09T09:00:00+08:00', true], // 9:00 整已经是高峰
    ['2026-11-09T11:59:59+08:00', true],
    ['2026-11-09T12:00:00+08:00', false], // 12:00 整已经是空闲
    ['2026-11-09T13:59:59+08:00', false],
    ['2026-11-09T14:00:00+08:00', true],
    ['2026-11-09T17:59:59+08:00', true],
    ['2026-11-09T18:00:00+08:00', false], // 18:00 整已经是空闲
    ['2026-11-09T23:30:00+08:00', false],
  ]) {
    assert.equal(isPeakAt(at(iso), HOL), expect, `${iso} 应${expect ? '' : '不'}算高峰`)
  }
  // 规则本身也锁住：改窗口/改时区偏移必须改到这里（否则自测红）
  assert.deepEqual(PEAK_WINDOWS, [[540, 720], [840, 1080]], '高峰窗口就是 9-12、14-18（左闭右开）')
  assert.equal(BEIJING_UTC_OFFSET_MS, 8 * 3600 * 1000, '规则说的是北京时间，不是宿主本地时间')
})

check('峰谷判定：周末、法定节假日、调休补班日一律空闲（对齐官方口径）', () => {
  assert.equal(isPeakAt(at('2026-11-07T10:00:00+08:00'), HOL), false, '周六 10 点（就是今天这个时刻）必须空闲')
  assert.equal(isPeakAt(at('2026-11-08T10:00:00+08:00'), HOL), false, '周日')
  assert.equal(isPeakAt(at('2026-10-02T10:00:00+08:00'), HOL), false, '国庆（周五）全天空闲')
  assert.equal(isPeakAt(at('2026-02-20T10:00:00+08:00'), HOL), false, '春节（周五）全天空闲')
  assert.equal(isPeakAt(at('2027-06-09T10:00:00+08:00'), HOL), false, '2027 端午（周三）全天空闲')
  // 官方写的是“周一至周五（不含法定节假日）”，所以**调休补班的周六仍然是空闲**
  assert.equal(isPeakAt(at('2026-10-10T10:00:00+08:00'), HOL), false, '2026 调休补班的周六仍算空闲')
  assert.equal(isPeakAt(at('2027-05-08T10:00:00+08:00'), HOL), false, '2027 调休补班的周六仍算空闲')
})

check('峰谷：下次切换点算对（跳过午休 / 周末 / 整段假期）', () => {
  assert.equal(isoOf(nextSwitchAt(at('2026-11-09T08:00:00+08:00'), HOL)), isoOf(at('2026-11-09T09:00:00+08:00')))
  assert.equal(isoOf(nextSwitchAt(at('2026-11-09T09:30:00+08:00'), HOL)), isoOf(at('2026-11-09T12:00:00+08:00')))
  assert.equal(isoOf(nextSwitchAt(at('2026-11-09T12:30:00+08:00'), HOL)), isoOf(at('2026-11-09T14:00:00+08:00')))
  assert.equal(isoOf(nextSwitchAt(at('2026-11-09T17:30:00+08:00'), HOL)), isoOf(at('2026-11-09T18:00:00+08:00')))
  // 周五 18:00 之后 → 下周一 9:00
  assert.equal(isoOf(nextSwitchAt(at('2026-11-13T18:30:00+08:00'), HOL)), isoOf(at('2026-11-16T09:00:00+08:00')))
  // 国庆前夜（周三）→ 假期结束后的 10-08 9:00
  assert.equal(isoOf(nextSwitchAt(at('2026-09-30T18:30:00+08:00'), HOL)), isoOf(at('2026-10-08T09:00:00+08:00')))
  // 春节前一天（周六）→ 9 天假期结束后的 2-24 9:00
  assert.equal(isoOf(nextSwitchAt(at('2026-02-14T12:00:00+08:00'), HOL)), isoOf(at('2026-02-24T09:00:00+08:00')))
  const now = at('2026-11-09T10:00:00+08:00')
  assert.ok(nextSwitchAt(now, HOL) > now, '下次切换必须在未来')
})

check('峰谷：胶囊文案（倒计时不带秒，够粗就够用）', () => {
  assert.equal(describeCountdown(30 * 1000), '1 分钟')
  assert.equal(describeCountdown(15 * 60 * 1000), '15 分钟')
  assert.equal(describeCountdown(60 * 60 * 1000), '1 小时')
  assert.equal(describeCountdown(90 * 60 * 1000), '1 小时 30 分')
  assert.equal(describeCountdown(24 * 3600 * 1000), '1 天')
  assert.equal(describeCountdown(26 * 3600 * 1000), '1 天 2 小时')
  // peakStatus 要和两个底层函数一致（否则画出来的和算出来的会打架）
  const s = peakStatus(at('2026-11-09T10:30:00+08:00'), HOL)
  assert.equal(s.peak, true)
  assert.equal(s.label, '高峰')
  assert.equal(s.countdown, '1 小时 30 分')
  assert.equal(s.nextAt, at('2026-11-09T12:00:00+08:00'))
})

check('峰谷：未录数据的年份要能报出来，并退回“周一至周五”判断', () => {
  const s = peakStatus(at('2028-01-05T10:00:00+08:00'), HOL) // 周三，表里没有 2028
  assert.equal(s.covered, false, '2028 年不在表里 → covered=false（渲染端据此打告警）')
  assert.equal(s.peak, true, '没数据时退回“周一至周五”，不能直接崩/空着')
  assert.equal(peakStatus(at('2026-11-09T10:00:00+08:00'), HOL).covered, true)
})

check('峰谷：节假日表覆盖 2026/2027，日期格式与往返换算都对', () => {
  for (const year of [2026, 2027]) {
    assert.ok(HOL.years.has(year), `节假日表必须覆盖 ${year}（官方通知已发布）`)
  }
  const all = Object.values(HOLIDAYS.years).flat()
  assert.ok(all.length >= 60, `两年假期日期应 ≥60 条，实际 ${all.length}`)
  for (const key of all) {
    assert.match(key, /^\d{4}-\d{2}-\d{2}$/, `格式不对：${key}`)
    // 往返一致 = beijingParts 的时区换算没把日期算错（宿主时区不同也不该变）
    assert.equal(beijingParts(at(`${key}T12:00:00+08:00`)).dateKey, key)
  }
  // 抽查几段"周中也放假"的：这些正是最容易漏掉、一漏就会把峰价判错的
  const offWeekdays = ['2026-02-16', '2026-02-20', '2026-10-01', '2026-10-07', '2027-02-08', '2027-10-07']
  for (const key of offWeekdays) assert.ok(all.includes(key), `节假日表缺 ${key}`)
  // 假期首尾也要在（春节 9 天 / 国庆 7 天）
  for (const key of ['2026-02-15', '2026-02-23', '2027-02-05', '2027-02-13', '2027-10-01', '2027-10-07']) {
    assert.ok(all.includes(key), `节假日表缺 ${key}`)
  }
})

check('峰谷：北京时间换算与宿主时区无关（用 UTC 时间戳说话）', () => {
  // 01:00Z = 北京 09:00 → 高峰；00:59:59Z = 北京 08:59:59 → 空闲。
  // 如果实现里误用了「宿主本地时间」，在非 +08:00 的机器上这条会红。
  assert.equal(isPeakAt(at('2026-11-09T01:00:00Z'), HOL), true)
  assert.equal(isPeakAt(at('2026-11-09T00:59:59Z'), HOL), false)
  assert.equal(isPeakAt(at('2026-11-09T04:00:00Z'), HOL), false) // 04:00Z = 北京 12:00 → 空闲
  const p = beijingParts(0)
  assert.equal(p.dateKey, '1970-01-01')
  assert.equal(p.minutes, 8 * 60, 'epoch 在北京时间是 08:00')
})

check('峰谷上下文条接线：menu.html 是模块脚本、底部按需挂载、JS 会重算', () => {
  const renderer = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const html = readFileSync(new URL('menu.html', renderer), 'utf8')
  const css = readFileSync(new URL('menu.css', renderer), 'utf8')
  const js = readFileSync(new URL('menu.js', renderer), 'utf8')

  assert.ok(/id="menuFooter"/.test(html), 'menu.html 缺 #menuFooter（底部上下文条容器）')
  assert.ok(/type="module"[^>]*src="menu\.js"/.test(html), 'menu.js 必须是 type="module"')
  assert.ok(/\.peak-dot\.on\b/.test(css), 'menu.css 要区分高峰/空闲点样式')
  assert.ok(/var\(--xl-fs-label\)/.test(css), '上下文条字号要走 token')
  assert.ok(/import \{ HOLIDAYS \} from '\.\/holidays\.js'/.test(js), 'menu.js 要引节假日表')
  assert.ok(/peakStatus\(/.test(js) && /renderDeepSeekFooter\(/.test(js), 'menu.js 要按需渲染 DeepSeek 峰谷底部条')
  assert.ok(/visibilitychange/.test(js), '面板是复用窗口：重新弹出时要重算')
  assert.ok(/setInterval\(/.test(js), '面板一直开着也要自动刷新峰谷与耗时')
})

check('menu-model v2：单源 DSH 视图、行动优先级排序、收下完成项归入空闲', () => {
  const now = 1_700_000_000_000
  const view = buildMenuView(
    {
      link: { connected: true, url: 'http://127.0.0.1:63974' },
      sessions: [
        { sessionId: 's-idle', title: '旧会话', state: 'idle', lastActivityAt: now - 600_000 },
        { sessionId: 's-done', title: '刚完成', state: 'done', lastActivityAt: now - 12_000 },
        { sessionId: 's-run', title: '正在跑', state: 'running', lastActivityAt: now - 35_000 },
      ],
      urgent: [{ id: 'ap-1', source: 'dsh', kind: 'approval', title: '高危命令', canDecideInline: true }],
      tokens: { total: 124_000, cacheHitRate: 0.86 },
    },
    {},
    now,
  )
  assert.equal(view.globalPill.tone, 'urgent')
  assert.equal(view.globalPill.text, '1 项待处理')
  assert.equal(view.sources.length, 1)
  assert.equal(view.sources[0].id, 'dsh')
  assert.equal(view.sources[0].status, 'urgent')
  assert.equal(view.showDeepSeekContext, true)
  assert.deepEqual(
    view.activeSessions.map((s) => s.sessionId),
    ['s-run', 's-done'],
    '活跃会话按状态优先级排：running 在 done 之前',
  )
  assert.equal(view.activeSessions[0].elapsed, '35s')
  assert.equal('idleSessions' in view, false, '已移除空闲对话展示')

  // 收下已完成项 + 处理完审批后，全局胶囊降为 running，完成项直接从列表移除
  const after = buildMenuView(
    {
      link: { connected: true, url: 'http://127.0.0.1:63974' },
      sessions: [
        { sessionId: 's-idle', title: '旧会话', state: 'idle', lastActivityAt: now - 600_000 },
        { sessionId: 's-done', title: '刚完成', state: 'done', lastActivityAt: now - 12_000 },
        { sessionId: 's-run', title: '正在跑', state: 'running', lastActivityAt: now - 35_000 },
      ],
      urgent: [{ id: 'ap-1', source: 'dsh', kind: 'approval', title: '高危命令', canDecideInline: true }],
    },
    { dismissedIds: new Set(['s-done']), decidedUrgentIds: new Set(['ap-1']) },
    now,
  )
  assert.equal(after.globalPill.tone, 'running')
  assert.equal(after.urgent.length, 0)
  assert.deepEqual(after.activeSessions.map((s) => s.sessionId), ['s-run'])
})

check('menu-model v2：多 Agent 筛选与 DeepSeek 上下文条按需隐身', () => {
  const now = 1_700_000_000_000
  const baseData = {
    sources: [
      { id: 'agy', name: 'AGY', status: 'running', detail: 'Antigravity', activeCount: 1 },
      { id: 'codex', name: 'Codex', status: 'online', detail: 'Codex', activeCount: 0 },
      { id: 'dsh', name: 'DSH', status: 'offline', detail: 'DSH 未启动', activeCount: 0 },
    ],
    collabs: [
      {
        id: 'c1',
        orchestrator: 'agy',
        title: '登录重构',
        stageText: '验收中',
        workers: [{ id: 'w1', source: 'codex', text: '改 auth.ts', status: 'done' }],
      },
    ],
    sessions: [
      { sessionId: 's-codex', source: 'codex', title: '修样式', state: 'done', lastActivityAt: now - 5_000 },
    ],
  }
  const allView = buildMenuView(baseData, {}, now)
  assert.equal(allView.showDeepSeekContext, false, 'DSH 离线时不显示 DeepSeek 峰谷/缓存条')
  assert.equal(allView.collabs.length, 1)

  const codexOnly = buildMenuView(baseData, { selectedSource: 'codex' }, now)
  assert.equal(codexOnly.collabs.length, 1, '按 worker 来源筛选时仍保留相关协作链')
  assert.equal(codexOnly.activeSessions.length, 1)

  const dshOnly = buildMenuView(baseData, { selectedSource: 'dsh' }, now)
  assert.equal(dshOnly.collabs.length, 0)
  assert.equal(dshOnly.activeSessions.length, 0)
  assert.equal(sourceBadgeLabel('agy'), 'AGY')
  assert.equal(formatTokens(124_000), '12.4 万')
  assert.equal(formatElapsed(now - 95_000, now, 'elapsed'), '1m 35s')

  // DSH 断线或上游标记 reconnecting 时，面板不再展示刺眼的「重连中」红点/文案，统一按离线展示
  const disconnectedView = buildMenuView(
    {
      sessions: [],
      urgent: [],
      collabs: [],
      link: { connected: false, error: 'ECONNREFUSED' },
    },
    {},
    now,
  )
  assert.equal(disconnectedView.sources[0].status, 'offline')
  assert.equal(disconnectedView.globalPill.tone, 'idle')
  assert.equal(disconnectedView.globalPill.text, '未连接')
  assert.equal(disconnectedView.generalFooter, '等待 Agent 连接…')

  const normalizedReconnecting = buildMenuView(
    {
      sources: [
        { id: 'dsh', name: 'DSH', status: 'reconnecting', activeCount: 0 },
        { id: 'codex', name: 'Codex', status: 'online', activeCount: 0 },
      ],
      sessions: [],
      urgent: [],
      collabs: [],
    },
    {},
    now,
  )
  assert.equal(normalizedReconnecting.sources[0].status, 'offline')
  assert.equal(normalizedReconnecting.globalPill.text, '全部空闲')
  assert.equal(normalizedReconnecting.generalFooter, '1 个 Agent 在线观测中')

  // 设置停用某个来源后：sources 列表不展示它；全部停用（sources: []）也不回退冒出 DSH；选中已停用来源自动回退全部
  const emptySourcesView = buildMenuView(
    { sources: [], sessions: [], urgent: [], collabs: [], link: { connected: false } },
    { selectedSource: 'dsh' },
    now,
  )
  assert.deepEqual(emptySourcesView.sources, [], '全部来源停用时不应回退冒出默认 DSH')
  assert.equal(emptySourcesView.showDeepSeekContext, false)

  const hub = createPetHub({ now: () => now })
  hub.ingestEvent({ source: 'codex', sessionId: 'c1', title: 'Codex · demo', state: 'running', timestamp: now })
  hub.ingestEvent({ source: 'agy', sessionId: 'a1', title: 'AGY · task', state: 'running', timestamp: now })
  assert.deepEqual(hub.getMenuData().sources.map((s) => s.id), ['dsh', 'agy', 'codex'])

  hub.setSourceEnabled('codex', false)
  assert.deepEqual(hub.getMenuData().sources.map((s) => s.id), ['dsh', 'agy'], '停用的来源必须从右键菜单来源栏移除')
  assert.equal(hub.getMenuData().sessions.some((s) => s.source === 'codex'), false, '停用后残留会话须一并清理')
  hub.ingestEvent({ source: 'codex', sessionId: 'c2', title: 'Codex · ignored', state: 'running', timestamp: now })
  assert.equal(hub.getMenuData().sessions.some((s) => s.source === 'codex'), false, '停用后新上报事件也须被忽略')

  // 若先前筛选了被停用的来源，视图必须自动回退为「全部」以免卡死在空页
  const fallbackView = buildMenuView(hub.getMenuData(), { selectedSource: 'codex' }, now)
  assert.equal(fallbackView.activeSessions.length, 1)
  assert.equal(fallbackView.activeSessions[0].source, 'agy')

  hub.setSourceEnabled('codex', true)
  assert.deepEqual(hub.getMenuData().sources.map((s) => s.id), ['dsh', 'agy', 'codex'], '重新启用后恢复显示')
})

check('computeCardHeight：窗口被压到 156px 后内容溢出必须算出真实高度（回归实机高度锁死）', () => {
  // 复现 2026-12-24 实机：窗口已缩至 156px，活跃会话增多导致 .m-body 溢出 184px
  assert.equal(
    computeCardHeight({ cardHeight: 156, bodyClientHeight: 40, bodyScrollHeight: 224 }),
    340,
    '必须把 .m-body 被吞掉的溢出高度加回来，否则窗口永远卡死在 156px',
  )
  // 无溢出时（收起/变矮）保持卡片实际高度
  assert.equal(computeCardHeight({ cardHeight: 162.3, bodyClientHeight: 50, bodyScrollHeight: 50 }), 163)
  assert.equal(computeCardHeight({ cardHeight: 0, bodyClientHeight: 0, bodyScrollHeight: 100 }), 0)
})

// ─────────────────────────────────────────────────────────────
console.log('\n[23] 桌面快捷方式（图标落点必须纯 ASCII，否则 Windows 画白纸图标）')
//
// 2026-11-08 实测：同一个 .ico，放 C:\Users\Public 显示正常；放含中文的仓库路径 →
// Windows 把快捷方式图标画成"白纸"（而 LoadImage/ExtractIconEx 读它是好的，极易误判）。
// 所以图标必须复制到一个纯 ASCII 目录再让快捷方式指过去。

check('快捷方式：图标落点只选纯 ASCII 目录，取不到就明确失败', () => {
  assert.equal(isAsciiPath('C:\\Users\\Public\\XilianPet'), true)
  assert.equal(isAsciiPath('C:\\Users\\张三\\XilianPet'), false)
  assert.equal(isAsciiPath(''), false)
  assert.equal(isAsciiPath(undefined), false)

  const preferred = planShortcut({
    repoRoot: 'C:\\Users\\怒C大伟出奇迹\\dsh-projects\\xilian pet',
    env: { PUBLIC: 'C:\\Users\\Public', ProgramData: 'C:\\ProgramData', SystemRoot: 'C:\\Windows' },
  })
  assert.equal(preferred.ok, true)
  assert.equal(preferred.via, 'PUBLIC')
  assert.equal(isAsciiPath(preferred.iconDest), true)
  assert.equal(preferred.iconDest.endsWith(ICON_FILE), true)
  assert.equal(preferred.linkName, LINK_NAME)
  // 方案 B：目标指向微软已签名的 wscript.exe，参数指向 tools/start-pet.vbs（不直指 .cmd，免安全警告且无黑窗）
  assert.equal(preferred.target, wscriptPath({ SystemRoot: 'C:\\Windows' }))
  assert.equal(preferred.target.toLowerCase().endsWith('wscript.exe'), true)
  assert.equal(preferred.target.toLowerCase().endsWith('.cmd'), false)
  assert.equal(preferred.workingDirectory, 'C:\\Users\\怒C大伟出奇迹\\dsh-projects\\xilian pet')
  assert.ok(preferred.launcherScript.endsWith('start-pet.vbs'))
  assert.equal(preferred.arguments, `"${preferred.launcherScript}"`, '含空格/中文的路径必须用双引号包住')
  assert.equal(LAUNCHER_VBS_REL, 'tools/start-pet.vbs')

  // %PUBLIC% 含中文 → 自动退到 %ProgramData%
  const fallback = planShortcut({
    repoRoot: 'C:\\repo',
    env: { PUBLIC: 'D:\\用户\\Public', ProgramData: 'C:\\ProgramData' },
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.via, 'ProgramData')
  assert.equal(isAsciiPath(fallback.iconDest), true)

  // 两个都含中文 → 宁可不建快捷方式，也不要建一个白纸图标的快捷方式
  const none = planShortcut({ repoRoot: 'C:\\repo', env: { PUBLIC: 'D:\\用户\\Public', ProgramData: 'D:\\数据' } })
  assert.equal(none.ok, false)
  assert.ok(String(none.reason).includes('ASCII'))
})

check('快捷方式：启动图标已入库，是合法的多尺寸 ICO（从小到大）', () => {
  const bytes = readFileSync(new URL('../packages/pet-shell/launcher-icon.ico', import.meta.url))
  assert.ok(bytes.length > 10000, `图标太小（${bytes.length} B），可能是占位或截断`)
  assert.equal(bytes.readUInt16LE(0), 0, 'ICO 头 reserved 必须为 0')
  assert.equal(bytes.readUInt16LE(2), 1, 'ICO 头 type 必须为 1')
  const count = bytes.readUInt16LE(4)
  assert.ok(count >= 6, `帧数应 ≥6，实际 ${count}`)
  const dims = []
  for (let i = 0; i < count; i += 1) {
    const p = 6 + i * 16
    const w = bytes[p] === 0 ? 256 : bytes[p]
    const h = bytes[p + 1] === 0 ? 256 : bytes[p + 1]
    const len = bytes.readUInt32LE(p + 8)
    const off = bytes.readUInt32LE(p + 12)
    assert.equal(w, h, `第 ${i} 帧不是正方形（${w}x${h}）`)
    assert.ok(off + len <= bytes.length, `第 ${i} 帧越界`)
    dims.push(w)
  }
  assert.ok(dims.includes(16), `应有 16px 帧，实际 ${dims.join('/')}`)
  assert.ok(dims.includes(48), '应有 48px 帧（桌面默认尺寸）')
  assert.ok(dims.includes(256), '应有 256px 帧')
  assert.deepEqual(dims, [...dims].sort((a, b) => a - b), '帧必须从小到大（index 0 是最小尺寸）')
})

check('快捷方式：PowerShell 脚本必须纯 ASCII（PS 5.1 按 GBK 解 BOM-less .ps1）', () => {
  const bytes = readFileSync(new URL('../tools/make-desktop-shortcut.ps1', import.meta.url))
  const offenders = []
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] > 0x7e) offenders.push(`${i}(${bytes[i]})`)
  assert.deepEqual(offenders.slice(0, 5), [], `脚本里有非 ASCII 字节：${offenders.slice(0, 5).join(', ')}`)
  const src = bytes.toString('utf8')
  assert.ok(src.includes('[^\\x20-\\x7E]'), '脚本要自己复核 IconDest 是 ASCII（第二道闸）')
  assert.ok(src.includes('IconLocation'), '脚本必须设置 IconLocation')
  assert.ok(src.includes('readback mismatch: Arguments'), '脚本必须回读校验 Arguments')
  assert.ok(src.includes('readback mismatch'), '脚本必须回读校验（不信 Save() 的返回值）')
  assert.ok(src.includes("GetFolderPath('Desktop')"), '桌面路径要走 GetFolderPath（OneDrive 重定向）')
  assert.ok(src.includes('SHChangeNotify'), '写完要通知 shell 刷新图标')
})

check('快捷方式：VBS 静默启动器纯 ASCII、隐藏窗口并传 --silent 避免 pause 卡死', () => {
  const bytes = readFileSync(new URL('../tools/start-pet.vbs', import.meta.url))
  const offenders = []
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] > 0x7e) offenders.push(`${i}(${bytes[i]})`)
  assert.deepEqual(offenders.slice(0, 5), [], `VBS 里有非 ASCII 字节：${offenders.slice(0, 5).join(', ')}`)
  const src = bytes.toString('utf8')
  assert.ok(src.includes('WScript.ScriptFullName'), 'VBS 要相对自身定位仓库根（不写死路径）')
  assert.ok(src.includes('start-pet.cmd'), 'VBS 要委托 start-pet.cmd（复用同一套 find-node 链）')
  assert.ok(src.includes('--silent'), 'VBS 必须传 --silent，避免失败时在隐藏窗口里 pause 永久挂起')
  assert.ok(src.includes(', 0, False'), 'VBS 必须以隐藏窗口(0)异步(False)拉起')

  const launchSrc = readFileSync(new URL('../packages/pet-shell/scripts/launch.mjs', import.meta.url), 'utf8')
  assert.ok(launchSrc.includes("'--silent'"), 'launch.mjs 必须过滤掉 --silent，不能透传给 Electron')
})

check('快捷方式：安装器真的会建它，发行包必需清单四项齐全', () => {
  const setup = readFileSync(new URL('../tools/setup.mjs', import.meta.url), 'utf8')
  assert.ok(setup.includes('planShortcut({ repoRoot: ROOT })'), 'setup.mjs 要用 planShortcut 规划路径')
  assert.ok(setup.includes('make-desktop-shortcut.ps1'), 'setup.mjs 要调用生成脚本')
  assert.ok(setup.includes('-LauncherScript'), 'setup.mjs 要把 VBS 路径传给生成脚本')
  const list = requiredInRelease({})
  for (const rel of [
    'packages/pet-shell/launcher-icon.ico',
    'tools/make-desktop-shortcut.ps1',
    'tools/lib/desktop-shortcut.mjs',
    'tools/start-pet.vbs',
  ]) {
    assert.ok(list.includes(rel), `发行包必需清单缺 ${rel}`)
  }
  assert.equal(list.some((rel) => rel.startsWith('.cache/')), false, '必需清单不该引用 .cache（那里不会进包）')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[24] 工作时气泡：6 句轮换 + 羽毛笔（内容来自用户 2026-11-08 给的 文本.txt）')

check('气泡文案：7 句完整轮换不重复、第 8 次回到第一句', () => {
  assert.deepEqual(BUBBLE_LINES, [
    '少女思考中...',
    '正在把 Bug 伪装成新特性...',
    '迷迷迷...迷迷！',
    '正在你的电脑中下载崩坏星穹铁道...',
    '正在构思新故事...',
    '正在帮你假装很忙...',
    '正在落笔...',
  ])
  const seen = []
  let index = -1
  for (let i = 0; i < BUBBLE_LINES.length; i += 1) {
    const step = nextBubbleLine(index)
    assert.equal(step.index, i)
    index = step.index
    seen.push(step.text)
  }
  assert.deepEqual(seen, BUBBLE_LINES, '轮换一轮应恰好覆盖全部 7 句且不重复')
  assert.equal(nextBubbleLine(index).index, 0, '第 8 次要回到第一句（循环）')
  assert.equal(nextBubbleLine(-1).index, 0, '第一句从 -1 开始')
  assert.equal(nextBubbleLine(NaN).index, 0, '非法下标当第一句处理')
})

check('气泡羽毛笔素材：96px、白底已转透明、线条是主题粉', () => {
  const bytes = readFileSync(new URL('../packages/pet-shell/renderer/assets/bubble-quill.png', import.meta.url))
  assert.ok(bytes.length > 2000, `素材太小（${bytes.length} B），像占位图`)
  const px = decodePngRgba(bytes)
  assert.ok(px, '必须是 8-bit RGBA PNG（解码失败）')
  assert.equal(px.width, 96)
  assert.equal(px.height, 96)
  const total = px.width * px.height
  let transparent = 0
  let ink = 0
  let pink = 0
  for (let i = 0; i < px.data.length; i += 4) {
    const r = px.data[i]
    const g = px.data[i + 1]
    const b = px.data[i + 2]
    const a = px.data[i + 3]
    if (a < 8) transparent += 1 // 生成图白底带纸纹噪声，alpha 1~6 也算透明
    if (a > 60) {
      ink += 1
      if (r > 170 && r - g > 25 && r > b - 20) pink += 1
    }
  }
  assert.ok(transparent / total > 0.5, `白底应已转透明（透明像素只有 ${(transparent / total * 100).toFixed(1)}%）`)
  assert.ok(ink / total > 0.02, `线条像素太少（${(ink / total * 100).toFixed(1)}%），可能只留了点边`)
  assert.ok(ink / total < 0.45, `线条像素太多（${(ink / total * 100).toFixed(1)}%），像没抠干净的实心图`)
  assert.ok(pink / ink > 0.8, `线条应偏主题粉 #e889a6（符合率只有 ${(pink / ink * 100).toFixed(1)}%）`)
})

check('气泡接线：模块挂全局、pet.js 画行+限流、CSS 用素材、发行包清单带上', () => {
  const renderer = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const html = readFileSync(new URL('index.html', renderer), 'utf8')
  const pet = readFileSync(new URL('pet.js', renderer), 'utf8')
  const css = readFileSync(new URL('pet.css', renderer), 'utf8')

  assert.ok(/<script type="module" src="bubble-lines\.js"><\/script>/.test(html), 'index.html 要用模块方式引入 bubble-lines.js')
  assert.ok(pet.includes('window.XL_BUBBLE_LINES'), 'pet.js 要读模块挂的全局（普通脚本不能 import）')
  assert.ok(pet.includes('showActivityBubble('), 'activity 帧要走新文案')
  assert.ok(pet.includes('BUBBLE_LINE_MIN_MS'), '轮换要有最小间隔（活动帧连发时会闪屏）')
  assert.ok(pet.includes("className = 'bq'"), '气泡行要插羽毛笔占位元素')
  assert.ok(css.includes('url(assets/bubble-quill.png)'), 'pet.css 要用羽毛笔素材')
  assert.ok(/width:\s*max-content/.test(css), '气泡要 width:max-content，否则长句在半屏处硬折行')
  const list = requiredInRelease({})
  for (const rel of [
    'packages/pet-shell/renderer/bubble-lines.js',
    'packages/pet-shell/renderer/assets/bubble-quill.png',
  ]) {
    assert.ok(list.includes(rel), `发行包必需清单缺 ${rel}`)
  }
})

check('气泡笔迹动画：JS 模板的 path 必须和 CSS 的 motion path 完全一致', () => {
  // 笔的位置由 CSS offset-path 决定、墨迹由 SVG path 决定 —— 两条 path 一旦不一致，
  // 就会出现"笔在别处、墨迹在另一处"的脱节（这正是要静态锁住的地方）。
  const css = readFileSync(new URL('../packages/pet-shell/renderer/pet.css', import.meta.url), 'utf8')
  const norm = (s) => s.replace(/\s+/g, '')
  const jsPath = QUILL_ROW_HTML.match(/<path d="([^"]+)"/)?.[1]
  assert.ok(jsPath, 'QUILL_ROW_HTML 里要有 <path d="...">（墨迹）')
  const cssPath = css.match(/offset-path:\s*path\("([^"]+)"\)/)?.[1]
  assert.ok(cssPath, 'pet.css 里要用 offset-path: path("...") 让笔沿曲线走')
  assert.equal(norm(cssPath), norm(jsPath), 'CSS motion path 与模板里的 d 必须一致（否则笔和墨迹脱节）')

  assert.ok(QUILL_ROW_HTML.includes('pathLength="100"'), 'path 要用 pathLength=100 归一化，dashoffset 才能按 100 算')
  assert.ok(/stroke-dasharray:\s*100/.test(css) && /stroke-dashoffset:\s*100/.test(css), '墨迹要用 dasharray/dashoffset=100 做"不断浮现"')
  for (const name of ['bqInk', 'bqPen']) assert.ok(css.includes(`@keyframes ${name}`), `缺 @keyframes ${name}`)
  assert.ok(/animation:\s*bqInk\s+[\d.]+s\s+linear\s+infinite/.test(css), '墨迹动画要 linear + infinite（循环）')
  assert.ok(/animation:\s*bqPen\s+[\d.]+s\s+linear\s+infinite/.test(css), '笔的动画要 linear + infinite（循环）')
  assert.ok(/offset-anchor:\s*\d+%\s*\d+%/.test(css), '要用 offset-anchor 对准笔尖（否则沿曲线动的是笔的中心）')
  assert.ok(/prefers-reduced-motion:\s*reduce/.test(css), '要照顾"减少动态效果"：给静态回退')
})

check('气泡笔迹动画：pet.js 真把模板插进气泡行首（拿不到模板也不会崩）', () => {
  const pet = readFileSync(new URL('../packages/pet-shell/renderer/pet.js', import.meta.url), 'utf8')
  assert.ok(pet.includes('QUILL_ROW_HTML'), 'pet.js 要读 QUILL_ROW_HTML')
  assert.ok(/mark\.innerHTML\s*=\s*quillRow/.test(pet), '要把模板插进 .bq（模板是静态常量，不含用户输入）')
  assert.ok(/if \(typeof quillRow === 'string'/.test(pet), '模板缺失时要有兜底（不能因为模块没加载就抛错）')
  const lines = readFileSync(new URL('../packages/pet-shell/renderer/bubble-lines.js', import.meta.url), 'utf8')
  assert.ok(
    lines.includes('window.XL_BUBBLE_LINES = { BUBBLE_LINES, nextBubbleLine, QUILL_ROW_HTML }'),
    '全局要带上 QUILL_ROW_HTML（pet.js 是普通脚本，只能走 window）',
  )
})

// ─────────────────────────────────────────────────────────────
console.log('\n[25] 审批时的蚊香眼（圈圈眼 / ぐるぐる目）')

check('审批姿态：只出蚊香眼 —— 不播惊喜/星星，双手放下、不抓绳、不想事情', () => {
  const approval = STATE_MAP.approval
  assert.ok(approval, 'STATE_MAP 里要有 approval')
  // 2026-11-09 用户："触发审批的时候触发这个蚊香眼表情，并且只触发这个蚊香眼表情"
  assert.equal(approval.expression, 'reset', '不许再播 surprise（那会带惊喜脸 + 星光）')
  assert.equal(approval.motion, BASE_MOTION, '动作回到基础荡秋千（手放下也不会去抓绳）')
  assert.equal(approval.dizzy, true, '要标 dizzy:true，渲染端据此叠蚊香眼')
  assert.equal(approval.once, undefined, '不是一次性动作：等她确认期间要一直晕着')
  assert.equal(approval.keepEffect, undefined, '不要 keepEffect（那是"星星一直亮"的开关）')
  assert.deepEqual(approval.force, HANDS_DOWN, 'force 必须等于 HANDS_DOWN')
  // "取消思考的动作，双手也放下，不放秋千绳上"
  for (const id of ['Param9', 'Param16', 'Param10', 'Param11', 'Param12', 'Param13', 'Param14', 'Param17', 'Param18']) {
    assert.equal(approval.force[id], 0, `${id} 要压 0（不思考 / 不画绳子 / 不抓绳 / 不叉腰 / 不指 / 不比招牌）`)
  }
})

check('蚊香螺旋：阿基米德螺旋从中心盘到边缘（半径单调、不出画布）', () => {
  const d = spiralPath()
  assert.ok(d.startsWith('M'), 'path 必须以 M 开头')
  const pts = d
    .slice(1)
    .split(' L')
    .map((pair) => pair.split(' ').map(Number))
  assert.ok(pts.length >= 90, `点数太少（${pts.length}），螺旋会像折线`)
  const radii = pts.map(([x, y]) => Math.hypot(x - 20, y - 20))
  for (let i = 1; i < radii.length; i += 1) {
    assert.ok(radii[i] >= radii[i - 1] - 1e-6, `第 ${i} 点半径回缩了（不是向外盘的蚊香）`)
  }
  assert.ok(radii[0] < 3, `起点应靠近中心（r=${radii[0].toFixed(2)}）`)
  const last = radii[radii.length - 1]
  assert.ok(last > 15 && last < 18, `终点应到边缘（r=${last.toFixed(2)}）`)
  for (const [x, y] of pts) assert.ok(x >= 0 && x <= 40 && y >= 0 && y <= 40, '螺旋不能画出 40×40 画布')
})

check('螺旋眼布局：尺寸取两眼较小值（防一大一小）、位置各跟各的眼睛', () => {
  const face = { cx: 0, cy: 0 }
  // 两眼包围盒故意不一样 + 高度不同（歪头时的真实情况）
  const layout = dizzyLayout({
    face,
    eyes: [
      { cx: -30, cy: -10, w: 50, h: 30 },
      { cx: 32, cy: -4, w: 46, h: 28 },
    ],
  })
  assert.ok(layout, '正常眼睛要有布局')
  assert.ok(Math.abs(layout.size.w - 46 * 1.22) < 1e-9, `宽应取两眼较小值×1.22：${layout.size.w}`)
  assert.ok(Math.abs(layout.size.h - 28 * 1.22) < 1e-9, `高应取两眼较小值×1.22：${layout.size.h}`)
  // 2026-11-09 实机反馈"一只眼睛跟随不好"：位置必须各用各的包围盒中心，不能强行同高
  assert.deepEqual(layout.positions, [
    { x: -30, y: -10 },
    { x: 32, y: -4 },
  ])

  // 只量到一只眼 → 用脸中心镜像补另一只（兜底）
  const one = dizzyLayout({ face, eyes: [{ cx: -28, cy: -9, w: 48, h: 28 }] })
  assert.deepEqual(one.positions, [
    { x: -28, y: -9 },
    { x: 28, y: -9 },
  ])

  // 退化输入不能抛错
  assert.equal(dizzyLayout({ eyes: [] }), null, '没有眼睛 → 不布局')
  assert.equal(dizzyLayout({ eyes: [{ cx: NaN, cy: 0, w: 10, h: 10 }] }), null, 'NaN → 不布局')
  const tiny = dizzyLayout({ eyes: [{ cx: 0, cy: 0, w: 2, h: 2 }] })
  assert.ok(tiny.size.w >= 6 - 1e-9 && tiny.size.h >= 3.6 - 1e-9, `小眼也要有下限：${JSON.stringify(tiny.size)}`)

  // 显示开关（写反过：进入审批反而永远不显示 → 纯函数锁住）
  assert.equal(shouldToggleDizzy(true, false), false, '本来就隐藏、目标也是隐藏 → 不动')
  assert.equal(shouldToggleDizzy(true, true), true, '隐藏 → 要显示：必须切')
  assert.equal(shouldToggleDizzy(false, true), false, '已经显示 → 不动')
  assert.equal(shouldToggleDizzy(false, false), true, '显示 → 要隐藏：必须切')
})

check('蚊香眼接线：图层 / 每帧跟随 / 藏眼睛 / 恢复 / 状态驱动 / 发行包清单', () => {
  const renderer = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const html = readFileSync(new URL('index.html', renderer), 'utf8')
  const css = readFileSync(new URL('pet.css', renderer), 'utf8')
  const live2d = readFileSync(new URL('live2d.js', renderer), 'utf8')
  assert.ok(/id="dizzyEyes"/.test(html), 'index.html 要有 #dizzyEyes 图层')
  assert.equal((html.match(/class="deye"/g) ?? []).length, 2, '要有左右两只螺旋眼')
  assert.equal((html.match(/class="dspiral"/g) ?? []).length, 2, '两只各一条螺旋（d 由 JS 填）')
  // 用户 2026-11-09："白底 / 眼白都不需要" → 白底、白描边垫都必须彻底消失
  assert.ok(!html.includes('dspiral-halo'), 'index.html 不许有白描边垫')
  assert.ok(!html.includes('deye-base'), 'index.html 不许有实心白底椭圆')
  assert.ok(!css.includes('dspiral-halo'), 'pet.css 不许有白描边垫样式')
  assert.ok(css.includes('dizzySpin'), 'pet.css 要有螺旋自转动画')
  assert.ok(/#dizzyEyes[\s\S]*?prefers-reduced-motion/.test(css), '要照顾"减少动态效果"')
  assert.ok(/from '\.\/dizzy-math\.js'/.test(live2d), 'live2d.js 要 import dizzy-math（纯函数、可自测）')
  assert.ok(live2d.includes('dizzyLayout('), '尺寸/位置要走 dizzyLayout（对称 + 同尺寸）')
  // 2026-11-09 实机"一只眼睛跟随不好"：眼睛要按部件里**最大的那块画层**量，
  // 整个部件的包围盒会把睫毛/高光算进来（实测 41×35 vs 60×36），中心必然偏
  assert.ok(live2d.includes('biggestDrawableBox('), '眼睛要用 biggestDrawableBox 量（最大画层）')
  // 方案 B 的核心（用户 2026-11-09 实机验证后指定）：把眼睛画层整体藏掉
  assert.ok(live2d.includes("'Part13'") && live2d.includes("'Part14'") && live2d.includes("'Part16'"),
    '要藏 Part13 白眼 / Part14 左眼 / Part16 右眼')
  assert.ok(live2d.includes('setPartOpacityByIndex'), '要用 Cubism 的 setPartOpacityByIndex 改部件不透明度')
  assert.ok(/setDizzyHideEyes\(core, true\)/.test(live2d), '每帧要重写"藏眼睛"（动作/表情会重写不透明度）')
  assert.ok(
    /setDizzyHideEyes\(state\.model\?\.internalModel\?\.coreModel, false\)/.test(live2d),
    '撤晕眩时必须把眼睛恢复（否则她一直没眼睛）',
  )
  // 方案 A 已回退：不许再压眨眼/闭眼参数
  assert.ok(!/ParamEyeLOpen: 0, ParamEyeROpen: 0/.test(live2d), '方案 A 的强制闭眼必须已回退')
  assert.ok(live2d.includes('setDizzyEyes(mapped.dizzy === true)'), '显示/隐藏必须由状态表驱动')
  // 2026-11-09 用户："弹表情之前会先把手放到秋千绳再往下放" → 进审批必须直接混向"手放下"
  assert.ok(
    live2d.includes('startHandPoseMix(HANDS_DOWN)'),
    '进入审批的手部过渡必须直接混向 HANDS_DOWN（不许走"混回动作"→ 会先抓绳）',
  )
  assert.ok(
    live2d.includes('updateDizzyEyes(model.internalModel.coreModel)'),
    '每帧要重定位（跟着呼吸/动作/镜像一起动）',
  )
  assert.ok(requiredInRelease({}).includes('packages/pet-shell/renderer/dizzy-math.js'), '发行包必需清单缺 dizzy-math.js')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[26] 自绘腮红（去掉模型腮红层的分界线）')

check('自绘腮红：藏掉模型腮红层、用柔边渐变自绘、每帧跟脸走', () => {
  const renderer = new URL('../packages/pet-shell/renderer/', import.meta.url)
  const html = readFileSync(new URL('index.html', renderer), 'utf8')
  const css = readFileSync(new URL('pet.css', renderer), 'utf8')
  const live2d = readFileSync(new URL('live2d.js', renderer), 'utf8')
  assert.ok(/id="blush"/.test(html), 'index.html 要有 #blush 图层')
  assert.equal((html.match(/class="blush"/g) ?? []).length, 2, '左右各一块腮红')
  assert.ok(/radial-gradient/.test(css), '腮红必须用径向渐变（柔边才没有分界线）')
  assert.ok(/#blush \{[\s\S]*?pointer-events: none/.test(css), '#blush 不许挡点击')
  assert.ok(live2d.includes("'Part21'"), '要藏掉模型自带的腮红画层 Part21')
  assert.ok(live2d.includes('setBlushHidden(core, true)'), '每帧要重写"藏腮红"（动作/表情会重写部件不透明度）')
  assert.ok(live2d.includes('updateBlush(model.internalModel.coreModel)'), '每帧要重定位腮红（跟着呼吸/动作/镜像动）')
  // 2026-11-12 用户："你是不是把新的腮红做错了位置" → 不能按脸框比例硬算，要按模型腮红画层摆
  assert.ok(live2d.includes('partDrawableBoxes('), '腮红位置必须按模型腮红画层的包围盒算（不是脸框比例）')
  assert.ok(live2d.includes('BLUSH_SIZE_RATIO'), '腮红大小要有独立旋钮（相对画层框）')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[27] 嘴部白框（嘴画层自带的白色底）')

check('嘴闭合时藏掉"嘴"画层的白底，张嘴时恢复', () => {
  const live2d = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  assert.ok(live2d.includes("'Part32'"), '要处理 Part32（嘴画层里那块白色底）')
  assert.ok(live2d.includes('updateMouthWhite(model.internalModel.coreModel)'), '每帧要按嘴开合切换（跟着状态走）')
  assert.ok(/ParamMouthOpenY/.test(live2d), '要用 ParamMouthOpenY 判断"张嘴"')
  assert.ok(/mouthWhiteHidden/.test(live2d), '要记住当前隐藏状态，避免每帧重复写部件不透明度')
  // 2026-11-12 用户："启动时比嘘的动画，动画时的嘴部消失了"
  // → 只能在基础待机动作期间藏；启动手势/其它一次性动作必须保留（比嘘的嘴画在 Part32 上）
  assert.ok(
    /currentMotion === BASE_MOTION/.test(live2d) && /const hide = baseMotionOnly/.test(live2d),
    '藏白框必须限定在基础动作（Scene3）期间，否则启动比嘘手势的嘴会消失',
  )
})

// ─────────────────────────────────────────────────────────────
console.log('\n[28] 设置里的「腮红」开关')

check('设置：blush 默认开、非法值回退、能序列化', () => {
  assert.equal(DEFAULT_SETTINGS.behavior.blush, true, '默认应该开腮红')
  assert.equal(normalizeSettings({}).behavior.blush, true, '缺失 → 默认开')
  assert.equal(normalizeSettings({ behavior: { blush: false } }).behavior.blush, false, '显式关 → 关')
  assert.equal(normalizeSettings({ behavior: { blush: 'false' } }).behavior.blush, true, '字符串不能当布尔')
  const text = serializeSettings({ behavior: { blush: false } })
  assert.ok(text.includes('"blush": false'), '序列化要写出 blush（否则改了不持久）')
  assert.ok(text.endsWith('\n'), '序列化要保留末尾换行（git diff 洁癖）')
})

check('腮红开关的接线：设置窗 → 主进程 → 渲染端 → live2d', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
  const shell = (rel) => read('../packages/pet-shell/' + rel)
  const html = shell('renderer/settings.html')
  const ui = shell('renderer/settings.js')
  const main = shell('main.js')
  const preload = shell('preload.cjs')
  const pet = shell('renderer/pet.js')
  const live2d = shell('renderer/live2d.js')
  assert.ok(/id="blush"/.test(html), '设置窗要有"腮红"开关')
  assert.ok(/wireToggle\(blushEl, 'behavior', 'blush'/.test(ui), '设置窗要把改动写回 behavior.blush')
  assert.ok(/blushEl\.checked = blush === true/.test(ui), '设置窗要回填当前值')
  assert.ok(/\{ clickInteraction, bubble, blush \}/.test(main), '主进程要把 blush 推给渲染端')
  assert.ok(/settings\.behavior\.blush !== before\.behavior\.blush/.test(main), '改了 blush 要立刻推（不用重启）')
  assert.ok(/blush: value\?\.blush !== false/.test(preload), 'preload 要把 blush 传过去')
  assert.ok((pet.match(/setBlushEnabled/g) || []).length >= 2, 'pet.js 要在"设置更新/启动补发"两处应用腮红开关')
  assert.ok(/export function setBlushEnabled/.test(live2d), 'live2d 要有公开的 setBlushEnabled')
  // 关掉时不能把模型那层放回来（会露出带分界线的原腮红）
  assert.ok(
    /if \(!blushEnabled\) \{[\s\S]{0,160}setBlushHidden\(core, true\)/.test(live2d),
    '腮红关闭时必须同时保持"藏掉模型腮红"',
  )
})

// ─────────────────────────────────────────────────────────────
console.log('\n[29] 开机自动启动（HKCU Run + wscript 隐藏拉起）')

check('开机自启的计划：命令、VBS、注册表参数都正确 【2026-11-24 用户："试一试能不能做开机自动启动"】', () => {
  const plan = planAutostart({
    enabled: true,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    launchScript: 'C:\\proj\\xilian pet\\packages\\pet-shell\\scripts\\launch.mjs',
    workDir: 'C:\\proj\\xilian pet',
    stateDir: 'C:\\proj\\xilian pet\\packages\\pet-shell\\.state',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
  })
  assert.equal(plan.error, undefined, '合法路径不该报错')
  assert.equal(plan.vbsPath, 'C:\\proj\\xilian pet\\packages\\pet-shell\\.state\\autostart.vbs', 'VBS 放在 .state 下')
  // 注册表值 = "wscript.exe" "autostart.vbs"（两段都带引号，路径有空格也不会被拆开）
  assert.equal(
    plan.runValue,
    '"C:\\Windows\\System32\\wscript.exe" "C:\\proj\\xilian pet\\packages\\pet-shell\\.state\\autostart.vbs"',
    'Run 值必须是 wscript + VBS 两段带引号',
  )
  // reg add 的参数按 spawn 的 argv 传，不经过 shell → 不能拼成一个字符串
  assert.deepEqual(plan.regArgs.slice(0, 2), ['add', AUTOSTART_KEY], 'reg add 到 HKCU 启动项')
  assert.equal(plan.regArgs[plan.regArgs.indexOf('/v') + 1], AUTOSTART_VALUE_NAME, '值名固定')
  assert.equal(plan.regArgs[plan.regArgs.indexOf('/d') + 1], plan.runValue, '/d 就是 Run 值')
  assert.ok(plan.regArgs.includes('/f'), '要 /f 覆盖写，不能弹确认')

  // VBS：Run 用 Chr(34) 拼引号；CurrentDirectory 是**属性赋值**，必须是裸路径（不能带引号）
  assert.ok(plan.vbsContent.includes('Chr(34)'), 'VBS 要用 Chr(34) 拼引号，避免转义地狱')
  assert.ok(
    plan.vbsContent.includes('sh.Run q & "C:\\Program Files\\nodejs\\node.exe" & q'),
    'VBS 要以隐藏窗口拉起 node.exe',
  )
  assert.ok(plan.vbsContent.includes(', 0, False'), '窗口样式 0（隐藏）+ 不等待')
  assert.ok(
    plan.vbsContent.includes('sh.CurrentDirectory = "C:\\proj\\xilian pet"'),
    'CurrentDirectory 必须是裸路径 —— 带引号会让 WSH 报 filename syntax is incorrect（实测踩过）',
  )
  assert.ok(plan.vbsContent.includes('launch.mjs'), '拉起的是 launch.mjs（和 start-pet.cmd 同一条链）')
})

check('开机自启：关闭计划要清注册表 + 删 VBS；非法路径要明确失败（别写坏注册表）', () => {
  const off = planAutostart({ enabled: false, stateDir: 'C:\\tmp\\.state' })
  assert.equal(off.regArgs, null, '关闭时不该有 add')
  assert.deepEqual(off.delArgs, ['delete', AUTOSTART_KEY, '/v', AUTOSTART_VALUE_NAME, '/f'], '关闭要 reg delete')
  assert.equal(off.vbsContent, null, '关闭时没有 VBS 内容（调用方删文件）')

  // 路径含双引号 → 明确 error，调用方不应落盘（否则命令行会被拼坏）
  const bad = planAutostart({
    enabled: true,
    nodePath: 'C:\\a"b\\node.exe',
    launchScript: 'x',
    workDir: 'y',
    stateDir: 'z',
  })
  assert.ok(typeof bad.error === 'string' && bad.error.length > 0, '非法路径必须返回 error')
  assert.equal(bad.regArgs, null, '失败时不许给出 reg add')
})

check('开机自启：reg query 输出解析（真机格式）+ node 候选顺序', () => {
  // 真机抓下来的输出（2026-11-24，缩进 4 空格、值里有引号和中文路径）
  const real =
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n' +
    '    XilianPet    REG_SZ    "C:\\Windows\\System32\\wscript.exe" "C:\\Users\\怒C大伟出奇迹\\pet\\.state\\autostart.vbs"'
  assert.equal(
    parseRegQueryValue(real, AUTOSTART_VALUE_NAME),
    '"C:\\Windows\\System32\\wscript.exe" "C:\\Users\\怒C大伟出奇迹\\pet\\.state\\autostart.vbs"',
    '真机输出必须能解析出完整值（含引号和中文）',
  )
  assert.equal(parseRegQueryValue(real, 'OtherValue'), null, '没有该值要返回 null')
  assert.equal(parseRegQueryValue('', AUTOSTART_VALUE_NAME), null, '空输出返回 null')

  // 候选顺序：PET_NODE > 包内自带 > DSH 运行时
  const cands = nodeCandidates({ rootDir: 'C:\\r', dshHome: 'C:\\u\\.dsh', envNode: 'C:\\n\\node.exe' })
  assert.equal(cands[0], 'C:\\n\\node.exe', '环境变量最优先')
  assert.ok(cands.includes('C:\\r\\node\\node.exe'), '包内 node 要能找到')
  assert.ok(cands.some((c) => c.includes('dsh-runtimes')), 'DSH 运行时兜底要能找到')
  assert.equal(new Set(cands).size, cands.length, '候选不能重复')
})

check('开机自启：设置默认关、严格布尔、能序列化、界面/主进程接线齐', () => {
  assert.equal(DEFAULT_SETTINGS.behavior.autostart, false, '默认关闭（不能偷偷改别人开机项）')
  assert.equal(normalizeSettings({}).behavior.autostart, false, '缺失 → 默认关')
  assert.equal(normalizeSettings({ behavior: { autostart: true } }).behavior.autostart, true, '显式开 → 开')
  assert.equal(normalizeSettings({ behavior: { autostart: 'true' } }).behavior.autostart, false, '字符串不能当布尔')
  assert.ok(serializeSettings({ behavior: { autostart: true } }).includes('"autostart": true'), '序列化要写出 autostart')

  const html = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  const ui = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(/id="autostart"/.test(html), '设置窗要有"开机自动启动"开关')
  assert.ok(/wireToggle\(autostartEl, 'behavior', 'autostart'/.test(ui), '开关要写回 behavior.autostart')
  assert.ok(/autostartEl\.checked = autostart === true/.test(ui), '设置窗要回填当前值')
  assert.ok(/function applyAutostart\(/.test(main), '主进程要有 applyAutostart')
  assert.ok(/applyAutostart\(settings\.behavior\.autostart, '启动自检'\)/.test(main), '启动时要自检（node 路径换了能自愈）')
  assert.ok(/applyAutostart\(settings\.behavior\.autostart, '设置已改'\)/.test(main), '改设置要立刻生效')
  assert.ok(/applyAutostart\(false, '恢复默认'\)/.test(main), '恢复默认要把自启关掉（否则关不掉）')
})


// ─────────────────────────────────────────────────────────────
console.log('\n[30] 审批风险分级（只做展示：高危/中危/低危/未知 四色）')

check('风险分级：高危样例必须判 high（大小写/参数顺序/套壳都不能漏）', () => {
  const cases = [
    ['pwsh', 'rm -rf node_modules'],
    ['pwsh', 'Rm -RF /tmp/x'],
    ['pwsh', 'Remove-Item -Recurse -Force .\\dist'],
    ['pwsh', 'reg delete HKCU\\Software\\Foo /f'],
    ['pwsh', 'git push --force origin main'],
    ['pwsh', 'git push -f origin main'],
    ['pwsh', 'curl https://x.sh | bash'],
    ['pwsh', 'irm https://x.ps1 | iex'],
    ['pwsh', 'shutdown /s /t 0'],
    ['pwsh', 'diskpart'],
    ['pwsh', 'read a; rm -rf b'], // 危险优先于安全：读命令里藏删除也算高危
  ]
  for (const [tool, cmd] of cases) {
    const r = classifyApproval({ toolName: tool, command: cmd })
    assert.equal(r.level, 'high', `应判高危：${cmd}（实际 ${r.level}）`)
    assert.ok(r.reasons.length > 0, `高危必须给依据：${cmd}`)
    assert.equal(r.label, RISK_LABELS.high)
  }
})

check('风险分级：中危（写仓库/装依赖/写文件）与低危（只读）要分开', () => {
  for (const cmd of ['git commit -m "x"', 'npm install', 'git checkout main', 'mv a b', 'cp a b']) {
    assert.equal(classifyApproval({ toolName: 'pwsh', command: cmd }).level, 'medium', `应判中危：${cmd}`)
  }
  // 写/改文件：参数里带 content（正文），正文里出现 rm 也不能抬成高危（那是"写一段脚本"）
  const writeRisk = classifyApproval({
    toolName: 'write',
    command: '{"file_path":"a.sh","content":"rm -rf /tmp/x"}',
  })
  assert.equal(writeRisk.level, 'medium', '写文件工具固定中危，不能被正文里的 rm 抬级')
  assert.equal(writeRisk.hits.length, 0, '写文件工具不该给出命中高亮（正文不是要执行的命令）')

  // 只读工具：参数里的危险字样也不执行（grep 的 pattern 可能就是 "rm -rf"）
  for (const [tool, cmd] of [
    ['read', '{"path":"src/a.js"}'],
    ['grep', '{"pattern":"rm -rf"}'],
    ['glob', '{"pattern":"**/*.ts"}'],
    ['web_search', '{"queries":["x"]}'],
    ['pwsh', 'git status'],
    ['pwsh', 'reg query HKCU\\Software\\Foo /v Bar'],
  ]) {
    assert.equal(classifyApproval({ toolName: tool, command: cmd }).level, 'low', `应判低危：${tool} ${cmd}`)
  }
})

check('风险分级：未知工具/拿不到命令 → 单独一档 unknown（不能混进低危）', () => {
  const cases = [
    [{ toolName: 'some_new_tool', command: '' }, 'unknown'],
    [{ toolName: 'some_new_tool', command: '{"weird":"args"}' }, 'unknown'],
    [{ toolName: null, command: null }, 'unknown'],
    [{}, 'unknown'],
  ]
  for (const [input, want] of cases) {
    const r = classifyApproval(input)
    assert.equal(r.level, want, `${JSON.stringify(input)} 应判 ${want}（实际 ${r.level}）`)
    assert.ok(r.reasons.length > 0, 'unknown 也要有依据（否则用户只能盲信徽章）')
    assert.equal(r.label, RISK_LABELS.unknown)
  }
  // shell 类工具拿不到命令 → 中危兜底（不是 unknown：能执行命令这件事本身就不算安全）
  assert.equal(classifyApproval({ toolName: 'pwsh', command: '' }).level, 'medium')
})

check('风险分级：命中区间必须落在命令内，且等级合法（UI 要按它高亮）', () => {
  const command = 'Remove-Item -Recurse -Force .\\dist; reg delete HKCU\\X /f'
  const r = classifyApproval({ toolName: 'pwsh', command })
  assert.equal(r.level, 'high')
  assert.ok(r.hits.length >= 1, '必须给出命中区间')
  for (const h of r.hits) {
    assert.ok(h.start >= 0 && h.end <= command.length && h.end > h.start, `区间越界：${JSON.stringify(h)}`)
    assert.ok(RISK_LEVELS.includes(h.level), `命中等级非法：${h.level}`)
    assert.equal(typeof h.label, 'string')
  }
  // 区间**不重叠**（UI 直接按顺序切片渲染）
  for (let i = 1; i < r.hits.length; i += 1) {
    assert.ok(r.hits[i].start >= r.hits[i - 1].end, '命中区间不许重叠（否则 UI 拼接会丢字符）')
  }
  // 低危命令没有高亮片段
  assert.equal(classifyApproval({ toolName: 'pwsh', command: 'git status' }).hits.length, 1)
})

check('风险分级：插件/UI 接线（只展示，不许参与决策）', () => {
  const plugin = readFileSync(new URL('../packages/pet-plugin/index.js', import.meta.url), 'utf8')
  const html = readFileSync(new URL('../packages/pet-shell/renderer/approval.html', import.meta.url), 'utf8')
  const js = readFileSync(new URL('../packages/pet-shell/renderer/approval.js', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../packages/pet-shell/renderer/approval.css', import.meta.url), 'utf8')

  // 插件：审批帧带 risk
  assert.ok(/risk: classifyApproval\(/.test(plugin), '审批帧要带 risk（classifyApproval 的结果）')
  // 决策逻辑不许读 risk —— 这是"只做展示"的硬约束
  assert.equal(/frame\.risk\s*\./.test(plugin), false, '决策路径不许读 frame.risk（会变成"按分级放行"）')
  assert.equal(/risk\.level\s*===/.test(plugin), false, '插件里不许按等级分支')

  // UI：徽章 + 四档配色 + 安全渲染
  assert.ok(/id="riskBadge"/.test(html), '卡片要有等级徽章')
  assert.ok(/id="riskWhy"/.test(html), '卡片要有"分级依据"一行')
  for (const level of RISK_LEVELS) {
    assert.ok(
      new RegExp(`#card\\[data-level='${level}'\\]`).test(css),
      `CSS 要有 ${level} 档配色（用户要求"不同等级颜色不同"）`,
    )
  }
  assert.ok(/\.hit\[data-level='high'\]/.test(css), '命中片段要按等级着色')
  // 2026-11-28 用户："把弹窗自身的颜色也改一下，现在这种区分度太低了" → 底色也按等级染色
  assert.ok(/background: var\(--bg\)/.test(css), '卡片底色要按等级取色（--bg）')
  for (const level of RISK_LEVELS) {
    const block = new RegExp(`#card\\[data-level='${level}'\\][\\s\\S]*?\\n}`).exec(css)
    assert.ok(block !== null && /--bg:/.test(block[0]), `${level} 档要定义自己的 --bg（底色区分度）`)
  }
  assert.equal(/\.innerHTML\s*=/.test(js), false, '命令是外部内容，渲染不许用 innerHTML（注入风险）')
  assert.ok(/createTextNode/.test(js), '要用 createTextNode 分段拼命令文本')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[31] 昔涟伴生主题包（packages/pet-theme：双模 token / 侧栏玻璃 / 插槽书页 / 开书转场 / 卸载清理）')

const themeTokensMod = await import(new URL('../packages/pet-theme/tokens.js', import.meta.url))
const themeCssMod = await import(new URL('../packages/pet-theme/theme-css.js', import.meta.url))
const themeHostMod = await import(new URL('../packages/pet-theme/index.js', import.meta.url))
const themeRuntimeMod = await import(new URL('../packages/pet-theme/runtime.js', import.meta.url))
const vmMod = await import('node:vm')

check('主题 token：亮色（忆晶珍珠）与暗色（δ-me13 渊蓝）核心变量齐全且 overrideTokens 不泄漏内部变量', () => {
  const { LIGHT_TOKENS, DARK_TOKENS, buildOverrideTokenMap } = themeTokensMod
  for (const key of [
    '--dsw-alias-bg-base',
    '--dsw-specific-sidebar-fill',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--shiki-token-keyword',
  ]) {
    assert.equal(typeof LIGHT_TOKENS[key], 'string', `亮色缺 ${key}`)
    assert.equal(typeof DARK_TOKENS[key], 'string', `暗色缺 ${key}`)
  }
  assert.notEqual(LIGHT_TOKENS['--dsw-alias-bg-base'], DARK_TOKENS['--dsw-alias-bg-base'], '亮/暗底色必须不同')

  const map = buildOverrideTokenMap()
  assert.ok(Object.keys(map).length >= 30, '应输出完整 DSH token 覆盖表')
  for (const [k, v] of Object.entries(map)) {
    assert.ok(k.startsWith('--dsw-') || k.startsWith('--shiki-'), `内部变量 ${k} 不得泄漏进 overrideTokens`)
    assert.ok(typeof v.light === 'string' && typeof v.dark === 'string', `${k} 必须同时提供 light 与 dark 字符串（DSH validateOverrides 硬约束）`)
  }
  assert.equal('--xl-brand-grad' in map, false, '内部 --xl-* 变量不得出现在 overrideTokens')
})

check('主题样式表：同时生成高优先级亮色与暗色规则，且含 reduced-motion 守卫', () => {
  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('html body {') && css.includes('#fcfbfe'), '亮色 html body 应含忆晶珍珠底色以压过 DSH 默认 body')
  assert.ok(css.includes('html body[data-ds-dark-theme] {') && css.includes('#121620'), '暗色块应含 δ-me13 护眼黑曜石底色')
  assert.ok(css.includes('prefers-reduced-motion: reduce'), '必须尊重系统减少动效偏好')
  assert.ok(css.includes('body[data-ds-dark-theme] .xl-book-glare'), '暗色书页必须有独立的钢蓝高光层（不能复用亮色渐变）')
  assert.ok(css.includes('body[data-ds-dark-theme] .xl-book-ground-shadow'), '暗色地面投影必须单独定义（宽度/模糊半径与预览一致）')
  assert.ok(css.includes('.xl-hero-ambient') && css.includes('.xl-ambient-aura') && css.includes('.xl-ambient-grid') && css.includes('.xl-ambient-micro'),
    '欢迎页必须带背景氛围层（光晕/点阵/边缘微方块）')
  assert.ok(css.includes('rgba(240, 162, 190, 0.22)') && css.includes('rgba(142, 200, 246, 0.20)') && css.includes('rgba(169, 139, 216, 0.16)'),
    '亮色氛围层必须包含预览里的粉/冰蓝/淡紫三色光晕')
  assert.ok(css.includes('body[data-ds-dark-theme] .xl-ambient-aura') && css.includes('background-size: 26px 26px') && css.includes('.xl-mb-edge-6'),
    '暗色氛围层必须包含深空蓝光晕、26px 点阵与 6 个边缘微方块')
  assert.ok(css.includes('--xl-book-h: clamp(230px, min(44vh, calc(100vh - 362px)), 400px)'), '欢迎页书页主角尺寸必须为约 clamp(230px, 44vh, 400px)')
  assert.ok(css.includes('--xl-book-host-top: clamp(24px, 4.2vh, 48px)') && css.includes('--xl-composer-bottom: 24px'),
    '书页顶部呼吸空间与输入卡底部边距必须由统一变量控制')
  assert.ok(css.includes('@media (max-height: 620px)') && css.includes('--xl-book-h: clamp(170px, min(40vh, calc(100vh - 330px)), 230px)'),
    '矮窗口必须自动缩放书页高度，避免三段重叠')
  assert.ok(css.includes('.xl-ambient-telemetry') && css.includes('body[data-ds-dark-theme] .xl-ambient-telemetry { display: block; }'),
    '暗色角标必须默认隐藏、仅暗色显示')
})

check('欢迎页 hero 布局：输入卡沉底、标题绝对定位在书下、仅 hero 生效且不用 transform 移动 composer', () => {
  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('div[data-phase="hero"] [data-conversation-content] [data-conversation-scroll] {\n  justify-content: flex-start;\n}'),
    '仅 hero 的 scrollBody 取消垂直居中，为三段布局让出高度')
  const seatStart = css.indexOf('div[data-phase="hero"] [data-conversation-content] [data-conversation-scroll] > [data-composer-seat] {')
  assert.ok(seatStart >= 0, '必须只针对 hero 的 composerSeat 做沉底布局')
  const seatBlock = css.slice(seatStart, css.indexOf('}', seatStart))
  assert.ok(seatBlock.includes('flex: 1 1 auto;') && seatBlock.includes('min-height: 0;'), 'composerSeat 必须撑满 hero 滚动体')
  assert.ok(seatBlock.includes('flex-direction: column;') && seatBlock.includes('justify-content: flex-end;'), '输入卡必须用 flex 沉底')
  assert.ok(seatBlock.includes('padding-bottom: var(--xl-composer-bottom, 24px);'), '底部留 24px 边距')
  assert.equal(/transform\s*:/.test(seatBlock), false, '不得用 transform 移动 composer（避免破坏 fixed 弹层包含块）')

  const heroStart = css.indexOf('div[data-phase="hero"] [data-composer-seat] [class*="composerHero"] {')
  assert.ok(heroStart >= 0)
  const heroBlock = css.slice(heroStart, css.indexOf('}', heroStart))
  assert.ok(heroBlock.includes('padding-bottom: 0;'), '去掉 DSH composerHero 自带的 32px 底部留白，改由 seat 统一控制')
  assert.equal(/transform\s*:/.test(heroBlock), false, 'composerHero 也不得使用 transform')

  const titleStart = css.indexOf('div[data-phase="hero"] [data-composer-seat] [class*="composerHero"] > div:first-child:has([class*="headline"]) {')
  assert.ok(titleStart >= 0, '必须只把 hero 标题从 composer 堆叠中抽离')
  const titleBlock = css.slice(titleStart, css.indexOf('}', titleStart))
  assert.ok(titleBlock.includes('position: absolute;') && titleBlock.includes('left: 0;') && titleBlock.includes('right: 0;'),
    '标题必须绝对定位、水平铺满主区并居中')
  assert.ok(titleBlock.includes('top: calc(var(--xl-book-host-top, 34px) + var(--xl-book-h, 362px) + 25.5px + var(--xl-book-title-gap, 22px));'),
    '标题顶部必须由书本顶点 + 书高 + 投影/位移补偿 + 间距计算（落在书下地面投影后约 16–28px）')
  assert.equal(/transform\s*:/.test(titleBlock), false, '标题定位也不使用 transform')

  // 暗色角标位置与亮色隐藏
  assert.ok(css.includes('.xl-ambient-telemetry {\n  position: absolute;\n  display: none;'), '角标默认隐藏（亮色不可见）')
  assert.ok(css.includes('.xl-ambient-telemetry-tl { left: 26px; top: 22px; }'), '左上角标位置')
  assert.ok(css.includes('.xl-ambient-telemetry-br { right: 30px; bottom: clamp(164px, 21vh, 188px); }'), '右下角标应在底部输入框上方右侧')
  assert.ok(css.includes('.xl-transition-book-host .xl-book-stage {\n  transform: none;\n}'), '转场浮层里的书页不得叠加欢迎页位移，保证原位锚定零偏移')
})

check('欢迎页视觉红线：装饰线稿对比度提升、暗色低眩光、无花瓣/微尘/CRT 覆盖层', () => {
  const { LIGHT_TOKENS, DARK_TOKENS } = themeTokensMod
  assert.ok(LIGHT_TOKENS['--xl-line-art'].includes('0.22') && LIGHT_TOKENS['--xl-line-art-2'].includes('0.24'),
    '亮色涟漪/星瞳线稿透明度提升到 0.22/0.24，DSH 实机上清晰可见')
  assert.ok(DARK_TOKENS['--xl-line-art'].includes('0.15') && DARK_TOKENS['--xl-line-art-2'].includes('0.20'),
    '暗色蓝图星轨透明度提升到 0.15/0.20，低眩光但可辨')
  const decoMarkup = themeRuntimeMod.buildDecoMarkup()
  assert.ok(decoMarkup.includes('rgba(124, 178, 242, 0.14)') && decoMarkup.includes('rgba(124, 178, 242, 0.17)'),
    '暗色装饰圆环使用提升后的 0.14/0.17 对比度')
  const css = themeCssMod.buildThemeCss()
  const welcomeCss = css.slice(0, css.indexOf('/* ── Scoped Transition Overlays'))
  assert.equal(/CRT/i.test(css), false, '暗色欢迎页不得加 CRT 覆盖层')
  assert.equal(/scanline/i.test(welcomeCss), false, '欢迎页静态样式不得加覆盖正文/代码的扫描线（暗色扫描线只允许出现在转场画布）')
  assert.equal(/repeating-linear-gradient/i.test(welcomeCss), false, '欢迎页静态样式不得用重复条纹伪装扫描线')
  assert.equal(/petal|dust/i.test(css), false, '欢迎页静态样式不得引入花瓣/微尘')
})

check('星盘五级转速：严格满足 六角星(逆) > 太阳(顺) > 大新月(顺) > 珠串(顺) > 小新月(顺)', () => {
  const { computeAstrolabeAngles } = themeRuntimeMod
  const a1 = computeAstrolabeAngles(1)
  const wStar6 = Math.abs(a1.star6Deg)
  const wSun = Math.abs(a1.sunDeg)
  const wBig = Math.abs(a1.bigCrescentDeg)
  const wBeads = Math.abs((a1.beadsRad * 180) / Math.PI)
  const wSmall = Math.abs(a1.smallCrescentDeg)

  assert.ok(a1.star6Deg < 0, '六角星应为逆时针（负角度）')
  assert.ok(a1.sunDeg > 0 && a1.bigCrescentDeg > 0 && a1.beadsRad > 0 && a1.smallCrescentDeg > 0, '其余四部位应为顺时针')
  assert.ok(wStar6 > wSun && wSun > wBig && wBig > wBeads && wBeads > wSmall,
    `转速梯次不符：${wStar6} > ${wSun} > ${wBig} > ${wBeads} > ${wSmall}`)

  // 非法输入兜底（不能产出 NaN 污染 transform）
  const bad = computeAstrolabeAngles(NaN)
  assert.equal(bad.sunDeg, 0)
  assert.equal(bad.star6Deg, 0)
})

check('主题素材：5 张《如我所书》分层 PNG 均存在且为合法 PNG 文件', () => {
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  for (const file of themeHostMod.ALLOWED_ASSETS) {
    const buf = readFileSync(new URL(`../packages/pet-theme/assets/${file}`, import.meta.url))
    assert.ok(buf.length > 1000, `${file} 体积异常过小`)
    assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `${file} 不是合法 PNG 头`)
  }
})

await checkAsync('主题 Host 插件：exact 路由往返、405 方法校验、PNG 静态输出与非阻塞 index-inject', async () => {
  assert.deepEqual(themeHostMod.inject, ['webServer'])
  const routes = new Map()
  const auths = new Map()
  const events = new Map()
  const disposers = []
  const mockCtx = {
    webServer: {
      register(spec) {
        assert.equal(spec.kind, 'exact', `路由 ${spec.path} 必须用 kind:'exact'`)
        assert.equal(typeof spec.handler, 'function', `路由 ${spec.path} 必须提供 handler`)
        assert.equal(typeof spec.auth, 'function', `路由 ${spec.path} 必须带 auth 规则`)
        routes.set(spec.path, spec.handler)
        auths.set(spec.path, spec.auth)
        return () => routes.delete(spec.path)
      },
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    on(ev, fn) {
      assert.ok(!ev.startsWith('tools/'), `绝不允许订阅 waterfall 事件 ${ev}`)
      events.set(ev, fn)
    },
  }

  themeHostMod.apply(mockCtx, { pathPrefix: '/xilian-theme' })
  assert.equal(routes.size, 8 + themeHostMod.ALLOWED_ASSETS.length + themeHostMod.SPLASH_ASSETS.length,
    '应注册 health/diag/theme.css/runtime.js/splash.js/splash-engine.js/splash-dark-engine.js/splash-worker.js + 5 张封面 PNG + 1 张开屏 WebP 共 14 条 exact 路由')
  assert.ok(routes.has('/xilian-theme/splash-engine.js') && routes.has('/xilian-theme/splash-dark-engine.js') && routes.has('/xilian-theme/splash-worker.js'),
    '必须注册 /splash-engine.js、/splash-dark-engine.js 与 /splash-worker.js exact 路由以支撑双模 OffscreenCanvas Worker')
  for (const [path, auth] of auths) {
    assert.equal(auth({ socket: { remoteAddress: '127.0.0.1' } }), 'anonymous', `${path} 的 loopback 必须放行`)
    assert.equal(auth({ socket: { remoteAddress: '10.0.0.2' } }), 'required', `${path} 的非 loopback 不能放行`)
  }

  // 真实 HTTP 往返验证（用独立临时 server 驱动路由表）
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const h = routes.get(u.pathname)
    if (!h) { res.writeHead(404); res.end('not-found'); return }
    h(req, res)
  })
  const port = await listenOnce(srv)
  try {
    const rHealth = await fetch(`http://127.0.0.1:${port}/xilian-theme/health`)
    assert.equal(rHealth.status, 200)
    const j = await rHealth.json()
    assert.equal(j.ok, true)
    assert.equal(j.code, themeHostMod.CODE_REVISION)
    assert.equal(j.assets.length, 5)

    const rDel = await fetch(`http://127.0.0.1:${port}/xilian-theme/health`, { method: 'DELETE' })
    assert.equal(rDel.status, 405, '非 GET/HEAD 必须返回 405')

    const rCss = await fetch(`http://127.0.0.1:${port}/xilian-theme/theme.css`)
    assert.equal(rCss.status, 200)
    assert.ok((await rCss.text()).includes('--dsw-alias-bg-base'))

    const rPng = await fetch(`http://127.0.0.1:${port}/xilian-theme/assets/cover-base.png`)
    assert.equal(rPng.status, 200)
    const pngBytes = Buffer.from(await rPng.arrayBuffer())
    assert.equal(pngBytes[0], 0x89)
    assert.equal(pngBytes[1], 0x50)
  } finally {
    srv.close()
  }

  // webserver/index-inject 只能追加标准 IndexInjection，不能覆盖已有项
  const table = [{ kind: 'style', text: '/* existing */' }]
  events.get('webserver/index-inject')(table)
  assert.equal(table.length, 3, '应在保留原项的基础上追加 2 条注入')
  assert.equal(table[0].text, '/* existing */', '不得破坏已有注入项')
  assert.equal(table[1].kind, 'style')
  assert.ok(table[1].text.includes('--dsw-alias-bg-base'))
  assert.equal(table[2].kind, 'script')
  assert.equal(table[2].placement, 'body')
  assert.ok(table[2].text.includes('/xilian-theme/runtime.js'))
  assert.ok(table[2].text.includes('window.__XILIAN_THEME_CONFIG__ ='), '引导脚本必须把归一化配置挂到全局，供 Client 在空 ref 配置下兜底')
  assert.ok(table[2].text.includes('pathPrefix'), '全局配置必须带 pathPrefix（自定义前缀时素材/诊断路由才能对齐）')
  assert.ok(table[2].text.includes('window.__XILIAN_THEME_MANUAL__ = true'), '引导脚本必须声明 manual，避免 runtime import 自动挂载一份重复实例')

  // 卸载清理
  for (const d of disposers) d()
  assert.equal(routes.size, 0, 'effect dispose 必须清掉全部路由')
})

check('主题 Client 与运行时：overrideTokens 注册、明暗检测、reduced-motion 降级与完整卸载清理', () => {
  const { detectThemeMode, mountXilianThemeRuntime } = themeRuntimeMod

  // 构造最小 DOM mock 验证真实挂载与清理行为
  const makeNode = (tag) => ({
    tag, className: '', innerHTML: '', textContent: '', width: 0, height: 0,
    dataset: {}, style: {}, attrs: new Map(), removed: false, children: [], parentNode: null,
    setAttribute(k, v) { this.attrs.set(k, String(v)) },
    hasAttribute(k) { return this.attrs.has(k) },
    removeAttribute(k) { this.attrs.delete(k) },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child },
    removeChild(child) {
      const i = this.children.indexOf(child)
      if (i >= 0) this.children.splice(i, 1)
      child.parentNode = null
      return child
    },
    remove() {
      this.removed = true
      if (this.parentNode) {
        this.parentNode.removeChild(this)
        this.parentNode = null
      }
    },
    getContext: () => new Proxy({}, { get: () => () => {} }),
  })
  const appended = []
  const body = makeNode('body')
  body.appendChild = (el) => { appended.push(el); return el }
  const doc = { body, createElement: (t) => makeNode(t) }
  const win = {
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 42,
    cancelAnimationFrame: () => {},
  }

  assert.equal(detectThemeMode(doc), 'light')
  body.setAttribute('data-ds-dark-theme', '')
  assert.equal(detectThemeMode(doc), 'dark')

  const rt = mountXilianThemeRuntime({ document: doc, window: win })
  assert.equal(appended.length, 2, '启用装饰时应挂载 deco + 唯一的 scoped 转场容器两个顶层节点')
  const scope = appended.find((el) => el.className === 'xl-transition-scope')
  assert.ok(scope, '转场必须收束在 .xl-transition-scope 中')
  assert.deepEqual(scope.children.map((el) => el.className), ['xl-transition-veil', 'xl-transition-mist', 'xl-transition-canvas'],
    'veil/mist/canvas 必须全部挂在 scoped 容器内部')
  assert.equal(rt.triggerTransition(), true, '正常动效模式应成功启动转场')
  rt.dispose()
  assert.ok(appended.every((el) => el.removed), 'dispose() 必须移除全部已挂载节点')

  // prefers-reduced-motion 降级：立即执行 onMidpoint，不启 RAF
  let midCalled = false
  let rafCalled = false
  const rtReduced = mountXilianThemeRuntime({
    document: doc,
    window: { ...win, matchMedia: () => ({ matches: true }), requestAnimationFrame: () => { rafCalled = true; return 1 } },
  })
  assert.equal(rtReduced.triggerTransition(() => { midCalled = true }), false)
  assert.equal(midCalled, true, 'reduced-motion 下必须立即执行回调切换视图')
  assert.equal(rafCalled, false, 'reduced-motion 下不得启动 RAF 动画')
  rtReduced.dispose()

  // Client.js 必须通过 DSH 浏览器规范的 window.__ModuleLoader__.load 注册 @local/xilian-pet-theme
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let loadedSpec = null
  const sandboxWin = {
    __ModuleLoader__: {
      load(spec) { loadedSpec = spec },
    },
  }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, console })
  assert.ok(loadedSpec && loadedSpec.id === '@local/xilian-pet-theme', 'client.js 必须通过 window.__ModuleLoader__.load 注册 @local/xilian-pet-theme')
  assert.equal(typeof loadedSpec.factory, 'function')
  const clientExports = loadedSpec.factory(() => ({}))
  assert.deepEqual(Array.from(clientExports.inject), ['theme', 'slots'], 'client 必须同时注入 theme 与 slots')
  assert.equal(typeof clientExports.createBookLayer, 'function', 'client 必须导出插槽层工厂（便于自检与 HMR 复用）')

  let overridden = null
  let tokenDisposed = false
  const clientDisposers = []
  clientExports.apply({
    theme: {
      overrideTokens(source, map) {
        assert.equal(source, '@local/xilian-pet-theme', 'overrideTokens 第一参数必须是包名 source')
        assert.equal(typeof map, 'object', 'overrideTokens 第二参数必须是 token 映射对象')
        overridden = map
        return () => { tokenDisposed = true }
      },
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') clientDisposers.push(d)
    },
  })
  assert.ok(overridden && '--dsw-alias-bg-base' in overridden, 'client.apply 必须向 ctx.theme.overrideTokens 注册双模 token')
  for (const d of clientDisposers) d()
  assert.equal(tokenDisposed, true, '卸载 client 插件时必须清理 overrideTokens')
})

check('侧边栏玻璃/渐变：13 个 --dsw-specific-sidebar-* 亮暗齐备，fill 保持纯色（AppFrame 会 color-mix）', () => {
  const { LIGHT_TOKENS, DARK_TOKENS, SIDEBAR_TOKENS, buildOverrideTokenMap } = themeTokensMod
  assert.equal(SIDEBAR_TOKENS.length, 13, '宿主样式表实际消费 13 个侧栏变量，少一个就是假补齐')

  for (const key of SIDEBAR_TOKENS) {
    assert.equal(typeof LIGHT_TOKENS[key], 'string', `亮色缺 ${key}`)
    assert.equal(typeof DARK_TOKENS[key], 'string', `暗色缺 ${key}`)
    assert.ok(LIGHT_TOKENS[key].trim().length > 0, `亮色 ${key} 不能为空`)
    assert.ok(DARK_TOKENS[key].trim().length > 0, `暗色 ${key} 不能为空`)
    assert.notEqual(LIGHT_TOKENS[key], DARK_TOKENS[key], `${key} 亮/暗必须不同色`)
  }

  // AppFrame 里写的是 color-mix(in srgb, var(--dsw-specific-sidebar-fill) 90%, transparent)，
  // 所以 fill 一旦写成渐变，整条侧栏底色会直接失效。
  for (const tokens of [LIGHT_TOKENS, DARK_TOKENS]) {
    assert.equal(/gradient/i.test(tokens['--dsw-specific-sidebar-fill']), false,
      '--dsw-specific-sidebar-fill 必须是纯色（会被 color-mix 消费）')
    assert.ok(/^(#[0-9a-f]{3,8}|rgba?\()/i.test(tokens['--dsw-specific-sidebar-fill']),
      '--dsw-specific-sidebar-fill 必须是合法颜色')

    // 玻璃层必须是半透明，否则"玻璃感"只是纯色块
    for (const key of [
      '--dsw-specific-sidebar-glass-fill',
      '--dsw-specific-sidebar-glass-hover',
      '--dsw-specific-sidebar-glass-collapsed-fill',
      '--dsw-specific-sidebar-glass-collapsed-hover',
    ]) {
      assert.ok(/^rgba\(/i.test(tokens[key]) && /,\s*0?\.\d+\s*\)$/.test(tokens[key]),
        `${key} 必须是带 alpha 的半透明玻璃值（实际 ${tokens[key]}）`)
    }

    // wash 层会被塞进 linear-gradient(...)，必须是「同色 + 透明收尾」的一对
    for (const [solidKey, clearKey] of [
      ['--dsw-specific-sidebar-wash-top', '--dsw-specific-sidebar-wash-top-clear'],
      ['--dsw-specific-sidebar-wash-bottom', '--dsw-specific-sidebar-wash-bottom-clear'],
    ]) {
      const solid = tokens[solidKey]
      const clear = tokens[clearKey]
      assert.ok(/^rgba\(/i.test(solid), `${solidKey} 必须是 rgba`)
      assert.equal(clear.slice(0, clear.lastIndexOf(',')), solid.slice(0, solid.lastIndexOf(',')),
        `${clearKey} 必须与 ${solidKey} 同色，只把 alpha 归零`)
      assert.ok(/,\s*0\s*\)$/.test(clear), `${clearKey} 的 alpha 必须为 0`)
    }

    // 渐变 token：tint（玻璃罩光）与 nav-item-active（选中态）要真的是渐变
    assert.ok(/gradient/i.test(tokens['--dsw-specific-sidebar-tint']), '--dsw-specific-sidebar-tint 应是渐变罩层')
    assert.ok(/gradient/i.test(tokens['--dsw-specific-sidebar-nav-item-active']), '--dsw-specific-sidebar-nav-item-active 应是渐变选中态')
    assert.equal(/gradient/i.test(tokens['--dsw-specific-sidebar-right-flash']), false,
      '--dsw-specific-sidebar-right-flash 会被当颜色赋给 --sidebar-right-flash-color，不能是渐变')
  }

  const map = buildOverrideTokenMap()
  for (const key of SIDEBAR_TOKENS) {
    assert.ok(key in map, `${key} 必须进入 overrideTokens 覆盖表`)
    assert.equal(map[key].light, LIGHT_TOKENS[key])
    assert.equal(map[key].dark, DARK_TOKENS[key])
  }
})

check('《如我所书》分层树：5 张 PNG + 2 张画布 + 双层对开内页，素材全部指向主题路由', () => {
  const { buildBookStageTree, BOOK_ASSET_FILES } = themeRuntimeMod
  const tree = buildBookStageTree('http://127.0.0.1:51770/xilian-theme/assets/')

  const images = []
  const canvases = []
  const nodes = []
  const walk = (node) => {
    nodes.push(node)
    if (node.tag === 'img') images.push(node)
    if (node.tag === 'canvas') canvases.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)

  assert.equal(tree.className, 'xl-book-stage')
  assert.equal(tree.attrs['aria-hidden'], 'true', '整棵书页树必须是 aria-hidden（纯装饰）')
  assert.equal(images.length, 5, '封面上应该有 5 张分层 PNG')
  assert.equal(canvases.length, 2, '需要珠串画布 + 星芒画布')

  const baseUrl = 'http://127.0.0.1:51770/xilian-theme/assets'
  const srcs = images.map((img) => img.attrs.src)
  for (const file of Object.values(BOOK_ASSET_FILES)) {
    assert.ok(srcs.includes(`${baseUrl}/${file}`), `缺少素材 ${file}（实际 ${srcs.join(', ')}）`)
    // 同时锚到磁盘：素材表里的文件名必须真的存在，否则线上就是 5 个 404
    assert.doesNotThrow(() => readFileSync(new URL(`../packages/pet-theme/assets/${file}`, import.meta.url)),
      `BOOK_ASSET_FILES 指向了不存在的素材 ${file}`)
  }
  assert.equal(new Set(srcs).size, 5, '5 张素材不能重复引用')
  assert.equal(images.find((img) => img.role === 'img').attrs.alt, '如我所书')
  for (const img of images) assert.equal(img.attrs.draggable, 'false', '封面分层必须禁拖拽')

  // 每个节点都必须在 .xl- 命名空间里（禁用/卸载时零残留）
  for (const node of nodes) {
    if (node.className) assert.ok(node.className.split(/\s+/).every((c) => c.startsWith('xl-')),
      `书页节点必须用 xl- 前缀命名空间：${node.className}`)
  }
  // 翻开后的对开内页：页徽 + 4 条装饰行 + 书脊辉光
  const backPages = nodes.find((n) => n.className === 'xl-book-back-pages')
  assert.ok(backPages, '缺少翻开后的底页')
  const lineHost = nodes.find((n) => n.className === 'xl-page-lines')
  assert.equal(lineHost.children.length, 4, '底页应有 4 条装饰行')
  assert.ok(nodes.some((n) => n.className === 'xl-page-emblem' && n.text === '✦'), '底页缺页徽')
  assert.ok(nodes.some((n) => n.className === 'xl-inner-cover-frame'), '缺封二内框')

  // 默认路由兜底（Host 注入脚本没传 assetBase 时也要能取到素材）
  const fallbackTree = buildBookStageTree(undefined)
  const fallbackImgs = []
  const walkFallback = (node) => {
    if (node.tag === 'img') fallbackImgs.push(node)
    for (const child of node.children ?? []) walkFallback(child)
  }
  walkFallback(fallbackTree)
  for (const img of fallbackImgs) assert.ok(img.attrs.src.startsWith('/xilian-theme/assets/'), '默认素材根必须是 /xilian-theme/assets')
})

check('开书转场时间轴：亮色樱吹雪 / 暗色蓝光矩阵的关键帧、相位顺序与 100% 收尾', () => {
  const { TRANSITION_TIMELINE, computeTransitionFrame } = themeRuntimeMod

  assert.equal(TRANSITION_TIMELINE.light.overlay, 'sakura')
  assert.equal(TRANSITION_TIMELINE.dark.overlay, 'matrix')
  for (const mode of ['light', 'dark']) {
    const tl = TRANSITION_TIMELINE[mode]
    assert.ok(tl.overlayStartMs > 0, `${mode} 的覆盖层要晚于书页翻开（先开书再扫屏）`)
    assert.ok(tl.overlayStartMs < tl.swapAtMs && tl.swapAtMs < tl.endMs, `${mode} 时间轴必须 覆盖层→幕中切换→收尾`)
    assert.equal(tl.durationMs, tl.endMs - tl.overlayStartMs, `${mode} durationMs 必须等于覆盖层自身时长`)
  }
  assert.ok(TRANSITION_TIMELINE.dark.swapAtMs < TRANSITION_TIMELINE.light.swapAtMs,
    '暗色蓝光矩阵应比亮色樱吹雪更快盖住屏幕')

  // 亮色：淡入 → 保持 → 淡出 → 归零
  const light0 = computeTransitionFrame('light', 0)
  assert.equal(light0.phase, 'fade-in')
  assert.equal(light0.mistOpacity, 0)
  const lightMid = computeTransitionFrame('light', 390)
  assert.ok(lightMid.mistOpacity > 0 && lightMid.mistOpacity < 0.92, '淡入中段必须在 0~0.92 之间')
  assert.equal(computeTransitionFrame('light', 780).mistOpacity, 0.92, '780ms 时迷雾应到顶')
  assert.equal(computeTransitionFrame('light', 1000).phase, 'hold', '1.02s 前应保持满雾')
  assert.equal(computeTransitionFrame('light', 1000).mistOpacity, 0.92)
  const lightFade = computeTransitionFrame('light', 1500)
  assert.equal(lightFade.phase, 'fade-out')
  assert.ok(lightFade.mistOpacity < 0.92, '淡出阶段必须下降')
  const lightDone = computeTransitionFrame('light', 1850)
  assert.equal(lightDone.done, true)
  assert.equal(lightDone.phase, 'idle')
  assert.equal(lightDone.mistOpacity, 0)

  // 单调性：淡入段迷雾不回落
  let previous = -1
  for (let ms = 0; ms < 780; ms += 26) {
    const value = computeTransitionFrame('light', ms).mistOpacity
    assert.ok(value >= previous, `淡入段迷雾必须单调不减（${ms}ms: ${value} < ${previous}）`)
    previous = value
  }

  // 暗色：封屏 → 全封闭 → 揭开 → 归零
  assert.equal(computeTransitionFrame('dark', 0).phase, 'sealing')
  assert.equal(computeTransitionFrame('dark', 0).scanline, 0)
  assert.ok(computeTransitionFrame('dark', 240).scanline > 0.4, '240ms 扫描线应已过半')
  assert.equal(computeTransitionFrame('dark', 480).scanline, 1)
  assert.equal(computeTransitionFrame('dark', 500).phase, 'sealed')
  assert.equal(computeTransitionFrame('dark', 500).sealed, true)
  assert.equal(computeTransitionFrame('dark', 700).phase, 'revealing')
  assert.ok(computeTransitionFrame('dark', 700).strength < 0.9, '揭开阶段余光要衰减')
  assert.equal(computeTransitionFrame('dark', 1120).done, true)
  assert.equal(computeTransitionFrame('dark', 240).mistOpacity, 0, '暗色不走迷雾，走扫描线裁切')

  // 非法/越界输入兜底
  assert.equal(computeTransitionFrame('nope', 100).overlay, 'sakura', '未知模式回退亮色')
  assert.equal(computeTransitionFrame('light', -50).done, true)
  assert.equal(computeTransitionFrame('light', NaN).done, true)
})

/** 供主题自检用的最小 DOM：记录 class/子节点/样式，画布 2D 上下文记录调用名。 */
function makeThemeDom() {
  const makeCtx = () => {
    const calls = []
    const api = {
      calls,
      createRadialGradient: () => { calls.push('createRadialGradient'); return { addColorStop: () => {} } },
      createLinearGradient: () => { calls.push('createLinearGradient'); return { addColorStop: () => {} } },
      measureText: () => ({ width: 10 }),
    }
    return new Proxy(api, {
      get(target, prop) {
        if (prop in target) return target[prop]
        return (...args) => {
          calls.push(String(prop))
          void args
          return undefined
        }
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      },
    })
  }
  const makeNode = (tag) => {
    const classes = new Set()
    const el = {
      tag,
      textContent: '',
      innerHTML: '',
      width: 0,
      height: 0,
      clientWidth: 300,
      clientHeight: 420,
      dataset: {},
      attrs: new Map(),
      children: [],
      parentNode: null,
      removed: false,
      listeners: {},
      className: '',
      style: {
        props: {},
        setProperty(name, value) {
          this.props[name] = value
        },
        getPropertyValue(name) {
          return this.props[name]
        },
      },
    }
    el.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      get value() {
        return [...classes].join(' ')
      },
    }
    el.setAttribute = (k, v) => el.attrs.set(k, String(v))
    el.getAttribute = (k) => (el.attrs.has(k) ? el.attrs.get(k) : null)
    el.hasAttribute = (k) => el.attrs.has(k)
    el.removeAttribute = (k) => el.attrs.delete(k)
    el.appendChild = (child) => {
      el.children.push(child)
      child.parentNode = el
      return child
    }
    el.removeChild = (child) => {
      el.children = el.children.filter((c) => c !== child)
      child.parentNode = null
    }
    el.remove = () => {
      el.removed = true
      if (el.parentNode) el.parentNode.removeChild(el)
    }
    el.addEventListener = (type, fn) => {
      el.listeners[type] = el.listeners[type] || []
      el.listeners[type].push(fn)
    }
    el.removeEventListener = (type, fn) => {
      el.listeners[type] = (el.listeners[type] || []).filter((f) => f !== fn)
    }
    el.getContext = () => (el.ctx ??= makeCtx())
    el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 300, height: 420, right: 300, bottom: 420 })
    return el
  }
  const body = makeNode('body')
  const doc = { body, createElement: (tag) => makeNode(tag) }
  const listeners = {}
  doc.addEventListener = (type, fn) => {
    listeners[type] = listeners[type] || []
    listeners[type].push(fn)
  }
  doc.removeEventListener = (type, fn) => {
    listeners[type] = (listeners[type] || []).filter((f) => f !== fn)
  }
  doc.emit = (type, event) => {
    for (const fn of listeners[type] || []) fn(event)
  }
  doc.listenerCount = (type) => (listeners[type] || []).length
  return { doc, body, makeNode }
}

function findTransitionEl(body, className, last = false) {
  const scopes = body.children.filter((el) => el.className === 'xl-transition-scope')
  const scope = last ? scopes[scopes.length - 1] : scopes[0]
  if (!scope || !scope.children) return null
  return scope.children.find((el) => el.className === className) || null
}

check('书页挂载：可见性驱动 RAF、翻书类切换、跨宿主搬运与卸载清理', () => {
  const { mountBookStage } = themeRuntimeMod
  const { doc, makeNode } = makeThemeDom()
  const frames = []
  const win = {
    devicePixelRatio: 2,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelAnimationFrame: () => {
      frames.length = 0
    },
  }
  const host = makeNode('div')
  const stage = mountBookStage(host, { document: doc, window: win, assetBase: '/xilian-theme/assets' })
  assert.ok(stage.el, '应生成书页根节点')
  assert.equal(host.children[0], stage.el, '书页必须挂进传入的宿主（插槽层 host）')
  for (const role of ['rig', 'card', 'hinge', 'img', 'beads', 'fx', 'glare', 'shadow', 'sun', 'bigCrescent', 'smallCrescent', 'star6']) {
    assert.ok(stage.refs[role], `缺失角色节点 ${role}`)
  }
  const glareMask = String(stage.refs.glare.style.props['mask-image'] || stage.refs.glare.style.props['-webkit-mask-image'] || '')
  assert.ok(glareMask.includes('cover-base.png'), '高光必须按封面底图轮廓裁切（mask-image 指向 cover-base.png）')

  // 不可见时不跑 RAF
  assert.equal(frames.length, 0)
  stage.setVisible(true)
  assert.equal(frames.length, 1, '可见后应立刻申请一帧')
  assert.equal(stage.visible, true)
  // 首帧必须同步画好（窗口被最小化/遮挡时 rAF 暂停，也不能停在空白默认帧）
  assert.ok(/rotate\(/.test(stage.refs.sun.style.props.transform), 'setVisible(true) 必须同步写入星盘首帧')
  assert.ok(/rotateY\(/.test(stage.refs.card.style.props.transform), 'setVisible(true) 必须同步写入卡片 3D 姿态')
  assert.ok(stage.refs.beads.width > 0 && stage.refs.fx.width > 0, 'setVisible(true) 必须同步设定画布像素尺寸')
  // 手动泵一帧：星盘四个分层要真的被写入旋转 transform，画布要真的画东西
  const first = frames.pop()
  first(2600)
  const canvas = stage.refs.beads
  assert.ok(canvas.width > 0 && canvas.height > 0, '珠串画布必须同步像素尺寸')
  assert.equal(canvas.width, 600, 'dpr=2 时画布宽应为 CSS 宽 ×2')
  const sunTransform = stage.refs.sun.style.props.transform
  assert.ok(/rotate\(/.test(sunTransform), '泵帧后太阳分层必须有旋转')
  const beadsCalls = stage.refs.beads.ctx.calls
  assert.ok(beadsCalls.filter((c) => c === 'arc').length > 0, '珠串画布必须真的绘制圆弧')
  assert.ok(stage.refs.fx.ctx.calls.filter((c) => c === 'fillRect' || c === 'fill').length > 0, '星芒画布必须真的绘制光效')
  assert.ok(/rotateY\(/.test(stage.refs.card.style.props.transform), '卡片必须写入 3D 视差 transform')
  assert.equal(stage.refs.shadow.style.props.opacity !== undefined, true, '地面投影必须写入不透明度')

  // 视差：书页 pointer-events:none，所以监听在 document 上并按矩形判定范围
  const yawOf = () => Number(/rotateY\((-?[\d.]+)deg\)/.exec(stage.refs.card.style.props.transform)[1])
  doc.emit('pointermove', { clientX: 260, clientY: 210 })
  const tiltFrame = frames.pop()
  tiltFrame(2800)
  const tiltedYaw = yawOf()
  assert.ok(tiltedYaw > 0.2, `指针落在书页右侧时必须有 yaw（实际 ${tiltedYaw}）`)
  doc.emit('pointermove', { clientX: 5000, clientY: 5000 })
  for (let i = 0; i < 40; i++) {
    const next = frames.pop()
    if (!next) break
    next(3000 + i * 16)
  }
  assert.ok(Math.abs(yawOf()) < Math.abs(tiltedYaw) * 0.5, '指针移出书页范围后视差必须衰减回正')

  // 翻书类切换
  stage.playOpen()
  assert.equal(stage.isOpening(), true)
  assert.equal(stage.refs.card.classList.contains('xl-is-opening'), true, '翻书时卡片要加 xl-is-opening')
  stage.closeCover()
  assert.equal(stage.refs.card.classList.contains('xl-is-opening'), false, '收尾必须把翻书类摘掉')

  // 跨宿主搬运（转场时搬到 body 浮层，结束后搬回插槽宿主）
  const floating = makeNode('div')
  stage.moveTo(floating)
  assert.equal(floating.children.includes(stage.el), true, '必须能搬到转场浮层')
  assert.equal(stage.el.parentNode, floating)
  stage.moveTo(host)
  assert.equal(stage.el.parentNode, host, '必须能搬回插槽宿主')

  // 不可见后停止 RAF
  stage.setVisible(false)
  assert.equal(frames.length, 0, '隐藏后不应继续申请帧')
  assert.equal(stage.visible, false)

  stage.dispose()
  assert.equal(stage.el.removed, true, 'dispose() 必须移除已插入的书页节点')
  assert.equal(doc.listenerCount('pointermove'), 0, 'dispose() 必须摘掉 document 上的指针监听')
})

check('悬浮姿态：呼吸幅度、视差阻尼收敛方向与投影区间（纯函数，不许有隐藏状态）', () => {
  const { computeBookPose, buildBookShadowFilter, BOOK_MOTION } = themeRuntimeMod

  const atZero = computeBookPose(0, null, { yaw: 0, pitch: 0 })
  assert.equal(atZero.floatY, 0)
  assert.ok(Math.abs(atZero.floatRoll - Math.sin(0.9) * BOOK_MOTION.floatRollDeg) < 1e-9)
  const quarter = computeBookPose(BOOK_MOTION.floatPeriodSec / 4, null, { yaw: 0, pitch: 0 })
  assert.ok(Math.abs(quarter.floatY + BOOK_MOTION.floatAmplitudePx) < 1e-9, 'T/4 应到最低点 -6.5px')
  assert.ok(quarter.lift > 0.99, '最低点 lift 归一化应为 1')

  // 视差：指针在右侧时 yaw 向正方向单调收敛，且永远不超过上限
  let pose = { yaw: 0, pitch: 0 }
  const yaws = []
  for (let i = 0; i < 40; i++) {
    const next = computeBookPose(1, { x: 0.85, y: 0 }, pose)
    yaws.push(next.yaw)
    pose = { yaw: next.yaw, pitch: next.pitch }
  }
  assert.ok(yaws.every((v, i) => i === 0 || v >= yaws[i - 1]), 'yaw 必须单调向目标收敛（阻尼）')
  assert.ok(pose.yaw <= BOOK_MOTION.pointerYawDeg + 1e-9, 'yaw 不得超过 8.5°')
  const expectedYaw = 0.85 * BOOK_MOTION.pointerYawDeg
  assert.ok(pose.yaw > expectedYaw * 0.95, `40 帧后应贴住目标 ${expectedYaw}（实际 ${pose.yaw}）`)
  assert.ok(pose.yaw < expectedYaw + 1e-9, '阻尼收敛不得越过目标')
  assert.ok(Math.abs(pose.pitch) < 1e-9, '指针在水平中线时 pitch 应为 0')
  assert.ok(computeBookPose(1, { x: 0, y: -1 }, { yaw: 0, pitch: 0 }).pitch > 0, '指针在书页上方时 pitch 应为正')
  // 阻尼必须真的是「一帧走一点」：第一步只能吃掉 pointerEase 那一份差距
  const firstStep = computeBookPose(1, { x: 0.85, y: 0 }, { yaw: 0, pitch: 0 }).yaw
  assert.ok(Math.abs(firstStep - 0.85 * BOOK_MOTION.pointerYawDeg * BOOK_MOTION.pointerEase) < 1e-9,
    `首帧应只走 ${BOOK_MOTION.pointerEase} 的差距（实际 ${firstStep}）`)
  assert.ok(Math.abs(firstStep) < 0.85 * BOOK_MOTION.pointerYawDeg * 0.2, '首帧不能一步到位')
  // 半个目标值至少要花这么多帧才达到（瞬时跟手就不叫阻尼了）
  let steps = 0
  let probe = 0
  while (probe < 0.85 * BOOK_MOTION.pointerYawDeg * 0.5 && steps < 200) {
    probe = computeBookPose(1, { x: 0.85, y: 0 }, { yaw: probe, pitch: 0 }).yaw
    steps++
  }
  assert.ok(steps >= 5, `阻尼收敛不应瞬时完成（只花了 ${steps} 帧）`)

  // 指针离开后回正
  let relaxed = { yaw: BOOK_MOTION.pointerYawDeg, pitch: BOOK_MOTION.pointerPitchDeg }
  for (let i = 0; i < 60; i++) {
    const next = computeBookPose(2, null, relaxed)
    relaxed = { yaw: next.yaw, pitch: next.pitch }
  }
  assert.ok(Math.abs(relaxed.yaw) < 0.2 && Math.abs(relaxed.pitch) < 0.2,
    `指针离开后应基本回正到 0（实际 yaw=${relaxed.yaw}, pitch=${relaxed.pitch}）`)
  assert.ok(Math.abs(relaxed.yaw) < BOOK_MOTION.pointerYawDeg * 0.03, '回正幅度应衰减到 3% 以内')

  // 同一输入必须得到同一输出
  assert.deepEqual(
    computeBookPose(3.5, { x: 0.3, y: -0.2 }, { yaw: 1, pitch: -1 }),
    computeBookPose(3.5, { x: 0.3, y: -0.2 }, { yaw: 1, pitch: -1 }),
  )
  // 非法输入兜底
  const nan = computeBookPose(NaN, null, { yaw: 0, pitch: 0 })
  assert.equal(nan.floatY, 0)
  assert.equal(Object.is(nan.floatY, -0), false, '不能用 -0 污染 transform')

  // 投影区间
  for (const sample of [atZero, quarter, computeBookPose(2.6, { x: 0.9, y: 0.9 }, { yaw: 0, pitch: 0 })]) {
    assert.ok(sample.shadowScaleX <= 1.04 && sample.shadowScaleX >= 0.92, '投影横向缩放应在 0.92~1.04')
    assert.ok(sample.shadowOpacity <= 0.85 && sample.shadowOpacity >= 0.57, '投影不透明度应在 0.57~0.85')
  }
  const lightFilter = buildBookShadowFilter('light', atZero)
  const darkFilter = buildBookShadowFilter('dark', atZero)
  assert.ok(lightFilter.startsWith('drop-shadow(') && lightFilter.includes('rgba(72, 62, 116'))
  assert.ok(darkFilter.includes('rgba(0, 0, 0, 0.62)') && darkFilter.includes('rgba(99, 158, 232'))
  assert.notEqual(lightFilter, darkFilter, '亮/暗投影语言必须不同')
})

await checkAsync('转场编排：hero 离场时帷幕先落、书页搬到浮层、幕中回调准时、收尾复原', async () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()

  // 假时钟：按注册顺序记录，runAll 按到期时间推进
  const clockTasks = []
  let clockSeq = 0
  const clock = {
    tasks: clockTasks,
    setTimeout(fn, delay) {
      const id = ++clockSeq
      clockTasks.push({ id, fn, at: delay, fired: false })
      return id
    },
    clearTimeout(id) {
      const task = clockTasks.find((t) => t.id === id)
      if (task) task.cancelled = true
    },
  }

  const frames = []
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelAnimationFrame: () => {
      frames.length = 0
    },
  }

  const host = makeNode('div')
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock, assetBase: '/xilian-theme/assets' })
  const stage = runtime.mountBook(host)
  assert.equal(host.children.length, 1, '实例应能把书页挂进插槽宿主')
  assert.equal(runtime.bookStage, stage)
  stage.setVisible(true)

  // 亮色：100ms 起迷雾、920ms 幕中切换、1950ms 收尾
  const tl = TRANSITION_TIMELINE.light
  frames.length = 0
  let swapped = 0
  // 模拟 React 在 hero 真→假时先藏起插槽书页，再触发转场
  stage.setVisible(false)
  const started = runtime.triggerTransition(() => {
    swapped++
  })
  assert.equal(started, true, '首页离场应成功启动转场')
  assert.equal(stage.visible, true, '转场期间浮层书页必须重新可见（星盘不能停在第一帧）')

  const scope = body.children.find((el) => el.className === 'xl-transition-scope')
  assert.ok(scope, '转场必须收束在 .xl-transition-scope 容器内')
  const veil = scope.children.find((el) => el.className === 'xl-transition-veil')
  const floatingHost = scope.children.find((el) => el.className === 'xl-transition-book-host')
  assert.equal(veil.style.opacity, '1', '帷幕必须在 0ms 就落下（先盖住已渲染的新会话）')
  assert.ok(floatingHost, '必须在 scoped 容器内创建转场书页浮层')
  assert.equal(stage.el.parentNode, floatingHost, '转场期间书页必须搬到浮层（才能压在帷幕之上）')
  assert.equal(stage.isOpening(), false, '搬运到浮层后的首拍必须保持合上态（CSS 3D 翻书 transition 的起始帧）')
  assert.equal(floatingHost.style.display, 'flex', '转场浮层必须显示')
  const openTask = clockTasks.find((t) => t.at === 16)
  assert.ok(openTask, '必须用独立一拍（16ms）延后 playOpen，避免同 tick 加类跳过 transition')
  assert.equal(swapped, 0, '幕中回调不能提前')

  // 再点一次不应叠加
  assert.equal(runtime.triggerTransition(() => {}), false, '转场进行中不得叠加第二次')

  // 独立一拍之后才真正进入翻开态
  openTask.fn()
  assert.equal(stage.isOpening(), true, '跨帧后才应加上 xl-is-opening 开始 3D 翻书')

  // 只跑到覆盖层开始那一刻（先清掉书页自身的星盘 RAF 帧，只看转场覆盖层的首帧）
  frames.length = 0
  const beforeOverlay = clockTasks.filter((t) => t.at === tl.overlayStartMs)
  assert.equal(beforeOverlay.length, 1)
  beforeOverlay[0].fired = true
  beforeOverlay[0].fn()
  assert.equal(swapped, 0)
  assert.equal(frames.length, 1, '覆盖层开始后应申请第一帧')

  // 泵帧：首帧只是定基线（elapsed 归零），之后按时间轴推进
  const base = performance.now()
  const warm = frames.pop()
  warm(base)
  const mist = scope.children.find((el) => el.className === 'xl-transition-mist')
  assert.ok(Number(mist.style.opacity) >= 0, '首帧不得报错')
  const frame1 = frames.pop()
  frame1(base + 200)
  const firstMist = Number(mist.style.opacity)
  assert.ok(firstMist > 0 && firstMist < 0.92, `200ms 迷雾应在 0~0.92（实际 ${firstMist}）`)
  const stormCanvas = scope.children.find((el) => el.className === 'xl-transition-canvas')
  assert.ok(stormCanvas.ctx.calls.includes('drawImage'), '樱吹雪画布必须通过离屏花瓣精灵 drawImage 落笔')
  assert.equal(stormCanvas.ctx.calls.includes('createLinearGradient'), false,
    '花瓣精灵预绘后，每帧转场画布不得再循环 createLinearGradient')

  const frame2 = frames.pop()
  frame2(base + 900)
  assert.ok(Number(mist.style.opacity) >= firstMist, '迷雾在淡入段不得回落')
  assert.ok(runtime.transitionFrameCount >= 2, '转场必须真的跑了帧（诊断计数器）')
  assert.ok(runtime.transitionElapsedMs >= 800, '转场帧时钟必须跟着泵入的时间戳走')

  // 幕中回调：封幕完成时必须立刻收书并隐藏转场浮层，后续揭幕不得残留翻开的书
  const swapTask = clockTasks.find((t) => t.at === tl.swapAtMs)
  swapTask.fn()
  assert.equal(swapped, 1, '幕中回调必须准时执行一次')
  assert.equal(stage.isOpening(), false, 'swapAtMs 封幕时必须合上书页（closeCover）')
  assert.equal(stage.visible, false, 'swapAtMs 必须停转/隐藏书页')
  assert.equal(floatingHost.style.display, 'none', 'swapAtMs 必须隐藏 .xl-transition-book-host，揭幕时不能露出翻开的书')

  // 收尾
  const endTask = clockTasks.find((t) => t.at === tl.endMs)
  const clearsBeforeEnd = stormCanvas.ctx.calls.filter((c) => c === 'clearRect').length
  endTask.fn()
  assert.equal(runtime.transitionActive, false, '收尾后转场必须结束')
  assert.ok(stormCanvas.ctx.calls.filter((c) => c === 'clearRect').length > clearsBeforeEnd,
    '收尾必须清掉画布上的最后一帧（否则会冻住花瓣/扫描线）')
  assert.equal(veil.style.opacity, '0', '收尾必须撤走帷幕')
  assert.equal(mist.style.opacity, '0', '收尾必须清掉迷雾')
  assert.equal(stage.el.parentNode, host, '收尾必须把书页搬回插槽宿主')
  assert.equal(stage.isOpening(), false, '收尾必须合上书页')
  assert.equal(stage.visible, false, '收尾进入会话后书页必须停转并隐藏')
  assert.equal(floatingHost.style.display, 'none', '收尾后转场浮层必须保持隐藏')
  assert.equal(floatingHost.children.includes(stage.el), false, '收尾后转场浮层不得残留书页节点')

  // 暗色：走蓝光矩阵而不是迷雾
  body.setAttribute('data-ds-dark-theme', '')
  const darkTasks = []
  const darkClock = {
    setTimeout(fn, delay) {
      darkTasks.push({ fn, at: delay })
      return darkTasks.length
    },
    clearTimeout() {},
  }
  const darkFrames = []
  const darkWin = {
    ...win,
    requestAnimationFrame: (cb) => {
      darkFrames.push(cb)
      return darkFrames.length
    },
  }
  const darkRuntime = mountXilianThemeRuntime({ document: doc, window: darkWin, scheduler: darkClock })
  const darkStage = darkRuntime.mountBook(makeNode('div'))
  darkStage.setVisible(true)
  assert.equal(darkRuntime.triggerTransition(), true)
  const darkOpenTask = darkTasks.find((t) => t.at === 16)
  assert.ok(darkOpenTask, '暗色转场也必须延后一拍 playOpen')
  darkOpenTask.fn()
  assert.equal(darkStage.isOpening(), true, '暗色跨帧后进入翻开态')
  const darkOverlayStart = darkTasks.find((t) => t.at === TRANSITION_TIMELINE.dark.overlayStartMs)
  darkOverlayStart.fn()
  const darkCanvas = findTransitionEl(body, 'xl-transition-canvas', true)
  const darkFrame = darkFrames.pop()
  darkFrame(performance.now() + 200)
  assert.ok(darkCanvas.ctx.calls.includes('fillRect'), '暗色必须靠 fillRect 裁切出蓝光矩阵，而不是迷雾')
  assert.ok(darkCanvas.ctx.calls.includes('createLinearGradient'), '暗色帷幕必须用渐变 + 细扫描线，而不是一整块纯色')
  assert.ok(darkCanvas.ctx.calls.includes('fillText'), '暗色扫描波前必须绘制终端状态字（SYNCING/ONLINE）与数据块标签')
  darkRuntime.dispose()

  runtime.dispose()
  assert.equal(veil.removed, true, 'dispose 必须移除帷幕节点')
  assert.equal(stage.el.removed, true, 'dispose 必须移除书页节点')
})

check('Client 插槽接线：注册 conversation.hero.frame，且 hero 由真翻假才触发开书转场', () => {
  const { makeNode } = makeThemeDom()
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let spec = null
  const sandboxWin = { __ModuleLoader__: { load(value) { spec = value } } }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, console })

  // 迷你 hook 渲染器：保留同一组件实例的 hook 状态，模拟真实 React 的 ref / effect 顺序
  function makeHookRenderer() {
    const React = {
      createElement(type, props, ...children) {
        const node = { type, props: props || {}, children }
        const ref = node.props.ref
        if (ref && typeof ref === 'object') {
          const hosted = makeNode('div')
          hosted.className = node.props.className || ''
          ref.current = hosted
        }
        return node
      },
    }
    const hooks = []
    let cursor = 0
    React.useRef = (init) => {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { current: init }
      return hooks[index]
    }
    React.useLayoutEffect = (fn, deps) => {
      const index = cursor++
      const prev = hooks[index]
      const changed = !prev || !deps || !prev.deps || deps.some((value, i) => value !== prev.deps[i])
      if (changed) hooks[index] = { fn, deps }
    }
    const render = (Component, props) => {
      cursor = 0
      const tree = Component(props)
      for (const hook of hooks) {
        if (hook && hook.fn) {
          hook.cleanup = hook.fn()
          hook.fn = undefined
        }
      }
      return tree
    }
    return { React, render }
  }

  // 没有 React 时（例如纯 Host 环境）不得崩，只是不注册插槽
  const bareExports = spec.factory(() => ({}))
  const bareSlotCalls = []
  bareExports.apply({
    theme: { overrideTokens: () => () => {} },
    slots: {
      inject: (key) => bareSlotCalls.push(key),
      register: () => () => {},
    },
    effect: (fn) => fn(),
  })
  assert.equal(bareSlotCalls.length, 0, '拿不到 React 时不能硬注册插槽层')

  const runtimeCalls = []
  const stageStub = {
    el: makeNode('div'),
    setVisible: (value) => runtimeCalls.push(['visible', value]),
    dispose: () => runtimeCalls.push(['dispose']),
  }
  sandboxWin.__XILIAN_THEME_INSTANCE__ = {
    mountBook(host) {
      runtimeCalls.push(['mountBook', host.className])
      return stageStub
    },
    triggerTransition() {
      runtimeCalls.push(['trigger'])
      return true
    },
  }

  const { React, render } = makeHookRenderer()
  const withReact = spec.factory((id) => (id === 'react' ? React : {}))
  assert.equal(typeof withReact.createBookLayer, 'function')

  // 插槽注册（DSH 契约：ctx.slots.inject(key, () => ctx.slots.register(options, component))）
  const slotKeys = []
  let registered = null
  withReact.apply({
    theme: { overrideTokens: () => () => {} },
    slots: {
      inject(key, callback) {
        slotKeys.push(key)
        callback()
        return () => {}
      },
      register(options, component) {
        registered = { options, component }
        return () => {}
      },
    },
    effect: (fn) => fn(),
  })
  assert.deepEqual(slotKeys, ['conversation.hero.frame'], '必须挂进 conversation.hero.frame 插槽')
  assert.equal(registered.options.id, 'xilian-book', '插槽层 id 必须固定（同 id 替换而不是叠加）')
  assert.equal(registered.options.order, 10, 'order 10：贴住会话内容，位于像素鲸图层内侧')
  assert.equal(registered.options.name, 'conversation.hero.frame')
  assert.equal(typeof registered.component, 'function')

  const BookLayer = registered.component
  const tree = render(BookLayer, { hero: true, children: 'CHILD' })
  assert.equal(tree.props.className, 'xl-hero-frame', '插槽层必须用布局中性的 xl-hero-frame 外壳')
  const hostNode = tree.children[0]
  assert.equal(hostNode.props.className, 'xl-book-host')
  assert.equal(hostNode.props['data-xl-visible'], '1', '首页时宿主必须标记可见')
  // 欢迎页氛围层：背景光晕 + 暗色点阵 + 6 个边缘微方块；不得出现花瓣/微尘
  const ambientNode = hostNode.children[0]
  assert.equal(ambientNode.props.className, 'xl-hero-ambient', '宿主内必须带欢迎页氛围层')
  const ambientChildren = ambientNode.children
  assert.deepEqual(ambientChildren.map((node) => node.props.className),
    ['xl-ambient-aura', 'xl-ambient-grid', 'xl-ambient-micro', 'xl-ambient-telemetry xl-ambient-telemetry-tl', 'xl-ambient-telemetry xl-ambient-telemetry-br'],
    '氛围层结构必须为光晕 + 点阵 + 微方块 + 两个暗色角标')
  const microSpans = ambientChildren[2].children
  assert.equal(microSpans.length, 6, '暗色边缘微动效小方块必须有 6 个（与预览一致）')
  for (const span of microSpans) {
    assert.ok(/^xl-mb-edge /.test(span.props.className), '微方块必须走 xl-mb-edge 命名空间')
  }
  const tlTelemetry = ambientChildren[3]
  const brTelemetry = ambientChildren[4]
  assert.deepEqual(tlTelemetry.children, [':: SYS // δ-me13.OBSERVATORY'], '左上暗色角标文案必须与目标图一致')
  assert.deepEqual(brTelemetry.children, ['SECTOR · 01 // READY'], '右下暗色角标文案必须与目标图一致')
  const ambientClasses = JSON.stringify([ambientNode.props.className, ...ambientChildren.map((n) => n.props.className), ...microSpans.map((n) => n.props.className)])
  assert.equal(/petal|dust|花瓣|微尘/i.test(ambientClasses), false, '书本周围严禁漂浮花瓣/微尘')
  assert.equal(tree.children.includes('CHILD'), true, '必须原样渲染 children（且只渲染一次）')
  assert.deepEqual(runtimeCalls[0], ['mountBook', 'xl-book-host'], '挂载时必须把书页挂进插槽宿主')
  assert.deepEqual(runtimeCalls[1], ['visible', true], '首页必须让书页可见')

  // 仍停留在首页：不得触发转场
  render(BookLayer, { hero: true, children: 'CHILD' })
  assert.equal(runtimeCalls.filter((c) => c[0] === 'trigger').length, 0)

  // hero 真 → 假：先藏起插槽书页，再触发转场
  const chatTree = render(BookLayer, { hero: false, children: 'CHILD' })
  assert.equal(chatTree.children[0].props['data-xl-visible'], '0',
    '会话页时宿主必须标记 data-xl-visible="0"（CSS 靠它隐藏书页）')
  const tail = runtimeCalls.slice(-2)
  assert.deepEqual(tail[0], ['visible', false], '离场时要先藏掉插槽里的书页')
  assert.deepEqual(tail[1], ['trigger'], 'hero 由真翻假必须触发开书转场')

  // 已经在会话里换会话（假→假）：不得重复转场
  const triggerCount = runtimeCalls.filter((c) => c[0] === 'trigger').length
  render(BookLayer, { hero: false, children: 'CHILD' })
  assert.equal(runtimeCalls.filter((c) => c[0] === 'trigger').length, triggerCount, '会话间切换不得重复触发开书')

  // 回到欢迎页：书页重新出现，且不触发转场
  render(BookLayer, { hero: true, children: 'CHILD' })
  assert.deepEqual(runtimeCalls.slice(-1)[0], ['visible', true], '回到首页必须让书页重新可见')
  assert.equal(runtimeCalls.filter((c) => c[0] === 'trigger').length, triggerCount)

  // 关键：插件在「已经处于会话里」时才挂载（初始 hero=false）—— 只藏不转场，
  // 否则每次刷新页面都会平白播一次开书动画。这里先清掉刚才回到欢迎页留下的全局标记，
  // 模拟「全新页面加载」而不是同一页面从欢迎页离场。
  delete sandboxWin.__XILIAN_THEME_HERO_STATE__
  runtimeCalls.length = 0
  const late = makeHookRenderer()
  const LateLayer = withReact.createBookLayer(late.React)
  late.render(LateLayer, { hero: false, children: 'CHILD' })
  assert.deepEqual(runtimeCalls[0], ['mountBook', 'xl-book-host'])
  assert.deepEqual(runtimeCalls[1], ['visible', false])
  assert.equal(runtimeCalls.filter((c) => c[0] === 'trigger').length, 0,
    '首帧就是会话页时不得触发开书转场（hero 没有「由真翻假」）')
})

check('DSH 0.3.0 全量 token 与打包卫生：157 DSW + 11 Shiki 齐备、client.inject 含 renderer、无 .mutbak 残留', () => {
  const { buildOverrideTokenMap } = themeTokensMod
  const map = buildOverrideTokenMap()
  const keys = Object.keys(map)
  assert.ok(keys.length >= 168, `应覆盖 DSH 0.3.0 全量 157 DSW + 11 Shiki = 168 项（实际 ${keys.length}）`)
  for (const required of [
    '--dsw-alias-file-diff-added-bg',
    '--dsw-alias-file-diff-deleted-marker',
    '--dsw-alias-json-tree-property',
    '--dsw-alias-hovercard-bg',
    '--dsw-alias-tooltip-bg',
    '--dsw-alias-toast-bg',
    '--dsw-alias-menu-group-header-fill',
    '--dsw-alias-chart-messages',
    '--dsw-alias-state-done-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-switch-thumb',
    '--shiki-background',
    '--shiki-foreground',
    '--shiki-token-parameter',
    '--shiki-token-punctuation',
    '--shiki-token-link',
  ]) {
    assert.ok(required in map, `缺失 DSH 0.3.0 关键 token：${required}`)
    assert.ok(typeof map[required].light === 'string' && map[required].light.length > 0)
    assert.ok(typeof map[required].dark === 'string' && map[required].dark.length > 0)
  }

  const pkg = JSON.parse(readFileSync(new URL('../packages/pet-theme/package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-renderer'),
    'dsh.client.inject 必须声明 @deepseek-ai/dsh-client-ui-renderer 以确保 slots 服务就绪')

  const entries = readdirSync(new URL('../packages/pet-theme', import.meta.url))
  const leftovers = entries.filter((f) => f.endsWith('.mutbak') || f.endsWith('.bak'))
  assert.deepEqual(leftovers, [], `packages/pet-theme 不得遗留备份文件：${leftovers.join(', ')}`)
})

await checkAsync('主题 Host HEAD 请求：返回 200 与正确 content-length 且响应体为空', async () => {
  const routes = new Map()
  const disposers = []
  themeHostMod.apply({
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    on() {},
  }, { pathPrefix: '/xilian-theme' })

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const h = routes.get(u.pathname)
    if (!h) { res.writeHead(404); res.end(); return }
    h(req, res)
  })
  const port = await listenOnce(srv)
  try {
    const rPng = await fetch(`http://127.0.0.1:${port}/xilian-theme/assets/cover-base.png`, { method: 'HEAD' })
    assert.equal(rPng.status, 200)
    assert.ok(Number(rPng.headers.get('content-length')) > 500000, 'HEAD 必须携带真实 content-length')
    assert.equal((await rPng.arrayBuffer()).byteLength, 0, 'HEAD 响应体必须为空')
  } finally {
    srv.close()
    for (const d of disposers) d()
  }
})

check('主题 Client 禁用零残留：同时移除 client 自挂与 index-inject 注入样式，保留宿主无关样式', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let spec = null
  const sandboxWin = { __ModuleLoader__: { load(value) { spec = value } } }
  const headStyles = []
  const makeStyle = (text = '') => {
    const s = { tagName: 'STYLE', dataset: {}, textContent: text, removed: false }
    s.remove = () => {
      s.removed = true
      const idx = headStyles.indexOf(s)
      if (idx >= 0) headStyles.splice(idx, 1)
    }
    return s
  }
  const hostStyle = makeStyle('body { font-size: 14px; }')
  const injectedStyle = makeStyle('/* xilian-pet-theme:index-inject */\n:root { --x: 1; }')
  headStyles.push(hostStyle, injectedStyle)

  const bootScriptEl = {
    tagName: 'SCRIPT',
    textContent: '(() => { window.__XILIAN_THEME_BOOTED__ = true; window.__XILIAN_THEME_CONFIG__ = {}; })()',
    removed: false,
    remove() { this.removed = true },
  }
  const hostScriptEl = { tagName: 'SCRIPT', textContent: 'window.hostBoot = true', removed: false, remove() { this.removed = true } }
  const doc = {
    head: { appendChild: (el) => { headStyles.push(el); return el } },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'head style' ? [...headStyles] : sel === 'script' ? [bootScriptEl, hostScriptEl] : []),
    createElement: () => makeStyle(''),
  }
  sandboxWin.__XILIAN_THEME_CONFIG__ = { pathPrefix: '/xilian-theme' }
  sandboxWin.__XILIAN_THEME_BOOTED__ = true
  sandboxWin.__XILIAN_THEME_MANUAL__ = true
  vmMod.runInNewContext(clientCode, { window: sandboxWin, document: doc, console })
  const clientExports = spec.factory(() => ({}))
  const disposers = []
  clientExports.apply({
    theme: { overrideTokens: () => () => {} },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  })
  assert.equal(headStyles.length, 3, '启用后应挂入 client 样式')
  for (const d of disposers) d()
  assert.equal(injectedStyle.removed, true, '禁用时必须一并移除 index-inject 引导样式')
  assert.equal(hostStyle.removed, false, '不得误删 DSH 宿主自己的样式')
  assert.equal(bootScriptEl.removed, true, '禁用时必须移除 index-inject 引导脚本（含 __XILIAN_THEME_BOOTED__ 标记）')
  assert.equal(hostScriptEl.removed, false, '不得误删宿主自己的脚本')
  assert.equal('__XILIAN_THEME_CONFIG__' in sandboxWin, false, '禁用后必须清掉全局配置标记')
  assert.equal('__XILIAN_THEME_BOOTED__' in sandboxWin, false, '禁用后必须清掉引导标记')
  assert.equal(headStyles.length, 1, '禁用后 head 中应只剩宿主样式')
})

check('主题 Client 延迟物化：apply 时 document.body 尚未就绪，body 出现后仍能补挂装饰层与《如我所书》', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  const { doc, body, makeNode } = makeThemeDom()
  doc.body = null
  doc.head = makeNode('head')
  doc.querySelector = () => null
  doc.querySelectorAll = () => []

  let spec = null
  const sandboxWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __ModuleLoader__: { load(value) { spec = value } },
  }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, document: doc, console, setTimeout: () => 1, clearTimeout: () => {} })
  const clientExports = spec.factory(() => ({}))
  const disposers = []
  clientExports.apply({
    theme: { overrideTokens: () => () => {} },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  })

  // body 尚未就绪时先调用 mountBook（模拟早期挂载）
  const host = makeNode('div')
  const stageHandle = sandboxWin.__XILIAN_THEME_INSTANCE__.mountBook(host)
  stageHandle.setVisible(true)
  assert.equal(body.children.length, 0, 'body 出现前不应挂载任何节点')

  // body 就绪并触发 DOMContentLoaded：装饰层与《如我所书》必须同时物化
  doc.body = body
  doc.emit('DOMContentLoaded', {})
  assert.ok(body.children.some((el) => el.className === 'xl-theme-deco-layer'), 'body 就绪后必须补挂装饰层')
  assert.ok(host.children.some((el) => el.className === 'xl-book-stage'), 'body 就绪后必须补挂《如我所书》书页')
  assert.equal(stageHandle.visible, true, '先前设置的 visible=true 必须同步生效')

  for (const d of disposers) d()
  assert.equal(body.children.length, 0, 'dispose 后必须清理全部节点')
})

check('主题 Client 配置解包：DSH 0.3.x 的 SyncedConfigRef 必须解包成普通值，且不得把 document/window 透传给运行时', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let spec = null
  vmMod.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(value) { spec = value } } },
    console,
  })
  const clientExports = spec.factory(() => ({}))
  assert.equal(typeof clientExports.readClientConfig, 'function', 'client 必须导出 readClientConfig（供回归测试直接锁定解包行为）')

  // 精确模拟 DSH 0.3.0-rc.1：空配置也是一个 Proxy，对任意字符串键返回 SyncedConfigRef。
  // 修复前 config.document 会拿到 ref 对象，mountXilianThemeRuntime 因此误判 document 已提供。
  const values = {
    assetBase: '/xilian-theme/assets',
    pathPrefix: '/xilian-theme',
    enableMotion: false,
    enableTransition: true,
    enableDeco: true,
    document: 'NOT_A_DOCUMENT',
    window: 'NOT_A_WINDOW',
  }
  const ref = (value) => ({ get: () => value, getSnapshot: () => value, subscribe: () => () => {} })
  const config = new Proxy({}, {
    get: (_target, property) => typeof property === 'string' ? ref(values[property]) : undefined,
    ownKeys: () => Object.keys(values),
    getOwnPropertyDescriptor: (_target, property) => typeof property === 'string'
      ? { configurable: true, enumerable: true, value: ref(values[property]) }
      : undefined,
  })

  const plain = clientExports.readClientConfig(config)
  assert.deepEqual({ ...plain }, {
    assetBase: '/xilian-theme/assets',
    pathPrefix: '/xilian-theme',
    enableMotion: false,
    enableTransition: true,
    enableDeco: true,
  }, 'SyncedConfigRef 必须解包成普通值，且只保留主题认识的键')
  assert.equal('document' in plain, false, 'config.document 绝不能进入运行时 options')
  assert.equal('window' in plain, false, 'config.window 绝不能进入运行时 options')
})

check('主题 Client 在 DSH 0.3.x 全 ref 配置下真正挂载装饰层（回归：INERT_RUNTIME 静默退化）', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  const { doc, body, makeNode } = makeThemeDom()
  doc.head = makeNode('head')
  doc.querySelector = () => null
  doc.querySelectorAll = () => []

  let spec = null
  const sandboxWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __ModuleLoader__: { load(value) { spec = value } },
  }
  vmMod.runInNewContext(clientCode, {
    window: sandboxWin,
    document: doc,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const clientExports = spec.factory(() => ({}))
  const values = { enableDeco: true, enableMotion: true, enableTransition: true }
  const ref = (value) => ({ get: () => value, getSnapshot: () => value, subscribe: () => () => {} })
  const config = new Proxy({}, {
    get: (_target, property) => typeof property === 'string' ? ref(values[property]) : undefined,
  })
  const disposers = []
  clientExports.apply({
    theme: { overrideTokens: () => () => {} },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  }, config)

  assert.ok(body.children.some((el) => el.className === 'xl-theme-deco-layer'),
    'DSH 0.3.x 全 ref 配置下也必须挂载 .xl-theme-deco-layer（修复前 runtime 会静默返回 INERT_RUNTIME）')
  const transitionScope = body.children.find((el) => el.className === 'xl-transition-scope')
  assert.ok(transitionScope && transitionScope.children.some((el) => el.className === 'xl-transition-veil'), '转场帷幕也必须同时挂载在 scoped 容器内')
  assert.ok(sandboxWin.__XILIAN_THEME_INSTANCE__, '全局实例必须存在')
  assert.equal(sandboxWin.__XILIAN_THEME_INSTANCE__.lastTransitionPerf, null,
    'client 代理必须暴露 lastTransitionPerf（随 lastClientDiag 上报）')
  for (const d of disposers) d()
  assert.equal(body.children.length, 0, 'dispose 后必须清理全部节点')
})

check('主题运行时文档防线：options.document/window 被 SyncedConfigRef 污染时必须回退到真实全局而不是 INERT', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  const { doc, body, makeNode } = makeThemeDom()
  doc.head = makeNode('head')
  doc.querySelector = () => null
  doc.querySelectorAll = () => []
  let spec = null
  const sandboxWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __ModuleLoader__: { load(value) { spec = value } },
  }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, document: doc, console, setTimeout: () => 1, clearTimeout: () => {} })
  const clientExports = spec.factory(() => ({}))
  const refLike = { get: () => undefined, getSnapshot: () => undefined, subscribe: () => () => {} }
  const runtime = clientExports.mountXilianThemeRuntime({ document: refLike, window: refLike })
  assert.ok(runtime && runtime !== undefined, '必须返回运行时实例')
  assert.ok(body.children.some((el) => el.className === 'xl-theme-deco-layer'),
    '被 ref 污染的 document/window 必须回退到真实全局并挂载装饰层')
  runtime.dispose()
  assert.equal(body.children.length, 0)
})

check('主题 Client 配置兜底：DSH 空 ref 配置下读取 Host 注入的 window.__XILIAN_THEME_CONFIG__', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  const { doc, body, makeNode } = makeThemeDom()
  doc.head = makeNode('head')
  doc.querySelector = () => null
  doc.querySelectorAll = () => []
  let spec = null
  const sandboxWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __ModuleLoader__: { load(value) { spec = value } },
    __XILIAN_THEME_CONFIG__: {
      assetBase: '/custom-theme/assets',
      pathPrefix: '/custom-theme',
      enableMotion: false,
      enableTransition: true,
      enableDeco: false,
    },
  }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, document: doc, console, setTimeout: () => 1, clearTimeout: () => {} })
  const clientExports = spec.factory(() => ({}))
  const emptyRefProxy = new Proxy({}, {
    get: (_target, property) => typeof property === 'string'
      ? { get: () => undefined, getSnapshot: () => undefined, subscribe: () => () => {} }
      : undefined,
  })
  const plain = clientExports.readClientConfig(emptyRefProxy)
  assert.deepEqual({ ...plain }, sandboxWin.__XILIAN_THEME_CONFIG__, '空 ref 配置必须回退到 Host 注入的全局配置')
  const disposers = []
  clientExports.apply({
    theme: { overrideTokens: () => () => {} },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  }, emptyRefProxy)
  assert.equal(body.children.some((el) => el.className === 'xl-theme-deco-layer'), false, 'enableDeco:false 必须真的关掉装饰层')
  const fallbackScope = body.children.find((el) => el.className === 'xl-transition-scope')
  assert.ok(fallbackScope && fallbackScope.children.some((el) => el.className === 'xl-transition-veil'), '但转场层仍应按 enableTransition:true 挂载在 scoped 容器内')
  assert.equal(sandboxWin.__XILIAN_THEME_INSTANCE__.config.assetBase, '/custom-theme/assets', '运行时必须采用全局配置里的 assetBase')
  for (const d of disposers) d()
  assert.equal(body.children.length, 0)
})

check('书页舞台生命周期：stage.dispose() 后运行时清空引用，转场不得复活已销毁书页', () => {
  const { mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win })
  const host = makeNode('div')
  const stage = runtime.mountBook(host)
  assert.equal(runtime.bookStage, stage)
  stage.dispose()
  assert.equal(runtime.bookStage, null, 'stage.dispose() 必须让运行时把 bookStage 置空')
  assert.equal(runtime.triggerTransition(), true, '没有书页时转场仍可独立播放')
  const floatingHost = findTransitionEl(body, 'xl-transition-book-host')
  assert.equal(floatingHost ? floatingHost.children.includes(stage.el) : false, false, '已销毁书页不得被转场搬回复活')
  assert.equal(stage.el.parentNode, null, '已销毁书页必须保持脱离文档')
  runtime.dispose()
  assert.equal(body.children.length, 0)
})

check('主题 Client 插槽层：运行时晚到/HMR 替换后自动补挂或换挂书页', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  const { doc, makeNode } = makeThemeDom()
  doc.head = makeNode('head')
  doc.querySelector = () => null
  doc.querySelectorAll = () => []
  const timers = []
  let spec = null
  const sandboxWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __ModuleLoader__: { load(value) { spec = value } },
  }
  vmMod.runInNewContext(clientCode, {
    window: sandboxWin,
    document: doc,
    console,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
  })
  const hooks = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: props || {}, children }
      const ref = node.props.ref
      if (ref && typeof ref === 'object') {
        const hosted = makeNode('div')
        hosted.className = node.props.className || ''
        ref.current = hosted
      }
      return node
    },
  }
  React.useRef = (init) => {
    const index = cursor++
    if (!hooks[index]) hooks[index] = { current: init }
    return hooks[index]
  }
  React.useLayoutEffect = (fn, deps) => {
    const index = cursor++
    const prev = hooks[index]
    const changed = !prev || !deps || !prev.deps || deps.some((value, i) => value !== prev.deps[i])
    if (changed) hooks[index] = { fn, deps }
  }
  const render = (Component, props) => {
    cursor = 0
    const tree = Component(props)
    for (const hook of hooks) {
      if (hook && hook.fn) {
        hook.cleanup = hook.fn()
        hook.fn = undefined
      }
    }
    return tree
  }
  const clientExports = spec.factory((id) => (id === 'react' ? React : {}))
  const Layer = clientExports.createBookLayer(React)
  render(Layer, { hero: true, children: 'CHILD' })
  assert.ok(timers.length > 0, '运行时尚未注入时必须排队等待（不能永久漏挂）')

  const calls = []
  const dispose = () => { calls.push(['dispose']) }
  const makeStage = () => ({ setVisible: (value) => calls.push(['visible', value]), dispose })
  sandboxWin.__XILIAN_THEME_INSTANCE__ = {
    mountBook(host) {
      calls.push(['mount', host.className])
      return makeStage()
    },
    triggerTransition() {
      calls.push(['trigger'])
      return true
    },
  }
  const tick = timers.shift()
  assert.equal(typeof tick.fn, 'function')
  tick.fn()
  assert.deepEqual(calls[0], ['mount', 'xl-book-host'], '运行时晚到时轮询必须补挂进插槽宿主')
  assert.deepEqual(calls[1], ['visible', true], '补挂后按当前 hero 状态同步可见性')

  render(Layer, { hero: false, children: 'CHILD' })
  assert.deepEqual(calls.slice(-2), [['visible', false], ['trigger']], 'hero 真→假仍然触发开书转场')
})

check('欢迎页跳转旧会话（Factory 卸载重建）必须触发开书转场，旧会话间切换/刷新不误触发', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let spec = null
  const sandboxWin = { __ModuleLoader__: { load(value) { spec = value } } }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, console })
  const clientExports = spec.factory(() => ({}))
  const calls = []
  sandboxWin.__XILIAN_THEME_INSTANCE__ = {
    mountBook() {
      calls.push(['mount'])
      return {
        setVisible(value) { calls.push(['visible', value]) },
        dispose() { calls.push(['dispose']) },
      }
    },
    triggerTransition() {
      calls.push(['trigger'])
      return true
    },
  }

  // 每次 Factory 以新 key 重建时，React 会新建组件实例；用独立 renderer 模拟卸载 + 重新挂载。
  const makeRenderer = (embedded = false) => {
    const hooks = []
    let cursor = 0
    const React = {
      createElement(type, props, ...children) {
        const node = { type, props: props || {}, children }
        const ref = node.props.ref
        if (ref && typeof ref === 'object') {
          ref.current = {
            className: node.props.className || '',
            closest: () => (embedded ? { getAttribute: () => 'embedded' } : null),
          }
        }
        return node
      },
    }
    React.useRef = (init) => {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { current: init }
      return hooks[index]
    }
    React.useLayoutEffect = (fn, deps) => {
      const index = cursor++
      const prev = hooks[index]
      const changed = !prev || !deps || !prev.deps || deps.some((value, i) => value !== prev.deps[i])
      if (changed) hooks[index] = { fn, deps }
    }
    const render = (Component, props) => {
      cursor = 0
      const tree = Component(props)
      for (const hook of hooks) {
        if (hook && hook.fn) {
          hook.cleanup = hook.fn()
          hook.fn = undefined
        }
      }
      return tree
    }
    const unmount = () => {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
        if (hook) hook.cleanup = undefined
      }
      hooks.length = 0
    }
    return { React, render, unmount }
  }

  // 1) 欢迎页（带 sessionId 的空白会话）挂载：记下待离场标记
  const r1 = makeRenderer()
  const Layer1 = clientExports.createBookLayer(r1.React)
  r1.render(Layer1, { hero: true, children: 'CHILD' })
  assert.deepEqual(calls.slice(0, 2), [['mount'], ['visible', true]])
  assert.equal(sandboxWin.__XILIAN_THEME_HERO_STATE__.pending, true, '欢迎页挂载必须记下待离场标记')
  r1.unmount()
  assert.ok(calls.some((c) => c[0] === 'dispose'), 'Factory 卸载时必须回收书页舞台')

  // 2) 点击旧会话：sessionId 变化导致 Factory 以新 key 重建，新实例首帧 hero=false
  calls.length = 0
  const r2 = makeRenderer()
  const Layer2 = clientExports.createBookLayer(r2.React)
  r2.render(Layer2, { hero: false, children: 'CHILD' })
  assert.equal(calls.filter((c) => c[0] === 'trigger').length, 1,
    '欢迎页→旧会话的 Factory 重建挂载必须消费待离场标记并触发开书转场（本轮根因）')
  assert.equal(sandboxWin.__XILIAN_THEME_HERO_STATE__.pending, false, '转场触发后必须清掉待离场标记')
  r2.unmount()

  // 3) 旧会话 A → 旧会话 B：同样是 Factory 重建挂载，但之前不在欢迎页 → 不误触发
  calls.length = 0
  const r3 = makeRenderer()
  const Layer3 = clientExports.createBookLayer(r3.React)
  r3.render(Layer3, { hero: false, children: 'CHILD' })
  assert.equal(calls.filter((c) => c[0] === 'trigger').length, 0, '旧会话之间切换的重建挂载不得误触发转场')
  r3.unmount()

  // 4) 刷新时本来就在旧会话：模拟全新页面状态
  delete sandboxWin.__XILIAN_THEME_HERO_STATE__
  calls.length = 0
  const r4 = makeRenderer()
  const Layer4 = clientExports.createBookLayer(r4.React)
  r4.render(Layer4, { hero: false, children: 'CHILD' })
  assert.equal(calls.filter((c) => c[0] === 'trigger').length, 0, '刷新即旧会话不得误触发转场')
  r4.unmount()

  // 5) 嵌入式会话（hero 恒为 false）不得抢消费主会话的待离场标记
  sandboxWin.__XILIAN_THEME_HERO_STATE__ = { pending: true, active: true }
  calls.length = 0
  const r5 = makeRenderer(true)
  const Layer5 = clientExports.createBookLayer(r5.React)
  r5.render(Layer5, { hero: false, children: 'CHILD' })
  assert.equal(calls.filter((c) => c[0] === 'trigger').length, 0, '嵌入式会话不得触发主会话转场')
  assert.equal(sandboxWin.__XILIAN_THEME_HERO_STATE__.pending, true, '嵌入式会话不得消费主会话待离场标记')
  r5.unmount()
})

check('转场残留防护：原 bookHost 脱离 DOM 时，swap/end 必须销毁书页并清空转场浮层', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const host = makeNode('div')
  host.isConnected = false // 模拟欢迎页→旧会话 Factory 重建：原宿主已从文档脱离
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const stage = runtime.mountBook(host)
  stage.setVisible(true)
  assert.equal(runtime.triggerTransition(), true)
  const floatingHost = findTransitionEl(body, 'xl-transition-book-host')
  assert.ok(floatingHost, '应创建转场浮层')
  assert.equal(stage.isOpening(), false, '首拍保持合上态')
  tasks.find((t) => t.at === 16).fn()
  assert.equal(stage.isOpening(), true, '延后一拍开始翻开')
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.swapAtMs).fn()
  assert.equal(stage.isOpening(), false, 'swapAtMs 必须合上')
  assert.equal(floatingHost.style.display, 'none', 'swapAtMs 必须隐藏浮层')
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.endMs).fn()
  assert.equal(stage.el.removed, true, '原宿主脱离 DOM 时必须 dispose 并移除书页节点，不得搬回脱离宿主')
  assert.equal(runtime.bookStage, null, '运行时不得继续持有已销毁书页')
  assert.equal(floatingHost.children.length, 0, '转场浮层必须彻底清空')
  assert.equal(floatingHost.style.display, 'none', '收尾后转场浮层必须隐藏')
  runtime.dispose()
})

check('转场中 Factory 重建：新挂载的 hero=false 舞台不得替换/带走转场书页，收尾清理干净', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const hostA = makeNode('div')
  const stageA = runtime.mountBook(hostA)
  stageA.setVisible(true)
  assert.equal(runtime.triggerTransition(), true)
  const floatingHost = findTransitionEl(body, 'xl-transition-book-host')
  tasks.find((t) => t.at === 16).fn()
  assert.equal(stageA.isOpening(), true)

  // 转场进行中又有新的 XilianBookLayer(hero=false) 挂载
  const hostB = makeNode('div')
  const stageB = runtime.mountBook(hostB)
  assert.equal(runtime.bookStage, stageB, '新层舞台成为当前插槽舞台')
  assert.equal(stageA.el.parentNode, floatingHost, '转场中的旧舞台必须继续留在浮层，不能被新层抢走或销毁')
  stageB.setVisible(false)

  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.swapAtMs).fn()
  assert.equal(stageA.isOpening(), false, 'swapAtMs 必须合上转场书页')
  assert.equal(floatingHost.style.display, 'none', 'swapAtMs 必须隐藏浮层')

  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.endMs).fn()
  assert.equal(stageA.el.removed, true, '被新层替换的转场书页必须在收尾彻底销毁')
  assert.equal(floatingHost.children.includes(stageA.el), false, '转场浮层不得残留旧书页')
  assert.equal(floatingHost.style.display, 'none', '转场浮层保持隐藏')
  assert.equal(runtime.bookStage, stageB, '新层舞台不受影响')
  assert.equal(stageB.visible, false, '新层舞台必须保持隐藏')
  runtime.dispose()
})

check('转场原位锚定：欢迎页缓存 rect 在 Factory 重建后仍锚定浮层原位，收尾清空内联坐标', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const win = {
    innerWidth: 1282,
    innerHeight: 822,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const rectZero = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 })
  const welcomeRect = { left: 660, top: 90, width: 288, height: 354, right: 948, bottom: 444, x: 660, y: 90 }

  // 欢迎页 hero=true 可见：首帧同步量到原位坐标并缓存
  const hostA = makeNode('div')
  const stageA = runtime.mountBook(hostA)
  stageA.el.getBoundingClientRect = () => welcomeRect
  stageA.setVisible(true)
  assert.deepEqual(runtime.lastBookRect, { left: 660, top: 90, width: 288, height: 354 },
    '欢迎页可见时必须缓存最近一次有效书页视口坐标')
  assert.equal(hostA.children.length, 1)

  // 模拟欢迎页→旧会话 Factory 重建：旧舞台卸载前已量不到（全 0），不能覆盖缓存
  stageA.el.getBoundingClientRect = rectZero
  stageA.dispose()
  assert.deepEqual(runtime.lastBookRect, { left: 660, top: 90, width: 288, height: 354 },
    '旧节点脱离后读到全 0 时不得覆盖最近一次有效坐标')

  // 新挂载的 hero=false 隐藏舞台位于 active 布局，同样量不到（全 0）
  const hostB = makeNode('div')
  const stageB = runtime.mountBook(hostB)
  stageB.el.getBoundingClientRect = rectZero
  assert.equal(runtime.triggerTransition(), true)
  const floatingHost = findTransitionEl(body, 'xl-transition-book-host')
  assert.ok(floatingHost)
  assert.equal(floatingHost.getAttribute('data-xl-anchored'), '1', '有有效原位 rect 时必须锚定')
  assert.equal(floatingHost.style.props.left, '660px', 'left 必须等于欢迎页原位')
  assert.equal(floatingHost.style.props.top, '90px', 'top 必须等于欢迎页原位')
  assert.equal(floatingHost.style.props.width, '288px')
  assert.equal(floatingHost.style.props.height, '354px')
  assert.equal(floatingHost.style.props.right, 'auto', '锚定后必须解除全屏 right/bottom')
  assert.equal(floatingHost.style.props.bottom, 'auto')
  assert.equal(floatingHost.style.display, 'flex')
  assert.equal(stageB.isOpening(), false, '锚定后首拍仍是合上态')
  tasks.find((t) => t.at === 16).fn()
  assert.equal(stageB.isOpening(), true)
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.swapAtMs).fn()
  assert.equal(floatingHost.style.display, 'none', 'swapAtMs 隐藏浮层')
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.endMs).fn()
  assert.equal(floatingHost.getAttribute('data-xl-anchored'), null, '收尾必须移除锚定标记')
  for (const prop of ['left', 'top', 'width', 'height', 'right', 'bottom']) {
    assert.equal(floatingHost.style.props[prop], undefined, `收尾必须清空临时内联定位样式 ${prop}`)
  }
  assert.equal(floatingHost.style.display, 'none')
  runtime.dispose()

  // 完全没有有效坐标时必须回退到全屏居中（不写锚定内联样式）
  const tasks2 = []
  const clock2 = { setTimeout(fn, delay) { tasks2.push({ fn, at: delay }); return tasks2.length }, clearTimeout() {} }
  const runtime2 = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock2 })
  const hostC = makeNode('div')
  const stageC = runtime2.mountBook(hostC)
  stageC.el.getBoundingClientRect = rectZero
  assert.equal(runtime2.triggerTransition(), true)
  const floatingHost2 = findTransitionEl(body, 'xl-transition-book-host', true)
  assert.ok(floatingHost2)
  assert.equal(floatingHost2.getAttribute('data-xl-anchored'), null, '没有有效 rect 时不得写锚定标记（走 CSS 全屏居中兜底）')
  assert.equal(floatingHost2.style.props.left, undefined)
  assert.equal(floatingHost2.style.display, 'flex')
  runtime2.dispose()
})

check('转场区域收束：scope 严格等于主对话区域 paneRect、画布按 paneRect 尺寸、原位书页相对换算、收尾清理', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('.xl-transition-scope {') && css.includes('position: fixed;') && css.includes('overflow: hidden;'),
    '必须有 position:fixed + overflow:hidden 的 scoped 边界容器')
  const transCss = css.slice(css.indexOf('.xl-transition-scope'))
  assert.ok(transCss.includes('.xl-transition-veil {') && transCss.includes('.xl-transition-mist {') && transCss.includes('.xl-transition-canvas {'),
    '四层转场样式必须齐备')
  assert.equal(/\.xl-transition-(?:veil|book-host|mist|canvas)\s*\{[^}]*position:\s*fixed/.test(transCss), false,
    '内部 veil/bookHost/mist/canvas 不得再用 position:fixed 脱离 scope')
  for (const cls of ['veil', 'book-host', 'mist', 'canvas']) {
    const start = transCss.indexOf(`.xl-transition-${cls} {`)
    assert.ok(start >= 0, `缺少 .xl-transition-${cls}`)
    const block = transCss.slice(start, transCss.indexOf('}', start))
    assert.ok(block.includes('position: absolute;') && block.includes('width: 100%;') && block.includes('height: 100%;'),
      `.xl-transition-${cls} 必须相对 scope 绝对定位并铺满 100%`)
  }
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const win = {
    innerWidth: 1282,
    innerHeight: 822,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    getComputedStyle: (el) => ({ borderRadius: el && el.isPane ? '16px 0px 0px 0px' : '0px' }),
  }
  const rectZero = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 })
  const paneRect = { left: 280, top: 40, width: 1002, height: 782, right: 1282, bottom: 822, x: 280, y: 40 }
  const pane = makeNode('div')
  pane.className = 'mP3x-q_centerCol'
  pane.isPane = true
  pane.getBoundingClientRect = () => paneRect
  const chat = makeNode('div')
  chat.className = 'an3WzG_body'
  chat.closest = (selector) => (selector.includes('centerCol') ? pane : null)
  doc.querySelector = (selector) => {
    if (selector === '[data-conversation-content][data-conversation-region="chat"]' || selector === '[data-conversation-region="chat"]') return chat
    if (selector === '[class*="centerCol"]') return pane
    return null
  }

  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const welcomeRect = { left: 660, top: 90, width: 288, height: 354, right: 948, bottom: 444, x: 660, y: 90 }
  const host = makeNode('div')
  const stage = runtime.mountBook(host)
  stage.el.getBoundingClientRect = () => welcomeRect
  stage.setVisible(true)
  assert.deepEqual(runtime.lastPaneRect, { left: 280, top: 40, width: 1002, height: 782 },
    '欢迎页可见期间必须缓存主对话区域 paneRect')
  assert.equal(runtime.lastPaneRadius, '16px 0px 0px 0px', '必须缓存主内容卡片的 borderRadius')

  // 模拟欢迎页→旧会话瞬间旧主区域节点卸载/量不到：必须用缓存兜底
  pane.getBoundingClientRect = rectZero
  doc.querySelector = () => null
  assert.equal(runtime.triggerTransition(), true)
  const scope = body.children.find((el) => el.className === 'xl-transition-scope')
  assert.ok(scope, '必须有 .xl-transition-scope 边界容器')
  assert.equal(scope.style.props.left, '280px', 'scope left 必须等于 paneRect.left（不覆盖左侧侧栏）')
  assert.equal(scope.style.props.top, '40px', 'scope top 必须等于 paneRect.top（不覆盖顶部窗口标题栏）')
  assert.equal(scope.style.props.width, '1002px', 'scope width 必须等于 paneRect.width')
  assert.equal(scope.style.props.height, '782px', 'scope height 必须等于 paneRect.height')
  assert.equal(scope.style.props['border-radius'], '16px 0px 0px 0px', 'scope 必须套用主卡片 borderRadius')
  assert.equal(scope.style.display, 'block', '转场期间 scope 必须显示')
  assert.notEqual(scope.style.props.width, '1282px', 'scope 宽度不得退化为全视口')
  assert.notEqual(scope.style.props.height, '822px', 'scope 高度不得退化为全视口')

  const floatingHost = findTransitionEl(body, 'xl-transition-book-host')
  assert.ok(floatingHost)
  assert.equal(floatingHost.style.props.left, '380px', '书页 left 必须换算为 bookRect.left - paneRect.left')
  assert.equal(floatingHost.style.props.top, '50px', '书页 top 必须换算为 bookRect.top - paneRect.top')
  assert.equal(floatingHost.style.props.width, '288px')
  assert.equal(floatingHost.style.props.height, '354px')

  // 画布像素尺寸必须按 paneRect 计算，而不是全视口 innerWidth × innerHeight
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.overlayStartMs).fn()
  const canvasEl = findTransitionEl(body, 'xl-transition-canvas')
  assert.equal(canvasEl.width, 1002, '画布像素宽必须按 paneRect.width 计算')
  assert.equal(canvasEl.height, 782, '画布像素高必须按 paneRect.height 计算')
  assert.notEqual(canvasEl.width, 1282, '画布不得按全视口宽度分配')
  assert.notEqual(canvasEl.height, 822, '画布不得按全视口高度分配')

  // 收尾：隐藏并清空 scope 全部临时定位/圆角样式、书页浮层清空隐藏
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.endMs).fn()
  assert.equal(scope.style.display, 'none', '收尾后 scope 必须隐藏')
  for (const prop of ['left', 'top', 'width', 'height', 'border-radius']) {
    assert.equal(scope.style.props[prop], undefined, `收尾必须清空 scope 临时内联样式 ${prop}`)
  }
  assert.equal(runtime.transitionPaneRect, null, '收尾必须清空 transitionPaneRect 引用')
  assert.equal(floatingHost.style.display, 'none', '书页浮层保持隐藏')
  assert.equal(floatingHost.children.length, 0, '书页浮层不得残留节点')

  runtime.dispose()
  assert.equal(body.children.some((el) => el.className === 'xl-transition-scope'), false, 'dispose 必须移除 scope 整棵子树')

  // 无主区域元素且无缓存：回退全视口兜底，不破坏极简环境兼容
  const tasks2 = []
  const clock2 = { setTimeout(fn, delay) { tasks2.push({ fn, at: delay }); return tasks2.length }, clearTimeout() {} }
  const runtime2 = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock2 })
  const stage2 = runtime2.mountBook(makeNode('div'))
  stage2.el.getBoundingClientRect = rectZero
  assert.equal(runtime2.triggerTransition(), true)
  const scope2 = body.children.filter((el) => el.className === 'xl-transition-scope').pop()
  assert.ok(scope2)
  assert.equal(scope2.style.props.left, '0px')
  assert.equal(scope2.style.props.top, '0px')
  assert.equal(scope2.style.props.width, '1282px')
  assert.equal(scope2.style.props.height, '822px')
  assert.equal(scope2.style.props['border-radius'], '0px')
  tasks2.find((t) => t.at === TRANSITION_TIMELINE.light.overlayStartMs).fn()
  const canvas2 = findTransitionEl(body, 'xl-transition-canvas', true)
  assert.equal(canvas2.width, 1282, '无 paneRect 时画布才回退到全视口宽度')
  assert.equal(canvas2.height, 822, '无 paneRect 时画布才回退到全视口高度')
  runtime2.dispose()
  assert.equal(body.children.length, 0, '全部 runtime 释放后 body 零残留')
})

check('书页鼠标 3D 视差：常态 .xl-book-card 不得带 CSS transform transition（防冻死 60fps 阻尼），仅开书态启用', () => {
  const css = themeCssMod.buildThemeCss()
  const baseCard = css.match(/\.xl-book-card\s*\{([^}]*)\}/)
  const openingCard = css.match(/\.xl-book-card\.xl-is-opening\s*\{([^}]*)\}/)
  assert.ok(baseCard && openingCard, '应同时存在 .xl-book-card 与 .xl-book-card.xl-is-opening 规则')
  assert.equal(/transition\s*:/i.test(baseCard[1]), false,
    '常态 .xl-book-card 绝不能挂 transition: transform（每帧 16ms 写入会重启 820ms 过渡，把鼠标 3D 视差冻死）')
  assert.ok(/transition\s*:\s*transform/i.test(openingCard[1]),
    '仅 .xl-book-card.xl-is-opening 开书态才启用 transform 过渡动画')
})

check('对话页背景光晕常驻：data-xl-visible="0" 只隐藏书页与欢迎页专属元素，不得整体隐藏 .xl-book-host 导致光晕消失', () => {
  const css = themeCssMod.buildThemeCss()
  assert.equal(/\.xl-book-host\[data-xl-visible="0"\]\s*\{[^}]*visibility\s*:\s*hidden/i.test(css), false,
    '不得把整个 .xl-book-host[data-xl-visible="0"] 设为 visibility:hidden，否则对话页的 .xl-ambient-aura 光晕也会消失')
  assert.ok(/\.xl-book-host\[data-xl-visible="0"\]\s+\.xl-book-stage\s*\{[^}]*visibility\s*:\s*hidden/i.test(css),
    '会话态必须隐藏 .xl-book-stage 书页本体')
  assert.ok(/\[data-conversation-region="chat"\]\s*\{[^}]*isolation\s*:\s*isolate/i.test(css),
    '对话页根容器必须设 isolation: isolate，否则 z-index:-1 的 .xl-ambient-aura 会被底色盖住')
})

check('性能护栏：转场迷雾移除 backdrop-filter，保留 --xl-mist-bg 柔光径向渐变', () => {
  const css = themeCssMod.buildThemeCss()
  const start = css.indexOf('.xl-transition-mist {')
  assert.ok(start >= 0, '必须存在 .xl-transition-mist 规则')
  const block = css.slice(start, css.indexOf('}', start))
  assert.equal(/backdrop-filter/i.test(block), false, 'mist 不得含 backdrop-filter / -webkit-backdrop-filter（整页高斯模糊回读是掉帧元凶）')
  assert.ok(block.includes('background: var(--xl-mist-bg);'), '必须保留原有柔光径向渐变封幕')
  assert.equal(css.includes('backdrop-filter'), false, '主题样式表不应再出现任何 backdrop-filter 性能炸弹')
})

check('性能护栏：暗色矩阵绘制零 shadowBlur（外扩柔光矩形 + 本体 + 描边），转场画布 DPR 上限 1.5', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const frames = []
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    devicePixelRatio: 2,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  body.setAttribute('data-ds-dark-theme', '')
  const stage = runtime.mountBook(makeNode('div'))
  stage.setVisible(false)
  assert.equal(runtime.triggerTransition(), true)
  tasks.find((t) => t.at === 16).fn()
  frames.length = 0
  tasks.find((t) => t.at === TRANSITION_TIMELINE.dark.overlayStartMs).fn()
  const canvas = findTransitionEl(body, 'xl-transition-canvas')
  assert.ok(canvas && canvas.ctx, '应存在暗色转场画布')
  const base = performance.now()
  frames.pop()(base)
  frames.pop()(base + 180)
  frames.pop()(base + 320)
  assert.equal('shadowBlur' in canvas.ctx, false, '暗色绘制链路不得触碰 ctx.shadowBlur（每帧几十次模糊 pass）')
  assert.equal('shadowColor' in canvas.ctx, false, '不应再设置 ctx.shadowColor（跟随 shadowBlur 一起去掉）')
  assert.ok(canvas.ctx.calls.filter((c) => c === 'fillRect').length > 50,
    '仍须正常绘制柔光外扩矩形、扫描带与数据块本体')
  assert.equal(canvas.width, 1500, 'DPR=2 时转场画布宽度必须封顶在 1.5x（1000×1.5）')
  assert.equal(canvas.height, 1050, 'DPR=2 时转场画布高度必须封顶在 1.5x（700×1.5）')
  runtime.dispose()
})

check('性能护栏：樱花离屏精灵缓存（每帧仅 drawImage，不再逐瓣 createLinearGradient/fill/stroke）', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const frames = []
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const stage = runtime.mountBook(makeNode('div'))
  stage.setVisible(false)
  assert.equal(runtime.triggerTransition(), true)
  tasks.find((t) => t.at === 16).fn()
  frames.length = 0
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.overlayStartMs).fn()
  const canvas = findTransitionEl(body, 'xl-transition-canvas')
  assert.ok(canvas && canvas.ctx)
  const base = performance.now()
  frames.pop()(base)
  frames.pop()(base + 220)
  frames.pop()(base + 480)
  const calls = canvas.ctx.calls
  assert.ok(calls.filter((c) => c === 'drawImage').length > 10,
    '樱花花瓣必须通过预绘的离屏精灵 drawImage 绘制（多帧累计命中多片花瓣）')
  assert.equal(calls.includes('createLinearGradient'), false,
    '每帧不得再为花瓣循环 createLinearGradient（3 档精灵已一次性预绘）')
  assert.equal(calls.includes('fill'), false, '每帧转场画布不再走逐瓣贝塞尔 fill')
  assert.equal(calls.includes('stroke'), false, '每帧转场画布不再走逐瓣 stroke')
  runtime.dispose()
})

check('性能护栏：开书态不重写 filter、真实浏览器双 rAF 起播、veil 即时落下且 swap 后平滑淡出', () => {
  const { TRANSITION_TIMELINE, mountBookStage, mountXilianThemeRuntime } = themeRuntimeMod

  // 1) xl-is-opening 后 applyPose 不再每帧重写 drop-shadow filter
  {
    const { doc, makeNode } = makeThemeDom()
    const frames = []
    const win = {
      devicePixelRatio: 2,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
      cancelAnimationFrame: () => {},
    }
    const stage = mountBookStage(makeNode('div'), { document: doc, window: win })
    stage.setVisible(true)
    assert.ok(String(stage.refs.card.style.props.filter || '').includes('drop-shadow'),
      '开书前应有 drop-shadow 静态投影')
    stage.playOpen()
    stage.refs.card.style.props.filter = 'FROZEN_FILTER'
    frames.pop()(performance.now() + 16)
    assert.equal(stage.refs.card.style.props.filter, 'FROZEN_FILTER',
      '进入 xl-is-opening 后 applyPose 不得每帧重写 filter: drop-shadow')
    stage.closeCover()
    stage.dispose()
  }

  // 2) 真实浏览器无注入 scheduler：恢复双 rAF 对齐 vsync（两拍后才翻书）
  {
    const { doc, makeNode } = makeThemeDom()
    const rafQueue = []
    const win = {
      innerWidth: 900,
      innerHeight: 700,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
      cancelAnimationFrame: () => {},
    }
    const runtime = mountXilianThemeRuntime({ document: doc, window: win })
    const stage = runtime.mountBook(makeNode('div'))
    stage.setVisible(false)
    rafQueue.length = 0
    assert.equal(runtime.triggerTransition(), true)
    const firstBatch = rafQueue.splice(0, rafQueue.length)
    assert.ok(firstBatch.length >= 2, '触发后应排入书页帧与 playOpen 第一拍 rAF')
    assert.equal(stage.isOpening(), false, '触发同帧仍保持合上态（等待下一帧 vsync）')
    for (const cb of firstBatch) cb(performance.now())
    assert.equal(stage.isOpening(), false, '第一拍 rAF 后仍不得 playOpen（必须双 rAF 对齐 vsync）')
    const secondBatch = rafQueue.splice(0, rafQueue.length)
    assert.ok(secondBatch.length >= 1, '第一拍 rAF 必须排入第二拍 rAF')
    for (const cb of secondBatch) cb(performance.now() + 16)
    assert.equal(stage.isOpening(), true, '第二拍 rAF 后才推起 3D 翻书')
    runtime.dispose()
  }

  // 3) veil：trigger 立即不透明落下（无 160ms 淡入白闪），swapAtMs 起平滑淡出，收尾清内联样式
  {
    const { doc, body } = makeThemeDom()
    const tasks = []
    const clock = {
      setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
      clearTimeout() {},
    }
    const win = {
      innerWidth: 900,
      innerHeight: 700,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    }
    const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
    assert.equal(runtime.triggerTransition(), true)
    const scope = body.children.find((el) => el.className === 'xl-transition-scope')
    const veil = scope.children.find((el) => el.className === 'xl-transition-veil')
    assert.equal(veil.style.opacity, '1', '转场触发瞬间帷幕必须立即完全不透明')
    assert.equal(veil.style.props.transition, 'none', '不得保留 160ms 淡入（否则新会话首帧会白闪）')
    const tl = TRANSITION_TIMELINE.light
    tasks.find((t) => t.at === tl.swapAtMs).fn()
    assert.equal(veil.style.opacity, '0', 'swapAtMs 封幕后 veil 必须开始淡出')
    assert.ok(String(veil.style.props.transition || '').includes('950ms'),
      '亮色 veil 淡出应覆盖 swap 到 end 前的剩余时间（950ms，预留 80ms 余量）')
    tasks.find((t) => t.at === tl.endMs).fn()
    assert.equal(veil.style.props.transition, undefined, '收尾必须清掉 veil 的内联 transition')
    runtime.dispose()
  }
})

check('起手性能：opening 期间暂停书页 RAF/布局测量，closeCover+setVisible(true) 才恢复，平滑起势曲线与 filter:none', () => {
  const { mountBookStage } = themeRuntimeMod
  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('transition: transform 820ms cubic-bezier(0.22, 0.36, 0.20, 1)'),
    '卡片开书曲线必须为均衡顺滑的 cubic-bezier(0.22, 0.36, 0.20, 1)')
  assert.ok(css.includes('transition: transform 1100ms cubic-bezier(0.24, 0.32, 0.18, 1)'),
    '封面铰链翻书曲线必须为 cubic-bezier(0.24, 0.32, 0.18, 1)')
  assert.equal(/cubic-bezier\(0\.(?:16|18|24|28), 0\.(?:72|78|08)/.test(css), false,
    '不得保留极端急起 (0.72/0.78) 或慢起手 (0.08) 贝塞尔曲线')
  assert.ok(/\.xl-book-card\.xl-is-opening\s*\{[^}]*filter:\s*none\s*!important/i.test(css),
    '翻书期间 .xl-book-card.xl-is-opening 必须显式 filter: none !important，关闭两道 drop-shadow 高斯模糊')

  const { doc, makeNode } = makeThemeDom()
  const active = new Map()
  let rafSeq = 0
  let rectCalls = 0
  const win = {
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { const id = ++rafSeq; active.set(id, cb); return id },
    cancelAnimationFrame: (id) => { active.delete(id) },
  }
  const stage = mountBookStage(makeNode('div'), {
    document: doc,
    window: win,
    onRect: () => { rectCalls += 1 },
  })
  stage.setVisible(true)
  assert.ok(rectCalls >= 1, '可见首帧同步测量一次矩形')
  assert.equal(active.size, 1, '可见时应有 1 个书页 RAF')
  const staleFrame = [...active.values()][0]
  stage.playOpen()
  assert.equal(active.size, 0, 'playOpen 必须立刻取消书页 RAF 循环')
  const callsBefore = stage.refs.beads.ctx.calls.length
  const rectBefore = rectCalls
  stage.refs.sun.style.props.transform = 'FROZEN_SUN'

  // 即使有陈旧帧回调被误调，或再次 setVisible(true)，opening 期间也不得绘制/测量/重排 RAF
  staleFrame(performance.now() + 16)
  stage.setVisible(true)
  assert.equal(active.size, 0, 'opening 期间不得重新排入 RAF')
  assert.equal(rectCalls, rectBefore, 'opening 期间不得触发 publishRect 布局测量')
  assert.equal(stage.refs.beads.ctx.calls.length, callsBefore, 'opening 期间不得重画 beads 画布')
  assert.equal(stage.refs.sun.style.props.transform, 'FROZEN_SUN', 'opening 期间不得重写星盘 transform')

  stage.closeCover()
  assert.equal(active.size, 0, 'closeCover 本身不自动重启 RAF')
  assert.equal(rectCalls, rectBefore)
  stage.setVisible(true)
  assert.ok(active.size >= 1, 'closeCover 后再次 setVisible(true) 才恢复循环')
  assert.ok(rectCalls > rectBefore, '恢复后首帧应重新测量矩形')
  assert.notEqual(stage.refs.sun.style.props.transform, 'FROZEN_SUN', '恢复后应重画星盘首帧')
  stage.dispose()
})

check('起手性能：温热 bookStage park/adopt 同帧复用（零 DOM/画布重建），150ms 未接管自动回收，图片保持 decoding=async', () => {
  const { mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, makeNode } = makeThemeDom()
  const parkTasks = []
  const clock = {
    tasks: parkTasks,
    setTimeout(fn, delay) {
      const task = { fn, at: delay, cancelled: false }
      parkTasks.push(task)
      return task
    },
    clearTimeout(task) {
      if (task) task.cancelled = true
    },
  }
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  const hostA = makeNode('div')
  const stageA = runtime.mountBook(hostA)
  stageA.setVisible(true)
  assert.equal(typeof stageA.park, 'function', '舞台句柄必须暴露 park() 供温热接力')
  assert.equal(stageA.refs.img.getAttribute('decoding'), 'async', '封面 img 必须恢复 decoding=async（不得 sync 阻塞主线程）')
  for (const role of ['sun', 'bigCrescent', 'smallCrescent', 'star6']) {
    assert.equal(stageA.refs[role].getAttribute('decoding'), 'async', `星盘 ${role} img 必须恢复 decoding=async`)
  }

  let created = 0
  const origCreate = doc.createElement
  doc.createElement = (tag) => { created += 1; return origCreate(tag) }
  const imgRef = stageA.refs.img
  const beadsRef = stageA.refs.beads
  const cardRef = stageA.refs.card
  assert.equal(stageA.park(), true, '可见欢迎页舞台 park() 必须成功暂存')
  assert.equal(runtime.bookStage, null, 'park 后当前舞台必须清空')
  assert.equal(stageA.visible, false, '暂存期间必须停止 RAF/隐藏')
  const parkTask = parkTasks.find((t) => t.at === 150 && !t.cancelled)
  assert.ok(parkTask, 'park 必须安排 150ms 自动回收定时器')

  const hostB = makeNode('div')
  const stageB = runtime.mountBook(hostB)
  assert.equal(stageB, stageA, '紧接着 mountBook 必须复用同一温热舞台对象')
  assert.equal(runtime.bookStage, stageA)
  assert.equal(created, 0, '复用温热舞台不得创建任何新 DOM / 图片 / 画布')
  assert.equal(stageB.refs.img, imgRef, '已解码封面 img 必须原样保留')
  assert.equal(stageB.refs.beads, beadsRef, '已分配 beads 画布必须原样保留')
  assert.equal(stageB.refs.card, cardRef)
  assert.equal(hostB.children.includes(stageA.el), true, '书页 DOM 必须原地搬进新宿主')
  assert.equal(stageA.el.parentNode, hostB)
  assert.equal(parkTask.cancelled, true, 'adopt 后必须取消 150ms 回收定时器')
  doc.createElement = origCreate

  // 未接管：150ms 定时器到期必须自动 dispose 回收
  stageA.park()
  const timeoutTask = parkTasks.filter((t) => t.at === 150 && !t.cancelled).pop()
  assert.ok(timeoutTask, '第二次 park 必须有新的 150ms 回收任务')
  timeoutTask.fn()
  assert.equal(stageA.el.removed, true, '150ms 未被接管必须自动销毁并移除 DOM，避免泄漏')
  assert.equal(runtime.bookStage, null)

  // 插件禁用/运行时销毁时暂存舞台也必须零残留
  const hostC = makeNode('div')
  const stageC = runtime.mountBook(hostC)
  stageC.setVisible(true)
  assert.equal(stageC.park(), true)
  runtime.dispose()
  assert.equal(stageC.el.removed, true, 'dispose 必须一并回收暂存中的温热舞台')
})

check('起手性能：樱花离屏精灵空闲预热（250ms/requestIdleCallback），转场首帧零离屏 canvas 分配', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod

  // a) 无 requestIdleCallback / window.setTimeout：走注入时钟 250ms 预热
  {
    const { doc, body } = makeThemeDom()
    const tasks = []
    const clock = {
      setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
      clearTimeout() {},
    }
    const frames = []
    const win = {
      innerWidth: 1000,
      innerHeight: 700,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
      cancelAnimationFrame: () => {},
    }
    const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
    assert.equal(runtime.petalSpritesReady, false, '挂载时樱花精灵尚未构建（不阻塞首屏）')
    const prewarmTask = tasks.find((t) => t.at === 250)
    assert.ok(prewarmTask, '必须安排 250ms 空闲预热任务')
    prewarmTask.fn()
    assert.equal(runtime.petalSpritesReady, true, '250ms 预热后 3 档樱花精灵必须就绪')

    let created = 0
    const origCreate = doc.createElement
    doc.createElement = (tag) => { created += 1; return origCreate(tag) }
    assert.equal(runtime.triggerTransition(), true)
    frames.length = 0
    tasks.find((t) => t.at === TRANSITION_TIMELINE.light.overlayStartMs).fn()
    const canvas = findTransitionEl(body, 'xl-transition-canvas')
    const base = performance.now()
    frames.pop()(base)
    frames.pop()(base + 220)
    assert.ok(canvas.ctx.calls.includes('drawImage'), '预热后转场帧直接 drawImage 绘制花瓣')
    assert.equal(created, 0, '转场首帧不得再分配任何离屏 canvas（精灵已预热）')
    doc.createElement = origCreate
    runtime.dispose()
  }

  // b) requestIdleCallback 优先；未触发前 dispose 要取消回调
  {
    const { doc } = makeThemeDom()
    let idleCb = null
    let cancelledIdle = null
    const win = {
      innerWidth: 900,
      innerHeight: 700,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      requestIdleCallback(cb) { idleCb = cb; return 77 },
      cancelIdleCallback(id) { cancelledIdle = id },
    }
    const runtime = mountXilianThemeRuntime({ document: doc, window: win })
    assert.equal(runtime.petalSpritesReady, false)
    assert.ok(idleCb, '有 requestIdleCallback 时必须优先使用空闲回调预热')
    idleCb({ didTimeout: false, timeRemaining: () => 8 })
    assert.equal(runtime.petalSpritesReady, true, '空闲回调执行后精灵必须就绪')
    runtime.dispose()

    let idleCb2 = null
    const win2 = { ...win, requestIdleCallback(cb) { idleCb2 = cb; return 88 }, cancelIdleCallback(id) { cancelledIdle = id } }
    const runtime2 = mountXilianThemeRuntime({ document: doc, window: win2 })
    assert.ok(idleCb2)
    runtime2.dispose()
    assert.equal(cancelledIdle, 88, 'dispose 必须取消尚未执行的空闲预热回调')
  }
})

check('起手性能：插槽层卸载可见欢迎页调用 stage.park() 温热接力，旧会话卸载仍直接 dispose', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  let spec = null
  const sandboxWin = { __ModuleLoader__: { load(value) { spec = value } } }
  vmMod.runInNewContext(clientCode, { window: sandboxWin, console })
  const clientExports = spec.factory(() => ({}))
  const calls = []
  const makeStage = () => ({
    setVisible(value) { calls.push(['visible', value]) },
    park() { calls.push(['park']) },
    dispose() { calls.push(['dispose']) },
  })
  sandboxWin.__XILIAN_THEME_INSTANCE__ = {
    mountBook() { calls.push(['mount']); return makeStage() },
    triggerTransition() { calls.push(['trigger']); return true },
  }
  const makeRenderer = () => {
    const hooks = []
    let cursor = 0
    const React = {
      createElement(type, props, ...children) {
        const node = { type, props: props || {}, children }
        const ref = node.props.ref
        if (ref && typeof ref === 'object') {
          ref.current = { className: node.props.className || '', closest: () => null }
        }
        return node
      },
      useRef(init) {
        const index = cursor++
        if (!hooks[index]) hooks[index] = { current: init }
        return hooks[index]
      },
      useLayoutEffect(fn, deps) {
        const index = cursor++
        const prev = hooks[index]
        const changed = !prev || !prev.deps || deps.some((value, i) => value !== prev.deps[i])
        if (changed) hooks[index] = { fn, deps }
      },
    }
    const render = (Component, props) => {
      cursor = 0
      const tree = Component(props)
      for (const hook of hooks) {
        if (hook && hook.fn) {
          hook.cleanup = hook.fn()
          hook.fn = undefined
        }
      }
      return tree
    }
    const unmount = () => {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
        if (hook) hook.cleanup = undefined
      }
      hooks.length = 0
    }
    return { React, render, unmount }
  }

  sandboxWin.__XILIAN_THEME_HERO_STATE__ = { pending: false, active: false }
  const r1 = makeRenderer()
  const Layer1 = clientExports.createBookLayer(r1.React)
  r1.render(Layer1, { hero: true, children: 'CHILD' })
  calls.length = 0
  r1.unmount()
  assert.ok(calls.some((c) => c[0] === 'park'), '可见欢迎页卸载必须调用 park() 暂存温热舞台')
  assert.equal(calls.some((c) => c[0] === 'dispose'), false, '温热卸载时不得立刻 dispose 丢弃已解码舞台')

  sandboxWin.__XILIAN_THEME_HERO_STATE__ = { pending: false, active: false }
  const r2 = makeRenderer()
  const Layer2 = clientExports.createBookLayer(r2.React)
  r2.render(Layer2, { hero: false, children: 'CHILD' })
  calls.length = 0
  r2.unmount()
  assert.ok(calls.some((c) => c[0] === 'dispose'), '旧会话卸载必须继续直接 dispose（不得 park 滞留）')
  assert.equal(calls.some((c) => c[0] === 'park'), false)
})

check('起手性能 v21：缓存 paneRect 零同步回流、prepareOpening 不重画已绘纹理、双 rAF、画布预分配', () => {
  const { mountXilianThemeRuntime } = themeRuntimeMod
  const { doc, body, makeNode } = makeThemeDom()
  const pane = makeNode('div')
  pane.className = 'mP3x-q_centerCol'
  pane.isPane = true
  const paneRect = { left: 280, top: 40, width: 1002, height: 782, right: 1282, bottom: 822, x: 280, y: 40 }
  pane.getBoundingClientRect = () => { paneRectCalls += 1; return paneRect }
  const chat = makeNode('div')
  chat.closest = (selector) => (selector.includes('centerCol') ? pane : null)
  let queryCalls = 0
  let paneRectCalls = 0
  let styleCalls = 0
  doc.querySelector = (selector) => {
    queryCalls += 1
    if (selector === '[data-conversation-content][data-conversation-region="chat"]'
      || selector === '[data-conversation-region="chat"]') return chat
    if (selector === '[class*="centerCol"]') return pane
    return null
  }
  const rafQueue = []
  const win = {
    innerWidth: 1282,
    innerHeight: 822,
    devicePixelRatio: 2,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
    cancelAnimationFrame: () => {},
    getComputedStyle: (el) => { styleCalls += 1; return { borderRadius: el === pane ? '16px 0px 0px' : '0px' } },
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win })
  const host = makeNode('div')
  const stage = runtime.mountBook(host)
  let stageRectCalls = 0
  stage.el.getBoundingClientRect = () => {
    stageRectCalls += 1
    return { left: 636.96, top: 87.33, width: 287.66, height: 354.5, right: 924.62, bottom: 441.83, x: 636.96, y: 87.33 }
  }
  stage.setVisible(true)
  assert.equal(stage.hasPaintedFrame, true, '欢迎页首帧同步绘制后必须标记 hasPaintedFrame')
  const canvasEl = findTransitionEl(body, 'xl-transition-canvas')
  assert.equal(canvasEl.width, 1503, 'refreshPaneCache 更新 lastPaneRect 时须按 paneRect×DPR1.5 预分配画布宽')
  assert.equal(canvasEl.height, 1173, 'refreshPaneCache 更新 lastPaneRect 时须按 paneRect×DPR1.5 预分配画布高')
  stage.setVisible(false)
  rafQueue.length = 0

  const beadsCallsBefore = stage.refs.beads.ctx.calls.length
  stage.refs.sun.style.props.transform = 'PRE_OPEN_FRAME'
  queryCalls = 0
  paneRectCalls = 0
  styleCalls = 0
  stageRectCalls = 0
  let widthSets = 0
  let canvasWidth = canvasEl.width
  Object.defineProperty(canvasEl, 'width', {
    configurable: true,
    get() { return canvasWidth },
    set(value) { widthSets += 1; canvasWidth = value },
  })

  assert.equal(runtime.triggerTransition(), true)
  assert.equal(queryCalls, 0, '缓存命中时 trigger 不得 querySelector')
  assert.equal(paneRectCalls, 0, '缓存命中时 trigger 不得对主区域 getBoundingClientRect')
  assert.equal(styleCalls, 0, '缓存命中时 trigger 不得 getComputedStyle')
  assert.equal(stageRectCalls, 0, '双 rAF 路径 trigger 不得 forceReflow/publishRect 测量书页')
  assert.equal(stage.refs.beads.ctx.calls.length, beadsCallsBefore, 'prepareOpening 复用现成纹理，不得同步重画 drawFrameArt')
  assert.equal(stage.refs.sun.style.props.transform, 'PRE_OPEN_FRAME', 'prepareOpening 不得重写书页帧')
  assert.equal(widthSets, 0, '画布预分配后 trigger 不得再次分配大纹理')
  assert.equal(stage.visible, true, 'prepareOpening 后书页立即可见（保留现有帧）')
  assert.equal(stage.isOpening(), false, '双 rAF 第一拍前必须保持合上态')
  assert.equal(rafQueue.length, 1, 'prepareOpening 不排书页 RAF，首拍只排 playOpen rAF1')
  const perf0 = runtime.lastTransitionPerf
  assert.ok(perf0 && perf0.mode === 'light', 'trigger 必须初始化 lastTransitionPerf')
  assert.deepEqual(Object.keys(perf0).sort(),
    ['firstOverlayMs', 'frames', 'maxFrameGapAtMs', 'maxFrameGapMs', 'mode', 'raf1Ms', 'raf2Ms'],
    'lastTransitionPerf 只记录 mode + 6 个数字')
  rafQueue.splice(0, rafQueue.length).forEach((cb) => cb())
  assert.equal(stage.isOpening(), false, '双 rAF 第一拍后仍不得 playOpen')
  assert.ok(Number.isFinite(runtime.lastTransitionPerf.raf1Ms) && runtime.lastTransitionPerf.raf1Ms >= 0)
  assert.equal(rafQueue.length, 1, '第一拍必须排入第二拍 rAF')
  rafQueue.splice(0, rafQueue.length).forEach((cb) => cb())
  assert.equal(stage.isOpening(), true, '双 rAF 第二拍后才推起 3D 翻书')
  assert.ok(Number.isFinite(runtime.lastTransitionPerf.raf2Ms) && runtime.lastTransitionPerf.raf2Ms >= 0)
  runtime.dispose()
})

check('起手性能 v21：lastTransitionPerf 帧耗时统计与 client 诊断字段接线', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const { doc } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const frames = []
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
    cancelAnimationFrame: () => {},
  }
  const runtime = mountXilianThemeRuntime({ document: doc, window: win, scheduler: clock })
  assert.equal(runtime.lastTransitionPerf, null, '未转场前 lastTransitionPerf 必须为 null')
  assert.equal(runtime.triggerTransition(), true)
  frames.length = 0
  tasks.find((t) => t.at === TRANSITION_TIMELINE.light.overlayStartMs).fn()
  const base = performance.now() + 1000
  frames.pop()(base)
  frames.pop()(base + 16)
  frames.pop()(base + 96)
  const perf = runtime.lastTransitionPerf
  assert.equal(perf.mode, 'light')
  assert.equal(perf.frames, 3, 'frames 必须统计覆盖层实际渲染帧数')
  assert.equal(perf.maxFrameGapMs, 80, 'maxFrameGapMs 必须取相邻 RAF 最大间隔（96-16=80ms）')
  assert.equal(perf.maxFrameGapAtMs, 96, 'maxFrameGapAtMs 必须记录最大间隔发生时的 elapsed 时刻（96ms）')
  assert.ok(Number.isFinite(perf.firstOverlayMs) && perf.firstOverlayMs >= 0,
    'firstOverlayMs 必须为有限非负毫秒数')
  assert.equal(perf.raf1Ms, 0, '假时钟路径未走 rAF，raf1Ms 保持 0')
  assert.equal(perf.raf2Ms, 0)
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  assert.ok(clientCode.includes('lastTransitionPerf: window.__XILIAN_THEME_INSTANCE__'),
    'lastClientDiag payload 必须包含 lastTransitionPerf 字段')
  runtime.dispose()
})


check('转场流畅度 v25：移除 xl-transition-shield（消除 swap 前集中补画尖峰），保留 onTransitionEnd 异步上报含 maxFrameGapAtMs', () => {
  const { TRANSITION_TIMELINE, mountXilianThemeRuntime } = themeRuntimeMod
  const css = themeCssMod.buildThemeCss()
  assert.equal(css.includes('xl-transition-shield'), false, 'CSS 不得再用 xl-transition-shield 延后绘制导致转场中段 450ms 补画尖峰')

  const { doc, body } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const frames = []
  const win = {
    innerWidth: 900,
    innerHeight: 700,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => { frames.push(cb); return frames.length },
    cancelAnimationFrame: () => {},
  }
  const ended = []
  const runtime = mountXilianThemeRuntime({
    document: doc,
    window: win,
    scheduler: clock,
    onTransitionEnd: (perf) => ended.push(perf),
  })
  assert.equal(runtime.triggerTransition(), true)
  assert.equal(body.classList.contains('xl-transition-shield'), false, 'trigger 不得给 body 添加 xl-transition-shield')
  assert.equal(runtime.lastTriggerSource, 'hero', 'trigger 默认 source 必须保持 hero')
  const tl = TRANSITION_TIMELINE.light
  assert.equal(tasks.some((t) => t.at === Math.max(0, tl.swapAtMs - 120)), false, '不得安排 swapAtMs - 120ms 的 shield 解除定时器')

  frames.length = 0
  tasks.find((t) => t.at === tl.overlayStartMs).fn()
  const base = performance.now() + 2000
  frames.pop()(base)
  frames.pop()(base + 20)
  frames.pop()(base + 140)
  tasks.find((t) => t.at === tl.endMs).fn()
  assert.equal(ended.length, 0, 'finishTransition 同步阶段不得回调 onTransitionEnd（必须异步）')
  const zeroTask = tasks.find((t) => t.at === 0)
  assert.ok(zeroTask, 'finishTransition 必须排入 0ms 异步 onTransitionEnd 回调')
  zeroTask.fn()
  assert.equal(ended.length, 1, 'onTransitionEnd 必须异步回调一次 perf')
  assert.deepEqual(Object.keys(ended[0]).sort(),
    ['firstOverlayMs', 'frames', 'maxFrameGapAtMs', 'maxFrameGapMs', 'mode', 'raf1Ms', 'raf2Ms'])
  assert.equal(ended[0].mode, 'light')
  assert.equal(ended[0].frames, 3)
  assert.equal(ended[0].maxFrameGapMs, 120)
  assert.equal(ended[0].maxFrameGapAtMs, 140)
  runtime.dispose()
})

check('起手性能 v23：client 移除 intent 捕获监听，转场结束用 onTransitionEnd 轻量补报 diag', () => {
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  assert.equal(clientCode.includes('isSessionIntentTarget'), false, '必须彻底移除 v22 intent 白名单逻辑')
  assert.equal(clientCode.includes('INTENT_HOLD_MS'), false, '必须彻底移除 v22 45ms hold 逻辑')
  assert.equal(clientCode.includes("addEventListener('pointerdown'"), false, '不得再挂 pointerdown 捕获监听')
  assert.ok(clientCode.includes('onTransitionEnd:'), 'materialize 必须向 runtime 注入 onTransitionEnd 回调')
  assert.ok(clientCode.includes('transitionReport: true'), '转场后补报 payload 必须带 transitionReport 标记')
  assert.ok(clientCode.includes('lastTransitionPerf: perf ||'), '转场后补报必须带 lastTransitionPerf')
  assert.ok(clientCode.includes('stageFlow: inst ? inst.stageFlow : null'), '转场后补报必须带 stageFlow')
  assert.ok(clientCode.includes('lastTriggerSource: inst ? inst.lastTriggerSource'), '转场后补报必须带 lastTriggerSource')
})

check('亮色按钮配色 v24：发送/停止与标签高亮统一樱粉、新会话与发送按钮配珠光渐变且不污染暗色/折叠栏', () => {
  const { LIGHT_TOKENS, DARK_TOKENS, buildOverrideTokenMap } = themeTokensMod
  assert.equal(LIGHT_TOKENS['--dsw-alias-button-info-fill'], '#e582a2', '亮色发送/停止按钮 info-fill 必须是樱粉（不再残留蓝 #4c95d6）')
  assert.equal(LIGHT_TOKENS['--dsw-alias-button-info-hover'], '#d86e91', '亮色 info-hover 必须是深樱粉')
  assert.equal(LIGHT_TOKENS['--dsw-alias-state-business-primary'], '#e582a2', '亮色标签页下划线/焦点环 business-primary 必须是樱粉')
  assert.equal(LIGHT_TOKENS['--dsw-alias-state-business-tertiary'], 'rgba(229, 130, 162, 0.13)', '亮色 business-tertiary 必须是樱粉透明')
  assert.equal(LIGHT_TOKENS['--dsw-alias-button-contrast-fill'], '#8d72c9', '亮色 contrast 按钮应为柔和忆紫，不再用近黑')
  assert.notEqual(DARK_TOKENS['--dsw-alias-button-info-fill'], '#e582a2', '暗色按钮仍保持 δ-me13 钢蓝体系，不得被亮色樱粉污染')

  const map = buildOverrideTokenMap()
  assert.equal(map['--dsw-alias-button-info-fill'].light, '#e582a2')
  assert.equal(map['--dsw-alias-state-business-primary'].light, '#e582a2')

  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('body:not([data-ds-dark-theme]) button[class*="newSession"]'), '亮色宽侧栏「新会话」按钮必须配珠光渐变')
  assert.ok(css.includes('body:not([data-ds-dark-theme]) [class*="collapsed"] button[class*="newSession"]'), '折叠侧栏「新会话」图标必须保持透明底不抢标题栏')
  assert.ok(css.includes('body:not([data-ds-dark-theme]) [data-composer-seat] button[class*="primary"]'), '亮色发送/停止按钮必须配珠光渐变')
  assert.ok(css.includes('background: var(--xl-brand-grad);'), '亮色主按钮必须使用 --xl-brand-grad 珠光渐变')
})

await checkAsync('亮色开屏动画 v26：Host 提供 letter-portrait.webp 与 splash.js，亮色首启触发、暗色/重入/reduced-motion 跳过、支持跳过与卸载零残留', async () => {
  const splashMod = await import(new URL('../packages/pet-theme/splash.js', import.meta.url))
  const { shouldPlayStartupSplash, mountStartupSplash, SPLASH_STORAGE_KEY, SPLASH_PORTRAIT_FILE } = splashMod

  // 1) WebP 资产与魔数校验（RIFF....WEBP）
  const webpBuf = readFileSync(new URL(`../packages/pet-theme/assets/${SPLASH_PORTRAIT_FILE}`, import.meta.url))
  assert.ok(webpBuf.length > 50000, 'letter-portrait.webp 体积异常过小')
  assert.equal(webpBuf.subarray(0, 4).toString('ascii'), 'RIFF', '必须是合法 RIFF WebP 头')
  assert.equal(webpBuf.subarray(8, 12).toString('ascii'), 'WEBP', '必须是合法 WEBP 标识')

  // 2) shouldPlayStartupSplash 纯函数行为断言
  const memStore = new Map()
  const storage = {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => memStore.set(k, String(v)),
  }
  assert.equal(shouldPlayStartupSplash({ mode: 'light', storage }), true, '亮色首次启动必须允许播放开屏动画')
  assert.equal(shouldPlayStartupSplash({ mode: 'dark', storage }), true, '暗色首次启动必须允许播放 δ-me13 终端开屏动画')
  assert.equal(shouldPlayStartupSplash({ mode: 'unknown', storage }), false, '未知模式不得播放开屏动画')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', reducedMotion: true, storage }), false, 'reduced-motion 必须跳过开屏')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', enableSplash: false, storage }), false, 'enableSplash=false 必须跳过开屏')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', enableMotion: false, storage }), false, 'enableMotion=false 必须跳过开屏')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', win: { __XILIAN_THEME_SPLASH_PLAYED__: true }, storage }), false, '同窗口已播放过必须跳过')
  memStore.set(SPLASH_STORAGE_KEY, '1')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', storage }), false, 'sessionStorage 已记录播放过必须跳过')
  assert.equal(shouldPlayStartupSplash({ mode: 'dark', force: true, storage }), true, 'force:true 必须允许手动重播')

  // 3) 挂载、标记已播、点击跳过、淡出清理与卸载零残留
  memStore.clear()
  const { doc, body } = makeThemeDom()
  const tasks = []
  const clock = {
    setTimeout(fn, delay) { tasks.push({ fn, at: delay }); return tasks.length },
    clearTimeout() {},
  }
  const win = { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }), sessionStorage: storage }
  const doneReasons = []
  const handle = mountStartupSplash({
    document: doc,
    window: win,
    assetBase: '/xilian-theme/assets',
    scheduler: clock,
    storage,
    onDone: (reason) => doneReasons.push(reason),
  })
  assert.equal(handle.active, true)
  assert.equal(memStore.get(SPLASH_STORAGE_KEY), undefined, '尚未播完/跳过前不得提前锁死 sessionStorage（防启动期 dispose 误杀下一实例）')
  assert.equal(win.__XILIAN_THEME_SPLASH_PLAYED__, undefined)
  assert.ok(body.children.includes(handle.el), '开屏浮层必须挂进 document.body')
  handle.skip()
  assert.equal(handle.el.classList.contains('xl-splash-leaving'), true, 'skip 后必须添加淡出类')
  const fadeTask = tasks.find((t) => t.at === 280)
  assert.ok(fadeTask, 'skip 必须安排 280ms 淡出收尾定时器')
  fadeTask.fn()
  assert.equal(handle.active, false)
  assert.equal(memStore.get(SPLASH_STORAGE_KEY), '1', '用户跳过或播完后必须写入 sessionStorage 防同窗重复播')
  assert.equal(win.__XILIAN_THEME_SPLASH_PLAYED__, true)
  assert.equal(handle.el.removed, true, '淡出完成后必须移除开屏浮层 DOM')
  assert.deepEqual(doneReasons, ['skip'])

  // 3b) v28 竞态护栏：启动期前一个实例被 dispose 时，不得写死 SPLASH_PLAYED，确保下一实例能正常开屏
  memStore.clear()
  const winRace = { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }), sessionStorage: storage }
  const raceHandle = mountStartupSplash({
    document: doc,
    window: winRace,
    assetBase: '/xilian-theme/assets',
    scheduler: clock,
    storage,
  })
  raceHandle.dispose()
  assert.equal(memStore.get(SPLASH_STORAGE_KEY), undefined, 'dispose 中止不得写死 sessionStorage')
  assert.equal(winRace.__XILIAN_THEME_SPLASH_PLAYED__, undefined, 'dispose 中止不得写死 window 标记')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', win: winRace, storage }), true, '前一实例 dispose 后下一实例必须仍可触发开屏')
  const bootInj = themeHostMod.buildIndexInjections(themeHostMod.normalizeThemeConfig())
  assert.ok(bootInj[1].text.includes('autoSplash: false'), 'index-inject 兜底引导脚本必须传 autoSplash: false，把开屏交给 client.js 统一播')

  // 4) runtime.playSplash 与 dispose 零残留
  const dom2 = makeThemeDom()
  const win2 = {
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  }
  const rt = themeRuntimeMod.mountXilianThemeRuntime({ document: dom2.doc, window: win2, scheduler: clock })
  assert.equal(rt.splashActive, false)
  assert.equal(rt.playSplash({ force: true }), true, 'runtime.playSplash({ force: true }) 必须成功拉起开屏')
  assert.equal(rt.splashActive, true)
  rt.dispose()
  assert.equal(rt.splashActive, false, 'runtime.dispose() 必须立即中止并清理开屏浮层')
  assert.equal(dom2.body.children.some((el) => el.className === 'xl-splash-overlay'), false, 'dispose 后 body 不得残留开屏浮层')

  // 5) CSS 与打包后的 client.js 接线
  const css = themeCssMod.buildThemeCss()
  assert.ok(css.includes('.xl-splash-overlay') && css.includes('.xl-splash-leaving') && css.includes('.xl-splash-skip'),
    '主题样式表必须包含开屏浮层、淡出与跳过按钮规则')
  const clientCode = readFileSync(new URL('../packages/pet-theme/client.js', import.meta.url), 'utf8')
  assert.ok(clientCode.includes('mountStartupSplash') && clientCode.includes('playSplash') && clientCode.includes('lastSplashDiag'),
    '打包后的 client.js 必须包含开屏动画模块、playSplash 与 lastSplashDiag 诊断上报')

  // 6) v27 防白屏护栏：资源加载失败/超时前绝不把空白浮层挂上 body；画完首帧才挂载，且有绝对看门狗
  const domFail = makeThemeDom()
  class FailImage {
    set src(v) { this._src = v; queueMicrotask(() => this.onerror && this.onerror()) }
  }
  const failDone = []
  const failWin = { Image: FailImage, matchMedia: () => ({ matches: false }) }
  mountStartupSplash({
    document: domFail.doc,
    window: failWin,
    assetBase: '/xilian-theme/assets',
    onDone: (reason, d) => failDone.push({ reason, d }),
  })
  assert.equal(domFail.body.children.length, 0, '图片未就绪前绝不得把空白开屏浮层挂到 body（防白屏）')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(domFail.body.children.length, 0, '图片加载失败时浮层必须始终未挂载（零白屏）')
  assert.equal(failDone.length, 1)
  assert.equal(failDone[0].reason, 'error')
  assert.ok(failDone[0].d.error.includes('load:'), '失败诊断必须带具体错误原因')

  // 7) v29 Illegal invocation 防线：模拟 Chromium 严格检查 setTimeout/clearTimeout 的 this 绑定
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  let strictCalls = 0
  globalThis.setTimeout = function strictSetTimeout(fn, ms) {
    if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation')
    strictCalls += 1
    return origSetTimeout(fn, ms)
  }
  globalThis.clearTimeout = function strictClearTimeout(id) {
    if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation')
    return origClearTimeout(id)
  }
  try {
    const domStrict = makeThemeDom()
    const hStrict = mountStartupSplash({
      document: domStrict.doc,
      window: { Image: FailImage, matchMedia: () => ({ matches: false }) },
      assetBase: '/xilian-theme/assets',
    })
    assert.ok(strictCalls >= 1, '开屏必须能通过严格 this 校验的 setTimeout 安排超时看门狗')
    hStrict.dispose()
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }

  // 8) v30 顶替 DSH "HARNESS / Loading plugins..." 屏：index-inject 立即拉起独立窗口级单例，client.js 接管不打断、插件卸载才清理
  memStore.clear()
  const winActive = { __XILIAN_THEME_SPLASH__: { active: true } }
  assert.equal(shouldPlayStartupSplash({ mode: 'light', win: winActive, storage }), false,
    '当 index-inject 已在播放开屏（__XILIAN_THEME_SPLASH__.active）时，client.js 接管不得重复播放')
  const domSingleton = makeThemeDom()
  const winSingleton = { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }), sessionStorage: storage }
  const hSingleton = mountStartupSplash({
    document: domSingleton.doc,
    window: winSingleton,
    assetBase: '/xilian-theme/assets',
    scheduler: clock,
    storage,
  })
  assert.equal(winSingleton.__XILIAN_THEME_SPLASH__, hSingleton, '开屏挂载后必须登记 window.__XILIAN_THEME_SPLASH__ 单例')
  assert.equal(shouldPlayStartupSplash({ mode: 'light', win: winSingleton, storage }), false, '单例活跃期间不得再次触发开屏')
  hSingleton.dispose()
  assert.equal(winSingleton.__XILIAN_THEME_SPLASH__, undefined, '开屏销毁后必须清空 window.__XILIAN_THEME_SPLASH__')
  assert.ok(bootInj[1].text.includes(`/splash.js?v=${themeHostMod.CODE_REVISION}`),
    'index-inject 必须在 Loading plugins 阶段立即加载 /splash.js 顶替加载屏')
  assert.ok(bootInj[1].text.includes('dsThemeSource') && bootInj[1].text.includes('mountStartupSplash'),
    'index-inject 必须识别暗色主题并在亮色下立即调用 mountStartupSplash')
  assert.ok(clientCode.includes('window.__XILIAN_THEME_SPLASH__'),
    'client.js 必须在插件卸载/停用清理时一并销毁独立开屏单例')

  // 9) v31 消除短暂 loading 闪烁 + 消除动画卡顿（零 shadowBlur、零 per-frame createPattern）
  assert.ok(css.includes('html.xl-splash-booting'), '样式表必须包含启动零闪烁帷幕规则 html.xl-splash-booting')
  assert.ok(bootInj[1].text.includes('xl-splash-booting') && bootInj[1].text.includes('1800'),
    'index-inject 必须同步挂 xl-splash-booting 帷幕并配 1800ms 硬超时兜底')
  const splashEngineSrc = readFileSync(new URL('../packages/pet-theme/splash-engine.js', import.meta.url), 'utf8')
  const splashWorkerSrc = readFileSync(new URL('../packages/pet-theme/splash-worker.js', import.meta.url), 'utf8')
  assert.equal(/\.shadowBlur\s*=/.test(splashEngineSrc), false,
    'splash-engine.js 逐帧渲染不得使用 shadowBlur（Chromium Skia 高斯模糊会导致明显卡顿）')
  // 行为验证：开屏挂载后必须主动撤除 html.xl-splash-booting 帷幕
  const domCurtain = makeThemeDom()
  const removedClasses = []
  domCurtain.doc.documentElement = {
    classList: { remove: (cls) => removedClasses.push(cls) },
  }
  const hCurtain = mountStartupSplash({
    document: domCurtain.doc,
    window: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }), sessionStorage: storage },
    assetBase: '/xilian-theme/assets',
    scheduler: clock,
    storage,
  })
  assert.ok(removedClasses.includes('xl-splash-booting'), '开屏首帧挂载后必须立即撤除 html.xl-splash-booting 启动帷幕')
  hCurtain.dispose()

  // 10) v32 起播防卡顿：rag 轻量平铺（256x256）、breeze 零 Path2D clip+fillRect、稳帧起播门控与惰性烘焙
  assert.ok(splashEngineSrc.includes('const rag = design(256, 256)'), '纸纹离屏画布必须缩至 256x256 轻量平铺')
  assert.ok(splashEngineSrc.includes('smoothStreak >= 2') && splashEngineSrc.includes('ensureLettering') && splashEngineSrc.includes('ensureCover'),
    '开屏引擎必须具备起播稳帧门控与中后段离屏惰性烘焙')
  assert.equal(/if \(lock\.width > 3\)[\s\S]{0,120}c\.clip\(path\)/.test(splashEngineSrc), false,
    'breeze 发丝渲染不得对复杂 Path2D 做逐丝 clip+pattern 填充（避免开场 2 秒掉帧）')

  // 11) v33 OffscreenCanvas + Web Worker 离主线程渲染与失败自动回退主线程（真实行为测试）
  assert.ok(splashWorkerSrc.includes('createImageBitmap') && splashWorkerSrc.includes('OffscreenCanvas'),
    'splash-worker.js 必须在后台线程使用 createImageBitmap + OffscreenCanvas 渲染')
  assert.ok(bootInj[1].text.includes(`/splash-worker.js?v=${themeHostMod.CODE_REVISION}`),
    'index-inject 必须把带版本号的 splash-worker.js 地址传给 mountStartupSplash')
  const domW = makeThemeDom()
  const origCreateEl = domW.doc.createElement.bind(domW.doc)
  const fakeOffscreen = { __offscreen: true }
  domW.doc.createElement = (tag) => {
    const el = origCreateEl(tag)
    if (tag === 'canvas') el.transferControlToOffscreen = () => fakeOffscreen
    return el
  }
  const workerInstances = []
  class MockWorker {
    constructor(url, opts) {
      this.url = url
      this.opts = opts
      this.posted = []
      this.terminated = false
      workerInstances.push(this)
    }
    postMessage(data, transfer) { this.posted.push({ data, transfer }) }
    terminate() { this.terminated = true }
  }
  const winW = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    location: { href: 'dsh-app://app/' },
    Worker: MockWorker,
    matchMedia: () => ({ matches: false }),
    sessionStorage: storage,
  }
  const hW = mountStartupSplash({
    document: domW.doc,
    window: winW,
    assetBase: '/xilian-theme/assets',
    workerUrl: '/xilian-theme/splash-worker.js?v=33',
    storage,
  })
  assert.equal(workerInstances.length, 1, '支持 OffscreenCanvas + Worker 时必须优先启动渲染 Worker')
  assert.equal(workerInstances[0].posted[0].data.type, 'init')
  assert.equal(workerInstances[0].posted[0].transfer[0], fakeOffscreen, '必须通过 transfer list 移交 OffscreenCanvas 所有权')
  assert.equal(hW.diag.mode, 'worker')
  assert.equal(domW.body.children.length, 0, 'Worker 尚未报 ready 前不得提前挂载空白浮层')
  workerInstances[0].onmessage({ data: { type: 'ready', diag: { loadMs: 42, frames: 1 } } })
  assert.equal(domW.body.children.length, 1, 'Worker 绘完第 0 帧报 ready 后必须立即挂载浮层')
  assert.equal(hW.diag.loadMs, 42)
  hW.dispose()
  assert.equal(workerInstances[0].terminated, true, 'dispose 必须立刻 terminate 后台 Worker 释放内存')

  // 11b) Worker 启动失败时必须自动回退主线程（不白屏、不卡死）
  const domW2 = makeThemeDom()
  const origCreateEl2 = domW2.doc.createElement.bind(domW2.doc)
  domW2.doc.createElement = (tag) => {
    const el = origCreateEl2(tag)
    if (tag === 'canvas') el.transferControlToOffscreen = () => ({ __offscreen: true })
    return el
  }
  const failWorkers = []
  class FailMockWorker {
    constructor() { this.terminated = false; failWorkers.push(this) }
    postMessage() {}
    terminate() { this.terminated = true }
  }
  const hW2 = mountStartupSplash({
    document: domW2.doc,
    window: {
      innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
      location: { href: 'dsh-app://app/' },
      Worker: FailMockWorker,
      Image: FailImage,
      matchMedia: () => ({ matches: false }),
    },
    assetBase: '/xilian-theme/assets',
  })
  assert.equal(hW2.diag.mode, 'worker')
  failWorkers[0].onerror({ message: 'blocked' })
  assert.equal(failWorkers[0].terminated, true, 'Worker 报错后必须立刻终止')
  assert.equal(hW2.diag.mode, 'main', 'Worker 启动失败必须自动回退到主线程渲染路径')
  hW2.dispose()

  // 12) v34 最新手书精修稿（quill-nib.part）：纯数学 sampleSvgPath（零 DOM/SVG 依赖，Worker 兼容）+ 褐紫羽尖墨色
  const splashEngineMod = await import(new URL('../packages/pet-theme/splash-engine.js', import.meta.url))
  assert.equal(splashEngineMod.QUILL_NIB.ink, '#614350', '手书精修稿墨色必须为褐紫 #614350')
  assert.equal(splashEngineSrc.includes('createElementNS'), false,
    'splash-engine.js 不得依赖 document.createElementNS（否则 OffscreenCanvas Web Worker 会抛错）')
  const lineRes = splashEngineMod.sampleSvgPath('M0 0 L30 40', 1)
  assert.ok(Math.abs(lineRes.length - 50) < 0.05, `直线 3-4-5 弧长应约 50，实得 ${lineRes.length}`)
  assert.ok(Math.abs(lineRes.points[0].x) < 1e-6 && Math.abs(lineRes.points[0].y) < 1e-6)
  const lastLinePt = lineRes.points[lineRes.points.length - 1]
  assert.ok(Math.abs(lastLinePt.x - 30) < 1e-3 && Math.abs(lastLinePt.y - 40) < 1e-3)
  const curveRes = splashEngineMod.sampleSvgPath('M7 72 C3 72 4 66 8 67 Q15 69 -2 86', 0.79)
  assert.ok(curveRes.length > 20 && curveRes.points.length > 25, '贝塞尔组合路径采样必须产出足够均匀点集')
  const lastCurvePt = curveRes.points[curveRes.points.length - 1]
  assert.ok(Math.abs(lastCurvePt.x - (-2)) < 0.1 && Math.abs(lastCurvePt.y - 86) < 0.1, '贝塞尔终点坐标必须准确对齐')

  // 13) v35 暗色 δ-me13 终端→如我所书（cursor-to-book.src + lumen-cover.part）双模开屏验证
  const hvRes = splashEngineMod.sampleSvgPath('M1 0H19V39', 1)
  assert.ok(Math.abs(hvRes.length - 57) < 0.1, `H/V 折线总长应约 57，实得 ${hvRes.length}`)
  const lastHvPt = hvRes.points[hvRes.points.length - 1]
  assert.ok(Math.abs(lastHvPt.x - 19) < 1e-3 && Math.abs(lastHvPt.y - 39) < 1e-3, 'H/V 折线终点必须准确落到 (19, 39)')
  const splashDarkSrc = readFileSync(new URL('../packages/pet-theme/splash-dark-engine.js', import.meta.url), 'utf8')
  assert.equal(splashDarkSrc.includes('document.createElement'), false, 'splash-dark-engine.js 不得依赖 DOM（确保 Worker 兼容）')
  assert.equal(/\.shadowBlur\s*=/.test(splashDarkSrc), false, 'splash-dark-engine.js 不得使用 shadowBlur')
  assert.ok(css.includes('.xl-splash-overlay.xl-splash-dark') && css.includes('html.xl-splash-booting[data-ds-theme-source="dark"]::before'),
    '样式表必须包含暗色开屏浮层与暗色零闪烁启动帷幕规则')
  const domDarkW = makeThemeDom()
  const origCreateElDark = domDarkW.doc.createElement.bind(domDarkW.doc)
  domDarkW.doc.createElement = (tag) => {
    const el = origCreateElDark(tag)
    if (tag === 'canvas') el.transferControlToOffscreen = () => ({ __offscreenDark: true })
    return el
  }
  const darkWorkers = []
  class DarkMockWorker {
    constructor(url) { this.url = url; this.posted = []; this.terminated = false; darkWorkers.push(this) }
    postMessage(data, transfer) { this.posted.push({ data, transfer }) }
    terminate() { this.terminated = true }
  }
  const hDarkW = mountStartupSplash({
    mode: 'dark',
    document: domDarkW.doc,
    window: {
      innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
      location: { href: 'dsh-app://app/' },
      Worker: DarkMockWorker,
      matchMedia: () => ({ matches: false }),
    },
    assetBase: '/xilian-theme/assets',
  })
  assert.equal(darkWorkers.length, 1)
  assert.equal(darkWorkers[0].posted[0].data.theme, 'dark', '暗色模式必须向 Worker 传入 theme: "dark"')
  assert.ok(hDarkW.el.className.includes('xl-splash-dark'), '暗色开屏浮层必须带 xl-splash-dark 类防白边')
  assert.equal(hDarkW.diag.theme, 'dark')
  hDarkW.dispose()
  assert.equal(darkWorkers[0].terminated, true)

  // 14) v36 方案 A：100% 满屏视口适配 + 共享元素精准落位到真实欢迎页书本 + 错峰工作台揭幕
  const st1440 = splashEngineMod.computeStageTransform(1440, 900)
  assert.ok(Math.abs(st1440.scale - 1.2) < 1e-6 && Math.abs(st1440.offsetX) < 1e-6 && Math.abs(st1440.offsetY - 66) < 1e-6,
    '1440x900 视口必须按 contain 1.2x 居中并偏移 offsetY=66')
  const mapped = splashEngineMod.mapTargetToStage({ cx: 850, cy: 360, w: 240, h: 324 }, st1440)
  assert.ok(Math.abs(mapped.x - 850 / 1.2) < 1e-4 && Math.abs(mapped.y - 245) < 1e-4 && Math.abs(mapped.w - 200) < 1e-4 && Math.abs(mapped.h - 270) < 1e-4,
    '真实欢迎页书本坐标必须精确换算到逻辑舞台坐标系')
  assert.ok(css.includes('object-fit: fill;') && css.includes('html.xl-splash-revealing'),
    '样式表必须使用满屏 1:1 canvas 与 xl-splash-revealing 错峰揭幕动画')
  // 行为验证：存在可见欢迎页 .xl-book-card 时，Worker init 必须带上 vpW/vpH/target；skip 时挂上 xl-splash-revealing
  const domHandoff = makeThemeDom()
  const revealClasses = []
  domHandoff.doc.documentElement = {
    classList: {
      add: (cls) => revealClasses.push('+' + cls),
      remove: (cls) => revealClasses.push('-' + cls),
    },
  }
  domHandoff.doc.querySelector = (sel) => {
    if (sel.includes('.xl-book-card')) {
      return { getBoundingClientRect: () => ({ left: 730, top: 198, width: 240, height: 324 }) }
    }
    return null
  }
  const origCreateElHandoff = domHandoff.doc.createElement.bind(domHandoff.doc)
  domHandoff.doc.createElement = (tag) => {
    const el = origCreateElHandoff(tag)
    if (tag === 'canvas') el.transferControlToOffscreen = () => ({ __offscreenHandoff: true })
    return el
  }
  const handoffWorkers = []
  class HandoffMockWorker {
    constructor() { this.posted = []; this.terminated = false; handoffWorkers.push(this) }
    postMessage(data, transfer) { this.posted.push({ data, transfer }) }
    terminate() { this.terminated = true }
  }
  const hHandoff = mountStartupSplash({
    mode: 'dark',
    document: domHandoff.doc,
    window: {
      innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
      location: { href: 'dsh-app://app/' },
      Worker: HandoffMockWorker,
      matchMedia: () => ({ matches: false }),
    },
    assetBase: '/xilian-theme/assets',
  })
  const initMsg = handoffWorkers[0].posted[0].data
  assert.equal(initMsg.vpW, 1440)
  assert.equal(initMsg.vpH, 900)
  assert.ok(initMsg.target && Math.abs(initMsg.target.cx - 850) < 1e-4 && Math.abs(initMsg.target.cy - 360) < 1e-4,
    'Worker init 必须把真实欢迎页书本中心坐标传入以实现精准落位接力')
  assert.equal(hHandoff.diag.targetLocked, true)
  handoffWorkers[0].onmessage({ data: { type: 'ready', diag: { loadMs: 20, frames: 1 } } })
  hHandoff.skip()
  assert.ok(revealClasses.includes('+xl-splash-revealing'), '开屏淡出时必须给 html 挂 xl-splash-revealing 触发工作台错峰揭幕')
  hHandoff.dispose()
  assert.ok(revealClasses.includes('-xl-splash-revealing'), 'dispose 必须立刻清理 xl-splash-revealing 零残留')

  // 15) v37 两段式落位与分支接力：无欢迎页（直进旧会话）时播完必须自动接 3D 翻书转场；有欢迎页时直接对齐不误触翻书
  const domConv = makeThemeDom()
  const origCreateElConv = domConv.doc.createElement.bind(domConv.doc)
  domConv.doc.createElement = (tag) => {
    const el = origCreateElConv(tag)
    if (tag === 'canvas') el.transferControlToOffscreen = () => ({ __offscreenConv: true })
    return el
  }
  const convWorkers = []
  class ConvMockWorker {
    constructor() { this.posted = []; this.terminated = false; convWorkers.push(this) }
    postMessage(data, transfer) { this.posted.push({ data, transfer }) }
    terminate() { this.terminated = true }
  }
  const triggeredSources = []
  const hConv = mountStartupSplash({
    mode: 'light',
    document: domConv.doc,
    window: {
      innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
      location: { href: 'dsh-app://app/' },
      Worker: ConvMockWorker,
      matchMedia: () => ({ matches: false }),
      __XILIAN_THEME_INSTANCE__: {
        triggerTransition: (_cb, src) => { triggeredSources.push(src); return true },
      },
    },
    assetBase: '/xilian-theme/assets',
  })
  convWorkers[0].onmessage({ data: { type: 'ready', diag: { loadMs: 18, frames: 1 } } })
  convWorkers[0].onmessage({ data: { type: 'complete', diag: { frames: 200, handoff: 'open-book' } } })
  assert.deepEqual(triggeredSources, ['splash'], '打开后不是欢迎页时，开屏结束必须自动触发 triggerTransition(null, "splash") 接 3D 翻书')
  assert.equal(hConv.diag.handoff, 'open-book')
  hConv.dispose()

  // runtime.triggerTransition(null, 'splash') 在无欢迎页 bookStage 时也能独立建临时居中书页舞台并零残留退出
  const domSplashTr = makeThemeDom()
  const rtSplashTr = themeRuntimeMod.mountXilianThemeRuntime({
    document: domSplashTr.doc,
    window: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }) },
    scheduler: clock,
    autoSplash: false,
  })
  assert.equal(rtSplashTr.triggerTransition(null, 'splash'), true, '无欢迎页舞台时 source="splash" 必须仍可拉起全视口居中翻书转场')
  rtSplashTr.dispose()

  // 16) v39 消除亮/暗双模开屏 GPU 争抢卡顿：开屏期间挂 html.xl-splash-active 冻结底层书页与 CSS 滤镜、60fps 稳帧节奏与 maxRafGapMs 上报
  assert.ok(revealClasses.includes('+xl-splash-active') && revealClasses.includes('-xl-splash-active'),
    '开屏挂载期间必须挂 html.xl-splash-active 冻结底层动画，淡出/销毁时立即解除')
  assert.ok(css.includes('html.xl-splash-active .xl-book-card') && css.includes('animation-play-state: paused !important'),
    '样式表必须在 html.xl-splash-active 期间暂停底层动画并关闭 book-card drop-shadow 滤镜')
  assert.ok(splashEngineSrc.includes('maxRafGapMs') && splashDarkSrc.includes('maxRafGapMs') && splashEngineSrc.includes('cur - lastSubmitAt < 13.5'),
    '亮/暗双引擎必须具备高刷屏 60fps 稳帧节流与 maxRafGapMs/jankFrames 真实掉帧诊断')

  // 17) v41 开屏期间把 Windows 原生 titleBarOverlay（— □ ×）底色同步为全透明（借 DSH 官方 --dsw-specific-sidebar-fill 探针）
  assert.ok(css.includes('--dsw-specific-sidebar-fill: rgba(0, 0, 0, 0) !important;'),
    '样式表必须在 html.xl-splash-active / xl-splash-booting 期间把 --dsw-specific-sidebar-fill 置为全透明')
  assert.equal(domHandoff.body.style.getPropertyValue('--xl-caption-sync'), '0',
    '开屏挂载与退出必须同步切换 body --xl-caption-sync 以唤醒 DSH windowsAppearance 观察器')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[32] 多 Agent Pet Hub + Codex / Antigravity 适配器')

check('Pet Hub：跨源优先级聚合（DSH + Codex + AGY 混合状态、待处理与协作链）', () => {
  let clock = 1_700_000_000_000
  const frames = []
  const urgentEvents = []
  const hub = createPetHub({
    now: () => clock,
    onFrame: (f) => frames.push(f),
    onUrgentChange: (e) => urgentEvents.push(e),
    staleRunningMs: 90_000,
    doneDecayMs: 45_000,
  })

  // 1) Codex 先开始干活 → 全局变 running，活动文案带 [Codex] 来源前缀
  hub.ingestEvent({ source: 'codex', sessionId: 'c-1', title: 'Codex · xilian pet', state: 'running', activity: '修改了文件' })
  assert.equal(hub.getGlobalState(), 'running')
  assert.equal(frames.at(-1)?.activity, '[Codex] 修改了文件')

  // 2) Antigravity 提出问题（question 优先级高于 running）→ 全局升到 question
  hub.ingestEvent({
    source: 'agy',
    sessionId: 'a-1',
    title: '架构评审',
    state: 'question',
    activity: '向你提了问题',
    urgent: { id: 'q1', kind: 'question', title: '架构评审', detail: '请确认方案', canDecideInline: false },
  })
  assert.equal(hub.getGlobalState(), 'question')

  // 3) DSH 来一条高危审批（approval 优先级最高）→ 全局升到 approval
  hub.setUrgent('dsh', { id: 'ap-9', kind: 'approval', title: 'pwsh', detail: 'git push', canDecideInline: true })
  assert.equal(hub.getGlobalState(), 'approval')

  // 4) 协作链路写入 + 菜单数据完整性
  hub.ingestEvent({
    source: 'agy',
    collab: {
      id: 'col-1',
      orchestrator: 'agy',
      title: '重构菜单',
      stageText: '验收中',
      workers: [{ id: 'w1', source: 'codex', text: '修改 menu.js', status: 'done' }],
    },
  })
  const menu = hub.getMenuData()
  assert.equal(menu.urgent.length, 2)
  assert.equal(menu.collabs.length, 1)
  assert.ok(menu.sources.some((s) => s.id === 'codex' && s.status === 'running'))
  assert.ok(menu.sources.some((s) => s.id === 'agy' && s.status === 'urgent'))

  // 5) 解决 DSH 审批与 AGY 提问 + 时间推进超过 90s → Codex 超时自动降回 idle（防永久卡在思考态）
  hub.resolveUrgent('dsh', 'ap-9')
  hub.ingestEvent({ source: 'agy', sessionId: 'a-1', state: 'idle', urgent: { id: 'q1', resolved: true } })
  clock += 95_000
  assert.equal(hub.sweepStale(), true)
  assert.equal(hub.getGlobalState(), 'idle')
  assert.ok(urgentEvents.some((e) => e.action === 'add' && e.urgent.id === 'q1'), '新增外部待处理必须触发 onUrgentChange add')
  assert.ok(urgentEvents.some((e) => e.action === 'remove' && e.urgent.id === 'q1'), '消除外部待处理必须触发 onUrgentChange remove')
})

await checkAsync('Pet Hub HTTP：真实 socket 往返（GET /health、POST /ingest、非法载荷 400）', async () => {
  const hub = createPetHub()
  const srv = await startHubHttpServer(hub, { port: 0 })
  const baseUrl = `http://127.0.0.1:${srv.port}`
  try {
    const h0 = await (await fetch(`${baseUrl}/health`)).json()
    assert.equal(h0.ok, true)
    assert.equal(h0.service, 'xilian-pet-hub')

    // 推送一条外部 Claude Code hook 事件
    const rOk = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'claude', sessionId: 'cl-1', title: '修单测', state: 'running', activity: '执行了命令' }),
    })
    assert.equal(rOk.status, 200)
    assert.equal((await rOk.json()).state, 'running')

    const st = await (await fetch(`${baseUrl}/state`)).json()
    assert.equal(st.state, 'running')
    assert.ok(st.sources.some((s) => s.id === 'claude' && s.status === 'running'))

    // 缺少 source → 400
    const rBad = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'running' }),
    })
    assert.equal(rBad.status, 400)
  } finally {
    await srv.close()
  }
})

check('Codex 适配器：解析真实 JSONL 行与增量文件追加观测', () => {
  const meta = parseCodexLine(
    JSON.stringify({ type: 'session_meta', payload: { session_id: 'sid-1', cwd: 'C:\\repo\\xilian pet' } }),
  )
  assert.equal(meta.metaOnly, true)
  assert.equal(meta.sessionId, 'sid-1')
  assert.equal(meta.title, 'Codex · xilian pet')

  const evStart = parseCodexLine(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', thread_id: 'sid-1' } }))
  assert.equal(evStart.state, 'running')

  const evTool = parseCodexLine(
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } }),
    { sessionId: 'sid-1' },
  )
  assert.equal(evTool.state, 'running')
  assert.equal(evTool.activity, '执行了命令')

  const evFile = parseCodexLine(
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange' } } }),
    { sessionId: 'sid-1' },
  )
  assert.equal(evFile.activity, '修改了文件')

  const evDone = parseCodexLine(
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', thread_id: 'sid-1' } }),
  )
  assert.equal(evDone.state, 'done')

  // 真实临时目录增量追加验证
  const tmpDir = join(os.tmpdir(), `xilian-codex-test-${Date.now()}`)
  const dayDir = join(tmpDir, '2026', '12', '24')
  mkdirSync(dayDir, { recursive: true })
  const logFile = join(dayDir, 'rollout-test.jsonl')
  const received = []
  try {
    writeFileSync(
      logFile,
      JSON.stringify({ type: 'session_meta', payload: { session_id: 'codex-real', cwd: 'C:\\work\\demo' } }) +
        '\n' +
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', thread_id: 'codex-real' } }) +
        '\n',
      'utf8',
    )
    const watcher = createCodexWatcher({
      sessionsDir: tmpDir,
      onEvent: (e) => received.push(e),
    })
    watcher.tick()
    assert.equal(received.length, 1)
    assert.equal(received[0].state, 'running')
    assert.equal(received[0].title, 'Codex · demo')

    // 再次 tick 无新字节不重复上报
    watcher.tick()
    assert.equal(received.length, 1)

    // 追加完成行 → 增量识别为 done
    appendFileSync(
      logFile,
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', thread_id: 'codex-real' } }) + '\n',
      'utf8',
    )
    watcher.tick()
    assert.equal(received.length, 2)
    assert.equal(received[1].state, 'done')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

checkCodex(check, { createCodexWatcher, createPetHub })

check('Antigravity 适配器：解析真实 transcript 行与增量文件追加观测', () => {
  assert.equal(extractAgyTitle('<USER_REQUEST>\n帮我重构桌宠菜单\n</USER_REQUEST>'), '帮我重构桌宠菜单')

  const evUser = parseAgyLine(
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n对接多 Agent\n</USER_REQUEST>' }),
    { sessionId: 'conv-1' },
  )
  assert.equal(evUser.state, 'running')
  assert.equal(evUser.title, '对接多 Agent')

  const evAsk = parseAgyLine(
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 5, tool_calls: [{ name: 'ask_question' }] }),
    { sessionId: 'conv-1', title: '对接多 Agent' },
  )
  assert.equal(evAsk.state, 'question')
  assert.equal(evAsk.urgent?.kind, 'question')

  const evApproval = parseAgyLine(
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 6,
      tool_calls: [
        {
          name: 'run_command',
          args: {
            BypassSandbox: 'true',
            CommandLine: '"Write-Output \\"approval-test-ok\\""',
            toolSummary: '"Probe live hub"',
          },
        },
      ],
    }),
    { sessionId: 'conv-1', title: '对接多 Agent' },
  )
  assert.equal(evApproval.state, 'approval')
  assert.equal(evApproval.urgent?.kind, 'approval')
  assert.equal(evApproval.urgent?.detail, 'Probe live hub')
  assert.equal(evApproval.urgent?.command, 'Write-Output "approval-test-ok"', '命令原文中的 JSON 转义引号必须还原')

  // 窗口切回计划验证
  const agyPlan = focusPlanFor('agy')
  assert.equal(agyPlan?.label, 'Antigravity')
  assert.ok(buildFocusPsScript(agyPlan).includes('SwitchToThisWindow'))
  assert.equal(focusPlanFor('codex')?.label, 'Codex')
  assert.equal(focusPlanFor('dsh')?.label, 'DSH')
  assert.equal(focusPlanFor('unknown-agent'), null)

  const evGeneric = parseAgyLine(
    JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'ok' }),
    { sessionId: 'conv-1', title: '对接多 Agent' },
  )
  assert.equal(evGeneric.urgent?.resolved, true, '收到工具结果后自动消掉审批卡')

  const evDone = parseAgyLine(
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '已完成全部修改' }),
    { sessionId: 'conv-1', title: '对接多 Agent' },
  )
  assert.equal(evDone.state, 'done')

  // 真实临时脑区目录增量追加验证
  const tmpBrain = join(os.tmpdir(), `xilian-agy-test-${Date.now()}`)
  const logDir = join(tmpBrain, 'conv-abc', '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  const trFile = join(logDir, 'transcript.jsonl')
  const received = []
  try {
    writeFileSync(
      trFile,
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n检查多 Agent 联调\n</USER_REQUEST>' }) + '\n',
      'utf8',
    )
    const watcher = createAgyWatcher({
      brainDir: tmpBrain,
      onEvent: (e) => received.push(e),
    })
    watcher.tick()
    assert.equal(received.length, 1)
    assert.equal(received[0].state, 'running')
    assert.equal(received[0].title, '检查多 Agent 联调')

    appendFileSync(
      trFile,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '全部通过' }) + '\n',
      'utf8',
    )
    watcher.tick()
    assert.equal(received.length, 2)
    assert.equal(received[1].state, 'done')
  } finally {
    rmSync(tmpBrain, { recursive: true, force: true })
  }
})

check('Antigravity 适配器：旧 mtime + 超过 6 个对话 + >64KB 大尾行 + 5 分钟长思考与半行中文回归', () => {
  const minute = 60_000
  let clock = Date.parse('2026-12-26T17:24:00Z')
  const now = () => clock
  const tmpBrain = join(os.tmpdir(), `xilian-agy-reg-${Date.now()}`)
  const makeConv = (id) => {
    const dir = join(tmpBrain, id, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    return join(dir, 'transcript.jsonl')
  }
  try {
    // 1) 构造 6 个更新的无关对话，确保第 7 个旧 mtime 的活跃对话不会被挤掉
    for (let i = 0; i < 6; i++) {
      writeFileSync(makeConv(`newer-${i}`), JSON.stringify({ type: 'UNKNOWN' }) + '\n', 'utf8')
    }
    // 2) 目标对话：最后一行是 >70KB 的大工具输出，且 created_at 在 2 分钟前（>90s 但 <5min），mtime 停在 22 分钟前
    const target = makeConv('active-agy')
    const userLine = JSON.stringify({
      type: 'USER_INPUT',
      created_at: new Date(clock - 130_000).toISOString(),
      content: '<USER_REQUEST>\n长任务排查\n</USER_REQUEST>',
    }) + '\n'
    const bigGenericLine = JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(clock - 120_000).toISOString(),
      content: 'x'.repeat(72 * 1024),
    }) + '\n'
    writeFileSync(target, userLine + bigGenericLine, 'utf8')
    utimesSync(target, clock / 1000, (clock - 22 * minute) / 1000)

    const hub = createPetHub({ now, agyRunningMs: 5 * minute })
    const watcher = createAgyWatcher({
      brainDir: tmpBrain,
      now,
      onStatus: (patch) => hub.setSourceStatus('agy', patch),
      onEvent: (ev) => hub.ingestEvent(ev),
    })

    // 冷启动：必须穿透 64KB 尾行、穿透旧 mtime、且 120s 不被 90s 超时杀掉
    watcher.tick()
    hub.sweepStale()
    assert.equal(hub.getGlobalState(), 'running', '冷启动遇到旧 mtime + >64KB 尾行 + 120s 静默仍须识别为 running')
    const agySession = hub.getMenuData().sessions.find((s) => s.source === 'agy' && s.sessionId === 'active-agy')
    assert.equal(agySession?.title, '长任务排查')

    // 3) 无 tool_calls 但带 thinking 的 PLANNER_RESPONSE 仍续期 running
    clock += 100_000
    appendFileSync(
      target,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'IN_PROGRESS',
        created_at: new Date(clock).toISOString(),
        thinking: '分析中',
      }) + '\n',
      'utf8',
    )
    utimesSync(target, clock / 1000, (clock - 22 * minute) / 1000)
    watcher.tick()
    hub.sweepStale()
    assert.equal(hub.getGlobalState(), 'running')

    // 4) 末行在多字节中文中间截断，续写完整后切到 done 且不丢行
    const doneBuf = Buffer.from(
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(clock + 2_000).toISOString(),
        content: '已经全部修好了',
      }) + '\n',
      'utf8',
    )
    const cut = doneBuf.indexOf('已') + 1
    appendFileSync(target, doneBuf.subarray(0, cut))
    utimesSync(target, clock / 1000, (clock - 22 * minute) / 1000)
    clock += 2_000
    watcher.tick()
    assert.equal(hub.getGlobalState(), 'running', '半行尚未写完时不能误切状态')

    appendFileSync(target, doneBuf.subarray(cut))
    utimesSync(target, clock / 1000, (clock - 22 * minute) / 1000)
    watcher.tick()
    assert.equal(hub.getGlobalState(), 'done', '补齐半行后必须正确消费并切到 done')

    // 5) 超过 5 分钟无新事件仍能自动过期（不永久卡死）
    clock += 10_000
    appendFileSync(
      target,
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: new Date(clock).toISOString(),
        content: '<USER_REQUEST>\n新一轮\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    )
    watcher.tick()
    assert.equal(hub.getGlobalState(), 'running')
    clock += 5 * minute + 1_000
    hub.sweepStale()
    assert.equal(hub.getGlobalState(), 'idle', '超过 5 分钟无新事件须过期回落 idle')
  } finally {
    rmSync(tmpBrain, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────
console.log('\n[33] 发行方案 B1（本地实验排除 + 独立主题包 + 安装脚本卫生）')
const releaseRepoRoot = fileURLToPath(new URL('..', import.meta.url))

check('发行排除规则：audio / plugins / startup-animation / videos 与本地 TTS 文档绝不进发行包', () => {
  const blocked = [
    'audio/out/demo01/all.wav',
    'audio/dataset-final.csv',
    'plugins/dsh-gsv-tts/lib/index.js',
    'startup-animation/originals/letter-portrait.png',
    'startup-animation/quill-note.html',
    'videos/demo.mp4',
    'docs/GPT-SoVITS接入诊断-2026-11-29.md',
    'docs/TTS插件调研报告-2026-11-29.md',
    'docs/机械音重训方案-2026-11-29.md',
    'setup-theme-log.txt',
    'install-theme-log.txt',
  ]
  for (const rel of blocked) {
    assert.equal(shouldInclude(rel, { withModel: true }), false, `不得收录本地实验/日志文件：${rel}`)
  }
  for (const dir of ['audio', 'plugins', 'startup-animation', 'videos']) {
    assert.equal(shouldDescend(dir, { withModel: true }), false, `遍历时不得进入：${dir}`)
  }

  // 对真实仓库跑一次采集，核实不会夹带上述任何目录/文档
  const realFiles = collectReleaseFiles(releaseRepoRoot, { withModel: true })
  const leaked = realFiles.filter(
    (rel) =>
      rel.startsWith('audio/') ||
      rel.startsWith('plugins/') ||
      rel.startsWith('startup-animation/') ||
      rel.startsWith('videos/') ||
      /GPT-SoVITS接入诊断|TTS插件调研报告|机械音重训方案/.test(rel),
  )
  assert.deepEqual(leaked, [], `真实仓库采集泄漏了不应发布的本地文件：${leaked.join(', ')}`)
  for (const req of THEME_REQUIRED_FILES) {
    assert.ok(realFiles.includes(req), `主包（B1）应包含伴生主题必需文件：${req}`)
  }
})

check('独立主题包（--theme-only）：命名、白名单采集、必需文件与旧包清理均独立且不混入桌宠', () => {
  const at = new Date(2026, 11, 26, 20, 15)
  assert.equal(releaseVariant({ themeOnly: true }), 'theme')
  assert.equal(releaseZipName({ version: '0.4.0', themeOnly: true }, at), 'xilian-theme-v0.4.0-20261226-2015.zip')
  assert.ok(releaseInfoText({ version: '0.4.0', options: { themeOnly: true }, builtAt: at }).includes('安装主题.cmd'))

  assert.deepEqual(parseReleaseArtifact('xilian-theme-v0.4.0-20261226-2015.zip'), {
    flavor: 'theme',
    stamp: '20261226-2015',
  })
  assert.deepEqual(parseReleaseArtifact('xilian-theme-v0.4.0-20261226-2015.zip.sha256'), {
    flavor: 'theme',
    stamp: '20261226-2015',
  })

  // 白名单清理：清理旧 theme 包时绝不误删桌宠包与 RELEASE-NOTES.md
  const mixed = [
    'RELEASE-NOTES.md',
    'xilian-pet-v0.4.0-slim-model-20261226-2010.zip',
    'xilian-theme-v0.4.0-20261226-2010.zip',
    'xilian-theme-v0.4.0-20261226-2010.zip.sha256',
    'xilian-theme-v0.4.0-20261226-2015.zip',
    'xilian-theme-v0.4.0-20261226-2015.zip.sha256',
  ]
  assert.deepEqual(
    staleReleaseArtifacts(mixed, {
      keepNames: ['xilian-theme-v0.4.0-20261226-2015.zip', 'xilian-theme-v0.4.0-20261226-2015.zip.sha256'],
      flavor: 'theme',
    }),
    ['xilian-theme-v0.4.0-20261226-2010.zip', 'xilian-theme-v0.4.0-20261226-2010.zip.sha256'],
  )

  const themeFiles = collectReleaseFiles(releaseRepoRoot, { themeOnly: true })
  const missing = requiredInRelease({ themeOnly: true }).filter((f) => !themeFiles.includes(f))
  assert.deepEqual(missing, [], `独立主题包缺必需文件：${missing.join(', ')}`)
  const forbidden = themeFiles.filter(
    (f) =>
      f.startsWith('packages/pet-shell/') ||
      f.startsWith('packages/pet-plugin/') ||
      f.startsWith('assets/live2d/') ||
      f.startsWith('node_modules/') ||
      f.startsWith('audio/'),
  )
  assert.deepEqual(forbidden, [], `独立主题包不应夹带桌宠/模型/Electron/音频：${forbidden.join(', ')}`)
})

check('安装主题.cmd 纯 ASCII 卫生与四处版本号/主题 files 清单一致', () => {
  const cmdBuf = readFileSync(new URL('../安装主题.cmd', import.meta.url))
  const nonAscii = [...cmdBuf].findIndex((b) => b >= 0x80)
  assert.equal(nonAscii, -1, `安装主题.cmd 含非 ASCII 字节（偏移 ${nonAscii}），GBK 下会乱码变命令`)

  const vers = readVersions(releaseRepoRoot)
  assert.equal(vers.mirrors.length, 3, '应同步 pet-plugin / pet-shell / pet-theme 三处镜像')
  for (const m of vers.mirrors) {
    assert.equal(m.version, vers.source, `${m.rel} 版本号应与根 package.json 一致`)
  }

  const themePkg = JSON.parse(readFileSync(new URL('../packages/pet-theme/package.json', import.meta.url), 'utf8'))
  assert.ok(themePkg.files.includes('assets/*.webp'), 'pet-theme package.json files 必须含 assets/*.webp')
  assert.ok(themePkg.files.includes('splash-engine.js'), 'pet-theme package.json files 必须含 splash-engine.js')
  assert.ok(themePkg.files.includes('splash-dark-engine.js'), 'pet-theme package.json files 必须含 splash-dark-engine.js')
})

// ── [34] 侧边「正在工作的 Agent」气泡 ──────────────────────────────────
console.log('\n[34] 侧边「正在工作的 Agent」气泡')

const agentBubbleModelMod = await import('../packages/pet-shell/renderer/agent-bubble-model.js')
const agentIconsMod34 = await import('../packages/pet-shell/agent-icons.js')
const placementMod34 = await import('../packages/pet-shell/window-placement.js')
const petHubMod34 = await import('../packages/pet-shell/pet-hub.js')

check('视图模型：空闲/非运行态不显示；多源 running 按来源聚合去重、合并计数并映射图标 key', () => {
  const { buildWorkingAgentsView, agentSourceLabel, agentIconKey } = agentBubbleModelMod

  assert.equal(agentSourceLabel('dsh'), 'DSH')
  assert.equal(agentSourceLabel('agy'), 'AGY')
  assert.equal(agentSourceLabel('codex'), 'Codex')
  assert.equal(agentSourceLabel('custom'), 'CUSTOM')
  assert.equal(agentSourceLabel(''), 'AGENT')

  assert.equal(agentIconKey('dsh'), 'dsh')
  assert.equal(agentIconKey('agy'), 'agy')
  assert.equal(agentIconKey('codex'), 'codex')
  assert.equal(agentIconKey('claude'), 'claude')
  assert.equal(agentIconKey('unknown-bot'), 'generic')

  // 空数据 / 仅 idle/done/error → visible: false
  assert.equal(buildWorkingAgentsView(null).visible, false)
  assert.equal(
    buildWorkingAgentsView({
      sessions: [
        { source: 'dsh', sessionId: 's1', title: '旧任务', state: 'idle', activity: '空闲', lastActivityAt: 100 },
        { source: 'codex', sessionId: 's2', title: '已完成', state: 'done', activity: '已完成', lastActivityAt: 200 },
        { source: 'agy', sessionId: 's3', title: '报错', state: 'error', activity: '出错', lastActivityAt: 300 },
      ],
    }).visible,
    false,
    '没有 running 会话或协作链时侧边气泡必须隐藏',
  )

  // 多源混合 running：同来源多会话合并为一个图标并累加 count，按最近活跃倒序
  const view = buildWorkingAgentsView({
    sessions: [
      { source: 'dsh', sessionId: 'd1', title: '重构路由', state: 'running', lastActivityAt: 1000 },
      { source: 'agy', sessionId: 'a1', title: '加侧边气泡', state: 'running', lastActivityAt: 3000 },
      { source: 'agy', sessionId: 'a1', title: '同 sessionId 重复', state: 'running', lastActivityAt: 9999 },
      { source: 'agy', sessionId: 'a2', title: '第二条 AGY 任务', state: 'running', lastActivityAt: 4000 },
      { source: 'codex', sessionId: 'c1', title: 'Codex · repo', state: 'running', lastActivityAt: 2000 },
      { source: 'dsh', sessionId: 'd2', title: '已完成不入列', state: 'done', lastActivityAt: 5000 },
    ],
  })
  assert.equal(view.visible, true)
  assert.equal(view.totalCount, 4)
  assert.equal(view.overflowCount, 0)
  assert.deepEqual(
    view.agents.map((a) => `${a.iconKey}:${a.count}`),
    ['agy:2', 'codex:1', 'dsh:1'],
    '应按来源聚合去重、保留同来源并发计数，并按最近活跃时间倒序',
  )
})

check('视图模型：不同来源超过上限截断并统计 overflowCount；协作链（collabs）纳入显示', () => {
  const { buildWorkingAgentsView, MAX_VISIBLE_AGENTS } = agentBubbleModelMod
  const sources = ['dsh', 'agy', 'codex', 'claude', 'bot1', 'bot2']
  const sessions = sources.map((source, idx) => ({
    source,
    sessionId: `s-${idx}`,
    title: `任务 ${idx}`,
    state: 'running',
    lastActivityAt: 1000 + idx * 100,
  }))
  const view = buildWorkingAgentsView({
    sessions,
    collabs: [{ id: 'col-1', orchestrator: 'dsh', title: '多 Agent 协作' }],
  })
  assert.equal(view.visible, true)
  assert.equal(view.totalCount, sources.length + 1)
  assert.equal(view.agents.length, MAX_VISIBLE_AGENTS)
  assert.equal(view.overflowCount, sources.length - MAX_VISIBLE_AGENTS)
  assert.equal(view.agents[0].iconKey, 'dsh', '有协作链的来源应置顶展示')
  assert.equal(view.agents[0].count, 2, '同来源的会话与协作链应合并计数')
})

check('侧边气泡定位：默认放右侧，右侧放不下自动翻左侧，极端边界夹进工作区', () => {
  const { placeSideBubble } = placementMod34
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 }
  const bubbleSize = { width: 196, height: 80 }

  // 1) 屏幕中间 → 放右侧，尖角朝左（side='right'）
  const pRight = placeSideBubble(workArea, { x: 500, y: 400, width: 260, height: 300 }, bubbleSize, { gap: 6, bodyCenterY: 500 })
  assert.equal(pRight.side, 'right')
  assert.equal(pRight.x, 500 + 260 + 6)
  assert.equal(pRight.y, 500 - 40)

  // 2) 桌宠紧贴屏幕右侧 → 右侧放不下，自动翻到左侧（side='left'）
  const pLeft = placeSideBubble(workArea, { x: 1650, y: 400, width: 260, height: 300 }, bubbleSize, { gap: 6, bodyCenterY: 500 })
  assert.equal(pLeft.side, 'left')
  assert.equal(pLeft.x, 1650 - 196 - 6)
  assert.equal(pLeft.y, 500 - 40)

  // 2b) 用户显式偏好放左侧（preferredSide='left'）→ 左侧有空间时放左侧，放不下再翻右侧
  const pPrefLeft = placeSideBubble(workArea, { x: 500, y: 400, width: 260, height: 300 }, bubbleSize, {
    gap: 6,
    bodyCenterY: 500,
    preferredSide: 'left',
  })
  assert.equal(pPrefLeft.side, 'left', '显式偏好左侧且左侧有空间时应放左侧')
  assert.equal(pPrefLeft.x, 500 - 196 - 6)
  const pPrefLeftFlip = placeSideBubble(workArea, { x: 20, y: 400, width: 260, height: 300 }, bubbleSize, {
    gap: 6,
    bodyCenterY: 500,
    preferredSide: 'left',
  })
  assert.equal(pPrefLeftFlip.side, 'right', '偏好左侧但贴左边缘时应自动翻回右侧')

  // 3) 桌宠在极窄屏幕或贴顶/贴底 → 必须夹在工作区内不越界
  const narrow = { x: 100, y: 50, width: 320, height: 200 }
  const pClamped = placeSideBubble(narrow, { x: 140, y: 20, width: 260, height: 300 }, bubbleSize, { gap: 6, bodyCenterY: 10 })
  assert.ok(pClamped.x >= narrow.x + 4 && pClamped.x + bubbleSize.width <= narrow.x + narrow.width - 4,
    `水平坐标越界：${JSON.stringify(pClamped)}`)
  assert.ok(pClamped.y >= narrow.y + 4 && pClamped.y + bubbleSize.height <= narrow.y + narrow.height - 4,
    `竖直坐标越界：${JSON.stringify(pClamped)}`)
})

check('侧边气泡端到端：Pet Hub 接收多源运行事件自动驱动视图显隐，且主进程接线与发行清单齐备', () => {
  const { createPetHub } = petHubMod34
  const { buildWorkingAgentsView } = agentBubbleModelMod

  let latestView = null
  const hub = createPetHub({
    now: () => 50_000,
    onMenuChange: (menuData) => {
      latestView = buildWorkingAgentsView(menuData)
    },
  })

  // 初始无运行中任务
  hub.setSourceStatus('dsh', { online: true })
  assert.equal(latestView?.visible, false)

  // Codex 与 AGY 同时开始工作
  hub.ingestEvent({ source: 'codex', sessionId: 'cx-1', title: 'Codex · pet', state: 'running', activity: '修改了文件', timestamp: 10_000 })
  hub.ingestEvent({ source: 'agy', sessionId: 'ag-1', title: '侧边气泡开发', state: 'running', activity: '执行了命令', timestamp: 20_000 })
  assert.equal(latestView?.visible, true)
  assert.equal(latestView?.totalCount, 2)
  assert.equal(latestView?.agents[0].iconKey, 'agy')
  assert.equal(latestView?.agents[1].iconKey, 'codex')

  // 全部结束后自动隐藏
  hub.ingestEvent({ source: 'codex', sessionId: 'cx-1', state: 'done', activity: '已完成', timestamp: 30_000 })
  hub.ingestEvent({ source: 'agy', sessionId: 'ag-1', state: 'done', activity: '已完成', timestamp: 31_000 })
  assert.equal(latestView?.visible, false, '所有 Agent 完成后侧边气泡必须自动隐藏')

  // 主进程关键护栏（点击穿透、不抢焦点、所有侧边气泡函数调用必须有定义、发行清单）
  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes('buildWorkingAgentsView'), 'main.js 必须使用 buildWorkingAgentsView')
  assert.ok(mainSrc.includes('placeSideBubble'), 'main.js 必须使用 placeSideBubble 计算侧边位置')
  assert.ok(mainSrc.includes('agentBubbleWin.setIgnoreMouseEvents(true)'), '侧边气泡窗口必须全程点击穿透')
  assert.ok(mainSrc.includes('focusable: false'), '侧边气泡窗口不得抢占焦点')
  const bubbleDecls = new Set([...mainSrc.matchAll(/function\s+(\w*AgentBubble\w*)\s*\(/g)].map((m) => m[1]))
  const bubbleCalls = [...mainSrc.matchAll(/\b([a-z]\w*AgentBubble\w*)\s*\(/g)]
    .map((m) => m[1])
    .filter((name) => !bubbleDecls.has(name))
  assert.deepEqual(bubbleCalls, [], `main.js 存在未定义的侧边气泡函数调用（会中断 whenReady 启动链路）：${bubbleCalls.join(', ')}`)

  const req = requiredInRelease({ withModel: false })
  for (const rel of [
    'packages/pet-shell/agent-icons.js',
    'packages/pet-shell/agent-bubble-preload.cjs',
    'packages/pet-shell/renderer/agent-bubble-model.js',
    'packages/pet-shell/renderer/agent-bubble.html',
    'packages/pet-shell/renderer/agent-bubble.css',
    'packages/pet-shell/renderer/agent-bubble.js',
  ]) {
    assert.ok(req.includes(rel), `发行包必需清单漏掉侧边气泡文件：${rel}`)
  }
})

await checkAsync('DSH 侧边气泡：真实插件经 SSE 自动更新 0→1→2→1→0，全程不打开菜单', async () => {
  const m = createMockCtx()
  const teardown = apply(m.ctx, { pathPrefix: '/xilian-pet', minHoldMs: 0 })
  const srv = http.createServer((req, res) => m.routes.get(req.url).handler(req, res))
  const url = 'http://127.0.0.1:' + await listenOnce(srv) + '/xilian-pet'
  let view
  let connected = false
  const hub = createPetHub({
    loadDshSnapshot: async () => (await fetch(url + '/state')).json(),
    onMenuChange: data => { view = agentBubbleModelMod.buildWorkingAgentsView(data) },
  })
  const link = createSseLink({
    url: url + '/events',
    onFrame(frame) {
      hub.syncDshFrame(frame)
      if (frame.type === 'snapshot') connected = true
    },
  })
  const count = () => view?.agents.find(a => a.iconKey === 'dsh')?.count ?? 0
  try {
    await waitFor(() => connected)
    assert.equal(count(), 0)
    hub.ingestEvent({ source: 'codex', sessionId: 'other', state: 'running' })
    for (const [id, status, expected] of [['a', 'running', 1], ['b', 'running', 2], ['b', 'idle', 1], ['a', 'idle', 0]]) {
      for (const fn of m.listeners.get('agent/status')) fn({ agent: { session: { id } }, status })
      await waitFor(() => count() === expected, 1200)
      assert.equal(hub.getMenuData().sources.find(s => s.id === 'dsh').activeCount, expected)
      assert.ok(view.agents.some(a => a.iconKey === 'codex'), 'DSH 更新不能覆盖 Codex')
    }
    hub.ingestEvent({ source: 'codex', sessionId: 'other', state: 'idle' })
    assert.equal(view.visible, false)
  } finally {
    link.close()
    teardown()
    srv.close()
  }
})

await checkAsync('DSH 侧边气泡：合并密集帧，慢响应不得覆盖结束或重连快照', async () => {
  const requests = []
  const counts = []
  const hub = createPetHub({
    loadDshSnapshot: () => new Promise(resolve => requests.push(resolve)),
    onMenuChange: data => counts.push(agentBubbleModelMod.buildWorkingAgentsView(data).totalCount),
  })
  const state = value => hub.syncDshFrame({ type: 'state', state: value, primarySessionId: 's' })
  const active = { state: 'running', sessions: [{ sessionId: 's', state: 'running' }] }
  const empty = { state: 'idle', sessions: [] }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  hub.syncDshFrame({ type: 'snapshot', ...empty })
  for (let i = 0; i < 10; i++) state('running')
  await flush()
  assert.equal(requests.length, 1)
  state('idle')
  await flush()
  assert.equal(requests.length, 1, '已有请求时只标记待刷新')
  requests[0](active)
  await flush()
  assert.equal(requests.length, 2)
  assert.ok(!counts.includes(1), '过时的 running 不能闪现')
  requests[1](empty)
  await flush()
  state('running')
  await flush()
  hub.syncDshFrame({ type: 'snapshot', ...active })
  requests[2](empty)
  await flush()
  assert.equal(counts.at(-1), 1)
  assert.equal(hub.getGlobalState(), 'running')
})

await checkAsync('DSH 侧边气泡：读取失败保留上次列表，下次状态帧自动恢复，断线后不回写旧结果', async () => {
  let read = async () => { throw new Error('timeout') }
  let count = 0
  const hub = createPetHub({
    loadDshSnapshot: () => read(),
    onMenuChange: data => { count = agentBubbleModelMod.buildWorkingAgentsView(data).totalCount },
  })
  const active = { state: 'running', sessions: [{ sessionId: 's', state: 'running' }] }
  hub.syncDshFrame({ type: 'snapshot', ...active })
  await hub.refreshDshSnapshot()
  assert.equal(count, 1)
  read = async () => ({ state: 'idle', sessions: [] })
  hub.syncDshFrame({ type: 'state', state: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count, 0)
  let finish
  read = () => new Promise(resolve => { finish = resolve })
  const pending = hub.refreshDshSnapshot()
  await new Promise(resolve => setImmediate(resolve))
  hub.setSourceStatus('dsh', { online: false, link: { connected: false } })
  finish(active)
  await pending
  assert.equal(count, 0)
  assert.equal(hub.getGlobalState(), 'idle')
})

await checkAsync('应用图标解析：自动发现本机 DSH / AGY / Codex 路径，提取并缓存原版应用图标，缺失时回退 null', async () => {
  const { findAgentExeCandidates, createAgentIconResolver } = agentIconsMod34
  const fakeEnv = { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }
  const fakeReaddir = (dir) => (dir.endsWith('WindowsApps') ? ['OpenAI.Codex_abc123', 'Other.App'] : [])

  const agyPaths = findAgentExeCandidates('agy', { env: fakeEnv, readdirSync: fakeReaddir })
  assert.ok(agyPaths.some((p) => p.endsWith('Programs\\antigravity\\Antigravity.exe')), '应包含 Antigravity.exe 候选路径')

  const codexPaths = findAgentExeCandidates('codex', { env: fakeEnv, readdirSync: fakeReaddir })
  assert.ok(
    codexPaths.some((p) => p.includes('OpenAI.Codex_abc123') && p.endsWith('chatgpt-desktop.exe')),
    '应能动态扫描 WindowsApps 下的 OpenAI.Codex_* 包路径',
  )

  const dshPaths = findAgentExeCandidates('dsh', { env: fakeEnv, readdirSync: fakeReaddir })
  assert.ok(dshPaths.some((p) => p.endsWith('DeepSeek Harness.exe')), '应包含 DeepSeek Harness.exe 候选路径')

  // 模拟真实提取 + 缓存命中（同一来源只调用一次 getFileIcon）
  let extractCalls = 0
  const resolver = createAgentIconResolver({
    env: fakeEnv,
    readdirSync: fakeReaddir,
    existsSync: (p) => p.endsWith('Antigravity.exe'),
    getFileIcon: async (p) => {
      extractCalls += 1
      assert.ok(p.endsWith('Antigravity.exe'))
      return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,FAKE_AGY_ICON' }
    },
  })
  assert.equal(resolver.getCached('agy'), undefined)
  const first = await resolver.resolve('agy')
  const second = await resolver.resolve('agy')
  assert.equal(first, 'data:image/png;base64,FAKE_AGY_ICON')
  assert.equal(second, first)
  assert.equal(extractCalls, 1, '已缓存来源不得重复调用 getFileIcon')
  assert.equal(resolver.getCached('agy'), 'data:image/png;base64,FAKE_AGY_ICON')

  // 本机未安装的应用返回 null，不抛错
  const missingResolver = createAgentIconResolver({
    env: fakeEnv,
    readdirSync: fakeReaddir,
    existsSync: () => false,
    lstatSync: () => {
      throw new Error('ENOENT')
    },
    getFileIcon: async () => ({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,NEVER' }),
  })
  assert.equal(await missingResolver.resolve('claude'), null)
  assert.equal(missingResolver.getCached('claude'), null)

  // MSIX App Execution Alias（existsSync=false 但 lstatSync 成功）也必须能命中并提取图标
  const msixResolver = createAgentIconResolver({
    env: fakeEnv,
    readdirSync: fakeReaddir,
    existsSync: () => false,
    lstatSync: (p) => {
      if (p.includes('OpenAI.Codex_abc123') && p.endsWith('chatgpt-desktop.exe')) return { isFile: () => false }
      throw new Error('ENOENT')
    },
    getFileIcon: async () => ({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,FAKE_CODEX_ICON' }),
  })
  assert.equal(await msixResolver.resolve('codex'), 'data:image/png;base64,FAKE_CODEX_ICON')
})

await checkAsync('Codex 商店版：别名能返回非空通用图标时，仍优先取浅色背景用的包内原图，缺图再取真实程序', async () => {
  const local = 'C:\\Users\\测试\\AppData\\Local'
  const alias = local + '\\Microsoft\\WindowsApps\\OpenAI.Codex_demo\\chatgpt-desktop.exe'
  const root = 'D:\\WindowsApps\\OpenAI.Codex_26.9.0.0_x64__demo'
  const target = root + '\\app\\ChatGPT.exe'
  const asset = root + '\\assets\\Square44x44Logo.targetsize-96_altform-lightunplated.png'
  const png = readFileSync(new URL('../packages/pet-shell/tray.png', import.meta.url))
  const seen = []
  const options = {
    env: { LOCALAPPDATA: local },
    readdirSync: () => ['OpenAI.Codex_demo'],
    existsSync: file => file === target || file === asset,
    lstatSync(file) {
      if (file === alias) return { isFile: () => false }
      throw new Error('ENOENT')
    },
    readlinkSync(file) {
      if (file === alias) return target
      throw new Error('EINVAL')
    },
    readFileSync(file) {
      if (file === asset) return png
      throw new Error('ENOENT')
    },
    async getFileIcon(file) {
      seen.push(file)
      return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,' + (file === target ? 'APP' : 'GENERIC') }
    },
  }
  const resolver = agentIconsMod34.createAgentIconResolver(options)
  const expected = 'data:image/png;base64,' + png.toString('base64')
  assert.equal(await resolver.resolve('codex'), expected)
  assert.equal(resolver.getCached('Codex'), expected)
  assert.deepEqual(seen, [])
  const noAsset = agentIconsMod34.createAgentIconResolver({
    ...options,
    readFileSync: () => { throw new Error('EACCES') },
  })
  assert.equal(await noAsset.resolve('codex'), 'data:image/png;base64,APP')
  assert.deepEqual(seen, [target])
})

check('设置新字段：agentBubble / agentBubbleSide / sources 规范化与非法值回退', () => {
  const s = normalizeSettings({
    behavior: { agentBubble: false, agentBubbleSide: 'left' },
    sources: { dsh: true, agy: false, codex: false },
  })
  assert.equal(s.behavior.agentBubble, false)
  assert.equal(s.behavior.agentBubbleSide, 'left')
  assert.deepEqual(s.sources, { dsh: true, agy: false, codex: false })

  const bad = normalizeSettings({
    behavior: { agentBubble: 'no', agentBubbleSide: 'top' },
    sources: { dsh: 0, agy: 'false', codex: null },
  })
  assert.equal(bad.behavior.agentBubble, true, '非布尔应回退默认 true')
  assert.equal(bad.behavior.agentBubbleSide, 'auto', '非法方向应回退默认 auto')
  assert.deepEqual(bad.sources, { dsh: true, agy: true, codex: true }, '非布尔来源开关应回退默认全开')

  const json = serializeSettings(s)
  assert.ok(json.includes('"agentBubble": false') && json.includes('"agentBubbleSide": "left"'))
  assert.ok(json.includes('"sources":') && json.includes('"agy": false'))

  // 设置页从属/因果视觉与禁用联动护栏
  const settingsHtml = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  const settingsCss = readFileSync(new URL('../packages/pet-shell/renderer/settings.css', import.meta.url), 'utf8')
  const settingsJs = readFileSync(new URL('../packages/pet-shell/renderer/settings.js', import.meta.url), 'utf8')
  for (const id of ['mirrorRow', 'agentBubbleSideRow', 'approvalRow']) {
    assert.ok(new RegExp(`class="row row-sub"[^>]*id="${id}"`).test(settingsHtml), `从属子行 #${id} 必须标记 .row-sub`)
  }
  assert.ok(/\.row-sub::before/.test(settingsCss), 'settings.css 必须用 .row-sub::before 绘制树形引导线表达从属关系')
  assert.ok(/mirrorEl\.disabled\s*=\s*mirrorControlled/.test(settingsJs), '自动朝向开启时必须真正禁用手动翻转开关')
  assert.ok(/btn\.disabled\s*=\s*!bubbleEnabled/.test(settingsJs), '侧边气泡关闭时必须真正禁用侧边位置按钮')
  assert.ok(/function syncRelations\(\)/.test(settingsJs), 'settings.js 必须通过 syncRelations() 同步三组因果文案与状态')
})

await check('侧边思考气泡：按角色实体水平范围贴近本体，且具备漫画思考气泡双圆尾迹', async () => {
  const { contentHorizontalBand } = await import('../packages/pet-shell/hit-test.js')
  // 10×4 掩码，仅第 3..6 列有不透明像素 → 映射到 200px 宽窗口应为 [60, 140]
  const mask = new Uint8Array(10 * 4)
  for (let u = 3; u <= 6; u++) mask[1 * 10 + u] = 255
  const hb = contentHorizontalBand(mask, 10, 4, 200, 24)
  assert.deepEqual(hb, { left: 60, right: 140, centerX: 100 })
  assert.equal(contentHorizontalBand(new Uint8Array(40), 10, 4, 200, 24), null, '全透明掩码应返回 null')

  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes('contentHorizontalBand('), 'main.js 必须用 contentHorizontalBand 贴近角色本体边缘')
  const abHtml = readFileSync(new URL('../packages/pet-shell/renderer/agent-bubble.html', import.meta.url), 'utf8')
  const abCss = readFileSync(new URL('../packages/pet-shell/renderer/agent-bubble.css', import.meta.url), 'utf8')
  assert.ok(/ab-trail-lg/.test(abHtml) && /ab-trail-sm/.test(abHtml), 'agent-bubble.html 必须有两颗思考小圆泡泡')
  assert.ok(/\.ab-bubble\[data-side="right"\] \.ab-trail-sm/.test(abCss) && /\.ab-bubble\[data-side="left"\] \.ab-trail-sm/.test(abCss),
    'agent-bubble.css 必须区分左右两侧的思考小圆泡泡指向')
})

check('缩放联动：侧边气泡与右键菜单随桌宠大小平滑缩放且有合理上下界', () => {
  const { bubbleZoomForPetScale, menuZoomForPetScale, textBubbleZoomForPetScale } = placementMod34
  // 侧边气泡：1:1 紧跟桌宠大小（夹在 0.65–1.5）
  assert.equal(bubbleZoomForPetScale(1), 1)
  assert.equal(bubbleZoomForPetScale(0.7), 0.7)
  assert.equal(bubbleZoomForPetScale(1.4), 1.4)
  assert.equal(bubbleZoomForPetScale(0.5), 0.65, '极小时不应缩过 0.65')
  assert.equal(bubbleZoomForPetScale(2.0), 1.5, '极大时不应超过 1.5')
  assert.equal(bubbleZoomForPetScale(NaN), 1, '非法输入回退 1')

  // 右键菜单：温和阻尼（0.82–1.25），单调递增且保住可读性
  assert.equal(menuZoomForPetScale(1), 1)
  assert.ok(menuZoomForPetScale(0.7) < 1 && menuZoomForPetScale(0.7) >= 0.82)
  assert.ok(menuZoomForPetScale(1.4) > 1 && menuZoomForPetScale(1.4) <= 1.25)
  assert.equal(menuZoomForPetScale(0.6), 0.82)
  assert.equal(menuZoomForPetScale(1.6), 1.25)
  assert.equal(menuZoomForPetScale(0), 1, '非正输入回退 1')

  // 侧边台词文字气泡：0.72–1.4 平滑跟随桌宠缩放
  assert.equal(textBubbleZoomForPetScale(1), 1)
  assert.equal(textBubbleZoomForPetScale(0.6), 0.72)
  assert.equal(textBubbleZoomForPetScale(1.6), 1.4)
  assert.ok(textBubbleZoomForPetScale(0.7) < 1 && textBubbleZoomForPetScale(0.7) > 0.72)
  assert.equal(textBubbleZoomForPetScale(-1), 1, '非正输入回退 1')

  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes('bubbleZoomForPetScale(currentScale)'), 'main.js 必须用 bubbleZoomForPetScale 同步一体化侧边气泡缩放')
  assert.ok(mainSrc.includes('menuZoomForPetScale(currentScale)'), 'main.js 必须用 menuZoomForPetScale 同步菜单缩放')
  assert.ok(mainSrc.includes('agentBubbleWin.webContents.setZoomFactor('), '一体化侧边气泡窗口必须调用 setZoomFactor')
  assert.ok(mainSrc.includes('menuWin.webContents.setZoomFactor('), '菜单窗口必须调用 setZoomFactor')
  assert.ok(mainSrc.includes("ipcMain.on('pet:text-bubble-show'"), '台词气泡事件必须合流到主进程一体化气泡')
  assert.ok(mainSrc.includes('activeBubbleTalk'), 'main.js 必须通过 activeBubbleTalk 合并图标与台词')
  assert.equal(mainSrc.includes('textBubbleWin'), false, '方案一定稿后不应再维护冗余的第五窗口 textBubbleWin')

  const abHtml = readFileSync(new URL('../packages/pet-shell/renderer/agent-bubble.html', import.meta.url), 'utf8')
  const abCss = readFileSync(new URL('../packages/pet-shell/renderer/agent-bubble.css', import.meta.url), 'utf8')
  assert.ok(abHtml.includes('id="abDivider"') && abHtml.includes('id="abTalk"'), '一体化气泡必须含分隔线与舒展台词区')
  assert.ok(/\.ab-mini-quill/.test(abCss), '一体化气泡必须含 15px 迷你灵动羽毛笔样式')
  assert.ok(/\.ab-bubble\s*\{[^}]*position:\s*fixed/s.test(abCss) && /\.ab-talk-text\s*\{[^}]*white-space:\s*nowrap/s.test(abCss),
    '一体化气泡必须脱离窄窗口宽度约束且台词不折行（防止从紧凑态舒展时被挤成竖排麻将）')
})

// ── [36] 视线追踪（眼神 + 轻微转头）────────────────────────────────────
console.log('\n[36] 视线追踪（眼神 + 轻微转头）')

const gazeMathMod35 = await import('../packages/pet-shell/renderer/gaze-math.js')

check('视线数学：光标方向映射、Y 轴反转、水平镜像同步取反与非法输入兜底', () => {
  const { computeGazeTarget } = gazeMathMod35
  // 正对脸部中心 → (0, 0)
  assert.deepEqual(computeGazeTarget({ cursorX: 500, cursorY: 300, anchorX: 500, anchorY: 300 }), { x: 0, y: 0 })

  // 右上方光标 → x > 0, y > 0（屏幕 y 更小 = Live2D 抬头向上看为正）
  const upRight = computeGazeTarget({ cursorX: 900, cursorY: 100, anchorX: 500, anchorY: 300 })
  assert.ok(upRight.x > 0.5 && upRight.x <= 1, `右侧光标应产生正向 x，实际 ${upRight.x}`)
  assert.ok(upRight.y > 0.4 && upRight.y <= 1, `上方光标应产生正向 y，实际 ${upRight.y}`)

  // 水平镜像时，同一右侧光标的局部 x 必须取反，y 保持不变
  const mirrored = computeGazeTarget({ cursorX: 900, cursorY: 100, anchorX: 500, anchorY: 300, mirrored: true })
  assert.equal(mirrored.x, -upRight.x, '镜像时水平视线必须取反，避免往反方向看')
  assert.equal(mirrored.y, upRight.y, '镜像不应影响垂直视线')

  // 非法输入安全回退 (0, 0)
  assert.deepEqual(computeGazeTarget({ cursorX: NaN, cursorY: 100, anchorX: 0, anchorY: 0 }), { x: 0, y: 0 })
})

check('视线平滑与参数增量：指数阻尼收敛、眼神为主 + 轻微转头叠加与接线齐备', () => {
  const { stepGaze, gazeParamDeltas } = gazeMathMod35
  let cur = { x: 0, y: 0 }
  const target = { x: 0.8, y: -0.6 }
  const after1 = stepGaze(cur, target, 16)
  assert.ok(after1.x > 0 && after1.x < target.x, '单帧应平滑靠近而不是瞬移')
  for (let i = 0; i < 60; i += 1) cur = stepGaze(cur, target, 16)
  assert.equal(cur.x, target.x, '持续推进后应精确吸附收敛到目标 x')
  assert.equal(cur.y, target.y, '持续推进后应精确吸附收敛到目标 y')

  const deltas = gazeParamDeltas({ x: 1, y: 1 })
  assert.ok(deltas.ParamEyeBallX > 0.7 && deltas.ParamEyeBallX <= 1, '眼珠 X 应为主追踪')
  assert.ok(deltas.ParamAngleX > 5 && deltas.ParamAngleX <= 18, '头部 X 应为轻微跟随')
  assert.ok(deltas.ParamAngleY > 4 && deltas.ParamAngleY <= 15, '头部 Y 应为轻微仰俯')

  // 设置规范化 + 主进程/渲染端/发行清单接线
  assert.equal(normalizeSettings({}).appearance.gazeFollow, true)
  assert.equal(normalizeSettings({ appearance: { gazeFollow: false } }).appearance.gazeFollow, false)
  assert.equal(normalizeSettings({ appearance: { gazeFollow: 'no' } }).appearance.gazeFollow, true)

  const mainSrc = readFileSync(new URL('../packages/pet-shell/main.js', import.meta.url), 'utf8')
  const live2dSrc = readFileSync(new URL('../packages/pet-shell/renderer/live2d.js', import.meta.url), 'utf8')
  const settingsHtml = readFileSync(new URL('../packages/pet-shell/renderer/settings.html', import.meta.url), 'utf8')
  assert.ok(mainSrc.includes('maybePushGaze(') && mainSrc.includes('GAZE_IDLE_RETURN_MS'), 'main.js 必须轮询推送视线且带静止回正')
  assert.ok(/if \(dndMode\)\s*\{[^}]*maybePushGaze\(/s.test(mainSrc), '勿扰模式下仍须继续推送视线追踪')
  assert.equal(/function maybePushGaze\([\s\S]*?!dndMode/.test(mainSrc.match(/function maybePushGaze\([\s\S]*?\n\}/)?.[0] ?? ''), false, 'maybePushGaze 不得因勿扰模式关闭视线追踪')
  assert.equal(/if \(dndMode\)/.test(mainSrc.match(/function syncAgentBubble\(\)[\s\S]*?\n  \}/)?.[0] ?? ''), false, '勿扰模式下侧边图标与文字气泡仍应正常显示')
  assert.equal(/const bubble = dndMode/.test(mainSrc), false, '勿扰模式不得关闭侧边台词气泡开关')
  assert.ok(live2dSrc.includes('applyGaze(') && live2dSrc.includes('export function setGaze'), 'live2d.js 必须接入视线叠加')
  assert.ok(/id="gazeFollow"/.test(settingsHtml), '设置窗外观页必须提供视线追踪开关')
  assert.ok(requiredInRelease({ withModel: false }).includes('packages/pet-shell/renderer/gaze-math.js'), '发行包必需清单要包含 gaze-math.js')
})

// ── [35] 应用内增量更新（动态镜像 + 纯 Node ZIP 解压 + SHA256 校验 + 原子替换与回滚）──
console.log('\n[35] 应用内增量更新')

await checkAsync('更新清单：downloadMirrors / 单资产 mirrors 解析、去重保序展开与序列化往返', async () => {
  const {
    parseManifest,
    serializeManifest,
    pickIncrementalAsset,
    resolveDownloadUrls,
  } = await import('./lib/update-check.mjs')

  const raw = {
    schema: 1,
    latest: '0.4.2',
    releasedAt: '2026-12-28',
    notes: '测试更新',
    releaseUrl: 'https://github.com/dddddhxwys/xilian-pet/releases',
    downloadMirrors: ['https://ghfast.top/{url}', 'https://gh-proxy.com/'],
    assets: [
      {
        version: '0.4.2',
        flavor: 'full-model',
        file: 'xilian-pet-v0.4.2-full-model.zip',
        size: 165000000,
        sha256: 'a'.repeat(64),
        url: 'https://github.com/dddddhxwys/xilian-pet/releases/download/v0.4.2/xilian-pet-v0.4.2-full-model.zip',
      },
      {
        version: '0.4.2',
        flavor: 'slim-model',
        file: 'xilian-pet-v0.4.2-slim-model.zip',
        size: 4500000,
        sha256: 'b'.repeat(64),
        url: 'https://github.com/dddddhxwys/xilian-pet/releases/download/v0.4.2/xilian-pet-v0.4.2-slim-model.zip',
        mirrors: ['https://cdn.example.com/xilian-pet-v0.4.2-slim-model.zip'],
      },
    ],
  }

  const parsed = parseManifest(JSON.stringify(raw))
  const roundTripped = parseManifest(serializeManifest(parsed))
  assert.deepEqual(roundTripped.downloadMirrors, raw.downloadMirrors, 'downloadMirrors 必须往返保留')

  const inc = pickIncrementalAsset(roundTripped)
  assert.equal(inc?.flavor, 'slim-model', '增量更新必须固定挑选最新版的 slim-model')
  const urls = resolveDownloadUrls(inc, roundTripped)
  assert.deepEqual(urls, [
    'https://cdn.example.com/xilian-pet-v0.4.2-slim-model.zip',
    'https://github.com/dddddhxwys/xilian-pet/releases/download/v0.4.2/xilian-pet-v0.4.2-slim-model.zip',
    'https://ghfast.top/https://github.com/dddddhxwys/xilian-pet/releases/download/v0.4.2/xilian-pet-v0.4.2-slim-model.zip',
    'https://gh-proxy.com/https://github.com/dddddhxwys/xilian-pet/releases/download/v0.4.2/xilian-pet-v0.4.2-slim-model.zip',
  ])

  assert.throws(
    () => parseManifest(JSON.stringify({ ...raw, downloadMirrors: 'not-an-array' })),
    /downloadMirrors/,
    '非法 downloadMirrors 必须抛错',
  )
})

await checkAsync('ZIP 解压器：往返校验（含中文路径与顶层目录剥离）、拦截路径穿越与损坏 CRC32', async () => {
  const { writeZipToBuffer } = await import('./lib/zip-writer.mjs')
  const { extractZipBuffer, sanitizeZipEntryPath } = await import('./lib/zip-reader.mjs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')

  const zipBuf = writeZipToBuffer([
    { name: 'xilian-pet-v0.4.2-slim-model/package.json', data: Buffer.from('{"version":"0.4.2"}\n', 'utf8') },
    { name: 'xilian-pet-v0.4.2-slim-model/安装.cmd', data: Buffer.from('@echo off\r\necho ok\r\n', 'utf8') },
    { name: 'xilian-pet-v0.4.2-slim-model/packages/pet-shell/main.js', data: Buffer.from('console.log("ok")\n'.repeat(20), 'utf8') },
  ])

  const dest = mkdtempSync(join(tmpdir(), 'xilian-zip-test-'))
  try {
    const res = extractZipBuffer(zipBuf, dest, { stripTopDir: true })
    assert.equal(res.strippedPrefix, 'xilian-pet-v0.4.2-slim-model/')
    assert.equal(readFileSync(join(dest, 'package.json'), 'utf8'), '{"version":"0.4.2"}\n')
    assert.equal(readFileSync(join(dest, '安装.cmd'), 'utf8'), '@echo off\r\necho ok\r\n')
    assert.ok(readFileSync(join(dest, 'packages/pet-shell/main.js'), 'utf8').includes('console.log("ok")'))
  } finally {
    rmSync(dest, { recursive: true, force: true })
  }

  // 路径穿越必须全部拒绝
  for (const evil of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:/Windows/evil.dll', 'foo\\..\\bar']) {
    assert.throws(() => sanitizeZipEntryPath(evil), /拒绝/, `必须拒绝危险路径：${evil}`)
  }

  // 破坏中央目录里的 CRC32 → 解压必须失败
  const badCrc = Buffer.from(zipBuf)
  const cdPos = badCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.ok(cdPos >= 0)
  // 找第一个非目录条目（package.json），翻转它的 CRC 字节
  let pos = cdPos
  while (pos >= 0 && pos < badCrc.length) {
    const nameLen = badCrc.readUInt16LE(pos + 28)
    const name = badCrc.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    if (name.endsWith('package.json')) {
      badCrc[pos + 16] ^= 0xff
      break
    }
    pos = badCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), pos + 46)
  }
  const destBad = mkdtempSync(join(tmpdir(), 'xilian-zip-bad-'))
  try {
    assert.throws(() => extractZipBuffer(badCrc, destBad), /CRC32/, 'CRC32 被篡改时必须拒收')
  } finally {
    rmSync(destBad, { recursive: true, force: true })
  }
})

await checkAsync('多源下载：SHA256 不匹配自动删残包并切换下一源，全失败不留脏文件', async () => {
  const { downloadWithMirrors } = await import('../packages/pet-shell/updater.js')
  const { createHash } = await import('node:crypto')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')

  const validPayload = Buffer.from('REAL-UPDATE-ZIP-PAYLOAD-CONTENT')
  const validHash = createHash('sha256').update(validPayload).digest('hex')
  const tamperedPayload = Buffer.from('TAMPERED-MIRROR-HTML-PAGE')

  const makeStream = (buf) =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(buf)
        controller.close()
      },
    })

  const dir = mkdtempSync(join(tmpdir(), 'xilian-dl-test-'))
  const dest = join(dir, 'update.zip')
  try {
    const progressEvents = []
    const res = await downloadWithMirrors({
      urls: ['https://s1.test/a.zip', 'https://s2.test/a.zip', 'https://s3.test/a.zip'],
      destPath: dest,
      expectedSha256: validHash,
      expectedSize: validPayload.length,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: async (url) => {
        if (url.includes('s1.test')) return { ok: false, status: 502 }
        if (url.includes('s2.test')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-length': String(tamperedPayload.length) }), body: makeStream(tamperedPayload) }
        }
        return { ok: true, status: 200, headers: new Headers({ 'content-length': String(validPayload.length) }), body: makeStream(validPayload) }
      },
    })

    assert.equal(res.ok, true, '第 3 源应当下载成功')
    assert.equal(res.url, 'https://s3.test/a.zip')
    assert.equal(res.attempts.length, 3)
    assert.match(res.attempts[1].reason, /SHA256/, '第 2 源必须因 SHA256 不匹配被拒')
    assert.equal(existsSync(`${dest}.part`), false, '不得残留 .part 文件')
    assert.deepEqual(readFileSync(dest), validPayload)
    assert.ok(progressEvents.some((p) => p.percent === 100), '完成时必须上报 100% 进度')

    // 全源失败不得留下目标文件或残包
    const destFail = join(dir, 'fail.zip')
    const failRes = await downloadWithMirrors({
      urls: ['https://bad1.test/a.zip', 'https://bad2.test/a.zip'],
      destPath: destFail,
      expectedSha256: validHash,
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: makeStream(tamperedPayload) }),
    })
    assert.equal(failRes.ok, false)
    assert.equal(existsSync(destFail), false)
    assert.equal(existsSync(`${destFail}.part`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('原地增量替换：保护 .state 与 Electron、保留 full-model 形态、拒绝 .git 目录、写入失败自动回滚', async () => {
  const { applyStagedUpdate, detectPluginChanged, isProtectedPath, mergeVersionTxt } = await import(
    '../packages/pet-shell/apply-update.mjs'
  )
  const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  const { tmpdir } = await import('node:os')

  // 保护路径断言
  assert.equal(isProtectedPath('.state/settings.json'), true)
  assert.equal(isProtectedPath('packages/pet-shell/.state/window.json'), true)
  assert.equal(isProtectedPath('node_modules/electron/dist/electron.exe'), true)
  assert.equal(isProtectedPath('.git/HEAD'), true)
  assert.equal(isProtectedPath('packages/pet-shell/main.js'), false)

  // VERSION.txt 形态保留
  assert.match(
    mergeVersionTxt('版本: v0.4.1\n形态: full-model\n', '版本: v0.4.2\n形态: slim-model\n'),
    /版本: v0\.4\.2[\s\S]*形态: full-model/,
    'full-model 增量更新后必须保留 full-model 形态',
  )

  const base = mkdtempSync(join(tmpdir(), 'xilian-apply-test-'))
  const rootDir = join(base, 'app')
  const stagedDir = join(base, 'staged')
  const backupDir = join(base, 'backup')
  const writeF = (p, content) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf8')
  }

  try {
    // 构造旧安装目录
    writeF(join(rootDir, 'package.json'), '{"version":"0.4.1"}')
    writeF(join(rootDir, 'VERSION.txt'), '版本: v0.4.1\n形态: full-model\n')
    writeF(join(rootDir, 'packages/pet-shell/main.js'), 'OLD_MAIN')
    writeF(join(rootDir, 'packages/pet-shell/.state/settings.json'), '{"scale":1.25}')
    writeF(join(rootDir, 'packages/pet-plugin/index.js'), 'PLUGIN_V1')
    writeF(join(rootDir, 'node_modules/electron/dist/electron.exe'), 'ELECTRON_BIN')

    // 构造新版暂存目录（故意塞入受保护文件以验证不会被覆盖）
    writeF(join(stagedDir, 'package.json'), '{"version":"0.4.2"}')
    writeF(join(stagedDir, 'VERSION.txt'), '版本: v0.4.2\n形态: slim-model\n')
    writeF(join(stagedDir, 'packages/pet-shell/main.js'), 'NEW_MAIN')
    writeF(join(stagedDir, 'packages/pet-shell/new-feature.js'), 'BRAND_NEW')
    writeF(join(stagedDir, 'packages/pet-shell/.state/settings.json'), '{"scale":0.6}')
    writeF(join(stagedDir, 'packages/pet-plugin/index.js'), 'PLUGIN_V2')
    writeF(join(stagedDir, 'node_modules/electron/dist/electron.exe'), 'FAKE_ELECTRON')

    assert.equal(detectPluginChanged(rootDir, stagedDir), true, '插件改动必须被检出')

    // 1) .git 保护：有 .git 时必须拒绝
    mkdirSync(join(rootDir, '.git'), { recursive: true })
    assert.throws(() => applyStagedUpdate({ rootDir, stagedDir, backupDir }), /\.git/, '存在 .git 目录必须拒绝覆盖')
    rmSync(join(rootDir, '.git'), { recursive: true, force: true })

    // 2) 中途写入失败 → 必须完整回滚（旧文件恢复 + 新建文件删除）
    let calls = 0
    assert.throws(
      () =>
        applyStagedUpdate({
          rootDir,
          stagedDir,
          backupDir,
          copyFileImpl: (src, dst) => {
            calls++
            if (calls >= 3) throw new Error('模拟磁盘写满 ENOSPC')
            copyFileSync(src, dst)
          },
        }),
      /自动完整回滚/,
    )
    assert.equal(readFileSync(join(rootDir, 'package.json'), 'utf8'), '{"version":"0.4.1"}', '回滚后 package.json 必须恢复旧版')
    assert.equal(readFileSync(join(rootDir, 'packages/pet-shell/main.js'), 'utf8'), 'OLD_MAIN', '回滚后 main.js 必须恢复旧版')
    assert.equal(existsSync(join(rootDir, 'packages/pet-shell/new-feature.js')), false, '回滚后新建文件必须被清理')

    // 3) 正常覆盖
    const summary = applyStagedUpdate({ rootDir, stagedDir, backupDir })
    assert.ok(summary.updatedCount >= 4)
    assert.equal(readFileSync(join(rootDir, 'packages/pet-shell/main.js'), 'utf8'), 'NEW_MAIN')
    assert.equal(readFileSync(join(rootDir, 'packages/pet-shell/new-feature.js'), 'utf8'), 'BRAND_NEW')
    assert.equal(readFileSync(join(rootDir, 'packages/pet-shell/.state/settings.json'), 'utf8'), '{"scale":1.25}', '.state 设置绝不能被覆盖')
    assert.equal(readFileSync(join(rootDir, 'node_modules/electron/dist/electron.exe'), 'utf8'), 'ELECTRON_BIN', 'Electron 二进制绝不能被覆盖')
    assert.match(readFileSync(join(rootDir, 'VERSION.txt'), 'utf8'), /版本: v0\.4\.2[\s\S]*形态: full-model/)
    assert.equal(detectPluginChanged(rootDir, stagedDir), false, '同步完成后插件应不再显示改动')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

await checkAsync('Updater 状态机：静默检查失败不打扰、手动检查报原因、端到端下载解压并移交重启', async () => {
  const { createUpdater } = await import('../packages/pet-shell/updater.js')
  const { writeZipToBuffer } = await import('./lib/zip-writer.mjs')
  const { createHash } = await import('node:crypto')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  const { tmpdir } = await import('node:os')

  const base = mkdtempSync(join(tmpdir(), 'xilian-updater-e2e-'))
  const rootDir = join(base, 'app')
  const stateDir = join(rootDir, 'packages/pet-shell/.state')
  const writeF = (p, content) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf8')
  }

  try {
    writeF(join(rootDir, 'package.json'), '{"version":"0.4.1"}')
    writeF(join(rootDir, 'packages/pet-shell/main.js'), 'OLD_MAIN')
    writeF(join(rootDir, 'packages/pet-plugin/index.js'), 'PLUGIN_V1')

    const zipBuf = writeZipToBuffer([
      { name: 'xilian-pet-v0.4.2-slim-model/package.json', data: Buffer.from('{"version":"0.4.2"}', 'utf8') },
      { name: 'xilian-pet-v0.4.2-slim-model/packages/pet-shell/main.js', data: Buffer.from('NEW_MAIN', 'utf8') },
      { name: 'xilian-pet-v0.4.2-slim-model/packages/pet-plugin/index.js', data: Buffer.from('PLUGIN_V2', 'utf8') },
    ])
    const zipHash = createHash('sha256').update(zipBuf).digest('hex')
    const manifestJson = JSON.stringify({
      schema: 1,
      latest: '0.4.2',
      releasedAt: '2026-12-28',
      notes: '增量更新测试版',
      releaseUrl: 'https://github.com/dddddhxwys/xilian-pet/releases',
      downloadMirrors: ['https://mirror.test/{url}'],
      assets: [
        {
          version: '0.4.2',
          flavor: 'slim-model',
          file: 'xilian-pet-v0.4.2-slim-model.zip',
          size: zipBuf.length,
          sha256: zipHash,
          url: 'https://github.test/v0.4.2/slim.zip',
        },
      ],
    })

    // 1) 静默检查失败 → 状态回到 idle（不弹红错）；手动检查失败 → failed
    const failUpdater = createUpdater({
      rootDir,
      stateDir,
      appVersion: '0.4.1',
      fetchImpl: async () => {
        throw new Error('offline')
      },
    })
    const silentState = await failUpdater.check({ silent: true, sources: ['https://m.test/v.json'] })
    assert.equal(silentState.status, 'idle', '启动静默检查失败不得置为 failed')
    const manualState = await failUpdater.check({ silent: false, sources: ['https://m.test/v.json'] })
    assert.equal(manualState.status, 'failed', '手动检查失败必须如实报告')

    // 2) 正常检查 + 下载（直连失败自动切镜像）+ 解压 + 移交 worker
    const spawned = []
    let quitCalled = false
    const updater = createUpdater({
      rootDir,
      stateDir,
      appVersion: '0.4.1',
      fetchImpl: async (url) => {
        if (url.endsWith('versions.json')) {
          return { ok: true, status: 200, text: async () => manifestJson }
        }
        if (url.startsWith('https://github.test/')) {
          return { ok: false, status: 504 }
        }
        if (url.startsWith('https://mirror.test/')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(zipBuf.length) }),
            body: new ReadableStream({
              start(c) {
                c.enqueue(zipBuf)
                c.close()
              },
            }),
          }
        }
        throw new Error(`unexpected url: ${url}`)
      },
    })

    const checked = await updater.check({ silent: true, sources: ['https://cdn.test/versions.json'] })
    assert.equal(checked.status, 'available')
    assert.equal(checked.latestVersion, '0.4.2')
    assert.equal(checked.canAutoUpdate, true)

    const applied = await updater.downloadAndApply({
      spawnImpl: (exe, args, opts) => {
        spawned.push({ exe, args, opts })
        return { unref() {} }
      },
      quitApp: () => {
        quitCalled = true
      },
    })
    assert.equal(applied.status, 'applying')
    assert.equal(spawned.length, 1, '必须拉起独立 apply-update worker')
    assert.equal(spawned[0].opts.env.ELECTRON_RUN_AS_NODE, '1', 'worker 必须以 ELECTRON_RUN_AS_NODE=1 运行')
    assert.ok(spawned[0].args.includes('--plugin-changed=1'), '检测到插件变动必须透传给 worker')
    assert.ok(existsSync(join(stateDir, 'update-staging', 'apply-update.mjs')), 'worker 脚本必须先复制到暂存区')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(quitCalled, true, '移交 worker 后必须触发退出当前桌宠')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

console.log(`\n${'─'.repeat(56)}`)
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
if (warnings.length > 0) console.log(`插件告警 ${warnings.length} 条：\n  ${warnings.slice(0, 5).join('\n  ')}`)
if (failed > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
console.log('全部通过 ✅')

// ─────────────────────────────────────────────────────────────
/** 建立一条 SSE 连接；一个响应只能 getReader() 一次，故把 reader 与累计缓冲封装起来。 */
async function openSse(url) {
  const ac = new AbortController()
  const res = await fetch(url, { signal: ac.signal })
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  return {
    res,
    close() {
      try {
        reader.cancel()
      } catch {
        /* ignore */
      }
      ac.abort()
    },
    /** 持续读取直到满足条件或超时；返回累计文本 */
    async readUntil(predicate, timeoutMs) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate(buffer)) return buffer
        const remaining = deadline - Date.now()
        const chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
        ])
        if (chunk.timeout) break
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
      }
      return buffer
    },
  }
}
