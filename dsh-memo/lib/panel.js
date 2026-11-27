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
const ui = { mode: 'home', openId: '', confirm: '', query: '', range: 'all', tag: '' }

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
      view: () =>
        ui.mode === 'list'
          ? listView()
          : ui.mode === 'detail'
            ? detailView()
            : ui.mode === 'settings'
              ? settingsView()
              : ui.mode === 'tags'
                ? tagsView()
                : homeView(),
      data: (scope, emit) => {
        emit({ ...readConfig(), newTag: '' })
        return () => {}
      },
      actions: {
        'open-list': () => {
          ui.mode = 'list'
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
          ui.mode = 'home'
          ui.confirm = ''
          return { refresh: true }
        },
        'back-from-settings': () => {
          ui.mode = 'home'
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

function listView() {
  const all = readNotes()
  const alive = all.filter((n) => !n.deleted)
  const days = ui.range === '7d' ? 7 : ui.range === '30d' ? 30 : 0
  const since = days ? Date.now() - days * 86400000 : 0
  const filtered = all.filter((n) => {
    if (ui.query && !matches(n, ui.query)) return false
    if (since && Number(n.ts || 0) < since) return false
    if (ui.tag && !(n.tags || []).includes(ui.tag)) return false
    return true
  })
  const recent = filtered.slice(-30).reverse()
  const items = recent.map((n) => ({
    title: clip(n.text, 40),
    subtitle: `${day(n.ts)}${(n.tags || []).length ? ` · ${n.tags.join('/')}` : ''}${n.deleted ? ' · 已作废' : ''}`,
    icon: n.deleted ? 'archive' : 'note',
    action: { id: 'open-note', args: { id: n.id } },
  }))
  return {
    v: 2,
    type: 'stack',
    title: '记忆本',
    children: [
      { type: 'text', text: `可用 ${alive.length} 条 / 共 ${all.length} 条 · 当前显示 ${filtered.length} 条${ui.tag ? ` · 分类「${ui.tag}」` : ''}${ui.range !== 'all' ? ` · ${ui.range === '7d' ? '近 7 天' : '近 30 天'}` : ''}`, tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: ui.range === 'all' ? '全部时间' : ui.range === '7d' ? '近 7 天' : '近 30 天', action: { id: 'range', args: { next: ui.range === 'all' ? '7d' : ui.range === '7d' ? '30d' : 'all' } } },
          { label: ui.tag ? `分类：${ui.tag}` : '分类：全部', action: 'pick-tag' },
          { label: '清空筛选', action: 'clear-filter' },
        ],
      },
      {
        type: 'form',
        submit: 'search',
        submitLabel: '搜',
        children: [{ type: 'textField', label: '搜索记忆', bind: 'data.query', value: ui.query, placeholder: '关键词，比如 清理 / 中文 / 原生' }],
      },
      items.length
        ? { type: 'list', items }
        : { type: 'emptyState', title: '还是空的', description: '说一句「记住…」，或长按我的回复选「记到记忆本」' },
      {
        type: 'form',
        submit: 'add',
        submitLabel: '记下',
        children: [{ type: 'textField', label: '记一条', bind: 'data.newText', placeholder: '比如：以后插件都先核对加载状态再删' }],
      },
      {
        type: 'actions',
        items: [
          { label: '设置', action: 'open-settings' },
          { label: '导出（复制）', action: 'export' },
        ],
      },
    ],
  }
}

function detailView() {
  const note = findNote(ui.openId)
  if (!note) {
    return {
      v: 2,
      type: 'stack',
      title: '记忆详情',
      children: [
        { type: 'emptyState', title: '这条记忆没了', description: '可能被删除了' },
        { type: 'actions', items: [{ label: '返回列表', action: 'back', style: 'primary' }] },
      ],
    }
  }
  const confirmText =
    ui.confirm === 'forget'
      ? '再点一次「确认作废」才会作废（可随时恢复）'
      : ui.confirm === 'purge'
        ? '再点一次「确认删除」会从文件里抹掉，不可恢复'
        : ''
  const buttons = note.deleted
    ? [
        { label: ui.confirm === 'purge' ? '确认删除' : '彻底删除', action: 'purge' },
        { label: '恢复', action: 'restore', style: 'primary' },
        { label: '返回列表', action: 'back' },
      ]
    : [
        { label: ui.confirm === 'forget' ? '确认作废' : '作废', action: 'forget' },
        { label: ui.confirm === 'purge' ? '确认删除' : '彻底删除', action: 'purge' },
        { label: '返回列表', action: 'back', style: 'primary' },
      ]
  return {
    v: 2,
    type: 'stack',
    title: '记忆详情',
    children: [
      { type: 'text', text: note.text },
      {
        type: 'keyValue',
        items: [
          ['时间', day(note.ts)],
          ['标签', (note.tags || []).join(' / ') || '无'],
          ['别名', (note.aliases || []).join(' / ') || '无（换个说法可能搜不到）'],
          ['状态', note.deleted ? '已作废（不会被注入）' : '正常'],
        ],
      },
      confirmText
        ? { type: 'callout', text: confirmText, tone: 'warn' }
        : { type: 'callout', text: '点下面按钮才会改动这条记忆', tone: 'info' },
      { type: 'actions', items: buttons },
    ],
  }
}

