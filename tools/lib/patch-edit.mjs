/** DSH profile 编辑。只解析 YAML core，拒绝未知标签，写回前再解析核对数据。 */
import { isDeepStrictEqual } from 'node:util'
import { isMap, isScalar, isSeq, parseDocument } from './yaml-parser.mjs'

export const ROW_ID = 'xilian-pet'

function profile(text) {
  const doc = parseDocument(text, { schema: 'core', logLevel: 'silent' })
  const problem = doc.errors[0] ?? doc.warnings[0]
  if (problem) throw new Error('无法安全解析 cordis.patch.yml：' + problem.message)
  // 空文件和只有注释的文件没有根节点。仅有文档标记时 yaml 会生成空标量。
  const root = doc.contents
  if (root === null || (isScalar(root) && root.value === null && root.source === '' && !root.tag && !root.anchor)) {
    doc.contents = doc.createNode([])
    if (root?.comment) doc.contents.comment = root.comment
    if (root?.commentBefore) doc.contents.commentBefore = root.commentBefore
  }
  if (!isSeq(doc.contents)) throw new Error('cordis.patch.yml 顶层必须是数组')
  for (const block of doc.contents.items) {
    if (!isMap(block)) throw new Error('profile 数组的每一项都必须是映射')
    if (block.has('insert')) {
      const list = block.get('insert')
      if (!isSeq(list) || !list.items.every(isMap)) throw new Error('insert 必须是插件行数组')
    }
  }
  return doc
}

function checked(doc, text) {
  if (!isDeepStrictEqual(doc.toJS(), profile(text).toJS())) {
    throw new Error('配置写回校验失败，已停止修改')
  }
  return text
}

function render(doc, original) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = doc.toString({ lineWidth: 0 }).replaceAll('\n', eol)
  // yaml 2.9 对紧贴 BOM 的块序列会误判首个 "-"，需另起一行。
  const text = bom + (bom && body.startsWith('- ') ? eol : '') + body
  return checked(doc, text)
}

export function looksLikeProfilePatch(text) {
  if (typeof text !== 'string' || !text.trim()) return false
  try {
    profile(text)
    return true
  } catch {
    return false
  }
}

