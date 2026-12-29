/**
 * 最小零依赖 ZIP 解压器（与 tools/lib/zip-writer.mjs 配对）。
 *
 * 为什么自己写而不用 PowerShell Expand-Archive：
 *   1. 不受 ExecutionPolicy、GBK 编码、中文路径、沙箱子进程管道限制；
 *   2. 严格逐条做 CRC32 校验 + 路径穿越拦截（拒绝 `../`、盘符、绝对路径）；
 *   3. 纯函数可完全离线自测与变异测试。
 *
 * 支持标准 ZIP（STORE=0 / DEFLATE=8、UTF-8 文件名、可选剥离单层顶目录）；
 * 不支持加密包与 ZIP64（本项目的 slim-model 更新包约 4.5 MB，远小于 4 GB）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c
  }
  return table
})()

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 校验并规范化 ZIP 条目路径。
 * 任何绝对路径、盘符、NUL 字节、或包含 `..` 的路径穿越一律抛错。
 * @returns {{ normalized: string, isDir: boolean }}
 */
export function sanitizeZipEntryPath(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('ZIP 条目路径为空')
  }
  if (rawName.includes('\0')) {
    throw new Error(`ZIP 条目路径含非法空字节：${JSON.stringify(rawName)}`)
  }
  const unified = rawName.replaceAll('\\', '/')
  const isDir = unified.endsWith('/')
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new Error(`ZIP 条目包含绝对路径或盘符（已拒绝）：${rawName}`)
  }
  const segments = unified.split('/').filter((seg) => seg !== '' && seg !== '.')
  for (const seg of segments) {
    if (seg === '..' || /^[A-Za-z]:/.test(seg)) {
      throw new Error(`ZIP 条目包含路径穿越（已拒绝）：${rawName}`)
    }
  }
  if (segments.length === 0) {
    if (isDir) return { normalized: '', isDir: true }
    throw new Error(`ZIP 条目路径无效：${rawName}`)
  }
  return { normalized: segments.join('/'), isDir }
}

/** 从末尾向前定位 EOCD（兼容最多 65535 字节的 ZIP 注释） */
function findEocd(buf) {
  if (buf.length < 22) throw new Error('ZIP 文件过短（不足 22 字节）')
  const minOffset = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) return i
    }
  }
  throw new Error('找不到 ZIP 结尾记录（EOCD），文件可能已损坏')
}

/**
 * 解析 ZIP Buffer，返回所有条目（含目录与解压后的文件 Buffer）。
 * 每条文件都会验证大小与 CRC32，校验失败直接抛错。
 * @param {Buffer} buf
 * @returns {{ name: string, isDir: boolean, data: Buffer }[]}
 */
export function readZipBuffer(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  const eocdOffset = findEocd(buf)
  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP 中央目录越界，文件可能已截断')
  }

  const entries = []
  let pos = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error(`ZIP 中央目录第 ${i} 条记录损坏`)
    }
    const flags = buf.readUInt16LE(pos + 8)
    if ((flags & 0x0001) !== 0) {
      throw new Error('不支持加密的 ZIP 更新包')
    }
    const method = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    const { normalized, isDir } = sanitizeZipEntryPath(rawName)
    if (normalized === '') continue

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new Error(`ZIP 本地文件头损坏：${normalized}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目数据越界：${normalized}`)
    }

    if (isDir) {
      entries.push({ name: normalized, isDir: true, data: Buffer.alloc(0) })
      continue
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let raw
    if (method === 0) {
      raw = Buffer.from(compressed)
    } else if (method === 8) {
      raw = inflateRawSync(compressed)
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 method=${method}（条目：${normalized}）`)
    }

    if (raw.length !== uncompSize) {
      throw new Error(`ZIP 条目解压长度不符（${normalized}：期望 ${uncompSize}，实际 ${raw.length}）`)
    }
    const actualCrc = crc32(raw)
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP 条目 CRC32 校验失败（${normalized}：期望 ${expectedCrc.toString(16)}，实际 ${actualCrc.toString(16)}）`,
      )
    }
    entries.push({ name: normalized, isDir: false, data: raw })
  }

  return entries
}

/**
 * 若所有非空条目都共享同一个顶层目录（如 `xilian-pet-v0.4.1-slim-model-.../`），
 * 返回该前缀（含 `/`），否则返回空串。
 */
function detectSingleTopDir(entries) {
  let shared = null
  for (const e of entries) {
    const slash = e.name.indexOf('/')
    if (slash === -1) {
      if (!e.isDir) return ''
      if (shared === null) shared = e.name
      else if (shared !== e.name) return ''
    } else {
      const top = e.name.slice(0, slash)
      if (shared === null) shared = top
      else if (shared !== top) return ''
    }
  }
  return shared ? `${shared}/` : ''
}

/**
 * 将 ZIP Buffer 解压到目标目录。
 * @param {Buffer} buf
 * @param {string} destDir
 * @param {{ stripTopDir?: boolean }} [options]
 * @returns {{ files: string[], strippedPrefix: string }}
 */
export function extractZipBuffer(buf, destDir, options = {}) {
  const stripTopDir = options.stripTopDir !== false
  const entries = readZipBuffer(buf)
  const prefix = stripTopDir ? detectSingleTopDir(entries) : ''
  const absDest = resolve(destDir)
  mkdirSync(absDest, { recursive: true })

  const files = []
  for (const entry of entries) {
    let rel = entry.name
    if (prefix) {
      if (rel === prefix.slice(0, -1)) continue
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length)
    }
    if (!rel) continue

    const target = resolve(absDest, rel)
    if (target !== absDest && !target.startsWith(absDest + sep)) {
      throw new Error(`解压目标越界（已拒绝）：${entry.name}`)
    }

    if (entry.isDir) {
      mkdirSync(target, { recursive: true })
    } else {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, entry.data)
      files.push(rel)
    }
  }

  return { files, strippedPrefix: prefix }
}

/** 从磁盘路径解压 ZIP 文件 */
export function extractZipFile(zipPath, destDir, options = {}) {
  return extractZipBuffer(readFileSync(zipPath), destDir, options)
}