/** 设置视图（合并进同一个面板的第三种状态）。 */
function settingsView() {
  return ({
        v: 2,
        type: 'stack',
        title: '记忆本设置',
        children: [
          { type: 'callout', text: '改完点「保存设置」，下一轮就按新值走，不用重启引擎。', tone: 'info' },
          {
            type: 'form',
            submit: 'save',
            submitLabel: '保存设置',
            children: [
              { type: 'toggle', label: '总开关', bind: 'data.enabled' },
              { type: 'toggle', label: '自动注入（回答前自动翻记忆）', bind: 'data.autoInject' },
              { type: 'stepper', label: '每轮最多注入几条', bind: 'data.recallLimit', min: 1, max: 10, step: 1 },
              { type: 'stepper', label: '注入字数上限', bind: 'data.injectBudget', min: 120, max: 2000, step: 20 },
              { type: 'stepper', label: '最短提问长度', bind: 'data.minQueryChars', min: 1, max: 50, step: 1 },
              { type: 'stepper', label: '自动淡忘天数（0 = 不淡忘）', bind: 'data.expireDays', min: 0, max: 3650, step: 10 },
            ],
          },
          { type: 'actions', items: [{ label: '返回列表', action: 'back-from-settings', style: 'primary' }] },
          {
            type: 'keyValue',
            items: [
              ['版本', `local-memo ${readVersion()} · 内核 ${readNotes().length} 条记忆`],
              ['数据位置', '~/.dsh/memo/notes.jsonl'],
              ['说明', '原文是纯文本，可手改；设置只有这一处，插件详情页里没有表单'],
            ],
          },
        ],
      })
}

/** 分类选择页：现有分类 + 「全部」+ 新建入口。 */
function tagsView() {
  const notes = readNotes().filter((n) => !n.deleted)
  const counts = new Map()
  for (const n of notes) for (const t of n.tags || []) counts.set(t, (counts.get(t) || 0) + 1)
  const items = [{ title: '全部', subtitle: `${notes.length} 条`, action: { id: 'set-tag', args: { tag: '' } } }]
  for (const [tag, n] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    items.push({ title: tag, subtitle: `${n} 条`, action: { id: 'set-tag', args: { tag } } })
  }
  return {
    v: 2,
    type: 'stack',
    title: '按分类筛选',
    children: [
      { type: 'text', text: '分类就是记忆的标签，点一个只看这一类', tone: 'muted' },
      { type: 'list', items },
      { type: 'actions', items: [{ label: '返回列表', action: 'back', style: 'primary' }] },
    ],
  }
}

/** 首页：只有三个入口，不铺列表——插件详情页点开先看到这个。 */
function homeView() {
  const all = readNotes().filter((n) => !n.deleted)
  const tags = new Set()
  for (const n of all) for (const t of n.tags || []) tags.add(t)
  return {
    v: 2,
    type: 'stack',
    title: '记忆本',
    children: [
      { type: 'text', text: `共 ${all.length} 条 · ${tags.size} 个分类`, tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: '记忆列表', action: 'open-list', style: 'primary' },
          { label: '设置', action: 'open-settings' },
        ],
      },
      {
        type: 'list',
        items: [
          { title: '按时间筛选', subtitle: ui.range === 'all' ? '全部时间' : ui.range === '7d' ? '近 7 天' : '近 30 天', action: { id: 'range', args: { next: ui.range === 'all' ? '7d' : ui.range === '7d' ? '30d' : 'all' } } },
          { title: '按分类筛选', subtitle: ui.tag ? `当前：${ui.tag}` : `${tags.size} 个分类`, action: 'pick-tag' },
        ],
      },
      { type: 'text', text: '长按我的回复可以「记到记忆本」；列表里点一条只查看，不会删。', tone: 'muted' },
    ],
  }
}
