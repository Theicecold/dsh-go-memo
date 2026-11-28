// 记忆本的原生界面（dsh-go App 内面板）。
// v0.10.0 起并进主包：由 lib/index.js 的 apply() 调用 installPanel(ctx)，
// 包名与插件条目只剩一个 dsh-memo。
//
// 与 Cordis 侧的 dsh-memo 共用同一本账：
//   $DSH_HOME/memo/notes.jsonl   一行一条
//   $DSH_HOME/memo/config.json   设置面板写的那份（Cordis 侧每轮现读）
//
// 两条硬规矩：
//   1. **点一下永远不会造成破坏。** 列表点按只切到详情；作废/删除都要再点一次确认。
//   2. **不跨面板跳转。** 列表和详情是同一个面板的两种状态（mode），
//      v0.1.0 用 `open: 'panel:detail'` 在真机上没跳过去，所以改成内部切状态。
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_CONFIG = {
  enabled: true,
  autoInject: true,
  recallLimit: 4,
  injectBudget: 520,
  minQueryChars: 6,
  expireDays: 0,
}

const BOUNDS = {
  recallLimit: [1, 10],
  injectBudget: [120, 2000],
  minQueryChars: [1, 50],
  expireDays: [0, 3650],
}

/** 面板内部状态（进程内存，不落盘）。 */
const ui = { entered: false, tab: 'tree', cat: '', openId: '', confirm: '', query: '', range: 'all' }

/** 版本从本包 package.json 读，别再硬编码（曾被写死成 0.2.1，跟实际版本对不上）。 */
function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