export function looksLikePluginEntryPath(name) {
  if (typeof name !== 'string') return false
  const value = name.trim()
  return /^file:/i.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

// insert 里的项创建插件，顶层同 id 的项只覆盖配置。不要把选择器、注释、路径片段当作挂载。
function locate(doc, id) {
  let mount
  const overrides = []
  for (const block of doc.contents.items) {
    const list = block.get('insert')
    if (!list) {
      if (block.get('id') === id) overrides.push(block)
      continue
    }
    for (const row of list.items) {
      if (row.get('id') !== id) continue
      if (mount) throw new Error('存在重复的插件挂载，请先核对 ' + id)
      if (typeof row.get('name') !== 'string' || !row.get('name').trim()) {
        throw new Error('挂载行缺少有效的 name：' + id)
      }
      mount = { block, list, row }
    }
  }
  return { mount, overrides }
}

export function hasPluginRow(text, rowId = ROW_ID) {
  return Boolean(locate(profile(text), rowId).mount)
}

export function readPluginRowPath(text, rowId = ROW_ID) {
  const doc = profile(text)
  // 未定义的别名要到解析引用时才会报错。即使无需改写，也要在登记前发现。
  doc.toJS()
  const { mount, overrides } = locate(doc, rowId)
  return mount?.row.get('name') ?? overrides.find(row => row.has('name'))?.get('name') ?? null
}

function quoted(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('无效的 YAML 字符串')
  return "'" + value.replaceAll("'", "''") + "'"
}

export function pluginRowSnippet({ rowId = ROW_ID, pluginEntry, config = {} } = {}) {
  if (typeof pluginEntry !== 'string' || !pluginEntry.trim()) throw new Error('pluginEntry 必填')
  const id = /^[a-z][a-z0-9-]*-[a-z0-9-]+$/i.test(rowId) ? rowId : quoted(rowId)
  const lines = ['- insert:', '    - id: ' + id, '      name: ' + quoted(pluginEntry)]
  const entries = Object.entries(config ?? {})
  if (entries.length) lines.push('      config:')
  for (const [key, value] of entries) {
    const field = /^[A-Za-z_]\w*$/.test(key) ? key : quoted(key)
    lines.push('        ' + field + ': ' + (typeof value === 'string' ? quoted(value) : JSON.stringify(value)))
  }
  return lines.join('\n') + '\n'
}

/** 新增时保留现有块，换目录仅替换路径标量，保留审批、主题等所有设置。 */
export function addPluginRow(text, opts = {}) {
  const rowId = opts.rowId ?? ROW_ID
  const doc = profile(text)
  const { mount, overrides } = locate(doc, rowId)
  const old = mount?.row.get('name')
  const next = opts.pluginEntry
  if (mount) {
    if (!looksLikePluginEntryPath(old) || old === next) return { text, changed: false }
    if (!next?.trim()) throw new Error('pluginEntry 必填')
    const targets = [mount.row, ...overrides.filter(o => o.get('name') === old)]
    const names = targets.map(row => row.get('name', true))
    for (const name of names) {
      if (!isScalar(name) || name.anchor) throw new Error('不能安全替换带锚点的插件路径')
      name.value = next
    }
    const updated = names.sort((a, b) => b.range[0] - a.range[0]).reduce((out, node) => {
      const [start, end] = node.range
      return out.slice(0, start) + quoted(next) + out.slice(end)
    }, text)
    return { text: checked(doc, updated), changed: true }
  }
  const snippet = pluginRowSnippet(opts)
  const addition = profile(snippet).contents.items[0]
  const list = doc.contents
  if (overrides.length) {
    list.items.splice(list.items.indexOf(overrides[0]), 0, addition)
  } else if (list.items.length && !list.flow && !doc.directives.docEnd && text[list.range[0]] === '-' &&
             (list.range[0] === 0 || text[list.range[0] - 1] === '\n')) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    list.items.push(addition)
    const updated = text + (text.endsWith('\n') ? eol : eol + eol) + snippet.replaceAll('\n', eol)
    return { text: checked(doc, updated), changed: true }
  } else {
    list.items.push(addition)
  }
  list.flow = false
  return { text: render(doc, text), changed: true }
}

/** 仅移除匹配的手写挂载。迁移至 bundle 时把用户设置转为按 id 应用的覆盖项。 */
export function removePluginRow(text, rowId = ROW_ID, bundleName = null) {
  const doc = profile(text)
  // 官方安装没有 insert 可追加，需显式写回上面补出的空数组。已有 [] 保持原文。
  if (bundleName && !doc.contents.range) return { text: render(doc, text), changed: true, removed: 0 }
  const { mount, overrides } = locate(doc, rowId)
  if (!mount || !looksLikePluginEntryPath(mount.row.get('name'))) return { text, changed: false, removed: 0 }
  const { block, list, row } = mount
  const blocks = doc.contents.items
  const at = blocks.indexOf(block)
  list.items.splice(list.items.indexOf(row), 1)
  if (list.items.length === 0) {
    if (block.commentBefore) doc.commentBefore = [doc.commentBefore, block.commentBefore].filter(Boolean).join('\n')
    blocks.splice(at, 1)
  }
  if (bundleName) {
    for (const override of overrides) {
      if (override.get('name') === row.get('name')) override.set('name', bundleName)
    }
    // 选择器的 name 必须与 bundle 一致。不要把旧磁盘路径带到新的覆盖项里。
    if (row.items.length > 2) {
      row.set('name', bundleName)
      blocks.splice(at + Number(list.items.length > 0), 0, row)
    }
  }
  return { text: render(doc, text), changed: true, removed: 1 }
}