const memoDir = () =>
  path.join(process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh'), 'memo')
const noteFile = () => path.join(memoDir(), 'notes.jsonl')

function readNotes() {
  let raw = ''
  try {
    raw = fs.readFileSync(noteFile(), 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const n = JSON.parse(s)
      if (n && typeof n.text === 'string') out.push(n)
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

function writeNotes(list) {
  fs.mkdirSync(memoDir(), { recursive: true })
  const tmp = `${noteFile()}.tmp`
  fs.writeFileSync(tmp, list.map((n) => JSON.stringify(n)).join('\n') + '\n')
  fs.renameSync(tmp, noteFile())
}

function readConfig() {
  let file = {}
  try {
    file = JSON.parse(fs.readFileSync(path.join(memoDir(), 'config.json'), 'utf8'))
  } catch {
    file = {}
  }
  const merged = { ...DEFAULT_CONFIG, ...file }
  const out = { enabled: merged.enabled !== false, autoInject: merged.autoInject !== false }
  for (const [key, [lo, hi]] of Object.entries(BOUNDS)) {
    const n = Number(merged[key])
    out[key] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : DEFAULT_CONFIG[key]
  }
  return out
}

function writeConfig(next) {
  const merged = { ...readConfig() }
  if ('enabled' in next) merged.enabled = next.enabled !== false
  if ('autoInject' in next) merged.autoInject = next.autoInject !== false
  for (const [key, [lo, hi]] of Object.entries(BOUNDS)) {
    if (!(key in next)) continue
    const n = Number(next[key])
    if (Number.isFinite(n)) merged[key] = Math.min(hi, Math.max(lo, Math.floor(n)))
  }
  fs.mkdirSync(memoDir(), { recursive: true })
  fs.writeFileSync(path.join(memoDir(), 'config.json'), JSON.stringify(merged, null, 2) + '\n')
  return merged
}

function addNote(text, tags) {
  const body = String(text || '').trim().slice(0, 2000)
  if (!body) return null
  const key = body.replace(/\s+/g, '')
  const dup = readNotes().find((n) => !n.deleted && String(n.text || '').replace(/\s+/g, '') === key)
  if (dup) return { ...dup, duplicate: true }
  const note = {
    id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    text: String(text || '').trim(),
    tags: (tags || []).filter(Boolean).slice(0, 8),
    session: '',
    deleted: false,
  }
  fs.mkdirSync(memoDir(), { recursive: true })
  fs.appendFileSync(noteFile(), JSON.stringify(note) + '\n')
  return note
}

/** 作废/恢复：只改标记，原文永远在。 */
function setDeleted(id, deleted) {
  const list = readNotes()
  let hit = null
  for (const n of list) if (n.id === id) { n.deleted = !!deleted; hit = n }
  if (!hit) return null
  writeNotes(list)
  return hit
}

/** 彻底删除：从文件里真的抹掉（有二次确认才允许到这里）。 */
function purgeNote(id) {
  const list = readNotes()
  const next = list.filter((n) => n.id !== id)
  if (next.length === list.length) return null
  writeNotes(next)
  return true
}

const findNote = (id) => readNotes().find((n) => n.id === id) || null

/** 与内核 dsh-memo/lib/store.js 同一套口径：中文 2-gram + 英文词，正文/标签/别名都参与。 */
function tokens(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w)
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ')
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue
    if (seg.length === 1) out.add(seg)
    for (let i = 0; i + 2 <= seg.length; i += 1) out.add(seg.slice(i, i + 2))
  }
  return out
}

function matches(note, query) {
  const q = tokens(query)
  if (q.size === 0) return true
  const t = tokens(`${note.text || ''} ${(note.tags || []).join(' ')} ${(note.aliases || []).join(' ')}`)
  const shared = [...q].filter((x) => t.has(x))
  return shared.length >= 2 || shared.some((x) => x.length >= 2)
}
const day = (ts) => {
  const d = new Date(ts)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const argId = (event) => event?.value?.id || event?.args?.id || ''
function formValues(event) {
  const v = event?.value
  if (v && typeof v === 'object') {
    if ('value' in v && Object.keys(v).length === 1) return v.value
    return v
  }
  return {}
}

export function installPanel(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // ── 只有一个面板：列表 / 详情 / 设置 三种状态 ──────────────
    // ── 记忆本：一个面板，列表 / 详情两种状态 ──────────────────
    ctx.dshGo.panel('memo', {
      view: () => {
        try {
          return rootView()
        } catch (error) {
          return {
            v: 2,
            type: 'stack',
            title: '记忆本',
            children: [
              { type: 'callout', text: `这一页画不出来：${String(error?.message || error).slice(0, 80)}`, tone: 'bad' },
              { type: 'actions', items: [{ label: '回目录', action: 'exit' }] },
            ],
          }
        }
      },
      data: (scope, emit) => {
        emit({ ...readConfig(), newTag: '' })
        return () => {}
      },
      actions: {
        enter: () => {
          ui.entered = true
          ui.tab = 'tree'
          return { refresh: true }
        },
        exit: () => {
          ui.entered = false
          ui.cat = ''
          ui.openId = ''
          return { refresh: true }
        },
        'set-tab': (scope, event) => {
          const t = String(event?.value?.tab || 'tree')
          ui.tab = ['tree', 'graph', 'settings'].includes(t) ? t : 'tree'
          ui.openId = ''
          return { refresh: true }
        },
        'open-cat': (scope, event) => {
          ui.cat = String(event?.value?.cat || '')
          return { refresh: true }
        },
        'back-cat': () => {
          ui.cat = ''
          return { refresh: true }
        },
        range: (scope, event) => {
          const next = event?.value?.next || 'all'
          ui.range = ['all', '7d', '30d'].includes(next) ? next : 'all'
          return { refresh: true }
        },
        'pick-tag': () => {
          ui.mode = 'tags'
          return { refresh: true }
        },
        'set-tag': (scope, event) => {
          ui.tag = String(event?.value?.tag || '')
          ui.mode = 'list'
          return { refresh: true }
        },
        'clear-filter': () => {
          ui.range = 'all'
          ui.tag = ''
          ui.query = ''
          return { refresh: true }
        },
        'add-tag': (scope, event) => {
          const v = formValues(event)
          const tag = String(v?.newTag ?? v?.value ?? '').trim().slice(0, 12)
          if (!tag) return { toast: '先写分类名' }
          const note = findNote(ui.openId)
          if (!note) return { toast: '这条记忆找不到了' }
          const list = readNotes()
          const target = list.find((n) => n.id === note.id)
          target.tags = [...new Set([...(target.tags || []), tag])].slice(0, 8)
          writeNotes(list)
          return { toast: `已归入「${tag}」`, refresh: true }
        },
        'open-settings': () => {
          ui.mode = 'settings'
          ui.confirm = ''
          return { refresh: true }
        },
        save: (scope, event) => {
          const next = writeConfig(formValues(event))
          return { toast: `已保存 · 每轮 ${next.recallLimit} 条`, refresh: true }
        },
        // 列表：点一条 → 切到详情（不写盘）
        'open-note': (scope, event) => {
          const id = argId(event)
          if (!id || !findNote(id)) return { toast: '这条记忆找不到了' }
          ui.mode = 'detail'
          ui.openId = id
          ui.confirm = ''
          return { refresh: true }
        },
        back: () => {
          ui.openId = ''
          ui.confirm = ''
          return { refresh: true }
        },
        'back-from-settings': () => {
          ui.tab = 'tree'
          return { refresh: true }
        },
        // 作废：第一次只进确认态
        forget: () => {
          const note = findNote(ui.openId)
          if (!note) return { toast: '这条记忆找不到了' }
          if (ui.confirm !== 'forget') {
            ui.confirm = 'forget'
            return { toast: '再点一次「确认作废」', refresh: true }
          }
          ui.confirm = ''
          setDeleted(note.id, true)
          return { toast: '已作废（可恢复，不再被注入）', refresh: true }
        },
        restore: () => {
          const note = findNote(ui.openId)
          if (!note) return { toast: '这条记忆找不到了' }
          setDeleted(note.id, false)
          ui.confirm = ''
          return { toast: '已恢复', refresh: true }
        },
        // 彻底删除：同样两步
        purge: () => {
          const note = findNote(ui.openId)
          if (!note) return { toast: '这条记忆找不到了' }
          if (ui.confirm !== 'purge') {
            ui.confirm = 'purge'
            return { toast: '再点一次「确认删除」（不可恢复）', refresh: true }
          }
          purgeNote(note.id)
          ui.mode = 'list'
          ui.confirm = ''
          return { toast: '已彻底删除', refresh: true }
        },
        search: (scope, event) => {
          const v = formValues(event)
          ui.query = String(v?.query ?? v?.value ?? '').trim()
          return { refresh: true }
        },
        'clear-search': () => {
          ui.query = ''
          return { refresh: true }
        },
        add: (scope, event) => {
          const v = formValues(event)
          const text = String(v?.newText ?? v?.value ?? '').trim()
          if (!text) return { toast: '先写点什么' }
          const note = addNote(text, [])
          if (!note) return { toast: '没写进去' }
          return note.duplicate ? { toast: '已经有这条了', refresh: true } : { toast: '已记下', refresh: true }
        },
        export: () => {
          const raw = readNotes().filter((n) => !n.deleted).map((n) => JSON.stringify(n)).join('\n')
          if (!raw) return { toast: '记忆本是空的' }
          return { copy: raw.length > 8000 ? `${raw.slice(0, 7990)}\n…` : raw, toast: `已复制 ${raw.split('\n').length} 条` }
        },
      },
    })

    // ── 长按我的回复 → 记到记忆本（不是胶囊） ──────────────────
    ctx.dshGo.on('save-message', (scope) => {
      const text = String(scope?.message || '').trim()
      if (!text) return { toast: '这条消息没有可保存的文字' }
      if (!addNote(clip(text, 400), ['回复'])) return { toast: '保存失败：内容为空' }
      return { toast: `已记入记忆本（共 ${readNotes().filter((n) => !n.deleted).length} 条）` }
    })
  })
}


/** 顶部三个页签：目录 / 图谱 / 设置。 */
function tabBar() {
  const mk = (id, label) => ({ label: ui.tab === id ? `· ${label}` : label, action: { id: 'set-tab', args: { tab: id } } })
  return { type: 'actions', items: [mk('tree', '目录'), mk('graph', '图谱'), mk('settings', '设置')] }
}

function rootView() {
  // 插件详情页里只占一行；点进来才展开三页签（避免详情页被一屏列表糊住）
  if (!ui.entered) {
    const all = readNotes().filter((n) => !n.deleted)
    const tags = new Set()
    for (const n of all) for (const t of n.tags || []) tags.add(t)
    return {
      v: 2,
      type: 'stack',
      children: [
        {
          type: 'list',
          items: [{ title: '记忆与筛选', subtitle: `${all.length} 条 · ${tags.size} 个分类`, icon: 'note', action: 'enter' }],
        },
      ],
    }
  }
  if (ui.openId) return detailView()
  const body = ui.tab === 'graph' ? graphView() : ui.tab === 'settings' ? settingsView() : treeView()
  return { v: 2, type: 'stack', title: '记忆本', children: [tabBar(), body] }
}

const dayStr = (ts) => {
  const d = new Date(ts)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function inRange(note) {
  const days = ui.range === '7d' ? 7 : ui.range === '30d' ? 30 : 0
  if (!days) return true
  return Number(note.ts || 0) >= Date.now() - days * 86400000
}

/** 目录：分类 → 条目（文件夹式下钻）。 */
function treeView() {
  const all = readNotes().filter((n) => !n.deleted)
  const rangeHint = ui.range === 'all' ? '全部时间' : ui.range === '7d' ? '近 7 天' : '近 30 天'
  const rangeButton = {
    type: 'actions',
    items: [
      { label: `时间：${rangeHint}`, action: { id: 'range', args: { next: ui.range === 'all' ? '7d' : ui.range === '7d' ? '30d' : 'all' } } },
      ...(ui.cat ? [{ label: '返回分类', action: 'back-cat' }] : []),
    ],
  }

  if (!ui.cat) {
    const counts = new Map()
    let untagged = 0
    for (const n of all) {
      if (!inRange(n)) continue
      const tags = n.tags || []
      if (tags.length === 0) untagged += 1
      for (const t of tags) counts.set(t, (counts.get(t) || 0) + 1)
    }
    const items = []
    if (untagged) items.push({ title: '未分类', subtitle: `${untagged} 条`, icon: 'folder', action: { id: 'open-cat', args: { cat: '__none' } } })
    for (const [tag, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      items.push({ title: tag, subtitle: `${n} 条`, icon: 'folder', action: { id: 'open-cat', args: { cat: tag } } })
    }
    return {
      v: 2,
      type: 'stack',
      children: [
        rangeButton,
        items.length ? { type: 'list', items } : { type: 'emptyState', title: '还没有记忆', description: '说「记住…」或长按回复「记到记忆本」' },
        { type: 'text', text: '点分类进入下一层；点条目看详情，不会删。', tone: 'muted' },
      ],
    }
  }

  const list = all.filter((n) => (ui.cat === '__none' ? (n.tags || []).length === 0 : (n.tags || []).includes(ui.cat)) && inRange(n))
  const items = list.slice(-40).reverse().map((n) => ({
    title: String(n.text).slice(0, 42),
    subtitle: `${dayStr(n.ts)}${(n.tags || []).length ? ` · ${n.tags.join('/')}` : ''}`,
    icon: 'note',
    action: { id: 'open-note', args: { id: n.id } },
  }))
  return {
    v: 2,
    type: 'stack',
    children: [
      rangeButton,
      { type: 'text', text: `${ui.cat === '__none' ? '未分类' : ui.cat}：${list.length} 条`, tone: 'muted' },
      items.length ? { type: 'list', items } : { type: 'emptyState', title: '这一层是空的' },
    ],
  }
}

/** 图谱：SVG 关系图 + 邻接表（App 没有力导向组件，静态图 + 表格兜底）。 */
function graphView() {
  const notes = readNotes().filter((n) => !n.deleted)
  const edges = readEdges()
  if (edges.length === 0) {
    return {
      v: 2,
      type: 'stack',
      children: [
        { type: 'callout', text: '还没有关系边。让我用 memo_link 连几条，这里就会出图。', tone: 'info' },
        { type: 'text', text: '关系类型只有 5 种：depends / conflicts / refines / synonym / same-topic。', tone: 'muted' },
      ],
    }
  }
  const byId = new Map(notes.map((n) => [n.id, n]))
  const nodes = [...new Set(edges.flatMap((e) => [e.src, e.dst]))].filter((id) => byId.has(id)).slice(0, 14)
  const idx = new Map(nodes.map((id, i) => [id, i]))
  const R = 46
  const cx = 160
  const cy = 160
  const pos = nodes.map((id, i) => {
    const a = (Math.PI * 2 * i) / Math.max(1, nodes.length) - Math.PI / 2
    return { id, x: cx + R * Math.cos(a) * 2.2, y: cy + R * Math.sin(a) * 2.2 }
  })
  const label = (id) => (byId.get(id)?.text || '').replace(/[<>&]/g, '').slice(0, 6)
  const lines = edges
    .filter((e) => idx.has(e.src) && idx.has(e.dst))
    .map((e) => {
      const a = pos[idx.get(e.src)]
      const b = pos[idx.get(e.dst)]
      return `<line x1="${a.x.toFixed(0)}" y1="${a.y.toFixed(0)}" x2="${b.x.toFixed(0)}" y2="${b.y.toFixed(0)}" stroke="#7aa2f7" stroke-width="1.2" opacity="0.75"/>`
    })
    .join('')
  const dots = pos
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(0)}" cy="${p.y.toFixed(0)}" r="16" fill="#2b3550" stroke="#7aa2f7"/><text x="${p.x.toFixed(0)}" y="${(p.y + 4).toFixed(0)}" font-size="9" fill="#dfe3ea" text-anchor="middle">${label(p.id)}</text>`,
    )
    .join('')
  const rows = edges
    .filter((e) => byId.has(e.src) && byId.has(e.dst))
    .slice(0, 20)
    .map((e) => [String(byId.get(e.src).text).slice(0, 12), e.rel, String(byId.get(e.dst).text).slice(0, 12)])

  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `${nodes.length} 个节点 · ${edges.length} 条边（静态图，交互看下表）`, tone: 'muted' },
      {
        type: 'list',
        items: nodes.slice(0, 8).map((id) => ({
          title: String(byId.get(id).text).slice(0, 28),
          subtitle: `${edges.filter((e) => e.src === id || e.dst === id).length} 条关系`,
        })),
      },
      rows.length ? { type: 'table', columns: ['起点', '关系', '终点'], rows } : { type: 'emptyState', title: '没有可显示的关系' },
    ],
  }
}

function readEdges() {
  try {
    const raw = fs.readFileSync(path.join(memoDir(), 'edges.jsonl'), 'utf8')
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter((e) => e && e.src && e.dst && e.rel)
  } catch {
    return []
  }
}
