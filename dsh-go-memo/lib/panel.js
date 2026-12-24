// 记忆本的原生面板（dsh-go App 内）—— 四个顶层视图：看 / 找 / 回 / 理。
// 由 lib/index.js 的 apply() 调用 installPanel(ctx)。
//
// 信息架构（2026-11 重构，对应 docs/UX-AUDIT.md 的第二版）：
//   看  默认视图：一行统计 + 最近 5 条 + 底部一级入口（搜索去「找」）
//   找  搜索 + 时间/分类/来源筛选 + 结果列表（原来藏在「浏览记忆 → 搜索」里）
//   回  回顾（第四层视图，2026-11 补）：按月时间轴 / 随机重温 / 这一年
//   理  分类管理 / 查重 / 回收站 / 导出 / 这次用到的记忆，低频操作全收在这里
//
// 「回顾」为什么必须单独有一层：搜索解决的是「我知道我要找什么」，而真实需求里
// 一大半是「我们上个月聊过什么」「她最近提过哪些不舒服」——这类问题没有关键词，
// 只有范围。三个视图（最近 5 条 / 搜索 / 整理）里没有任何一个能翻得动 345 条，
// 所以时间轴是补这个洞的，随机重温是补「连问题都想不起来」的那个洞。
// 这一层纯读：不删、不改、不写，列表项全都点得开（能点进去看全文）。
//
// 详情页多一层「改这条」（2026-11）：用户发现记忆记错了，自己也改得了，
// 不用绕回对话里让 AI 调工具。改走 store.updateNote——写新版、旧版留档标
// supersededBy，所以详情页必须把「旧版去哪了」写明白，否则没人敢改第二次。
//
// 三条规矩：
//   ① 顶层只有 4 个视图；任何一条记忆最多三次点按就到（视图 → 时间轴月份 → 条目 → 详情）
//   ② 覆盖率 > 50% 的标签是「来源」（测试来源 / 微信这类），只当筛选器，不进分类列表
//   ③ 主操作（记一条 / 换视图）排在视图最后，落在大拇指够得到的那半屏
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { semanticStatus, dropSemanticCache, recallSemantic } from './semantic.mjs'
import { loadCards } from './cards.mjs'
import { findContradictions } from './contradictions.mjs'
import { readCandidates, setCandidateState, acceptCandidate, readApiTest, runApiTest } from './extractor.mjs'
// 改正文必须走 store.updateNote：它是「写新版 + 给旧版打 supersededBy」这一整套，
// 面板自己手写一份就成了第二套真相，以后两边规则迟早分叉。
// 搜索历史同理：记与读都走 store，面板只管把它画出来——
// 搜索词不是记忆，不进 notes.jsonl、不进检索、也不该由面板另存一份。
import { addNote, setDeleted, purgeNote, addTags, removeTag, mergeTags, deleteTag, setKind, noteKind, updateNote, pinNote, recordSearch, readSearchHistory, clearSearchHistory, exportDir, noteIndexText, verifyNotes, backupStatus, notesLockStatus, memoRoot, readLastInject } from './store.js'
import { loadConfig, saveConfigFile } from './config.js'
import { exportBackup, importBackup } from '../scripts/backup-export.mjs'

const memoDir = () => path.join(process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh'), 'memo')
const dayStr = (ts) => {
  const d = new Date(Number(ts) || Date.now())
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function fileSize(name) {
  try {
    const b = fs.statSync(path.join(memoDir(), name)).size
    return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`
  } catch {
    return '—'
  }
}

const REL_ZH = { depends: '前提', refines: '相关', 'same-topic': '相关', synonym: '相关', conflicts: '冲突' }

// 一个标签覆盖超过这个比例的条目，就算「来源」而不是「分类」
const SOURCE_RATIO = 0.5
// 条数太少时比例没有意义，不做来源判定
const SOURCE_MIN_TOTAL = 4
const RECENT = 5 // 「记忆」页里最多列几条
// 一页 12 条：列表短一点，底部那条「记一条 / 换视图」就不用翻太远
const PAGE = 12
// 「记一条」的最短长度。面板和工具层各有一处门槛，挪成常量免得以后改一处漏一处。
const MIN_NOTE_CHARS = 4
// 面板表单提交走 App 的 4KiB request.value 上限，中文一条 1000 字约 3KB；
// 更长的正文请走 memo_update，否则会在 App 侧被拒绝/截断。
const EDIT_MAX_CHARS = 1000

// 四个顶层视图：id 决定 action 名（open-see / open-find / open-again / open-tidy）
// tab 文案的教训：原来是「看 / 找 / 理」三个单字，用户直接说看不懂是哪一页。
// 单字在图标旁边看着干净，但它没告诉你「这一页能干什么」——标签的职责就是回答这个。
// 「回顾」排在搜索后面：先「我记得要找什么」（搜索），再「我什么都想不起来」（翻）。
// 四个按钮都是两个字的词，底部那一行正好是「记一条 + 另外三个」，不挤；
// 图标也各有区分度：list / search / history / archive。
const TABS = [
  ['see', '记忆', 'list'],
  ['find', '搜索', 'search'],
  ['again', '回顾', 'history'],
  ['tidy', '整理', 'archive'],
]

// 回顾页自己那三个子页：id 就是 ui.sub，'' = 默认的时间轴。
// 为什么把子页做成顶部三个按钮而不是再开一层视图：它们是同一个问题的三种看法，
// 用户会来回切（「上个月」→ 想不起关键词 → 切随机），不该每次返回上一页。
const AGAIN = [
  ['', '时间轴', 'clock'],
  ['random', '随机重温', 'sparkle'],
  ['year', '这一年', 'chart'],
]

// edit    —— 正在改哪一条的正文（存 id，空 = 不在改）。跟 openId 分开，是因为
//            「看这条」和「改这条」是两个页面，同一个 openId 下要能切前置/后置。
// notice  —— 刚改完那条的一次性提示 { id, text }。用 id 配对，翻到别的条目就不显示，
//            免得「已改好」的牌子跟着用户跑到别人的详情页上。
// month   —— 时间轴上点开的是哪个月（'' = 还没点）。它跟 sub 分开：page-back 从详情
//            退回时要保留 sub='month' 才回得到这个月，所以 month 不能跟着 go() 一起清。
// seed    —— 随机重温这一批的种子。抽签必须确定：否则点进某条看完全文再返回，
//            页面重画就换了一批，「刚看到的那条」再也找不回来。
// ro      —— 从回顾页点开的详情是只读的。回顾是「翻旧账」，不是「改旧账」。
// trashGroup —— 回收站里点开的是哪一组（空 = 还在分组总览）。跟 month 一样不跟
//            go() 走：从某条的详情返回时要回得到这一组，而不是一路退回整理页。
// bulk    —— 待确认的批量加标签 { tag, ids }。ids 是「按下按钮那一刻」的快照：
//            确认页上的「将对 N 条生效」必须和真正会改动的那批完全一致，
//            中途数据变了就宁可让用户重来，不能悄悄多改几条。空 = 没有待确认的批量操作。
const UI_DEFAULTS = { sessionId: '', tab: 'see', sub: '', src: 'all', query: '', range: 'all', cat: '', openId: '', confirm: '', page: 0, edit: '', notice: null, dupPair: null, month: '', seed: 1, ro: false, trashGroup: '', bulk: null, candId: '', candText: '', semanticQuery: '', semanticResultText: '', conflictKey: '', backupFile: '', tagFrom: '', tagTo: '', tagDelete: '' }
const ui = { ...UI_DEFAULTS }

/** 长按保存后把面板定位到刚保存/已存在的那条详情，让用户当场看到到底存了什么。 */
function focusSavedNote(id) {
  Object.assign(ui, {
    tab: 'see', sub: '', src: 'all', query: '', range: 'all', cat: '', openId: id,
    confirm: '', page: 0, edit: '', notice: null, dupPair: null, month: '', seed: 1,
    ro: false, trashGroup: '', bulk: null, candId: '',
  })
  supportPending = false
}

/** 判「有没有改」用：忽略空白差异，避免只多打一个空格就生成一条历史版本。 */
const sameText = (a, b) => String(a || '').replace(/\s+/g, '') === String(b || '').replace(/\s+/g, '')

/** 长按菜单传来的正文按协议是字符串；同时兼容旧版对象形状，别把入口做成摆设。 */
const messageText = (scope) => {
  const m = scope?.message
  return String((typeof m === 'string' ? m : m?.text) ?? scope?.text ?? '').trim()
}

/** 把面板表单里的标签串拆成数组（中英文逗号都认）。 */
const splitTagsInput = (value) =>
  String(value || '')
    .split(/[,，]/)
    .map((s) => s.trim().slice(0, 12))
    .filter(Boolean)
    .slice(0, 8)

// 面板只保留「读」的实现（渲染要同步，读全量最快）；所有写操作一律走 store。
//
// 2026-11-29 修：原来这里还有一套 writeNotes / addNote / setDeleted / purge 的本地实现，
// 直接 fs.writeFileSync 覆盖 notes.jsonl —— 不拿锁、不备份、不是原子写。
// 和引擎并发时是标准 read-modify-write 丢更新（完整性测试的无锁对照组 100 条丢 50 条），
// 「永久删除」写一半断电还能把整个文件截断。现在写入口只有一个：store.js。
function readNotes() {
  try {
    return fs
      .readFileSync(path.join(memoDir(), 'notes.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function readEdges() {
  try {
    return fs
      .readFileSync(path.join(memoDir(), 'edges.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter((e) => e && e.src && e.dst)
  } catch {
    return []
  }
}

function readHits() {
  try {
    return JSON.parse(fs.readFileSync(path.join(memoDir(), 'hits.json'), 'utf8')) || {}
  } catch {
    return {}
  }
}

/**
 * 面板写一条：走 store.addNote。
 * 判重、2000 字截断、原子追加 + fsync、重建 INDEX.md 都在那一层，
 * 面板只负责把结果翻成人话。
 */
function saveNewNote(text, options = {}) {
  return addNote(
    {
      text,
      tags: options.tags || [],
      ...(options.kind === 'event' || options.kind === 'fact' ? { kind: options.kind } : {}),
      ...(options.session ? { session: String(options.session) } : {}),
      ...(options.evidence ? { evidence: String(options.evidence).slice(0, 200) } : {}),
    },
    process.env,
  )
}

function findNote(id) {
  return readNotes().find((n) => n.id === id)
}

// ── 取数与切分 ──────────────────────────────────────────

/** 所有活着的记忆，新的在前。 */
/**
 * 排序用的时间：优先事件发生时间 eTs，没有就退回写入时间 ts。
 *
 * 为什么要有这一层：蒸馏之后所有记忆的 ts 都是「今天」，于是一个 2 月发生的事
 * 和一个 11 月发生的事按 ts 排出来一模一样——手机实测时「最近 10 条」全是今天。
 * eTs 是从正文日期回填出来的（见 cards.mjs 的 eventDate），才是「这事什么时候发生的」。
 */
const sortTs = (n) => Number(n.eTs || n.ts || 0)

function live() {
  return readNotes()
    .filter((n) => !n.deleted && !n.supersededBy) // 被取代的旧版本不进列表，但历史还在
    .sort((a, b) => sortTs(b) - sortTs(a))
}

/**
 * 「最近发生的事」：只收有事件时间的记忆。
 * 人设类（「某人信八字」「我不喝酒」）本来就不发生在某一天，混进时间线会把真正的
 * 时间线整个盖住——手机上实测就是这个效果：最近 10 条全是我刚蒸馏出来的人设卡。
 */
function recentNotes() {
  return readNotes()
    .filter((n) => !n.deleted && !n.supersededBy && n.eTs)
    .sort((a, b) => sortTs(b) - sortTs(a))
}

/**
 * 按月分组，新的月份在前：[{ key: '2026-11', n: 12, first, last }]。
 *
 * 为什么不用 ts（写入时间）：蒸馏之后所有记忆的 ts 都是同一天，按 ts 分组会得到
 * 一个「今天 · 345 条」的巨块——那是导入记录，不是生活。eTs 才是事情发生的月份。
 * 空月份天然不会出现：这里只遍历真实存在的记忆，不生成 0 条的格子，
 * 所以时间轴上不会有一串「2026-09 · 0 条」占位置。
 */
function byMonth() {
  const buckets = new Map()
  for (const n of recentNotes()) {
    const ts = sortTs(n)
    const key = dayStr(ts).slice(0, 7) // YYYY-MM
    const b = buckets.get(key)
    if (!b) {
      buckets.set(key, { key, n: 1, first: ts, last: ts })
      continue
    }
    b.n += 1
    if (ts < b.first) b.first = ts
    if (ts > b.last) b.last = ts
  }
  return [...buckets.values()].sort((a, b) => (a.key < b.key ? 1 : -1))
}

/** 某个月里的记忆，新的在前。只收有事件时间的（人设卡不属于任何一个月）。 */
function monthNotes(key) {
  return key ? recentNotes().filter((n) => dayStr(sortTs(n)).slice(0, 7) === key) : []
}

/**
 * 定种子抽样：同一个 seed 永远抽出同一批。
 *
 * 用 mulberry32 而不是 Math.random：随机页每次重画（点进详情再返回、切子页再回来）
 * 都会重新调用视图函数，Math.random 会让「刚看到的那条」在返回时消失。
 * 种子放在 ui.seed 里，「换一批」只是把种子 +1。
 */
function pickRandom(list, k, seed) {
  let s = (Number(seed) || 1) >>> 0
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pool = list.slice()
  const out = []
  for (let i = 0; i < Math.min(k, pool.length); i += 1) {
    const j = i + Math.floor(rnd() * (pool.length - i))
    const tmp = pool[i]
    pool[i] = pool[j]
    pool[j] = tmp
    out.push(pool[i])
  }
  return out
}

/**
 * 把标签切成两类：
 *   sources —— 覆盖率 > 50%（测试来源 / 微信），它们是「从哪来的」，只做顶部筛选器
 *   cats    —— 覆盖率 ≤ 50%（家人 / 健康 / 工作），才有归类意义，按条数排序
 */
function splitTags(all) {
  const counts = new Map()
  for (const n of all) for (const t of n.tags || []) counts.set(t, (counts.get(t) || 0) + 1)
  const sources = []
  const cats = []
  const enough = all.length >= SOURCE_MIN_TOTAL
  for (const [tag, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    if (enough && n / all.length > SOURCE_RATIO) sources.push({ tag, n })
    else cats.push({ tag, n })
  }
  return { sources, cats }
}

const passSrc = (n) => ui.src === 'all' || (n.tags || []).includes(ui.src)
const passCat = (n) =>
  !ui.cat ? true : ui.cat === '__none' ? (n.tags || []).length === 0 : (n.tags || []).includes(ui.cat)
const passRange = (n) => {
  const days = ui.range === '7d' ? 7 : ui.range === '30d' ? 30 : 0
  // 按“事情发生的时间”筛，而不是录入/蒸馏重写时间；没有 eTs 才回落到记录时间。
  return !days || Number(sortTs(n) || 0) >= Date.now() - days * 86400000
}
const passQuery = (n) => {
  const terms = String(ui.query || '')
    .toLowerCase()
    .split(/[\s,，、]+/)
    .filter(Boolean)
  if (!terms.length) return true
  const text = noteIndexText(n).toLowerCase()
  return terms.every((t) => text.includes(t))
}

/** 「找」里当前条件筛出来的条目（也用于「给这一类都加上」）。 */
function filtered() {
  return live().filter((n) => passSrc(n) && passCat(n) && passRange(n) && passQuery(n))
}

const rangeText = () => (ui.range === 'all' ? '全部时间' : ui.range === '7d' ? '近 7 天' : '近 30 天')
const catText = () => (ui.cat === '' ? '全部分类' : ui.cat === '__none' ? '未分类' : ui.cat)
/** 当前筛选条件的一句话摘要，几个页面共用，免得同一批条件在两处说法不一样。 */
const condText = () =>
  [rangeText(), catText(), ui.src === 'all' ? '' : ui.src, ui.query ? `「${ui.query}」` : ''].filter(Boolean).join(' · ')

// ── 搜索历史 ────────────────────────────────────────────

const HISTORY_N = 5

/** 最近搜过的词。读不到（第一次用 / 文件坏了）就给空数组，这一块整段不出现。 */
function historyWords() {
  try {
    const list = readSearchHistory(process.env, HISTORY_N)
    return Array.isArray(list) ? list.filter((q) => typeof q === 'string' && q) : []
  } catch {
    return []
  }
}

/**
 * 「最近搜过」那一块。
 *
 * 没有历史时整块不出现，不留占位：一行「最近搜过」下面是空的，比没有这一块更让人
 * 以为功能坏了。所以调用方拿到的是空数组，不是灰色的空壳。
 *
 * 为什么一行最多 4 个：actions 的按钮上限就是 4，第 5 个换行。
 * 标签加书名号截 8 个字：它跟下面「全部时间 / 近 7 天」那些筛选按钮长得像，
 * 得让用户一眼看出这几个是「我搜过的词」而不是又一个筛选维度。
 */
function historyBlock(words) {
  if (!words.length) return []
  const rows = []
  for (let i = 0; i < words.length; i += 4) {
    rows.push({
      type: 'actions',
      items: words.slice(i, i + 4).map((q) => ({
        label: `「${String(q).slice(0, 8)}」`,
        action: { id: 'search-hit', args: { q: String(q).slice(0, 80) } },
      })),
    })
  }
  return [
    { type: 'text', text: '最近搜过', tone: 'muted' },
    ...rows,
    { type: 'actions', items: [{ label: '清空历史', action: 'hist-clear', icon: 'clear', style: 'plain' }] },
  ]
}

/**
 * 列表里的一行 = 一条记忆。
 * ro=true 时把只读标记带上：从回顾点进详情、再从详情的「相关记忆」继续点，
 * 应该一路都是只读的浏览，不该半路掉回可改可删的页面。
 */
function noteItem(n, ro = false) {
  return {
    title: String(n.text).slice(0, 42),
    subtitle: dayStr(sortTs(n)),
    action: { id: 'open-note', args: ro ? { id: n.id, ro: 1 } : { id: n.id } },
  }
}

/** 来源筛选器：一行按钮，点一下换来源。没有来源标签时整行不出现。 */
/**
 * 来源筛选：用下拉而不是一排按钮。
 *
 * 为什么改：actions 在手机上每个按钮占满一整行——「全部来源 / 测试来源 298 / 微信 282」
 * 竖着排就是 3 行，加上时间筛选 4 行，一屏还看不到记忆列表。实测截图确认过。
 * 下拉一栏就放下了，省 5 行空间。
 */
/** 来源下拉的选项部分（合并进大表单用，不含 form 外壳）。 */
function sourceSelect(all) {
  const { sources } = splitTags(all)
  if (sources.length === 0) return []
  const options = [{ label: '全部来源', value: 'all' }]
  for (const s of sources.slice(0, 6)) options.push({ label: `${s.tag} · ${s.n} 条`, value: s.tag })
  return [{ type: 'select', label: '来源', bind: 'data.src', value: ui.src || 'all', options }]
}

function sourceRow(all) {
  const { sources } = splitTags(all)
  if (sources.length === 0) return []
  const options = [{ label: '全部来源', value: 'all' }]
  for (const s of sources.slice(0, 6)) options.push({ label: `${s.tag} · ${s.n} 条`, value: s.tag })
  // select 必须在 form 里才会提交（跟分类那个一样）。所以外面包一层 form，
  // 提交动作复用 pick-source，form 提交时会带上 data.src。
  return [
    {
      type: 'form',
      submit: 'pick-source',
      submitLabel: '筛选',
      children: [
        { type: 'select', label: '来源', bind: 'data.src', value: ui.src || 'all', options },
      ],
    },
  ]
}


/**
 * 底部操作条：记一条 + 另外几个视图。所有视图里它永远落在同一位置（内容最下面）。
 *
 * allowWrite=false 时不给「记一条」：回顾页是只读的，页面上不该出现写入口。
 * 四个视图时这一行正好 4 个按钮（actions 的上限就是 4）：
 * 有「记一条」时是 1+3，回顾页不给写入口时是 0+3。
 */
/**
 * 把一组按钮排成紧凑网格。App 的 actions 组件会把同一组里的按钮逐个纵向排开
 * （实测），所以想并排时要把每个按钮单独放进一个 actions，再用 row 包住。
 * 这样按钮还是真正的按钮，不用拿文字冒充。
 */
function actionGrid(items, perRow = 2) {
  const rows = []
  for (let i = 0; i < items.length; i += perRow) {
    const chunk = items.slice(i, i + perRow)
    if (chunk.length === 1) {
      rows.push({ type: 'actions', items: chunk })
    } else {
      rows.push({
        type: 'row',
        style: { columns: 'equal' },
        children: chunk.map((item) => ({ type: 'actions', items: [item] })),
      })
    }
  }
  return rows.length === 1 ? rows[0] : { type: 'stack', style: { gap: 'S' }, children: rows }
}

/**
 * 底部导航。只有 3 个「切到别的页」的按钮——当前页不出现（点了也没用）。
 *
 * 「记一条」只在「记忆」页出现：写记忆放它自然的位置，其余页面省这一行。
 * 按钮排成 3 列（3 个时）或 2×2（4 个时），不再一个按钮占一整行。
 */
function bottomBar(allowWrite = true) {
  const others = TABS.filter(([k]) => k !== ui.tab)
  const showWrite = allowWrite && ui.tab === 'see'
  const items = [
    ...(showWrite ? [{ label: '记一条', action: 'open-write', icon: 'write' }] : []),
    ...others.map(([k, label, icon]) => ({ label, action: `open-${k}`, icon })),
  ]
  return actionGrid(items, items.length === 3 ? 3 : 2)
}

/** 回顾页顶部那三个子页按钮。当前那个打勾，免得人不知道自己站在哪一页。 */
function subNav(current) {
  return actionGrid(
    AGAIN.map(([sub, label, icon]) => ({
      label: sub === current ? `✓ ${label}` : label,
      action: `again-${sub || 'timeline'}`,
      icon,
    })),
    3,
  )
}

/** 一条记忆「跟什么有关」：先看关系边，没有边就退到同分类。 */
function relatedItems(note, ro = false) {
  const byId = new Map(readNotes().map((n) => [n.id, n]))
  const edges = readEdges().filter((e) => e.src === note.id || e.dst === note.id)

  if (edges.length > 0) {
    return [
      { type: 'text', text: `跟它相关的记忆（${edges.length} 条）`, tone: 'muted' },
      {
        type: 'list',
        items: edges.slice(0, 6).map((e) => {
          const other = e.src === note.id ? e.dst : e.src
          const rel = REL_ZH[e.rel] || '相关'
          return {
            title: String(byId.get(other)?.text || other).slice(0, 24),
            subtitle: e.note ? `${rel}：${String(e.note).slice(0, 30)}` : rel,
            trailing: rel,
            action: { id: 'open-note', args: ro ? { id: other, ro: 1 } : { id: other } },
          }
        }),
      },
    ]
  }

  // 没有关系边时，用同分类兜底，详情页永远有「跟什么有关」这一块
  const mine = note.tags || []
  const same = readNotes().filter(
    (n) => !n.deleted && !n.supersededBy && n.id !== note.id && (n.tags || []).some((t) => mine.includes(t)),
  )
  if (same.length === 0) {
    return [{ type: 'text', text: '还没有相关记忆。以后我连线了会出现在这里。', tone: 'muted' }]
  }
  return [
    { type: 'text', text: '同一类的几条（还没有连线）', tone: 'muted' },
    { type: 'list', items: same.slice(0, 3).map((n) => noteItem(n, ro)) },
  ]
}

// ── 视图：看 ────────────────────────────────────────────

function seeView() {
  const all = live()
  const { cats } = splitTags(all)
  const dead = readNotes().filter((n) => n.deleted).length
  const pinned = all.filter((n) => n.pinned).length
  const semReady = semanticStatus().ready
  // 首页是“全部记忆”的入口，不能只列有 eTs 的条目：面板手写的新条目没有 eTs，
  // 以前刚保存就会在首页显示“还没有记忆”。人设/无日期条目按记录时间参与排序即可。
  const recent = all.filter(passSrc).slice(0, RECENT)
  const persona = all.filter((n) => !n.eTs).length
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'text',
        text: `${all.length} 条 · ${cats.length} 类${pinned ? ` · 常驻 ${pinned}` : ''}${dead ? ` · 回收站 ${dead}` : ''}`,
        tone: 'muted',
        style: { size: 'caption' },
      },
      ...(!semReady
        ? [{ type: 'text', text: '语义检索还没装：现在只能按关键词找。去「整理 → 更多工具 → 本地语义模型」安装。', tone: 'warn' }]
        : []),
      ...(recent.length
        ? [{ type: 'text', text: `最近 ${recent.length} 条${ui.src === 'all' ? '' : `（${ui.src}）`}`, tone: 'muted', style: { size: 'caption' } }]
        : []),
      recent.length
        ? { type: 'list', items: recent.map((n) => noteItem(n)) }
        : {
            type: 'emptyState',
            title: all.length ? '这个来源下还没有记忆' : '还没有记忆',
            message: all.length ? '换一个来源筛选试试' : '说「记住…」，或长按我的回复选「记到记忆本」',
            icon: 'note',
          },
      ...(all.length > recent.length
        ? [{ type: 'text', text: all.length - recent.length === persona ? `另有 ${persona} 条没有事件时间的常驻事实，也在「搜索」里。` : `还有 ${all.length - recent.length} 条，去「搜索」里翻。`, tone: 'muted', style: { size: 'caption' } }]
        : []),
      bottomBar(),
    ].filter(Boolean),
  }
}

// ── 视图：找 ────────────────────────────────────────────

function findView() {
  const all = live()
  const { cats } = splitTags(all)
  const list = filtered()
  const shown = list.slice(ui.page * PAGE, ui.page * PAGE + PAGE)
  const pages = Math.ceil(list.length / PAGE)

  // 分类筛选用下拉：选项 = 全部 / 未分类 / 有区分度的标签（来源标签不进这里）
  const catOptions = [
    { label: '全部分类', value: 'all' },
    { label: '未分类', value: '__none' },
    ...cats.slice(0, 21).map((c) => ({ label: `${c.tag} ${c.n}`, value: c.tag })),
  ]
  // 当前分类可能不在前 21 个（分类很多），至少要让当前筛选在表单里显示出来。
  if (ui.cat && ui.cat !== '__none' && !catOptions.some((o) => o.value === ui.cat)) {
    catOptions.push({ label: ui.cat, value: ui.cat })
  }

  const cond = condText()
  // 「筛过了」的判定：四个条件里至少有一个人主动调过。没有它，「这一批」就是整库。
  const narrowed = Boolean(ui.query || ui.cat || ui.src !== 'all' || ui.range !== 'all')

  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: '关键词、分类、来源、时间都能筛；多个词用空格隔开。', tone: 'muted', style: { size: 'caption' } },
      // 四个条件合并成一个表单、一个按钮。
      //
      // 为什么：form 和 actions 在手机上是「一个控件占满一整行」的布局（实测截图确认）。
      // 原来关键词、分类、来源、时间各占一行还各带一个提交按钮，光筛选就吃掉 7 行，
      // 一屏根本看不到记忆列表。合并后 4 行字段 + 1 个按钮。
      {
        type: 'form',
        submit: 'search',
        submitLabel: '搜索',
        children: [
          {
            type: 'textField',
            label: '关键词',
            bind: 'data.query',
            value: ui.query,
            placeholder: '比如 酒馆 / 梯子 / 版本',
          },
          { type: 'select', label: '分类', bind: 'data.cat', value: ui.cat || 'all', options: catOptions },
          ...sourceSelect(all),
          {
            type: 'select',
            label: '时间',
            bind: 'data.range',
            value: ui.range,
            options: [
              { label: '全部时间', value: 'all' },
              { label: '近 7 天', value: '7d' },
              { label: '近 30 天', value: '30d' },
            ],
          },
        ],
      },
      actionGrid([
        { label: '按意思找', action: 'open-semantic', icon: 'sparkle' },
        { label: '全部设置', action: 'open-settings', icon: 'settings' },
      ]),
      // 搜索历史紧贴在搜索框下面：用户点进来多半就是想「再搜一次上次那个词」，
      // 位置越靠近输入框，越不用在页面上找。
      ...historyBlock(historyWords()),
      { type: 'text', text: `${list.length} 条 · ${cond}`, tone: 'muted' },
      shown.length
        ? { type: 'list', items: shown.map((n) => noteItem(n)) }
          : {
            type: 'emptyState',
            title: '没找到',
            message: ui.query || ui.cat || ui.src !== 'all' || ui.range !== 'all' ? '换个词，或者把筛选放宽一点' : '还没有记忆',
            action: { label: '清空条件', action: 'clear-filter' },
          },
      ...(list.length > PAGE
        ? [
            {
              type: 'actions',
              items: [
                ...(ui.page > 0 ? [{ label: '上一页', action: 'page-prev' }] : []),
                ...(ui.page * PAGE + PAGE < list.length
                  ? [{ label: `下一页 ${ui.page + 2}/${pages}`, action: 'page-next' }]
                  : []),
              ],
            },
          ]
        : []),
      // 批量入口：只在「真的筛过」并且筛出了东西的时候出现，两个条件都得满足。
      //   · 空结果上摆一个「给这一批都加上」没有意义，点了只会提示「这一批是空的」；
      //   · 没有任何筛选时，这一批 = 全部 345 条。给整库加一个标签不是「这一批」的意思，
      //     手滑一下就把所有记忆都归到一类里去，所以这个入口必须在「筛过」之后才给。
      // 这里只收一个标签名，绝不在这里直接写：真正落盘在确认页（bulk-tag-apply），
      // 那一页会先把「将对 N 条生效」写清楚。上一轮的教训是「点一下就改」的入口，
      // 用户连改了什么都没看见。
      ...(list.length && narrowed
        ? [
            {
              type: 'form',
              submit: 'bulk-tag-prepare',
              submitLabel: '这一批都加上…',
              children: [
                {
                  type: 'textField',
                  label: `给筛出的 ${list.length} 条加个分类`,
                  bind: 'data.tag',
                  placeholder: '家人 / 工作 / 健康',
                },
              ],
            },
          ]
        : []),
      bottomBar(),
    ],
  }
}

/**
 * 批量加标签的确认页——整个面板唯一一个批量写操作的最后一站。
 *
 * 为什么单独开一页，而不是在搜索页底部塞个确认条：这一页要说清楚三件事
 * （对多少条生效、加什么标签、会不会动别的东西），挤在筛选页底部会被列表压住。
 *
 * 为什么 ids 是「按下按钮那一刻」的快照：确认页上写的 N 必须和真正会改的那批
 * 一模一样。要是到了这一页再重新 filtered() 一次，用户中间改过筛选、或者库里
 * 刚补了几条，N 就对不上了——那就成了「明明写着 12 条，改完发现 18 条都变了」。
 */
function bulkTagView() {
  const b = ui.bulk
  const back = { type: 'actions', items: [{ label: '先不做', action: 'bulk-cancel' }] }
  if (!b || !Array.isArray(b.ids) || b.ids.length === 0) {
    return {
      v: 2,
      type: 'stack',
      children: [{ type: 'callout', text: '这一批已经失效了（页面重开过），回搜索页再来一次。', tone: 'warn' }, back],
    }
  }
  const ids = new Set(b.ids)
  // 预览只冻 id、正文照现库读：万一中间某条被别人改过，预览显示的是最新的那句，
  // 不会出现「预览是一个版本、改完是另一个版本」的错位。
  const preview = readNotes().filter((n) => ids.has(n.id)).slice(0, 3)
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'callout', text: `将对 ${b.ids.length} 条生效：把它们都加上「${b.tag}」。`, tone: 'info' },
      {
        type: 'keyValue',
        items: [
          ['要加的标签', b.tag],
          ['生效条数', `${b.ids.length} 条`],
          ['当时的筛选', condText() || '全部'],
        ],
      },
      ...(preview.length
        ? [{ type: 'text', text: `前 ${preview.length} 条：${preview.map((n) => String(n.text).slice(0, 20)).join(' ／ ')}`, tone: 'muted' }]
        : []),
      // 把「不会发生什么」写出来：用户怕的从来不是加标签，是顺手被删掉
      { type: 'text', text: '只加标签：正文一个字不改，也不会移进回收站。加错了，去那一类里把标签去掉就行。', tone: 'muted' },
      { type: 'confirm', id: 'bulk-tag-apply', confirmLabel: `确认加到 ${b.ids.length} 条`, cancelLabel: '先不做' },
      back,
    ],
  }
}

// ── 视图：回顾（按月时间轴 / 随机重温 / 这一年）──────────
//
// 这一层是「回顾」不是「检索」：搜索要你先想起一个词，回顾只要给一个范围。
// 三个子页共用一条规矩：纯读、每一条都点得开。列表项没有 action 就等于死列表——
// 用户上一轮为这个发过火（「点的话，应该能进去看全文才对」）。

/**
 * 时间轴：月份列表（默认子页）。
 * 每月一行「2026-11 · 42 条」，点进去是这个月的事件；没有记忆的月份不出现。
 */
function timelineView() {
  const months = byMonth()
  const events = recentNotes().length
  const persona = live().length - events
  const shown = months.slice(0, 50) // list 上限 50 条
  return {
    v: 2,
    type: 'stack',
    children: [
      // 空库时这一行整句省掉：说「摊在 0 个月里」像在念咒，
      // 而下面的 emptyState 已经把「还没有」说清楚了，不重复。
      ...(events
        ? [{ type: 'text', text: `${events} 条有日期的记忆，摊在 ${months.length} 个月里。点一个月，看那个月发生了什么。`, tone: 'muted' }]
        : []),
      ...(persona
        ? [{ type: 'text', text: `另有 ${persona} 条人设/常驻事实不发生在某一天，不进时间轴（去「搜索」看）。`, tone: 'muted' }]
        : []),
      shown.length
        ? {
            type: 'list',
            items: shown.map((m) => ({
              title: `${m.key} · ${m.n} 条`,
              // 副标题写这个月从几号到几号：一眼看得出「这个月是月初还是月底在说话」
              subtitle: `${dayStr(m.first).slice(5)} → ${dayStr(m.last).slice(5)} · 点开看`,
              action: { id: 'open-month', args: { m: m.key } },
            })),
          }
        : {
            type: 'emptyState',
            title: '还没有带日期的记忆',
            message: '说「记住…哪天…发生了什么」，时间轴才有东西可翻',
            icon: 'clock',
          },
      ...(months.length > shown.length
        ? [{ type: 'text', text: `只列最近 50 个月，更早的 ${months.length - shown.length} 个月去「搜索」里按时间筛。`, tone: 'muted' }]
        : []),
      subNav(''),
      bottomBar(false),
    ],
  }
}

/**
 * 有些记忆的正文本身就以日期开头（蒸馏时把日期写进了正文）。
 * 月份页每行已经单列了日期，再原样摆一遍就成了「11-27 2026-11-27 她梦到…」。
 * 只在展示用的副本上剥掉开头那个完整日期，notes.jsonl 里的原文一个字不动。
 * 只认 YYYY-MM-DD：像「3-5 天没回家」这种正文不能被误伤。
 */
const stripLeadDate = (text) => String(text).replace(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*/, '')

/**
 * 某个月：一天一行「11-03 正文前 30 字」，点开是这条的全文与详情。
 * 详情是只读的（open-note 带 ro），因为回顾不该顺手改掉旧事。
 */
function monthView() {
  const key = ui.month
  const list = monthNotes(key)
  const shown = list.slice(0, 50)
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `${key || '这个月'} · ${list.length} 条`, tone: 'muted' },
      shown.length
        ? {
            type: 'list',
            items: shown.map((n) => ({
              title: `${dayStr(sortTs(n)).slice(5)} ${stripLeadDate(n.text).slice(0, 30)}`,
              action: { id: 'open-note', args: { id: n.id, ro: 1 } },
            })),
          }
        : {
            type: 'emptyState',
            title: '这个月没有记忆',
            message: '换一个月份，或者去「搜索」里按关键词找',
            icon: 'clock',
          },
      ...(list.length > shown.length
        ? [{ type: 'text', text: `只列前 50 条，这个月还有 ${list.length - shown.length} 条：去「搜索」里按时间筛。`, tone: 'muted' }]
        : []),
      { type: 'actions', items: [{ label: '返回时间轴', action: 'again-timeline', icon: 'clock' }] },
    ],
  }
}

/**
 * 随机重温：抽 5 条，把正文原样摆出来。
 *
 * 这是整个记忆库里唯一能碰到「你早就忘了自己记过」的东西的入口——搜索的前提是
 * 你还记得，而记忆最像「记忆」的地方恰恰是突然想起来。
 *
 * 体积守卫：面板总共 32KiB，一条正文最长 2000 字（中文一个字 3 字节），
 * 5 条顶格就是 30KB，直接爆掉。所以先按原文摆，序列化后超过 26KiB 才从最长的
 * 那条开始截断（截了就给「看这条」去看全文）。常规几十字的记忆永远显示全文。
 */
function randomView() {
  const all = live()
  if (all.length === 0) {
    return {
      v: 2,
      type: 'stack',
      children: [
        { type: 'emptyState', title: '还没有记忆', message: '说「记住…」，或长按我的回复选「记到记忆本」', icon: 'note' },
        subNav('random'),
        bottomBar(false),
      ],
    }
  }
  const picked = pickRandom(all, 5, ui.seed)
  const full = picked.map((n) => String(n.text))
  const texts = full.slice()
  const build = () => ({
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `随手翻到 ${picked.length} 条。看不懂的那条，多半是你早就忘掉的。`, tone: 'muted' },
      ...picked.flatMap((n, i) => {
        const cut = texts[i].length < full[i].length
        return [
          // 时间单独一行：正文是主角，日期不该挤在正文里抢戏
          { type: 'text', text: `${dayStr(sortTs(n))}${n.eTs ? '' : '（记下那天，不是发生那天）'}`, tone: 'muted' },
          { type: 'text', text: texts[i] + (cut ? '…' : '') },
          // text 点不动，所以每条都配一个真按钮：截断时去看全文，
          // 没截断时也能进详情看分类、被参考次数、相关记忆。
          { type: 'actions', items: [{ label: '看这条', action: { id: 'open-note', args: { id: n.id, ro: 1 } } }] },
        ]
      }),
      { type: 'actions', items: [{ label: '换一批', action: 'again-shuffle', icon: 'refresh' }] },
      subNav('random'),
      bottomBar(false),
    ],
  })
  let view = build()
  for (let round = 0; round < 24 && Buffer.byteLength(JSON.stringify(view)) > 26000; round += 1) {
    let longest = 0
    for (let i = 1; i < texts.length; i += 1) if (texts[i].length > texts[longest].length) longest = i
    const next = Math.max(120, Math.floor(texts[longest].length * 0.75))
    if (next >= texts[longest].length) break
    texts[longest] = texts[longest].slice(0, next)
    view = build()
  }
  return view
}

/**
 * 这一年：只摆数字，一个能点的都没有（除了换视图）。
 * 四个数回答的是「这个库到底装了多久的生活」——总条数、跨度、月均、最多的三类。
 * 这不是给用户操作的东西，是给用户「原来已经记了这么多」的那个瞬间。
 */
function yearView() {
  const all = live()
  const months = byMonth()
  const events = recentNotes()
  const persona = all.length - events.length
  const first = events.length ? sortTs(events[events.length - 1]) : 0
  const last = events.length ? sortTs(events[0]) : 0
  const avg = months.length ? events.length / months.length : 0
  const { cats } = splitTags(all)
  const top = cats.slice(0, 3)
  const busiest = months.reduce((a, b) => (b.n > (a?.n || 0) ? b : a), null)
  const span = first && last ? `${dayStr(first)} → ${dayStr(last)}` : '—'

  // 最近 12 个自然月的条数：时间轴那张表跳过空月，图里得补 0，
  // 才看得出「哪几个月一句话都没说」——那往往才是重要信息。
  const byKey = new Map(months.map((m) => [m.key, m.n]))
  const seq = []
  if (months.length) {
    const [y0, m0] = months[0].key.split('-').map(Number)
    const p = (x) => String(x).padStart(2, '0')
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(y0, m0 - 1 - i, 1)
      const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}`
      seq.push({ key, n: byKey.get(key) || 0 })
    }
  }

  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `一共 ${all.length} 条记忆，跨度 ${span}。`, tone: 'muted' },
      {
        type: 'row',
        children: [
          { type: 'metric', label: '总条数', value: `${all.length} 条` },
          { type: 'metric', label: '每月平均', value: `${avg.toFixed(1)} 条`, caption: `${months.length} 个月有记忆` },
          {
            type: 'metric',
            label: '有日期的',
            value: `${events.length} 条`,
            ...(persona ? { caption: `另有 ${persona} 条人设` } : {}),
          },
        ],
      },
      {
        type: 'keyValue',
        items: [
          ['时间跨度', span],
          ...(busiest ? [['最多的一个月', `${busiest.key} · ${busiest.n} 条`]] : []),
          ...top.map((c, i) => [`第 ${i + 1} 类`, `${c.tag} · ${c.n} 条`]),
        ],
      },
      ...(months.length > 1
        ? [
            {
              type: 'chart',
              kind: 'bar',
              // 标签：第一个写全年（26-02），之后只写月份（03、04…），跨年时再写全年。
              // 原来一律用 `s.key.slice(2)`（26-02 这种），12 个标签挤在一起时 App 会
              // 自动抽稀成每三个月一个——用户看到的就成了「只有几根柱子有字」。
              // 缩短成两位月份后 12 个都能放下。
              categories: seq.map((s, i) => {
                const [y, m] = String(s.key).split('-')
                if (i === 0) return s.key.slice(2)
                const prevY = String(seq[i - 1].key).split('-')[0]
                return y !== prevY ? s.key.slice(2) : m
              }),
              series: [{ name: '条', values: seq.map((s) => s.n) }],
              unit: '条',
              caption: '最近 12 个月的条数（空月补 0）',
            },
          ]
        : []),
      { type: 'text', text: '数字都是打开这一页时现算的，不存缓存。', tone: 'muted' },
      subNav('year'),
      bottomBar(false),
    ],
  }
}

// ── 视图：理 ────────────────────────────────────────────

function tidyView() {
  const all = live()
  const sem = semanticStatus()
  const { cats } = splitTags(all)
  const dead = readNotes().filter((n) => n.deleted).length
  return {
    v: 2,
    type: 'stack',
    style: { gap: 'S' },
    children: [
      {
        type: 'row',
        style: { columns: 'equal' },
        children: [
          { type: 'metric', label: '记忆', value: String(all.length), caption: '条' },
          { type: 'metric', label: '分类', value: String(cats.length), caption: '类' },
        ],
      },
      {
        type: 'row',
        style: { columns: 'equal' },
        children: [
          {
            type: 'metric',
            label: '语义索引',
            value: sem.ready ? `${sem.cached}/${all.length}` : '未装',
            caption: sem.ready ? '已索引' : '词面检索',
            tone: sem.ready ? 'good' : 'warn',
          },
          { type: 'metric', label: '回收站', value: String(dead), caption: '条', tone: dead ? 'warn' : 'info' },
        ],
      },
      actionGrid([
          { label: '常驻记忆', action: 'open-pinned', icon: 'pin' },
          { label: '分类管理', action: 'open-cats', icon: 'folder' },
      ]),
      actionGrid([
          { label: '回收站', action: 'open-trash', icon: 'delete' },
          { label: '全部设置', action: 'open-settings', icon: 'settings' },
      ]),
      { type: 'actions', items: [{ label: '更多工具', action: 'open-more', icon: 'puzzle' }] },
      bottomBar(),
    ],
  }
}

function moreView() {
  let candCount = 0
  try {
    candCount = readCandidates().filter((c) => c.state === 'pending').length
  } catch {
    candCount = 0
  }
  const heading = (text) => ({ type: 'text', text, tone: 'muted', style: { size: 'caption', weight: 'semibold' } })
  return {
    v: 2,
    type: 'stack',
    style: { gap: 'S' },
    children: [
      heading('维护'),
      actionGrid([
          { label: '体检', action: 'open-health', icon: 'info' },
          { label: '本地语义模型', action: 'open-model', icon: 'download' },
          { label: '自动提取', action: 'open-extract-set', icon: 'sparkle' },
      ]),
      heading('整理'),
      actionGrid([
          { label: '合并/删除标签', action: 'open-tags', icon: 'edit' },
          { label: '需要确认的矛盾', action: 'open-conflicts', icon: 'warning' },
      ]),
      actionGrid([
          { label: '找出重复', action: 'open-dup', icon: 'copy' },
          { label: candCount ? `待归档 ${candCount}` : '待归档', action: 'open-cands', icon: 'archive' },
      ]),
      heading('检索'),
      actionGrid([
          { label: '按意思找', action: 'open-semantic', icon: 'sparkle' },
          { label: '语义索引', action: 'open-sem', icon: 'search' },
      ]),
      actionGrid([
          { label: '这次用到的记忆', action: 'open-inject', icon: 'info' },
          { label: '来源标签', action: 'open-sources', icon: 'bookmark' },
      ]),
      heading('备份'),
      actionGrid([
          { label: '导出成文本', action: 'export', icon: 'download' },
          { label: '导出完整备份', action: 'export-full', icon: 'downloads' },
          { label: '从备份导入', action: 'open-backups', icon: 'downloads' },
      ]),
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

// ── 下层页面（都只离顶层一层） ──────────────────────────

/**
 * 语义索引：本地小模型的全部可管理项。
 * 只暴露「用了哪个模型、建了几条、占多大、怎么重建」——没有调参。
 * 因为这套东西的参数（维度、阈值、分词）改了也不会让用户更懂，只会让面板变重。
 */
function semView() {
  const st = semanticStatus()
  const total = live().length
  const pending = Math.max(0, total - st.cached)
  let cfgNow = {}
  try {
    cfgNow = loadConfig()
  } catch {
    cfgNow = {}
  }
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  if (!st.ready) {
    return {
      v: 2,
      type: 'stack',
      children: [
        { type: 'callout', text: '没装本地模型。现在检索走词面匹配：同义词能中，换说法容易漏。', tone: 'warn' },
        {
          type: 'text',
          text: '装模型：npm 安装在插件目录执行 node node_modules/dsh-go-memo/scripts/fetch-model.mjs（源码安装在仓库根执行 node scripts/fetch-model.mjs），约 23MB；再执行 pip install onnxruntime tokenizers，然后重启引擎。',
          tone: 'muted',
        },
        back,
      ],
    }
  }
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'keyValue',
        items: [
          ['模型', st.model],
          ['维度', `${st.dim} 维`],
          ['语义门槛', `${cfgNow.semanticMinScore ?? 0.5}（余弦）`],
          ['已建库', `${st.cached} / ${total} 条${pending ? `（待补 ${pending}）` : ''}`],
          ['向量文件', fileSize('embeddings.bin')],
          ['索引文件', fileSize('embeddings.json')],
          ['原文对照', `notes.jsonl ${fileSize('notes.jsonl')}`],
        ],
      },
      {
        type: 'text',
        text: '一条 512 个数字（2KB），按 id 跟原文对应。新写的记忆下一轮自动补算。',
        tone: 'muted',
      },
      {
        type: 'actions',
        items: [
          { label: '重建全部向量', action: 'sem-rebuild', icon: 'retry' },
          // 清空是不可逆的（要等下次重建），所以要两下。原来点一下就清，跟「重建」只差一个词。
          {
            label: ui.confirm === 'sem-drop' ? '再点一次，清空缓存' : '清空向量缓存',
            action: 'sem-drop',
            icon: 'delete',
          },
        ],
      },
      back,
    ],
  }
}

/** 事件来源名单：只影响分池/来源筛选，不删改任何记忆。 */
function sourcesView() {
  let cfg = {}
  try {
    cfg = loadConfig()
  } catch {
    cfg = {}
  }
  const list = Array.isArray(cfg.eventSources) ? cfg.eventSources : []
  return {
    v: 2,
    type: 'stack',
    title: '来源标签',
    children: [
      { type: 'text', text: '这些标签算“来源”：带来源标签的记忆归生活事件池，也出现在记忆/搜索的来源筛选里。', tone: 'muted' },
      { type: 'keyValue', items: [['当前来源', list.join(' / ') || '（默认）微信']] },
      {
        type: 'form',
        submit: 'save-sources',
        submitLabel: '保存来源名单',
        children: [
          {
            type: 'textField',
            label: '来源标签（逗号分隔）',
            bind: 'data.sources',
            value: list.join('，'),
            placeholder: '微信 / 家人 / 某个昵称',
          },
        ],
      },
      { type: 'text', text: '留空会恢复默认「微信」。改名只影响后续分池，旧条目不会被自动重写。', tone: 'muted' },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

/** 按意思找：本地语义模型（bge-small）显式检索，不依赖注入。 */
function semanticSearchView() {
  return {
    v: 2,
    type: 'stack',
    title: '按意思找',
    children: [
      { type: 'text', text: '用一句自然语言描述想找的事；本页用本地语义模型找意思相近的记忆，不联网。', tone: 'muted' },
      {
        type: 'form',
        submit: 'semantic-search',
        submitLabel: '按意思找',
        children: [
          {
            type: 'textField',
            label: '想找什么',
            bind: 'data.semanticQuery',
            placeholder: '比如 她家里人对我们的态度',
            maxLength: 200,
          },
        ],
      },
      { type: 'text', text: { $: 'data.semanticResultText' }, tone: 'muted' },
      { type: 'actions', items: [{ label: '按关键词搜', action: 'open-find', icon: 'search' }] },
      { type: 'actions', items: [{ label: '返回', action: 'page-back' }] },
    ],
  }
}

function tagsView() {
  const all = live()
  const { cats } = splitTags(all)
  const preview = cats.slice(0, 12).map((c) => `${c.tag}(${c.n})`).join('、')
  return {
    v: 2,
    type: 'stack',
    title: '合并 / 删除标签',
    children: [
      {
        type: 'text',
        text: `当前 ${cats.length} 个分类。合并会把所有条目（含回收站/旧版本）里的旧标签换成新标签；删除会从所有条目去掉该标签。${preview ? `\n前 12 个：${preview}` : ''}`,
        tone: 'muted',
      },
      ...(ui.confirm
        ? [{ type: 'callout', text: `等待确认：${ui.confirm.replace(/^merge:/, '合并 ').replace(/^delete:/, '删除 ')}。再点一次对应按钮才会执行。`, tone: 'warn' }]
        : []),
      {
        type: 'form',
        submit: 'merge-tags',
        submitLabel: '合并标签',
        children: [
          { type: 'textField', label: '把标签', bind: 'data.tagFrom', placeholder: '旧标签名' },
          { type: 'textField', label: '合并到', bind: 'data.tagTo', placeholder: '保留的标签名' },
        ],
      },
      {
        type: 'form',
        submit: 'delete-tag',
        submitLabel: '删除标签',
        children: [
          { type: 'textField', label: '要删除的标签', bind: 'data.tagDelete', placeholder: '从所有条目去掉' },
        ],
      },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

function conflictsData() {
  try {
    return findContradictions(process.env)
  } catch {
    return null
  }
}

function conflictsView() {
  const res = conflictsData()
  if (!res) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: '矛盾检测暂时不可用', tone: 'warn' }, { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }] }
  }
  const pairs = res.pairs || []
  return {
    v: 2,
    type: 'stack',
    title: '需要确认的矛盾',
    children: [
      {
        type: 'text',
        text: `扫描 ${res.scanned} 条，发现 ${pairs.length} 对同一主语同一属性但值不同的记忆。这些只是线索，不一定是错；间隔超过 30 天会标成“可能是更新”。`,
        tone: 'muted',
      },
      pairs.length
        ? {
            type: 'list',
            items: pairs.slice(0, 20).map((p) => ({
              title: `${p.subject}的${p.attr}：${p.a.value} ≠ ${p.b.value}`,
              subtitle: `${p.recent === 'update' ? '可能只是更新' : '时间相近，可能是矛盾'} · 点开看两条全文`,
              action: { id: 'open-conflict', args: { key: p.key } },
            })),
          }
        : { type: 'callout', text: '没有发现需要确认的矛盾。', tone: 'good' },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

function conflictDetailView() {
  const res = conflictsData()
  const pair = res?.pairs?.find((p) => p.key === ui.conflictKey)
  if (!pair) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: '这对矛盾找不到了，可能数据已经改过。', tone: 'warn' }, { type: 'actions', items: [{ label: '返回矛盾列表', action: 'back-conflicts' }] }] }
  }
  return {
    v: 2,
    type: 'stack',
    title: `${pair.subject}的${pair.attr}`,
    children: [
      {
        type: 'callout',
        text:
          pair.recent === 'update'
            ? '两条相差超过 30 天，可能只是后来发生了变化，不一定是矛盾。'
            : '两条时间相近、值却不同。请核对哪条对；必要时让 AI 用 memo_update / memo_merge 修正。',
        tone: pair.recent === 'update' ? 'info' : 'warn',
      },
      { type: 'text', text: `A（${pair.a.value}）\n${pair.a.text}` },
      { type: 'actions', items: [{ label: '看 A 原文', action: { id: 'open-note', args: { id: pair.a.id } } }] },
      { type: 'text', text: `B（${pair.b.value}）\n${pair.b.text}` },
      { type: 'actions', items: [{ label: '看 B 原文', action: { id: 'open-note', args: { id: pair.b.id } } }] },
      { type: 'actions', items: [{ label: '返回矛盾列表', action: 'back-conflicts' }] },
    ],
  }
}

function backupFiles() {
  try {
    const dir = exportDir()
    return fs
      .readdirSync(dir)
      .filter((f) => /^memo-backup-.*\.json$/.test(f))
      .sort()
      .reverse()
      .slice(0, 20)
      .map((f) => path.join(dir, f))
  } catch {
    return []
  }
}

function backupsView() {
  const files = backupFiles()
  return {
    v: 2,
    type: 'stack',
    title: '从备份导入',
    children: [
      { type: 'text', text: `备份目录：${exportDir()}。把导出的 memo-backup-*.json 放在这里后点开预览。`, tone: 'muted' },
      files.length
        ? {
            type: 'list',
            items: files.map((file) => ({
              title: path.basename(file),
              subtitle: '点开看导入预览',
              action: { id: 'open-backup', args: { file } },
            })),
          }
        : { type: 'callout', text: '这个目录里还没有 memo-backup-*.json。可以先在「整理 → 导出完整备份」导出一个。', tone: 'info' },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

function backupDetailView() {
  const file = ui.backupFile
  if (!file) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: '还没选备份文件', tone: 'warn' }, { type: 'actions', items: [{ label: '返回备份列表', action: 'open-backups' }] }] }
  }
  let preview
  try {
    preview = importBackup(file, { dryRun: true, env: process.env })
  } catch (e) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: `这份备份读不了：${String(e?.message || e).slice(0, 60)}`, tone: 'bad' }, { type: 'actions', items: [{ label: '返回备份列表', action: 'open-backups' }] }] }
  }
  const armed = ui.confirm === `backup:${file}`
  return {
    v: 2,
    type: 'stack',
    title: '导入备份',
    children: [
      { type: 'text', text: path.basename(file), tone: 'muted' },
      {
        type: 'callout',
        text: `将把当前记忆覆盖为备份里的 ${preview.notes} 条（其中有效 ${preview.live} 条）/ ${preview.edges} 条关系。导入前会自动留一份当前快照；导入后建议重启内核。`,
        tone: 'warn',
      },
      { type: 'actions', items: [{ label: armed ? '再点一次，确认导入' : '确认导入', action: 'backup-import' }] },
      { type: 'actions', items: [{ label: '返回备份列表', action: 'open-backups' }] },
    ],
  }
}

function healthView() {
  const all = readNotes()
  const live = all.filter((n) => !n.deleted && !n.supersededBy)
  const dead = all.filter((n) => n.deleted).length
  const sup = all.filter((n) => n.supersededBy).length
  const sem = semanticStatus()
  const bk = backupStatus(process.env)
  const src = verifyNotes(process.env)
  const lock = notesLockStatus(process.env)
  const issues = []
  if (src.error) issues.push(`源数据读不出来：${String(src.error).slice(0, 80)}`)
  if (src.bad?.length) issues.push(`源数据有 ${src.bad.length} 行坏行（已隔离到 notes.jsonl.bad）`)
  if (src.dupIds?.length) issues.push(`id 重复 ${src.dupIds.length} 个`)
  if (src.missingFields?.length) issues.push(`字段有问题 ${src.missingFields.length} 行`)
  if (lock?.locked && !lock.stale) issues.push(`写锁正被 PID ${lock.pid} 持有`)
  if (bk.latest && Date.now() - bk.latest.t > 7 * 86400000) issues.push('最近一次备份超过 7 天')
  if (!bk.latest) issues.push('还没有任何备份')
  let errCount = 0
  try {
    const log = fs.readFileSync(path.join(memoRoot(process.env), 'panel-error.log'), 'utf8')
    errCount = log.trim().split('\n').filter(Boolean).length
  } catch {}
  if (errCount) issues.push(`有 ${errCount} 条面板报错日志`)
  const age = bk.latest ? Math.max(0, Math.round((Date.now() - bk.latest.t) / 86400000)) : null
  return {
    v: 2,
    type: 'stack',
    title: '体检',
    children: [
      {
        type: 'keyValue',
        items: [
          ['记忆', `${all.length} 条（有效 ${live.length}，回收站 ${dead}，旧版本 ${sup}）`],
          ['语义索引', sem.ready ? `${sem.cached} / ${live.length} 条${sem.stale ? ` · ${sem.stale} 条陈旧` : ''}` : '未装模型（词面检索）'],
          ['备份', bk.latest ? `${bk.count} 份，最近 ${age} 天前` : '还没有'],
          ['写锁', lock?.locked ? `PID ${lock.pid} 持有${lock.stale ? '（可能已过期）' : ''}` : '空闲'],
          ['源数据', src.bad?.length ? `${src.bad.length} 行坏行` : '正常'],
          ['面板报错', errCount ? `${errCount} 条` : '无'],
        ],
      },
      issues.length
        ? { type: 'callout', text: issues.join('\n'), tone: 'warn' }
        : { type: 'callout', text: '常规体检没有发现问题。', tone: 'good' },
      { type: 'text', text: '更完整的诊断可以问 AI「体检一下记忆本」，或运行 memo_doctor 工具。', tone: 'muted' },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

function pinnedView() {
  const pinned = live().filter((n) => n.pinned)
  return {
    v: 2,
    type: 'stack',
    title: '常驻记忆',
    children: [
      {
        type: 'text',
        text: '设为常驻的记忆，每一轮都会带给 AI（最多 3 条生效），不用等搜索命中。适合称呼、关系、禁忌、重要口径。点开一条可以取消。',
        tone: 'muted',
      },
      ...(pinned.length > 3 ? [{ type: 'callout', text: `现在钉了 ${pinned.length} 条，每轮只带前 3 条；建议只留最重要的 3 条。`, tone: 'warn' }] : []),
      pinned.length
        ? {
            type: 'list',
            items: pinned.slice(0, 20).map((n) => ({
              title: String(n.text).slice(0, 30),
              subtitle: `常驻 · ${noteKind(n) === 'event' ? '生活事件' : '长期事实'} · 点开看全文`,
              action: { id: 'open-note', args: { id: n.id } },
            })),
          }
        : { type: 'callout', text: '还没有常驻记忆。点开任意一条有效记忆，按「设为常驻」。', tone: 'info' },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

function modelSetupView() {
  const sem = semanticStatus()
  const info = readModelInstall()
  const running = modelInstallRunning(info)
  const { log, exit: exitFile } = modelSetupPaths()
  let exit = null
  try {
    exit = fs.readFileSync(exitFile, 'utf8').trim()
  } catch {}
  let tail = ''
  try {
    const raw = fs.readFileSync(log, 'utf8')
    tail = raw.trim().slice(-500)
  } catch {}
  const armed = ui.confirm === 'model-install'
  return {
    v: 2,
    type: 'stack',
    title: '本地语义模型',
    children: [
      {
        type: 'text',
        text: '语义检索靠本地模型（bge-small，约 24MB）；没有它插件会自动退回关键词检索。安装需要联网，会装 Python 的 onnxruntime/tokenizers 并下载模型，通常要一两分钟。',
        tone: 'muted',
      },
      {
        type: 'keyValue',
        items: [
          ['当前状态', sem.ready ? '已就绪' : '未安装 / 未就绪'],
          ['模型', sem.model || '—'],
          ['维度', String(sem.dim || '—')],
          ['索引', sem.ready ? `${sem.cached} 条` : '—'],
        ],
      },
      ...(sem.ready
        ? [{ type: 'callout', text: '语义模型已就绪，不需要安装。', tone: 'good' }]
        : running
          ? [{ type: 'callout', text: `正在后台安装（PID ${info.pid}）。可以关掉这页，稍后回来看状态。`, tone: 'info' }]
          : exit !== null
            ? [
                {
                  type: 'callout',
                  text: exit === '0' ? '安装命令已完成。重启内核后语义检索才会加载新模型。' : `上次安装失败（退出码 ${exit}）。看下面日志，或手动运行安装命令。`,
                  tone: exit === '0' ? 'info' : 'warn',
                },
              ]
            : []),
      ...(tail ? [{ type: 'text', text: `最近安装日志：\n${tail}`, tone: 'muted' }] : []),
      ...(!sem.ready && !running
        ? [
            {
              type: 'actions',
              items: [{ label: armed ? '再点一次，开始安装' : '安装本地语义模型', action: 'install-model', icon: 'download' }],
            },
          ]
        : []),
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

/** 全部设置。以前这些字段在 App 的插件详情页表单里，部分版本看不到；现在统一在面板里。 */
function settingsView() {
  let cfg = {}
  try {
    cfg = loadConfig()
  } catch {
    cfg = {}
  }
  const onOff = (key, label) => ({
    type: 'select',
    label,
    bind: `data.${key}`,
    value: cfg[key] === false ? 'off' : 'on',
    options: [
      { label: '开', value: 'on' },
      { label: '关', value: 'off' },
    ],
  })
  const num = (key, label) => ({
    type: 'textField',
    label,
    bind: `data.${key}`,
    value: String(cfg[key] ?? ''),
  })
  return {
    v: 2,
    type: 'stack',
    title: '全部设置',
    children: [
      { type: 'text', text: `当前版本 ${panelVersion()}。保存后下一轮生效；总开关关掉后工具执行、自动提取和面板写入都会停下。`, tone: 'muted' },
      {
        type: 'form',
        submit: 'save-settings',
        submitLabel: '保存全部设置',
        children: [
          onOff('enabled', '总开关'),
          onOff('autoInject', '自动注入'),
          num('recallLimit', '每轮最多注入几条（1–10）'),
          num('injectBudget', '注入文本字符上限（120–2000）'),
          num('minScore', '词面命中门槛（0–20，只影响词面检索）'),
          num('minQueryChars', '问题短于多少字不翻记忆（1–50）'),
          num('expireDays', '自动淡忘天数（0 = 不淡忘，最多 3650）'),
          num('archiveEvery', '每多少轮提醒归档（0 = 关，最多 100）'),
          {
            type: 'select',
            label: '语义检索',
            bind: 'data.semantic',
            value: cfg.semantic === 'off' ? 'off' : 'auto',
            options: [
              { label: 'auto（有本地模型就用）', value: 'auto' },
              { label: 'off（只用词面检索）', value: 'off' },
            ],
          },
          num('semanticMinScore', '语义命中门槛（0.3–0.95，默认 0.5）'),
          num('extractEvery', '自动提取：至少隔几轮（1–50）'),
          num('extractMinChars', '自动提取：这句话短于多少字不提取（4–500）'),
        ],
      },
      {
        type: 'actions',
        items: [
          { label: '自动提取设置', action: 'open-extract-set' },
          { label: '来源标签', action: 'open-sources' },
          { label: '支持作者', action: 'open-support', icon: 'heart' },
          { label: '反馈 / 评论', action: 'open-feedback', icon: 'feedback' },
        ],
      },
      { type: 'actions', items: [{ label: '本地语义模型', action: 'open-model', icon: 'download' }] },
      { type: 'actions', items: [{ label: '检查更新', action: 'check-update', icon: 'refresh' }] },
      { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] },
    ],
  }
}

/** 分类管理：只列有区分度的标签，点一下就跳到「找」里按这个分类看。 */
function catsView() {
  const all = live()
  const { cats } = splitTags(all)
  const untagged = all.filter((n) => (n.tags || []).length === 0).length
  const items = []
  if (untagged) {
    items.push({
      title: '未分类',
      subtitle: `${untagged} 条`,
      trailing: `${Math.round((untagged / all.length) * 100)}%`,
      action: { id: 'pick-cat', args: { cat: '__none' } },
    })
  }
  for (const c of cats) {
    items.push({
      title: c.tag,
      subtitle: `${c.n} 条`,
      trailing: `${Math.round((c.n / all.length) * 100)}%`,
      action: { id: 'pick-cat', args: { cat: c.tag } },
    })
  }
  const perPage = 50
  const pages = Math.max(1, Math.ceil(items.length / perPage))
  const page = Math.min(Math.max(0, ui.page), pages - 1)
  const shown = items.slice(page * perPage, (page + 1) * perPage)
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `点一个分类，就去「找」里按它筛。共 ${items.length} 项，第 ${page + 1}/${pages} 页。`, tone: 'muted' },
      items.length
        ? { type: 'list', items: shown }
        : { type: 'emptyState', title: '还没有分类', message: '在一条记忆的详情里加分类', icon: 'folder' },
      {
        type: 'actions',
        items: [
          ...(page > 0 ? [{ label: '上一页', action: 'page-prev' }] : []),
          ...(page + 1 < pages ? [{ label: `下一页 ${page + 2}/${pages}`, action: 'page-next' }] : []),
          { label: '返回整理', action: 'page-back' },
          // 「去记忆页」去掉了：底部 tab 里就有「记忆」，同一个动作不出现两次

        ],
      },
    ],
  }
}

function writeView() {
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: '写一句能独立看懂的话，以后我按词找它。', tone: 'muted' },
      {
        type: 'form',
        submit: 'save-note',
        submitLabel: '保存',
        children: [
          {
            type: 'textField',
            label: '记忆内容',
            bind: 'data.text',
            placeholder: '比如：家里的猫叫 jo，怕吹风机',
            multiline: true,
            maxLength: EDIT_MAX_CHARS,
          },
          {
            type: 'select',
            label: '类型',
            bind: 'data.kind',
            value: 'fact',
            options: [
              { label: '长期事实 / 偏好 / 口径', value: 'fact' },
              { label: '生活事件（进时间线与生活检索）', value: 'event' },
            ],
          },
          {
            type: 'textField',
            label: '分类或来源标签（可选，逗号分隔）',
            bind: 'data.tags',
            placeholder: '插件 / 偏好 / 微信',
          },
        ],
      },
      { type: 'actions', items: [{ label: '返回', action: 'page-back' }] },
    ],
  }
}

function injectView() {
  let snap = null
  let isInject = true
  try {
    snap = readLastInject(process.env, ui.sessionId)
    // 另一个会话的全局兜底记录不能显示成这个会话的；当前会话还没记录就退回 last-search。
    if (snap && ui.sessionId && snap.sessionId && snap.sessionId !== ui.sessionId) snap = null
    if (!snap) throw new Error('no session snapshot')
  } catch {
    isInject = false
    try {
      snap = JSON.parse(fs.readFileSync(path.join(memoDir(), 'last-search.json'), 'utf8'))
    } catch {}
  }
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  if (!snap) {
    return {
      v: 2,
      type: 'stack',
      children: [
        { type: 'callout', text: '还没有记录。发一句话给我，这里就会出现。', tone: 'info' },
        back,
      ],
    }
  }
  const list = snap.injected || snap.hits || []
  const strength = (v) => (v >= 6 ? '强' : v >= 3 ? '中' : '弱')
  const viaText =
    snap.via === 'semantic'
      ? '语义检索'
      : snap.via === 'off'
        ? '自动注入关闭'
        : snap.via === 'skip'
          ? '问题过短，未检索'
          : '词面检索'
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'text',
        text: `${new Date(snap.ts).toLocaleString('zh-CN')}${isInject ? '' : '（旧记录：只记了检索）'}\n问的是：「${String(snap.query).slice(0, 40)}」${isInject ? `\n真正注入 ${list.length} 条 · ${viaText} · ${snap.threshold ?? '-'} 门槛 · 门槛外 ${snap.below ?? '-'} 条` : ''}`,
        tone: 'muted',
      },
      list.length
        ? {
            type: 'list',
            // 这里原来项上根本没有 action —— 用户看到 26 字就觉得「后面呢？」，
            // 点一下毫无反应（实测反馈：想看全文，点不进去）。
            // 现在每条都能点开看原文：last-inject 里存了 id，详情页会去 notes 读全文。
            items: list.map((h) => ({
              title: String(h.text).slice(0, 26),
              subtitle: `匹配：${h.level || strength(Number(h.score))}${h.id ? ' · 点开看全文' : ''}`,
              ...(h.id ? { action: { id: 'open-note', args: { id: h.id } } } : {}),
            })),
          }
        : { type: 'callout', text: '这次没用到任何记忆（词面对不上，或者门槛挡掉了）', tone: 'warn' },
      back,
    ],
  }
}

/**
 * 读向量缓存（同步）。面板查重靠它——不然只能用字面 2-gram 相似度，
 * 那玩意儿把「她住甲城，学校在乙湖」和「她在甲城上学」判成 0% 相似（措辞完全不同），
 * 又把两件不相干的事判成 60%（都在说"学校"）。向量才分得清语义。
 */
function loadVecCache() {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(memoDir(), 'embeddings.json'), 'utf8'))
    const buf = fs.readFileSync(path.join(memoDir(), 'embeddings.bin'))
    const dim = Number(meta.dim) || 512
    const get = (id) => {
      const e = meta.entries?.[id]
      if (!e) return null
      const off = Number(e.off)
      if (!Number.isFinite(off) || off + dim * 4 > buf.length) return null
      return new Float32Array(buf.buffer, buf.byteOffset + off, dim).slice()
    }
    return { get, dim }
  } catch {
    return null // 没装模型 / 缓存没建：退回字面相似度
  }
}

function dupView() {
  const notes = live()
  const vec = loadVecCache()
  const pairs = []
  if (vec) {
    // 阈值 0.90，和工具一致。实测 0.78 会出 270 组——bge 对生活叙事的余弦普遍偏高，
    // 0.78 那一档里「长辈年龄差」和「天气冷暖提醒」这类无关对都会进来，全是噪音。
    // 0.90 只剩个位数，每一组都值得看一眼。
    const items = notes.map((n) => ({ n, v: vec.get(n.id) })).filter((x) => x.v)
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        let s = 0
        const a = items[i].v
        const b = items[j].v
        for (let k = 0; k < vec.dim; k += 1) s += a[k] * b[k]
        // 时间闸门：相隔超过 3 天的两条，只有在几乎逐字相同时才算重复。
        //
        // 实测误报：10-01「又见了一次，她到甲城站接我」和 07-04「那次见面，我 1 点半到甲城站」
        // 余弦 91%，但那是相隔 89 天的两次见面——都在说"见面/接我/甲城站"而已。
        // 事件卡那边做过的标注实验结论一样：同一天 100% 是同一件事，隔 5~7 天只有 9%。
        const gap = Math.abs(sortTs(items[i].n) - sortTs(items[j].n)) / 86400000
        if (gap > 3 && s < 0.95) continue
        if (s >= 0.9) pairs.push({ ov: s, keep: items[i].n, drop: items[j].n })
      }
    }
    pairs.sort((x, y) => y.ov - x.ov)
  } else {
    // 没装模型时退回字面相似度（会漏掉换说法的重复，但总比没有强）
    const tok = (t) => new Set(String(t).toLowerCase().match(/[\u4e00-\u9fa5]{2}|[a-z0-9]{2,}/g) || [])
    for (let i = 0; i < notes.length; i += 1) {
      for (let j = i + 1; j < notes.length; j += 1) {
        const a = tok(notes[i].text)
        const b = tok(notes[j].text)
        let inter = 0
        for (const x of a) if (b.has(x)) inter += 1
        const ov = inter / Math.max(1, Math.min(a.size, b.size))
        if (ov >= 0.6) pairs.push({ ov, keep: notes[i], drop: notes[j] })
      }
    }
  }
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  if (pairs.length === 0) {
    return {
      v: 2,
      type: 'stack',
      children: [
        {
          type: 'callout',
          text: vec
            ? '没发现重复。相隔超过 3 天的两条不算重复（两次不同的见面也会很像）。'
            : '没发现字面重复（相似度都低于 60%）。装本地模型后能查出「换种说法讲同一件事」的重复。',
          tone: 'good',
        },
        back,
      ],
    }
  }
  return {
    v: 2,
    type: 'stack',
    children: [
      // 这里原来写的是「点一条作废较新的」，点一下就直接 setDeleted——
      // 用户连两条写的是什么都没看见就被删了（实测反馈：这是最不能忍的交互）。
      // 现在列表只负责「进对比页」，动不动手由对比页上的按钮决定。
      { type: 'text', text: `${pairs.length} 组高度相似（≥90%）。点进去看两条全文，再决定动不动。`, tone: 'muted' },
      {
        type: 'list',
        items: pairs.slice(0, 12).map((p) => ({
          title: `${Math.round(p.ov * 100)}% 相似：${String(p.drop.text).slice(0, 18)}`,
          subtitle: `跟「${String(p.keep.text).slice(0, 20)}」像 · 点开对比`,
          action: { id: 'open-dup-pair', args: { a: p.keep.id, b: p.drop.id, ov: p.ov } },
        })),
      },
      back,
    ],
  }
}

/**
 * 重复对比页：两条全文上下摆开，看清楚再决定。
 * 结论三条路：留 A 作废 B / 留 B 作废 A / 都不动。
 * 都没有「永久删除」——作废只是进回收站，随时能捞回来。
 */
function dupPairView() {
  const pair = ui.dupPair || {}
  const a = readNotes().find((n) => n.id === pair.a)
  const b = readNotes().find((n) => n.id === pair.b)
  const back = { type: 'actions', items: [{ label: '都不动，返回', action: 'page-back' }] }
  if (!a || !b) {
    return {
      v: 2,
      type: 'stack',
      children: [{ type: 'callout', text: '这两条有一条找不到了，可能已经处理过。', tone: 'warn' }, back],
    }
  }
  const day = (n) => dayStr(sortTs(n))
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `相似度约 ${Math.round((Number(pair.ov) || 0) * 100)}%。下面是两条的全文，看完再决定。`, tone: 'muted' },
      { type: 'text', text: `【A · ${day(a)}】`, tone: 'muted' },
      { type: 'text', text: String(a.text) },
      { type: 'text', text: `【B · ${day(b)}】`, tone: 'muted' },
      { type: 'text', text: String(b.text) },
      { type: 'callout', text: '作废只是移进回收站，随时能恢复；这里没有永久删除。', tone: 'info' },
      {
        type: 'actions',
        items: [
          { label: '留 A，作废 B', action: 'dup-drop', icon: 'delete' },
          { label: '留 B，作废 A', action: 'dup-drop-a', icon: 'delete' },
        ],
      },
      back,
    ],
  }
}

// ── 回收站：按删除原因分组 ───────────────────────────────
//
// 为什么只能「推断」原因：notes.jsonl 里 deleted 只是个布尔值，没存删除原因。
// 三条旁证按这个顺序判，顺序是有讲究的：
//   ① 先看正文里的「【验证】/测试」——它回答的是「这条值不值得留」，
//      跟它是怎么进来的无关。一条测试数据就算是被手动删的，用户想找它时
//      仍然会在「测试数据」那一组里翻，而不是在「手动移入」里。
//   ② 有 supersededBy 的是改正文/合并时自动留下的旧版本（store.updateNote 写的）。
//   ③ 剩下的只能认为是从详情页点「移入回收站」进来的。
//
// 分组只影响「怎么找得到」，不影响恢复规则：恢复永远是一条一条、点开确认的。
const TEST_RE = /【验证】|测试/
function trashReason(n) {
  if (TEST_RE.test(String(n.text || ''))) return 'test'
  if (n.supersededBy) return 'superseded'
  return 'manual'
}
// 组的顺序也是固定的：先「自己删的」（最可能是误删、最想捞回来），
// 再「系统换代留下的」，最后「测试数据」（多为一次性，看清了再动）。
const TRASH_GROUPS = [
  ['manual', '手动移入回收站', 'delete'],
  ['superseded', '被新版本取代', 'refresh'],
  ['test', '测试数据', 'bug'],
]
const TRASH_LABEL = Object.fromEntries(TRASH_GROUPS.map(([k, label]) => [k, label]))

/** 回收站总览：一行一组，带条数。没有条的组不出现，不摆 0 条的空行。 */
// ── 视图：自动提取设置 ──────────────────────────────────

/** 常见服务商的预设。手机上让人手打 baseURL 不现实，选了服务商就自动填好。 */
const PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'qwen', name: '通义千问', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'openai', name: 'OpenAI', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'local', name: '本机网关', baseURL: 'http://127.0.0.1:8790/v1', model: 'deepseek-chat' },
  { id: 'custom', name: '自定义', baseURL: '', model: '' },
]

const SUPPORT_URL = 'https://github.com/Theicecold/dsh-go-memo'
const AFDIAN_URL = 'https://afdian.com/a/zyllovelys'
const FEEDBACK_URL = 'https://github.com/Theicecold/dsh-go-memo/issues'

function panelVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '')
  } catch {
    return ''
  }
}

function isNewerVersion(latest, current) {
  const a = String(latest || '').split('.').map((n) => parseInt(n, 10) || 0)
  const b = String(current || '').split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return false
}

function modelSetupPaths() {
  const dir = memoDir()
  return {
    dir,
    log: path.join(dir, 'model-install.log'),
    status: path.join(dir, 'model-install.json'),
    exit: path.join(dir, 'model-install.exit'),
  }
}

function readModelInstall() {
  const { status } = modelSetupPaths()
  try {
    return JSON.parse(fs.readFileSync(status, 'utf8'))
  } catch {
    return null
  }
}

function modelInstallRunning(info) {
  if (!info || !Number(info.pid)) return false
  try {
    process.kill(Number(info.pid), 0)
    return true
  } catch {
    return false
  }
}

function supportSeen() {
  try {
    return JSON.parse(fs.readFileSync(path.join(memoDir(), 'support-seen.json'), 'utf8')).seen === true
  } catch {
    return false
  }
}

function markSupportSeen() {
  try {
    fs.mkdirSync(memoDir(), { recursive: true })
    fs.writeFileSync(path.join(memoDir(), 'support-seen.json'), JSON.stringify({ seen: true, at: Date.now() }) + '\n')
  } catch {
    /* 写不进去最多下次再看一次 */
  }
}

// 第一个面板会话显示一次支持作者页；marked 后即使不点“继续”也不会在下次启动再弹。
let supportPending = !supportSeen()

function supportView(permanent = false) {
  return {
    v: 2,
    type: 'stack',
    title: permanent ? '支持作者' : '谢谢你用记忆本',
    children: [
      {
        type: 'text',
        text: permanent
          ? '记忆本是完全免费、纯本地的插件。如果它帮到了你，可以点个 Star 或请作者喝瓶可乐；完全自愿，不影响任何功能。'
          : '第一次打开记忆本，先谢谢你愿意试试它。这个插件免费、纯本地、不收集你的记忆；如果它帮到了你，可以点个 Star 或请作者喝瓶可乐，完全自愿。',
        tone: 'muted',
      },
      {
        type: 'list',
        items: [
          { title: '去 GitHub 点 Star', subtitle: '项目主页 · Theicecold/dsh-go-memo', icon: 'star', action: 'support-star' },
          { title: '去爱发电支持作者', subtitle: '请作者喝瓶可乐，完全自愿', icon: 'heart', action: 'support-afdian' },
          { title: '反馈 / 评论', subtitle: '通过 GitHub Issue 提交，或复制 / 存到本机', icon: 'feedback', action: 'open-feedback' },
        ],
      },
      {
        type: 'text',
        text: '支持作者、反馈和评论以后一直在「全部设置」里，不会反复弹窗。',
        tone: 'muted',
      },
      {
        type: 'text',
        text: '小贴士：长按我的回复 →「记到记忆本」；想让我一直记得关键的事，去 整理 → 常驻记忆 钉几条。',
        tone: 'muted',
      },
      {
        type: 'actions',
        items: [
          { label: permanent ? '返回设置' : '继续使用', action: permanent ? 'open-settings' : 'support-continue', icon: 'check' },
        ],
      },
    ],
  }
}

function feedbackView() {
  return {
    v: 2,
    type: 'stack',
    title: '反馈与评论',
    children: [
      {
        type: 'text',
        text: '写几句使用感受、评论或遇到的问题。默认打开 GitHub Issue 让你确认提交；没有 GitHub 账号可以复制内容或先存到本机。',
        tone: 'muted',
      },
      {
        type: 'form',
        submit: 'feedback-submit',
        submitLabel: '提交反馈',
        children: [
          {
            type: 'textField',
            label: '反馈或评论内容（最多 400 字）',
            bind: 'data.feedback',
            placeholder: '哪里好用、哪里不好用，或者遇到什么问题…',
            multiline: true,
            maxLength: 400,
          },
          {
            type: 'select',
            label: '提交方式',
            bind: 'data.feedbackMethod',
            value: 'github',
            options: [
              { label: '打开 GitHub Issue（会预填内容）', value: 'github' },
              { label: '复制到剪贴板', value: 'copy' },
              { label: '保存到本机', value: 'local' },
            ],
          },
        ],
      },
      { type: 'actions', items: [{ label: '查看已有 Issue', action: 'feedback-list' }] },
      { type: 'actions', items: [{ label: '返回', action: 'page-back' }] },
    ],
  }
}

/** 面板里所有 bind: data.* 控件的当前值。App 的 bind 会覆盖字面 value，
 * 所以每次打开/跳转后必须把这些值推给 App，否则输入框和下拉会显示为空/“选择”。 */
function formData() {
  let cfg = {}
  try {
    cfg = loadConfig()
  } catch {
    cfg = {}
  }
  const api = cfg.extractApi || {}
  const provider =
    PROVIDERS.find((p) => p.baseURL && p.baseURL === api.baseURL)?.id || PROVIDERS[PROVIDERS.length - 1].id
  const note = ui.openId ? findNote(ui.openId) : null
  const editNote = ui.edit ? findNote(ui.edit) : null
  return {
    query: ui.query || '',
    cat: ui.cat || 'all',
    src: ui.src || 'all',
    range: ui.range || 'all',
    text: '',
    kind: note ? noteKind(note) : 'fact',
    tags: '',
    tag: '',
    removeTag: '',
    editText: editNote ? String(editNote.text) : '',
    provider,
    baseURL: api.baseURL || '',
    model: api.model || '',
    apiKey: '',
    sources: (cfg.eventSources || []).join('，'),
    semanticQuery: ui.semanticQuery || '',
    semanticResultText: ui.semanticResultText || '还没有结果。输入一句话后点「按意思找」。',
    tagFrom: ui.tagFrom || '',
    tagTo: ui.tagTo || '',
    tagDelete: ui.tagDelete || '',
    candText: ui.candText || '',
    feedback: '',
    feedbackMethod: 'github',
    enabled: cfg.enabled === false ? 'off' : 'on',
    autoInject: cfg.autoInject === false ? 'off' : 'on',
    recallLimit: String(cfg.recallLimit ?? ''),
    injectBudget: String(cfg.injectBudget ?? ''),
    minScore: String(cfg.minScore ?? ''),
    minQueryChars: String(cfg.minQueryChars ?? ''),
    expireDays: String(cfg.expireDays ?? ''),
    archiveEvery: String(cfg.archiveEvery ?? ''),
    semantic: cfg.semantic === 'off' ? 'off' : 'auto',
    semanticMinScore: String(cfg.semanticMinScore ?? ''),
    extractEvery: String(cfg.extractEvery ?? ''),
    extractMinChars: String(cfg.extractMinChars ?? ''),
  }
}

/** 总开关关闭时，面板的写操作全部拒绝；设置页本身仍可用（要能重新打开）。 */
function writesBlocked() {
  try {
    return loadConfig().enabled === false
  } catch {
    return false
  }
}
const BLOCKED_TOAST = '记忆本总开关已关闭，请到「全部设置」开启'

/** Key 脱敏：只露最后 4 位。不露完整 key 是因为面板要截图给人看的时候不能带出去。 */
function maskKey(k) {
  const s = String(k || '')
  if (!s) return ''
  if (s.length <= 8) return '····'
  return `····${s.slice(-4)}`
}

/**
 * 自动提取设置。
 *
 * 为什么要有这一页：配置项做出来之后，用户得自己去改 config.json——在手机上这是反人类。
 * 所有的开关、「填一个 key 就能用」，都必须能在这儿点完。
 */
function extractSetView() {
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  let cfg = {}
  try {
    cfg = loadConfig()
  } catch {
    cfg = {}
  }
  const mode = cfg.extract || 'off'
  const api = cfg.extractApi || {}
  const hasKey = Boolean(api.apiKey)
  const provider = PROVIDERS.find((p) => p.baseURL && (p.baseURL === api.baseURL)) || PROVIDERS[PROVIDERS.length - 1]

  // 候选统计：让用户知道开了之后有没有真在工作
  let cands = []
  try {
    cands = readCandidates()
  } catch {
    cands = []
  }
  const pending = cands.filter((c) => c.state === 'pending').length
  const lastTs = cands.length ? new Date(Math.max(...cands.map((c) => Number(c.ts) || 0))) : null

  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'keyValue',
        items: [
          ['当前模式', mode === 'off' ? '关（只手动记）' : mode === 'host' ? '宿主模型（零成本）' : '外部 API'],
          ['API Key', hasKey ? `已配置 ${maskKey(api.apiKey)}` : '未配置'],
          ...(lastTs ? [['最近提取', lastTs.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) + `（待确认 ${pending} 条）`]] : []),
        ],
      },
      {
        type: 'actions',
        items: [
          { label: mode === 'off' ? '✓ 关闭' : '关闭', action: { id: 'pick-extract', args: { mode: 'off' } } },
          { label: mode === 'host' ? '✓ 宿主模型' : '宿主模型', action: { id: 'pick-extract', args: { mode: 'host' } } },
          { label: mode === 'api' ? '✓ 外部 API' : '外部 API', action: { id: 'pick-extract', args: { mode: 'api' } } },
        ],
      },
      {
        type: 'form',
        submit: 'save-extract-api',
        submitLabel: '保存 API 设置',
        children: [
          {
            type: 'select',
            label: '服务商',
            bind: 'data.provider',
            value: provider.id,
            options: PROVIDERS.map((p) => ({ label: p.name, value: p.id })),
          },
          {
            type: 'textField',
            label: 'API 地址',
            bind: 'data.baseURL',
            value: api.baseURL || '',
            placeholder: 'https://api.deepseek.com/v1',
          },
          {
            type: 'textField',
            label: '模型',
            bind: 'data.model',
            value: api.model || '',
            placeholder: 'deepseek-chat',
          },
          {
            type: 'textField',
            label: hasKey ? `API Key（已配置 ${maskKey(api.apiKey)}，留空不改）` : 'API Key',
            bind: 'data.apiKey',
            value: '',
            placeholder: 'sk-…（粘贴到这里）',
          },
        ],
      },
      // 连接测试的结果（上次点「测试连接」留下的）
      ...(() => {
        const t = readApiTest()
        if (!t) return []
        const when = new Date(t.ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        return [
          t.ok
            ? { type: 'callout', text: `上次测试（${when}）：连接正常，${t.ms}ms，模型回了「${t.reply || ''}」`, tone: 'good' }
            : { type: 'callout', text: `上次测试（${when}）：失败 —— ${t.reason || '未知原因'}`, tone: 'bad' },
        ]
      })(),
      {
        type: 'text',
        text: '外部 API 会把对话内容，以及最多 3 条相关旧记忆的片段一并发出。key 只存在本机，界面上只显示后四位。',
        tone: 'muted',
      },
      {
        type: 'actions',
        items: [
          ...(hasKey ? [{ label: '测试连接', action: 'test-api', icon: 'retry' }] : []),
          ...(hasKey ? [{ label: '清空 Key', action: 'clear-api-key' }] : []),
          { label: '返回整理', action: 'page-back' },
        ],
      },
    ],
  }
}

// ── 视图：待归档（自动提取的候选） ────────────────────

/**
 * 候选列表。自动提取的产出不直接进库——它一定会出错（今天两次内容错误都是人看出来的）。
 * 候选先摆出来，人过一眼再决定。之前只有 memo_candidates 工具能看，手机上等于没有入口。
 */
function candsView() {
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  let all = []
  try {
    all = readCandidates()
  } catch {
    all = []
  }
  const pending = all.filter((c) => c.state === 'pending').reverse()
  const done = all.length - pending.length
  if (!pending.length) {
    return {
      v: 2,
      type: 'stack',
      children: [
        {
          type: 'callout',
          text:
            all.length === 0
              ? '还没有候选。自动提取要把 config.json 里 extract 设成 host 或 api 才会工作（默认 off，不影响手动记录）。'
              : `没有待确认的候选。历史上处理过 ${done} 条。`,
          tone: 'info',
        },
        back,
      ],
    }
  }
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'text',
        text: `${pending.length} 条待确认。点开看完整内容，再决定收不收。${pending.length > 50 ? '这里只列最近 50 条，处理一些后再来。' : ''}`,
        tone: 'muted',
      },
      {
        type: 'list',
        items: pending.slice(0, 50).map((c) => {
          const cd = c.candidate || {}
          return {
            title: String(cd.text || '').slice(0, 30),
            subtitle: `${cd.action === 'update' ? '更新' : '新增'} · ${String(c.why || '').slice(0, 26)}`,
            action: { id: 'open-cand', args: { id: c.id } },
          }
        }),
      },
      ...(pending.some((c) => c.candidate?.action !== 'update')
        ? [
            {
              type: 'actions',
              items: [
                {
                  label: ui.confirm?.startsWith('cand-all-add:') ? '再点一次，收下全部新增' : '收下全部新增（不含更新）',
                  action: 'cand-accept-all-add',
                },
              ],
            },
          ]
        : []),
      back,
    ],
  }
}

/** 候选详情：完整文本 + 为什么值得记 + 收/不收。 */
function candView() {
  const back = { type: 'actions', items: [{ label: '返回', action: 'page-back' }] }
  let cand = null
  try {
    cand = readCandidates().find((c) => c.id === ui.candId) || null
  } catch {
    cand = null
  }
  if (!cand) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: '这条候选找不到了，可能已经处理过。', tone: 'warn' }, back] }
  }
  const cd = cand.candidate || {}
  const isUpdate = cd.action === 'update'
  const settled = cand.state !== 'pending'
  const target = isUpdate ? readNotes().find((n) => n.id === cd.targetId && !n.deleted && !n.supersededBy) : null
  return {
    v: 2,
    type: 'stack',
    children: [
      ...(settled
        ? [{ type: 'callout', text: cand.state === 'accepted' ? '这条已经收进记忆库了。' : '这条已经丢弃了。', tone: cand.state === 'accepted' ? 'good' : 'info' }]
        : []),
      { type: 'text', text: String(cd.text || '') },
      ...(!settled && !(isUpdate && !target)
        ? [
            {
              type: 'form',
              submit: 'cand-accept-edit',
              submitLabel: isUpdate ? '改好并替换' : '改好并收下',
              children: [
                {
                  type: 'textField',
                  label: '先改内容再收下（可直接收原文就用下方按钮）',
                  bind: 'data.candText',
                  multiline: true,
                  maxLength: EDIT_MAX_CHARS,
                },
              ],
            },
          ]
        : []),
      {
        type: 'keyValue',
        items: [
          ['动作', isUpdate ? `更新 ${cd.targetId || ''}` : '新增一条'],
          ['来源', cand.source === 'api' ? '外部模型提取' : '宿主模型'],
          ['为什么', String(cand.why || '—')],
        ],
      },
      ...(cd.tags?.length ? [{ type: 'text', text: `标签：${cd.tags.join(' / ')}`, tone: 'muted' }] : []),
      ...(isUpdate && !settled
        ? [
            {
              type: 'text',
              text: target ? `将被替换：${String(target.text).slice(0, 160)}` : '要替换的目标记忆不存在，这条更新无法收下。',
              tone: target ? 'muted' : 'warn',
            },
          ]
        : []),
      ...(settled
        ? []
        : [
            {
              type: 'callout',
              text: isUpdate ? '收下会替换那条旧记忆（旧版留档，检索只返回新的）。' : '收下会新建一条，来源标为「自动提取」。',
              tone: 'info',
            },
            {
              type: 'actions',
              items: [
                ...(isUpdate && !target
                  ? []
                  : [{ label: isUpdate ? '收下并替换' : '收下这条', action: 'cand-accept', icon: 'check' }]),
                { label: ui.confirm === `cand-reject:${cand.id}` ? '再点一次，丢弃' : '丢弃', action: 'cand-reject', icon: 'delete' },
              ],
            },
          ]),
      back,
    ],
  }
}

function trashView() {
  const dead = readNotes().filter((n) => n.deleted)
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  if (dead.length === 0) {
    return { v: 2, type: 'stack', children: [{ type: 'callout', text: '没有作废的记忆', tone: 'good' }, back] }
  }
  const count = new Map()
  for (const n of dead) count.set(trashReason(n), (count.get(trashReason(n)) || 0) + 1)
  const rows = TRASH_GROUPS.filter(([k]) => count.get(k)).map(([k, label, icon]) => ({
    title: label,
    subtitle: `${count.get(k)} 条 · 点开看这一组`,
    trailing: `${count.get(k)} 条`,
    icon,
    action: { id: 'open-trash-group', args: { g: k } },
  }))
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `回收站 ${dead.length} 条，按删除原因分成 ${rows.length} 组。`, tone: 'muted' },
      { type: 'list', items: rows },
      // 把「没有批量恢复」也说明白：用户找不到那个按钮时，得知道是故意没有的
      {
        type: 'text',
        text: '恢复要逐条来：点开看全文，再按两下确认。被新版本取代的旧档不能单独恢复，只能查看或永久删除。',
        tone: 'muted',
      },
      back,
    ],
  }
}

/**
 * 某一组里的条目。
 *
 * 这里原来把 restore 直接绑在列表项上：点一下那条就恢复了（用户点它只是想看全文）。
 * 现在列表项只负责「点开看这一条」，恢复是详情页里的按钮，还要再点一次确认。
 */
function trashGroupView() {
  const key = ui.trashGroup
  const dead = readNotes()
    .filter((n) => n.deleted && trashReason(n) === key)
    // 同组里按作废时间新的在前：刚删的通常就是刚想捞回来的
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
  const perPage = 50
  const pages = Math.max(1, Math.ceil(dead.length / perPage))
  const page = Math.min(Math.max(0, ui.page), pages - 1)
  const shown = dead.slice(page * perPage, (page + 1) * perPage) // list 上限 50 条
  const back = { type: 'actions', items: [{ label: '返回回收站', action: 'trash-groups', icon: 'archive' }] }
  if (dead.length === 0) {
    return {
      v: 2,
      type: 'stack',
      children: [{ type: 'callout', text: `「${TRASH_LABEL[key] || key}」这一组已经空了。`, tone: 'good' }, back],
    }
  }
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: `${TRASH_LABEL[key] || '回收站'} · ${dead.length} 条 · 第 ${page + 1}/${pages} 页`, tone: 'muted' },
      {
        type: 'list',
        items: shown.map((n) => ({
          title: String(n.text).slice(0, 26),
          subtitle: dayStr(n.ts),
          action: { id: 'open-note', args: { id: n.id, ro: 1 } },
        })),
      },
      {
        type: 'text',
        text:
          key === 'superseded'
            ? '这些是已被新版本取代的旧档：能查看或永久删除，不能直接恢复。'
            : '点一条看全文；要恢复就在那一页按「恢复这条」，再按一次确认。',
        tone: 'muted',
      },
      {
        type: 'actions',
        items: [
          ...(page > 0 ? [{ label: '上一页', action: 'page-prev' }] : []),
          ...(page + 1 < pages ? [{ label: `下一页 ${page + 2}/${pages}`, action: 'page-next' }] : []),
          { label: '返回回收站', action: 'trash-groups', icon: 'archive' },
        ],
      },
    ],
  }
}

/**
 * 改正文。
 *
 * 为什么单独一页而不是在详情里就地编辑：详情页已经是「读」的语境（正文、状态、
 * 相关记忆），把输入框塞进去，人就分不清哪个是我在读的、哪个是我在写的。
 * 一页只做一件事，改错了「不改了」退回去，原文一个字都没动。
 *
 * 预填的关键在 bind：输入框显示的是 data.editText（App 里 bind 的值优先于 value
 * 字面量），所以打开这一页时必须由 open-edit 把当前正文 patch 进数据里，否则框是空的。
 * value 也照写一份——只当老版本 App 不认 bind 时的后备。
 */
function editView() {
  const note = findNote(ui.edit)
  const back = { type: 'actions', items: [{ label: '不改了', action: 'edit-cancel' }] }
  if (!note) {
    return {
      v: 2,
      type: 'stack',
      children: [{ type: 'callout', text: '这条记忆找不到了', tone: 'warn' }, back],
    }
  }
  if (String(note.text).length > EDIT_MAX_CHARS) {
    return {
      v: 2,
      type: 'stack',
      children: [
        {
          type: 'callout',
          text: `这条有 ${String(note.text).length} 字，超过面板单次提交上限（${EDIT_MAX_CHARS} 字）。请让 AI 用 memo_update 改，避免提交被截断。`,
          tone: 'warn',
        },
        back,
      ],
    }
  }
  return {
    v: 2,
    type: 'stack',
    children: [
      // 先把「不会覆盖」讲清楚：用户怕的正是改一下就没了原文
      {
        type: 'callout',
        text: '保存不是覆盖：旧版本会留档、标成「已被取代」，检索里只剩你改完的这句。',
        tone: 'info',
      },
      {
        type: 'form',
        submit: 'save-edit',
        submitLabel: '保存修改',
        children: [
          {
            type: 'textField',
            label: '记忆内容',
            bind: 'data.editText',
            value: String(note.text),
            multiline: true,
            maxLength: EDIT_MAX_CHARS,
          },
        ],
      },
      { type: 'text', text: `原句（留档的就是它）：${String(note.text).slice(0, 120)}`, tone: 'muted' },
      back,
    ],
  }
}

function detailView() {
  const note = findNote(ui.openId)
  const back = { type: 'actions', items: [{ label: '返回', action: 'page-back' }] }
  if (!note) {
    return {
      v: 2,
      type: 'stack',
      children: [{ type: 'callout', text: '这条记忆找不到了', tone: 'warn' }, back],
    }
  }
  const { sources } = splitTags(live())
  const tags = note.tags || []
  const srcTags = tags.filter((t) => sources.some((s) => s.tag === t))
  const catTags = tags.filter((t) => !srcTags.includes(t))
  // 二次确认按「要做什么」分开记：ui.confirm 里存 'forget:<id>' / 'restore:<id>' / 'purge:<id>'。
  // 原来只存 id，于是「移入回收站」「恢复」「永久删除」共用一个待确认状态——
  // 点一下「恢复」，页面旁边立刻冒出「永久删除」，而这两件事的意图完全相反。
  const armed = (kind) => ui.confirm === `${kind}:${note.id}`
  // 刚改完的那条：把「旧版去哪了」说清楚。用户改完必须能一眼确认
  // 「新内容生效了 + 原文没被覆盖」，否则下次还是不敢改。
  const justSaved = ui.notice && ui.notice.id === note.id ? ui.notice.text : ''
  // 只让改「当前有效」的那条：
  //   · 已作废的（回收站里）先恢复再改，否则 updateNote 会凭空多出一条活记录，
  //     用户会以为删掉的东西自己爬回来了；
  //   · 已被取代的旧版本该去改它的新版本，改旧版只会再造一条没人看得见的分支。
  const canEdit = !note.deleted && !note.supersededBy
  // 从回顾页点进来的详情：只读。回顾是「翻旧账」，不是「改旧账」；
  // 想改就去「搜索」里找到它，那是另一条路径，用户心里也分得清。
  const ro = Boolean(ui.ro)
  return {
    v: 2,
    type: 'stack',
    children: [
      ...(justSaved ? [{ type: 'callout', text: justSaved, tone: 'good' }] : []),
      { type: 'text', text: String(note.text) },
      {
        type: 'keyValue',
        items: [
          // 回顾是按事件时间分月的，详情却显示 ts（写入/导入时间）就会自相矛盾：
          // 点开 2025-05 的条目显示 2026-11，用户会以为分组错了。
          // 所以有 eTs 就用 eTs，另起一行交代「这条是哪天记下的」。
          ['时间', dayStr(sortTs(note))],
          ...(note.eTs ? [['记于', dayStr(note.ts)]] : []),
          ['分类', catTags.join(' / ') || '无'],
          ['来源', srcTags.join(' / ') || '—'],
          ['被参考', `${readHits()[note.id]?.c || 0} 次`],
          ['常驻', note.pinned ? '是（每轮都会带给 AI）' : '否'],
          ['状态', note.deleted ? `已作废（${TRASH_LABEL[trashReason(note)]}）` : note.supersededBy ? '已被新版本取代' : '正常'],
        ],
      },
      // 回收站里的条目：先把「它在哪、为什么在、恢复怎么做」讲明白，
      // 否则用户看到「已作废」会以为是哪次操作把这条吞了。
      ...(note.deleted && !note.supersededBy
        ? [
            {
              type: 'callout',
              text: `这条在回收站里，归在「${TRASH_LABEL[trashReason(note)]}」这一组。恢复只放回这一条，得按两下确认。`,
              tone: 'info',
            },
          ]
        : []),
      ...(note.deleted && note.supersededBy
        ? [
            {
              type: 'callout',
              text: '这是已被新版本取代的旧版本，不能直接恢复，否则两个版本会同时有效。要找回内容，看当前版本或永久删除这条旧档。',
              tone: 'warn',
            },
          ]
        : []),
      // 只读时要说明「为什么没有改的按钮」，否则用户以为功能丢了
      ...(ro && !note.deleted
        ? [{ type: 'text', text: '从回顾点进来的，这页只读；要改这一条，去「搜索」里找到它。', tone: 'muted' }]
        : []),
      // 入口紧跟在「状态」下面：发现自己记错的那一刻，改的按钮就在眼前，
      // 不用先滑到页面最底去找。
      // 不写 style:'primary'——v2 里那个样式由 App 保留，写了会被忽略（检查器也会提示），
      // 这一行只有「改这条」一个按钮，本来就够显眼。
      ...(canEdit && !ro && String(note.text).length <= EDIT_MAX_CHARS
        ? [{ type: 'actions', items: [{ label: '改这条', action: 'open-edit', icon: 'edit' }] }]
        : []),
      ...(canEdit && !ro && String(note.text).length > EDIT_MAX_CHARS
        ? [{ type: 'text', text: `这条较长（${String(note.text).length} 字），超过面板提交上限，改正文请让 AI 用 memo_update。`, tone: 'muted' }]
        : []),
      ...(canEdit && !ro
        ? [
            {
              type: 'actions',
              items: [{ label: note.pinned ? '取消常驻' : '设为常驻', action: 'pin-note', icon: 'pin' }],
            },
          ]
        : []),
      // 旧版本被点进来时，给一条往新版本走的路；这也是「历史还在」的现场证据。
      // 措辞要分两种：留在库里的旧版是「留档」；被移进回收站的旧版现在从
      // 「被新版本取代」那一组里也点得进来，再说「它不在回收站里」就是撒谎。
      ...(note.supersededBy
        ? [
            {
              type: 'callout',
              text: note.deleted
                ? '这条是被取代的旧版本，新版本还在库里，点下面那个去看。'
                : '这条已被新版本取代：旧版本已留档，可在回收站外查到历史（它不在回收站里，检索也不会再返回它）。',
              tone: 'info',
            },
            {
              type: 'actions',
              items: [{ label: '看当前版本', action: { id: 'open-note', args: { id: note.supersededBy } }, icon: 'refresh' }],
            },
          ]
        : []),
      ...relatedItems(note, ro),
      // 只读模式整块表单不出现：「加分类」也是写操作，回顾页不带它过来。
      // 回收站里的条目也不给：先恢复再改，否则等于在垃圾桶里整理东西。
      ...(ro || note.deleted
        ? []
        : [
            {
              type: 'form',
              submit: 'set-kind',
              submitLabel: '保存类型',
              children: [
                {
                  type: 'select',
                  label: '这条属于',
                  bind: 'data.kind',
                  value: noteKind(note),
                  options: [
                    { label: '长期事实 / 偏好 / 口径', value: 'fact' },
                    { label: '生活事件', value: 'event' },
                  ],
                },
              ],
            },
            {
              type: 'form',
              submit: 'add-tag',
              submitLabel: '加分类',
              children: [
                { type: 'textField', label: '给这条加个分类', bind: 'data.tag', placeholder: '家人 / 工作 / 健康' },
              ],
            },
            {
              type: 'form',
              submit: 'remove-tag',
              submitLabel: '去掉这个分类/来源',
              children: [
                { type: 'textField', label: '要去掉的分类名', bind: 'data.removeTag', placeholder: '只写已存在的标签' },
              ],
            },
          ]),
      {
        type: 'actions',
        items: [
          // 回收站里的条目：恢复 + 永久删除，都要点第二下才算数。
          // 恢复在只读页上也给——从回收站点进来就是为了捞出它，
          // 但那是「逐条」的，没有一键恢复一组。
          ...(note.deleted
            ? [
                ...(note.supersededBy
                  ? []
                  : [
                      {
                        label: armed('restore') ? '再点一次，恢复这条' : '恢复这条',
                        action: 'restore',
                        icon: 'retry',
                      },
                    ]),
                {
                  label: armed('purge') ? '再点一次，永久删除' : '永久删除（不可恢复）',
                  action: 'purge',
                  icon: 'delete',
                  style: 'plain',
                },
              ]
            : ro
              ? []
              : [
                  {
                    label: armed('forget') ? '再点一次，移入回收站' : '移入回收站',
                    action: 'forget',
                    icon: 'delete',
                  },
                ]),
          { label: '返回', action: 'page-back' },
        ],
      },
    ],
  }
}

// ── 路由 ────────────────────────────────────────────────

function route() {
  // 第一次打开面板：先展示一次支持作者页；标过 seen 后不再出现。
  if (supportPending && !ui.openId && !ui.sub && ui.tab === 'see' && !ui.query && ui.src === 'all') {
    markSupportSeen()
    return supportView(false)
  }
  // 改正文是「详情之上的一层」：openId 还在（要读原句），但页面换成表单
  if (ui.openId && ui.edit === ui.openId) return editView()
  if (ui.openId) return detailView()
  if (ui.sub) {
    switch (ui.sub) {
      case 'write':
        return writeView()
      case 'inject':
        return injectView()
      case 'cats':
        return catsView()
      case 'dup':
        return dupView() // 列表
      case 'dup-pair':
        return dupPairView() // 对比（只在 open-dup-pair 之后进）
      case 'extract-set':
        return extractSetView()
      case 'cands':
        return candsView()
      case 'cand':
        return candView()
      case 'trash':
        return trashView() // 分组总览
      case 'trash-group':
        return trashGroupView() // 某一组里的条目（只在 open-trash-group 之后进）
      case 'bulk-tag':
        return bulkTagView() // 批量加标签的确认页（只在 bulk-tag-prepare 之后进）
      case 'sem':
        return semView()
      case 'sources':
        return sourcesView()
      case 'settings':
        return settingsView()
      case 'support':
        return supportView(true)
      case 'feedback':
        return feedbackView()
      case 'semantic':
        return semanticSearchView()
      case 'tags':
        return tagsView()
      case 'conflicts':
        return conflictsView()
      case 'conflict':
        return conflictDetailView()
      case 'backups':
        return backupsView()
      case 'backup-detail':
        return backupDetailView()
      case 'health':
        return healthView()
      case 'pinned':
        return pinnedView()
      case 'model':
        return modelSetupView()
      case 'more':
        return moreView()
      // 回顾的三个子页 + 时间轴的下一层
      case 'month':
        return monthView()
      case 'random':
        return randomView()
      case 'year':
        return yearView()
      default:
        break
    }
  }
  switch (ui.tab) {
    case 'find':
      return findView()
    case 'again':
      return timelineView()
    case 'tidy':
      return tidyView()
    default:
      return seeView()
  }
}

// ── 安装 ────────────────────────────────────────────────

export function installPanel(ctx) {
  // 这里的 ctx 是 index.js 通过 ctx.inject(['dshGo'], cb) 拿到的 scoped ctx。
  //
  // 为什么必须走 inject：Cordis 的 ctx 是受控代理，没 inject 就访问 ctx.dshGo 会抛
  // "cannot get property dshGo without inject"（日志里抓到过 50 次）。
  // 代价：那个子 fiber 在桥接换代时会被销毁，连带这次注册失效 —— 所以下面有保活轮询，
  // 并且 index.js 会把这里返回的 stop() 挂到 fiber 的 dispose 上，避免定时器泄漏。
  // 已知边界：真正的桥接换代之后，scoped ctx 本身可能已经不可用，那只能等引擎重载；
  // 保活覆盖的是「注册句柄丢了但 ctx 还活着」这一类，别指望它治好换代。
  // 清单声明了 message.actions，就必须用 dshGo.on 接这个 id；面板 actions 管不了它
  const logError = (msg) => {
    try {
      fs.appendFileSync(path.join(memoDir(), 'panel-error.log'), `[${new Date().toISOString()}] ${msg}\n`)
    } catch {}
  }

  const onSave = (scope) => {
    const text = messageText(scope)
    if (text.length < MIN_NOTE_CHARS) return { toast: '这条太短了，没记' }
    if (writesBlocked()) return { toast: BLOCKED_TOAST }
    const saved = saveNewNote(text, {
      kind: 'fact',
      evidence: '长按回复保存',
      session: scope?.sessionId || '',
    })
    if (!saved) return { toast: '写入失败，稍后再试' }
    focusSavedNote(saved.id)
    const preview = String(text).replace(/\s+/g, ' ').slice(0, 18)
    return {
      toast: saved.duplicate ? `这条已在记忆本里：${preview}…` : `已记到记忆本：${preview}…`,
      open: 'panel:memo',
    }
  }
  try {
    ctx.dshGo.on('save-message', onSave)
  } catch (error) {
    logError(`on(save-message) 失败: ${String(error?.message || error)}`)
  }

  let handle = null
  let failures = 0
  let timer = null
  const def = buildPanel()
  const register = () => {
    try {
      if (handle && typeof handle.isLive === 'function' && handle.isLive()) return
      handle = ctx.dshGo.panel('memo', def)
      failures = 0
    } catch (error) {
      failures += 1
      // 只在头几次、以及每 10 次记一条：连续失败时每 5 秒刷一行日志，
      // 会把真正有用的报错淹没，还白占磁盘。
      if (failures <= 3 || failures % 10 === 0) {
        logError(`注册失败（第 ${failures} 次）: ${String(error?.message || error)}`)
      }
      // 连续失败 20 次（约 100 秒）就停：同一个死 ctx 再试也不会有结果，
      // 留着定时器只是空转。引擎重载后 apply 会重新装一次。
      if (failures >= 20 && timer) {
        clearInterval(timer)
        timer = null
      }
    }
  }
  register()
  // 保活：只在注册确实丢了的时候补一次，不每秒硬访问（避免刷日志）
  timer = setInterval(() => {
    try {
      if (!handle) return register()
      if (typeof handle.isLive === 'function' && !handle.isLive()) {
        handle = null
        register()
      }
    } catch {}
  }, 5000)
  if (typeof timer?.unref === 'function') timer.unref()
  return () => {
    if (timer) clearInterval(timer)
    timer = null
  }
}

function buildPanel() {
  const onSave = (scope) => {
    const text = messageText(scope)
    if (text.length < MIN_NOTE_CHARS) return { toast: '这条太短了，没记' }
    if (writesBlocked()) return { toast: BLOCKED_TOAST }
    const saved = saveNewNote(text, {
      kind: 'fact',
      evidence: '长按回复保存',
      session: scope?.sessionId || '',
    })
    if (!saved) return { toast: '写入失败，稍后再试' }
    focusSavedNote(saved.id)
    const preview = String(text).replace(/\s+/g, ' ').slice(0, 18)
    return {
      toast: saved.duplicate ? `这条已在记忆本里：${preview}…` : `已记到记忆本：${preview}…`,
      open: 'panel:memo',
    }
  }

  // 换视图 / 打开页面时统一重置「只对上一页有意义」的状态，避免半截的二次确认、
      // 编辑态、一次性提示跟着用户跑到下一页。
      // 顺序很重要：先清再套 patch。open-edit 这类动作要「带着 edit 进下一页」，
      // 反过来写会把它自己刚设的状态抹掉。
      // bulk 一起清：待确认的批量操作只能活一页，离开这一页就作废——
      // 免得用户在别的页面待了半天，回来一按「确认」改的还是一小时前那批。
      const go = (patch) => {
        supportPending = false
        ui.confirm = ''
        ui.edit = ''
        ui.notice = null
        ui.bulk = null
        // 只读标记跟着页面走：任何一次跳转都退回可写，别让「回顾进来」的只读
        // 悄悄传染到后面从「搜索」点开的详情页上。
        // month / trashGroup 不在这里清：从详情返回时要保留 sub='month'（或
        // sub='trash-group'），而这个月 / 这一组得还在。
        ui.ro = false
        // dupPair 不在这里清：进对比页时正是要带着它过去。
        // 由 setDupPair 显式管理——离开对比页的那些动作会自己把它设回 null。
        Object.assign(ui, patch)
        // bind 字段全部靠 data.* 驱动：跳转后顺手把当前值推回 App。
        return { refresh: true, patch: formData() }
      }
  const setDupPair = (pair) => {
    ui.dupPair = pair
    return { refresh: true }
  }

  return {
    data: (scope, emit) => {
      try {
        emit(formData())
      } catch {
        /* 面板数据失败不阻断渲染 */
      }
      return () => {}
    },
    view: (scope) => {
      const sid = String(scope?.sessionId || '')
      if (sid && ui.sessionId !== sid) {
        if (ui.sessionId) Object.assign(ui, UI_DEFAULTS, { sessionId: sid })
        else ui.sessionId = sid
      }
      try {
        const view = route()
        // 全局面板的强调色：让记忆本在系统默认的灰白里有一点自己的颜色。
        if (view && view.v === 2) view.accent = 'violet'
        // 根容器默认收紧：App 外面还有一层插件内容卡片，这里再留大边距会显得空。
        // 只补没写过的字段，子页面自己指定的布局不动。
        if (view && view.v === 2 && (view.type === 'stack' || view.type === 'row')) {
          const rawStyle = view.style
          const style = rawStyle && typeof rawStyle === 'object' && !Array.isArray(rawStyle) && !('$' in rawStyle) ? { ...rawStyle } : {}
          if (!style.padding) style.padding = 'S'
          if (!style.gap) style.gap = 'S'
          // 二级/三级设置页也统一铺一层淡紫底色，否则只有首页和按钮有颜色。
          // 用 root 自己的 card，不额外套容器。
          if (!style.card) style.card = 'tinted'
          view.style = style
        }
        return view
      } catch (error) {
        try {
          fs.appendFileSync(path.join(memoDir(), 'panel-error.log'), `[${new Date().toISOString()}] ${String(error?.stack || error)}\n`)
        } catch {}
        return {
          v: 2,
          type: 'stack',
          children: [
            { type: 'callout', text: `这一页画不出来：${String(error?.message || error).slice(0, 80)}`, tone: 'bad' },
            { type: 'actions', items: [{ label: '回首页', action: 'exit' }] },
          ],
        }
      }
    },
    actions: {
      'save-message': onSave,

      // —— 四个顶层视图 ——
      'open-see': () => go({ tab: 'see', sub: '', openId: '', page: 0, month: '', query: '', cat: '', range: 'all' }),
      'open-find': () => go({ tab: 'find', sub: '', openId: '', page: 0, month: '' }),
      // 回顾不记 month：它自己就是时间轴，从哪儿进来都从月份总览开始
      'open-again': () => go({ tab: 'again', sub: '', openId: '', page: 0, month: '' }),
      'open-tidy': () => go({ tab: 'tidy', sub: '', openId: '', month: '' }),
      'open-more': () => go({ sub: 'more', openId: '' }),
      // 旧版首页的「收起」，保留成回首页
      exit: () => go({ tab: 'see', sub: '', openId: '', page: 0, cat: '', query: '', range: 'all', month: '' }),

      // —— 回顾：三个子页 + 时间轴的下一层 + 换一批 ——
      'again-timeline': () => go({ sub: '', openId: '', month: '' }),
      'again-random': () => go({ sub: 'random', openId: '', month: '' }),
      'again-year': () => go({ sub: 'year', openId: '', month: '' }),
      'open-month': (scope, event) => go({ sub: 'month', openId: '', month: String(event?.value?.m || '') }),
      // 换一批 = 换个种子重抽。页面状态（tab/sub/month）一个都不动，
      // 因为「换一批」只在随机页上，换完还在随机页。
      'again-shuffle': () => {
        ui.seed = (Number(ui.seed) || 1) + 1
        return { refresh: true }
      },

      // —— 下层页面 ——
      'open-write': () => go({ sub: 'write', openId: '' }),
      'open-cats': () => go({ sub: 'cats', openId: '', page: 0 }),
      'open-dup': () => go({ sub: 'dup', openId: '' }),
      'open-extract-set': () => go({ sub: 'extract-set', candId: '' }),
      'pick-extract': (scope, event) => {
        const mode = String(event?.value?.mode ?? scope?.args?.mode ?? 'off')
        try {
          saveConfigFile({ extract: mode }, process.env)
        } catch {
          return { toast: '保存失败' }
        }
        // 选 api 但还没 key：直接跳去填
        return { toast: mode === 'api' ? '已开启，记得填 API Key' : `已切到${mode === 'off' ? '关闭' : '宿主模型'}`, refresh: true, patch: formData() }
      },
      'save-extract-api': (scope, event) => {
        const v = event?.value || {}
        try {
          // 换了服务商且用户没手动改地址/模型 → 用预设
          const providerId = String(v.provider || '')
          const preset = PROVIDERS.find((p) => p.id === providerId)
          const current = loadConfig()
          const curApi = current.extractApi || {}
          const curProvider = PROVIDERS.find((p) => p.baseURL && p.baseURL === curApi.baseURL)?.id || 'custom'
          const providerChanged = Boolean(providerId) && providerId !== curProvider
          const patch = { extractApi: {} }
          const baseURL = String(v.baseURL || '').trim()
          const model = String(v.model || '').trim()
          const baseEdited = baseURL !== String(curApi.baseURL || '').trim()
          const modelEdited = model !== String(curApi.model || '').trim()
          const nextBase = providerChanged && preset?.baseURL && !baseEdited ? preset.baseURL : baseURL || preset?.baseURL || ''
          const nextModel = providerChanged && preset?.model && !modelEdited ? preset.model : model || preset?.model || ''
          if (nextBase) patch.extractApi.baseURL = nextBase
          if (nextModel) patch.extractApi.model = nextModel
          if (String(v.apiKey || '').trim()) patch.extractApi.apiKey = String(v.apiKey).trim()
          // 填 key 不再偷偷切换提取模式：外发会花 token/发内容，必须由用户明确点「外部 API」。
          saveConfigFile(patch, process.env)
        } catch (e) {
          return { toast: '保存失败：' + String(e?.message || e).slice(0, 30) }
        }
        return {
          toast: String(v.apiKey || '').trim() ? 'Key 已保存；要外发请选「外部 API」' : '已保存',
          refresh: true,
          patch: formData(),
        }
      },
      'test-api': () => {
        // 异步：面板渲染是同步的，所以后台跑、结果落盘，回来再看
        runApiTest(process.env).catch(() => {})
        return { toast: '正在测试，几秒后回这页看结果' }
      },
      'clear-api-key': () => {
        try {
          saveConfigFile({ clearApiKey: true, extract: 'off' }, process.env)
        } catch {
          return { toast: '清空失败' }
        }
        return { toast: 'Key 已清空，自动提取已关闭', refresh: true, patch: formData() }
      },
      'open-cands': () => go({ sub: 'cands', candId: '' }),
      'open-cand': (scope, event) => {
        ui.candId = String(event?.value?.id || '')
        try {
          ui.candText = String(readCandidates().find((c) => c.id === ui.candId)?.candidate?.text || '')
        } catch {
          ui.candText = ''
        }
        ui.sub = 'cand'
        return { refresh: true, patch: formData() }
      },
      'cand-accept-edit': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const text = String(event?.value?.candText ?? '').trim()
        if (text.length < MIN_NOTE_CHARS) return { toast: '写长一点，至少 4 个字' }
        const r = acceptCandidate(ui.candId, process.env, { text })
        if (r?.ok === false) return { toast: r.error || '按要求改的收下失败' }
        if (!r) return { toast: '这条已经处理过了' }
        ui.confirm = ''
        ui.candId = ''
        ui.candText = ''
        ui.sub = 'cands'
        return { toast: '已按修改后的内容收下', refresh: true }
      },
      'cand-accept-all-add': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        let adds = []
        try {
          adds = readCandidates().filter((c) => c.state === 'pending' && c.candidate?.action !== 'update')
        } catch {
          adds = []
        }
        if (!adds.length) return { toast: '没有可批量收下的新增候选' }
        const key = `cand-all-add:${adds.length}`
        if (ui.confirm !== key) {
          ui.confirm = key
          return { toast: `再点一次：收下 ${adds.length} 条新增候选`, refresh: true }
        }
        let n = 0
        for (const c of adds) {
          const r = acceptCandidate(c.id, process.env)
          if (r && r.ok !== false) n += 1
        }
        ui.confirm = ''
        return { toast: `已收下 ${n} 条新增候选`, refresh: true }
      },
      'cand-accept': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const r = acceptCandidate(ui.candId)
        if (r?.ok === false) return { toast: r.error || '收下失败' }
        if (!r) return { toast: '这条已经处理过了' }
        ui.confirm = ''
        ui.candId = ''
        ui.candText = ''
        ui.sub = 'cands'
        return { toast: '已收进记忆库', refresh: true }
      },
      'cand-reject': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        if (ui.confirm !== `cand-reject:${ui.candId}`) {
          ui.confirm = `cand-reject:${ui.candId}`
          return { toast: '再点一次才丢弃', refresh: true }
        }
        if (!setCandidateState(ui.candId, 'rejected')) return { toast: '丢弃失败，稍后再试' }
        ui.confirm = ''
        ui.candId = ''
        ui.sub = 'cands'
        return { toast: '已丢弃', refresh: true }
      },
      'open-trash': () => go({ sub: 'trash', openId: '', trashGroup: '', page: 0 }),
      // 进某一组：只带组名过去，不动数据。trashGroup 跟 sub 一起设，
      // 这样从条目详情返回时 page-back 只清 openId，还能回到这一组。
      'open-trash-group': (scope, event) => go({ sub: 'trash-group', openId: '', page: 0, trashGroup: String(event?.value?.g || '') }),
      // 组内返回总览：显式清掉组名，否则下次点「回收站」还会落回上一组
      'trash-groups': () => go({ sub: 'trash', openId: '', trashGroup: '' }),
      'open-inject': () => go({ sub: 'inject', openId: '' }),
      'open-sem': () => go({ sub: 'sem', openId: '' }),
      'open-sources': () => go({ sub: 'sources', openId: '' }),
      'open-settings': () => go({ sub: 'settings', openId: '' }),
      'save-sources': (scope, event) => {
        const list = splitTagsInput(event?.value?.sources ?? scope?.args?.sources)
        try {
          saveConfigFile({ eventSources: list }, process.env)
        } catch (e) {
          return { toast: '保存失败：' + String(e?.message || e).slice(0, 30) }
        }
        return { toast: list.length ? '来源名单已保存' : '已恢复默认：微信', refresh: true, patch: formData() }
      },
      'save-settings': (scope, event) => {
        const v = event?.value || {}
        // 没提交的字段不要被误改成默认值；只有表单确实带了这一项才更新。
        const patch = {}
        if (v.enabled !== undefined) patch.enabled = v.enabled !== 'off'
        if (v.autoInject !== undefined) patch.autoInject = v.autoInject !== 'off'
        const labels = {
          recallLimit: '每轮条数',
          injectBudget: '注入字数',
          minScore: '词面门槛',
          minQueryChars: '最短问题',
          expireDays: '淡忘天数',
          archiveEvery: '归档提醒',
          semanticMinScore: '语义门槛',
          extractEvery: '提取间隔',
          extractMinChars: '提取最短字数',
        }
        for (const [key, label] of Object.entries(labels)) {
          const raw = String(v[key] ?? '').trim()
          if (!raw) continue
          const n = Number(raw)
          if (!Number.isFinite(n)) return { toast: `${label}要填数字` }
          patch[key] = n
        }
        if (v.semantic === 'auto' || v.semantic === 'off') patch.semantic = v.semantic
        try {
          saveConfigFile(patch, process.env)
        } catch (e) {
          return { toast: '保存失败：' + String(e?.message || e).slice(0, 30) }
        }
        return { toast: '设置已保存，下一轮生效', refresh: true, patch: formData() }
      },
      'open-support': () => go({ sub: 'support', openId: '' }),
      'open-feedback': () => go({ sub: 'feedback', openId: '' }),
      'open-semantic': () => go({ sub: 'semantic', openId: '', semanticResultText: '' }),
      'semantic-search': (scope, event) => {
        const q = String(event?.value?.semanticQuery ?? '').trim()
        if (!q) return { toast: '先写一句想找什么' }
        ui.semanticQuery = q
        return {
          pending: { label: '正在按意思找', timeoutMs: 30_000 },
          result: async () => {
            try {
              const cfg = loadConfig()
              const minCos = Math.min(0.95, Math.max(0.3, Number(cfg.semanticMinScore) || 0.5))
              const hits = await recallSemantic(q, process.env, 6, {
                minCos,
                expireDays: cfg.expireDays,
              })
              if (!Array.isArray(hits)) {
                const text = '本地语义模型不可用（需要 onnxruntime/tokenizers 和本地模型）。可以先用「按关键词搜」。'
                ui.semanticResultText = text
                return { toast: '语义模型不可用，请先用关键词搜', patch: { semanticResultText: text } }
              }
              if (!hits.length) {
                const text = `没有达到语义门槛（${minCos}）的相近记忆。换个说法，或降低「语义命中门槛」。`
                ui.semanticResultText = text
                return { toast: '没有找到足够相近的记忆', patch: { semanticResultText: text } }
              }
              const lines = hits
                .map((h, i) => {
                  const pct = Math.round(Number(h.cos || 0) * 100)
                  return `${i + 1}. ${pct}% · ${String(h.note?.text || '').slice(0, 80)} 〔${h.note?.id || ''}〕`
                })
                .join('\n')
              ui.semanticResultText = lines
              return { toast: `找到 ${hits.length} 条相近记忆`, patch: { semanticResultText: lines } }
            } catch {
              return { toast: '按意思找失败，请换种说法或改用关键词' }
            }
          },
        }
      },
      'open-tags': () => go({ sub: 'tags', openId: '' }),
      'merge-tags': (scope, event) => {
        const v = event?.value || {}
        const from = String(v.tagFrom ?? '').trim().slice(0, 12)
        const to = String(v.tagTo ?? '').trim().slice(0, 12)
        if (!from || !to) return { toast: '两个标签都写上' }
        if (from === to) return { toast: '两个标签一样，不用合并' }
        const key = `merge:${from}→${to}`
        if (ui.confirm !== key) {
          ui.tagFrom = from
          ui.tagTo = to
          ui.tagDelete = ''
          ui.confirm = key
          return { toast: `再点一次：把「${from}」并入「${to}」`, refresh: true, patch: formData() }
        }
        const r = mergeTags(from, to, process.env)
        if (!r) return { toast: '合并失败，稍后再试' }
        ui.confirm = ''
        ui.tagFrom = ''
        ui.tagTo = ''
        return { toast: `已合并（${r.changed} 条）`, refresh: true, patch: formData() }
      },
      'delete-tag': (scope, event) => {
        const tag = String(event?.value?.tagDelete ?? '').trim().slice(0, 12)
        if (!tag) return { toast: '先写要删除的标签' }
        const key = `delete:${tag}`
        if (ui.confirm !== key) {
          ui.tagDelete = tag
          ui.tagFrom = ''
          ui.tagTo = ''
          ui.confirm = key
          return { toast: `再点一次：从所有条目删除「${tag}」`, refresh: true, patch: formData() }
        }
        const r = deleteTag(tag, process.env)
        if (!r) return { toast: '删除失败，稍后再试' }
        ui.confirm = ''
        ui.tagDelete = ''
        return { toast: `已删除标签（${r.changed} 条）`, refresh: true, patch: formData() }
      },
      'open-conflicts': () => go({ sub: 'conflicts', openId: '', conflictKey: '' }),
      'open-conflict': (scope, event) => {
        const key = String(event?.value?.key || '')
        if (!key) return { toast: '这对矛盾找不到了' }
        return go({ sub: 'conflict', openId: '', conflictKey: key })
      },
      'back-conflicts': () => go({ sub: 'conflicts', openId: '', conflictKey: '' }),
      'open-backups': () => go({ sub: 'backups', openId: '', backupFile: '', confirm: '' }),
      'open-health': () => go({ sub: 'health', openId: '' }),
      'open-pinned': () => go({ sub: 'pinned', openId: '' }),
      'open-model': () => go({ sub: 'model', openId: '', confirm: '' }),
      'install-model': () => {
        if (semanticStatus().ready) return { toast: '语义模型已就绪' }
        if (modelInstallRunning(readModelInstall())) return { toast: '正在安装，请稍后回这页看' }
        if (ui.confirm !== 'model-install') {
          ui.confirm = 'model-install'
          return { toast: '再点一次：联网安装依赖和模型', refresh: true }
        }
        ui.confirm = ''
        const paths = modelSetupPaths()
        try {
          fs.mkdirSync(paths.dir, { recursive: true })
          try {
            fs.unlinkSync(paths.exit)
          } catch {}
          fs.appendFileSync(paths.log, `\n[${new Date().toISOString()}] 开始安装本地语义模型\n`)
          const fetchScript = fileURLToPath(new URL('../scripts/fetch-model.mjs', import.meta.url))
          const cmd =
            `(python3 -c 'import onnxruntime, tokenizers' 2>/dev/null || ` +
            `python3 -m pip install --break-system-packages onnxruntime tokenizers || ` +
            `python3 -m pip install --user onnxruntime tokenizers) && ` +
            `node ${JSON.stringify(fetchScript)}; code=$?; echo $code > ${JSON.stringify(paths.exit)}; exit $code`
          const fd = fs.openSync(paths.log, 'a')
          let child
          try {
            child = spawn('bash', ['-c', cmd], {
              detached: true,
              stdio: ['ignore', fd, fd],
              env: process.env,
            })
          } finally {
            fs.closeSync(fd)
          }
          child.unref()
          fs.writeFileSync(paths.status, JSON.stringify({ pid: child.pid, startedAt: Date.now() }) + '\n')
          return { toast: '正在后台安装，稍后回这页看结果', refresh: true, patch: formData() }
        } catch (error) {
          return { toast: `启动安装失败：${String(error?.message || error).slice(0, 28)}` }
        }
      },
      'pin-note': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const note = findNote(ui.openId)
        if (!note) return { toast: '这条找不到了' }
        const next = !note.pinned
        const r = pinNote(ui.openId, next, process.env)
        if (!r) return { toast: next ? '设为常驻失败（旧版本/回收站不能钉）' : '取消常驻失败' }
        return { toast: next ? '已设为常驻：以后每轮都会带上' : '已取消常驻', refresh: true, patch: formData() }
      },
      'open-backup': (scope, event) => {
        const file = String(event?.value?.file || '')
        if (!file) return { toast: '这个备份找不到了' }
        ui.backupFile = file
        ui.confirm = ''
        return go({ sub: 'backup-detail', openId: '' })
      },
      'backup-import': (scope, event) => {
        const file = ui.backupFile
        if (!file) return { toast: '先选一份备份' }
        const key = `backup:${file}`
        if (ui.confirm !== key) {
          ui.confirm = key
          return { toast: '再点一次才会覆盖导入', refresh: true }
        }
        try {
          const r = importBackup(file, { env: process.env })
          ui.confirm = ''
          ui.backupFile = ''
          return { toast: `已导入 ${r.notes} 条，建议重启内核`, ...go({ sub: 'backups', openId: '' }) }
        } catch (e) {
          return { toast: `导入失败：${String(e?.message || e).slice(0, 28)}` }
        }
      },
      'check-update': () => {
        const current = panelVersion()
        return {
          pending: { label: '正在检查更新', timeoutMs: 15_000 },
          result: async (signal) => {
            try {
              const timeout = AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
              const sig = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal || timeout
              const res = await fetch('https://registry.npmjs.org/dsh-go-memo/latest', {
                signal: sig,
                headers: { accept: 'application/json' },
              })
              if (!res.ok) throw new Error(`HTTP ${res.status}`)
              const data = await res.json()
              const latest = String(data?.version || '')
              if (!latest) throw new Error('empty version')
              if (isNewerVersion(latest, current)) {
                return { toast: `有新版 ${latest}：请到 App 插件管理更新`.slice(0, 40) }
              }
              return { toast: `已是最新版本 ${current || '?'}`.slice(0, 40) }
            } catch {
              return { toast: '检查失败：网络或 npm 仓库不可用' }
            }
          },
        }
      },
      'support-star': () => ({ link: SUPPORT_URL }),
      'support-afdian': () => ({ link: AFDIAN_URL }),
      'support-continue': () => {
        supportPending = false
        markSupportSeen()
        return go({ tab: 'see', sub: '', openId: '', page: 0, query: '', cat: '', range: 'all' })
      },
      'feedback-list': () => ({ link: FEEDBACK_URL }),
      'feedback-submit': (scope, event) => {
        const v = event?.value || {}
        const text = String(v.feedback || '').trim().slice(0, 400)
        if (text.length < 4) return { toast: '写几句话再提交' }
        const method = String(v.feedbackMethod || 'github')
        if (method === 'copy') return { copy: text, toast: '反馈内容已复制', patch: formData() }
        if (method === 'local') {
          try {
            fs.mkdirSync(memoDir(), { recursive: true })
            fs.appendFileSync(path.join(memoDir(), 'feedback.jsonl'), JSON.stringify({ ts: Date.now(), text }) + '\n')
          } catch {
            return { toast: '保存失败，请改用复制' }
          }
          return { toast: '已保存到本机 feedback.jsonl', patch: formData() }
        }
        const title = encodeURIComponent('[反馈] 记忆本使用反馈')
        const body = encodeURIComponent(`${text}\n\n---\n来自记忆本 dsh-go-memo 面板内反馈（可删）`)
        return { link: `https://github.com/Theicecold/dsh-go-memo/issues/new?title=${title}&body=${body}` }
      },
      // 重建 = 丢掉向量缓存，下一次检索自然会把缺的补齐。不在这儿同步跑，
      // 因为 415 条要 10 秒，面板动作是同步返回的，卡住就是白屏。
      'sem-rebuild': () => {
        dropSemanticCache()
        return { toast: '向量缓存已清空，下次对话自动重建', refresh: true }
      },
      'sem-drop': () => {
        if (ui.confirm !== 'sem-drop') {
          ui.confirm = 'sem-drop'
          return { toast: '再点一次才会清空', refresh: true }
        }
        ui.confirm = ''
        dropSemanticCache()
        return { toast: '已清空，下次检索会自动重建', refresh: true }
      },
      'page-back': () => {
        // 候选详情回候选列表，不要一路掉回整理页
        if (ui.sub === 'cand') return go({ sub: 'cands', candId: '' })
        // 从对比页返回时回到重复列表，不是一路退回整理
        if (ui.dupPair) {
          ui.dupPair = null
          ui.sub = 'dup'
          return { refresh: true }
        }
        // 从详情返回时只清 openId，保留 sub —— 否则从「这次用到的记忆」点开一条，
        // 返回会直接掉回整理页，用户找不到刚才那一页了。
        return ui.openId ? go({ openId: '' }) : go({ sub: '' })
      },
      // ro 由列表项自己带：回顾页的条目传 ro:1，点开是只读详情；
      // 记忆 / 搜索 / 注入记录里的条目不带，点开仍能改。
      'open-note': (scope, event) =>
        go({ openId: String(event?.value?.id || ''), ro: Boolean(event?.value?.ro) }),

      // —— 改正文 ——
      // 不套 go()：go 会把 edit 清掉，这里偏偏要带着 edit 进下一页。
      'open-edit': () => {
        const note = findNote(ui.openId)
        if (!note) return { toast: '这条找不到了' }
        if (note.deleted) return { toast: '先把它从回收站恢复再改' }
        if (note.supersededBy) return { toast: '这是旧版本，改它的新版本' }
        Object.assign(ui, { edit: note.id, confirm: '', notice: null })
        // 预填靠这一下：输入框显示的是 data.editText，不推数据就是空框，
        // 用户就得自己重敲一遍原文——那样这个功能还不如不做。
        return { patch: formData(), refresh: true }
      },
      'save-edit': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const v = event?.value || {}
        const text = String(v.editText ?? v.text ?? v.value ?? '').trim()
        const old = findNote(ui.edit || ui.openId)
        if (!old) return { toast: '这条找不到了' }
        if (text.length < MIN_NOTE_CHARS) return { toast: '写长一点，至少 4 个字' }
        // 一字没改就别存：updateNote 会照样写一条新记录，库里白多一份重复版本
        if (sameText(text, old.text)) return { toast: '内容没变，不用改' }
        const result = updateNote(old.id, { text })
        if (!result?.note) return { toast: '没改成功，再试一次' }
        // 落到新那条的详情页：旧 id 现在只剩「已被取代」的历史身份，
        // 留在那儿看等于让用户以为自己没改成。
        Object.assign(ui, { openId: result.note.id, edit: '', confirm: '' })
        ui.notice = {
          id: result.note.id,
          text: '已改好。旧版本已留档，可在回收站外查到历史：原文没被覆盖，只标成「已被新版本取代」，检索只会返回你改完的这句。',
        }
        return { toast: '已改好，旧版留档', patch: formData(), refresh: true }
      },
      'edit-cancel': () => go({ edit: '' }),

      // —— 筛选 ——
      'pick-source': (scope, event) => {
        // 两种来源：老的一排按钮传 args.src，新的下拉走 form 的 data.src
        const next = String(event?.value?.src ?? scope?.args?.src ?? 'all')
        return go({ src: next === 'all' ? 'all' : next, page: 0 })
      },
      'pick-cat': (scope, event) => go({ cat: String(event?.value?.cat || ''), tab: 'find', sub: '', page: 0 }),
      search: (scope, event) => {
        const v = event?.value || {}
        const patch = { tab: 'find', sub: '', page: 0 }
        // 首页搜索表单只有 query + src；它提交时不能沿用搜索页里隐藏的分类/时间条件。
        if (v.cat === undefined && v.range === undefined) {
          patch.cat = ''
          patch.range = 'all'
        }
        if (v.query !== undefined) patch.query = String(v.query ?? '').trim()
        if (v.cat !== undefined) patch.cat = String(v.cat) === 'all' ? '' : String(v.cat)
        if (v.src !== undefined) patch.src = String(v.src) === 'all' ? 'all' : String(v.src)
        if (v.range !== undefined) {
          patch.range = ['all', '7d', '30d'].includes(String(v.range)) ? String(v.range) : 'all'
        }
        // 只有真的带了关键词才记历史：换分类、按时间筛不算「搜过」，
        // 把它们记进去会把最近 5 个位置全占满（用户下次点开的全是空词）。
        if (patch.query) recordSearch(patch.query, process.env)
        return go(patch)
      },
      // 点历史里的词 = 用它再搜一次，并把它挪到历史最前面（store 里会去重前移）
      'search-hit': (scope, event) => {
        const q = String(event?.value?.q || '').trim()
        if (!q) return { toast: '这个词是空的' }
        recordSearch(q, process.env)
        return go({ tab: 'find', sub: '', page: 0, query: q })
      },
      // 清空历史：store 目前只导出「记一次 / 读历史」，没有清空的写口，
      // 所以这里直接写回一个空数组（格式和 readSearchHistory 读的一致）。
      // 敢自己写，是因为它删的只是搜索痕迹：不碰 notes.jsonl、不碰向量，
      // 写坏了最多历史重来一次，不会伤到记忆本身。
      'hist-clear': () => {
        try {
          clearSearchHistory()
          return { toast: '搜索历史已清空', refresh: true }
        } catch {
          return { toast: '清不掉，过一会儿再试' }
        }
      },
      range: (scope, event) => {
        // 两种来源：老的一排按钮传 args.next，新的下拉走 form 的 data.next
        const n = String(event?.value?.next ?? scope?.args?.next ?? 'all')
        return go({ range: ['all', '7d', '30d'].includes(n) ? n : 'all', page: 0 })
      },
      'clear-filter': () => go({ query: '', range: 'all', cat: '', src: 'all', page: 0 }),
      'page-next': () => go({ page: ui.page + 1 }),
      'page-prev': () => go({ page: Math.max(0, ui.page - 1) }),

      // —— 写入与分类 ——
      'save-note': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const text = String(event?.value?.text ?? event?.value?.value ?? '').trim()
        if (text.length < MIN_NOTE_CHARS) return { toast: '写长一点，至少 4 个字' }
        const saved = saveNewNote(text, {
          kind: event?.value?.kind === 'event' ? 'event' : 'fact',
          tags: splitTagsInput(event?.value?.tags),
        })
        if (!saved) return { toast: '写入失败，稍后再试' }
        Object.assign(ui, { tab: 'see', sub: '', openId: '', confirm: '' })
        return { toast: saved.duplicate ? '这条已经在记忆本里了' : '已写入', refresh: true, patch: formData() }
      },
      'add-tag': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const tag = String(event?.value?.tag ?? event?.value?.value ?? '').trim().slice(0, 12)
        if (!tag) return { toast: '先写分类名' }
        if (!ui.openId) return { toast: '这条找不到了' }
        const r = addTags([ui.openId], tag, process.env)
        if (!r) return { toast: '写入失败，稍后再试' }
        if (!r.count) return { toast: '这条找不到了' }
        return { toast: `已归入「${tag}」`, refresh: true, patch: formData() }
      },
      'remove-tag': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const tag = String(event?.value?.removeTag ?? event?.value?.tag ?? event?.value?.value ?? '').trim().slice(0, 12)
        if (!tag) return { toast: '先写分类名' }
        if (!ui.openId) return { toast: '这条找不到了' }
        const r = removeTag(ui.openId, tag, process.env)
        if (!r) return { toast: '写入失败，稍后再试' }
        if (!r.count) return { toast: '这条上没有这个标签' }
        return { toast: `已去掉「${tag}」`, refresh: true, patch: formData() }
      },
      'set-kind': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const kind = String(event?.value?.kind || '')
        if (kind !== 'fact' && kind !== 'event') return { toast: '类型没选对' }
        if (!ui.openId) return { toast: '这条找不到了' }
        if (!setKind(ui.openId, kind, process.env)) return { toast: '保存失败，稍后再试' }
        return { toast: kind === 'event' ? '已归入生活事件' : '已归入长期事实', refresh: true, patch: formData() }
      },
      // 批量加标签：分两步走。这一步只「准备」，一个字段都不写。
      // 冻结当下的 id 快照，交给确认页去说「将对 N 条生效」。
      'bulk-tag-prepare': (scope, event) => {
        const tag = String(event?.value?.tag ?? event?.value?.value ?? '').trim().slice(0, 12)
        if (!tag) return { toast: '先写分类名' }
        const ids = filtered().map((n) => n.id)
        if (!ids.length) return { toast: '这一批是空的，先改筛选' }
        // 带着 bulk 进下一页；go() 会先清空再套 patch，顺序由它保证
        return go({ sub: 'bulk-tag', bulk: { tag, ids } })
      },
      // 确认页上的 confirm 只有一个动作 id：confirmed 为 true 才真的写。
      'bulk-tag-apply': (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const b = ui.bulk
        if (!b || !Array.isArray(b.ids) || !b.ids.length) return { toast: '这一步过期了，重新来一次' }
        if (!event?.value?.confirmed) return go({ sub: '' }) // 「先不做」= 回搜索页，什么都不改
        const tag = b.tag
        const ids = new Set(b.ids)
        // 写交给 store：备份 + 锁 + 原子 rename 都在那一层。
        // 返回的 count 按「命中的 id 数」算，已经把这个标签的也算 ——
        // 确认页上写 N 条，回来就得说 N 条，不能因为几条本来就有就少报。
        const r = addTags([...ids], tag, process.env)
        if (!r) return { toast: '写入失败，稍后再试' }
        const n = r.count
        // patch 顺手把输入框清空：不回清的话下次进来框里还留着「验收」，
        // 用户一点提交就又是一批，看着像上次没生效。
        return { toast: `${n} 条已打上「${tag}」`, ...go({ sub: '' }) }
      },
      'bulk-cancel': () => go({ sub: '' }),

      // —— 作废、恢复、删除 ——
      // 三个动作都走「同一行按钮点第二下才算数」，确认状态按动作分开存（forget:/restore:/purge:）。
      // 恢复也必须逐条确认：回收站里混着手滑删的和测试数据，
      // 「恢复这一组」那种一键批量上一轮已经明确不要了。
      forget: () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        if (!ui.openId) return { toast: '这条找不到了' }
        if (ui.confirm === `forget:${ui.openId}`) {
          const done = setDeleted(ui.openId, true, process.env)
          if (!done) return { toast: '写入失败，稍后再试' }
          return go({ openId: '' })
        }
        ui.confirm = `forget:${ui.openId}`
        return { refresh: true }
      },
      restore: (scope, event) => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const id = String(event?.value?.id || ui.openId || '')
        if (!id) return { toast: '这条找不到了' }
        // 只认当前详情页那一条：不带 id 的调用不能顺手套到别人身上
        if (ui.confirm !== `restore:${id}`) {
          ui.confirm = `restore:${id}`
          return { refresh: true }
        }
        const back = setDeleted(id, false, process.env)
        if (!back) return { toast: '恢复失败，稍后再试' }
        // 恢复完回这一组（sub 还是 trash-group），列表里那条就没了，
        // 看得出「确实动了」，比停在一条写着「已作废」的详情上强。
        return { toast: '已恢复这一条', ...go({ openId: '' }) }
      },
      purge: () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        if (!ui.openId) return { toast: '这条找不到了' }
        if (ui.confirm !== `purge:${ui.openId}`) {
          ui.confirm = `purge:${ui.openId}`
          return { refresh: true }
        }
        // 不可恢复的动作必须走 store：它会在覆盖前留一份快照，
        // 并用 tmp→fsync→rename 保证「要么旧文件、要么新文件」，不会写一半。
        const removed = purgeNote(ui.openId, process.env)
        if (!removed) return { toast: '删除失败，这条可能已经不在了' }
        return { toast: '已永久删除', ...go({ openId: '' }) }
      },
      // 进对比页：只带 id 进去，不动数据
      'open-dup-pair': (scope, event) => {
        const v = event?.value || {}
        if (!v.a || !v.b) return { toast: '这对记不到了，返回重新选' }
        ui.dupPair = { a: String(v.a), b: String(v.b), ov: Number(v.ov) || 0 }
        ui.sub = 'dup-pair'
        return { refresh: true }
      },
      // 留 A 作废 B（B 是比较新的那条，通常留着更全的 A）
      'dup-drop': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const p = ui.dupPair
        if (!p) return { toast: '先选一组' }
        if (!setDeleted(p.b, true, process.env)) return { toast: '作废失败，稍后再试' }
        ui.dupPair = null
        ui.sub = 'dup'
        return { toast: '已作废 B，可在回收站恢复', refresh: true }
      },
      // 留 B 作废 A（A 更旧、内容更少时选这个）
      'dup-drop-a': () => {
        if (writesBlocked()) return { toast: BLOCKED_TOAST }
        const p = ui.dupPair
        if (!p) return { toast: '先选一组' }
        if (!setDeleted(p.a, true, process.env)) return { toast: '作废失败，稍后再试' }
        ui.dupPair = null
        ui.sub = 'dup'
        return { toast: '已作废 A，可在回收站恢复', refresh: true }
      },
      'export-full': () => {
        try {
          const dir = exportDir()
          fs.mkdirSync(dir, { recursive: true })
          const now = new Date()
          const p = (x) => String(x).padStart(2, '0')
          const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
          const file = path.join(dir, `memo-backup-${stamp}.json`)
          const r = exportBackup(file, process.env)
          return { toast: `已导出完整备份 ${r.counts.notes} 条 → ${file}`.slice(0, 40) }
        } catch (error) {
          return { toast: `导出失败：${String(error?.message || error).slice(0, 30)}` }
        }
      },
      export: () => {
        const notes = readNotes().filter((n) => !n.deleted && !n.supersededBy)
        const dir = exportDir()
        const now = new Date()
        const p = (x) => String(x).padStart(2, '0')
        const day = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
        try {
          fs.mkdirSync(dir, { recursive: true })
          const file = path.join(dir, `memory-${day}.md`)
          fs.writeFileSync(
            file,
            `# 记忆本导出 ${day}\n\n` +
              notes.map((n) => `- [${dayStr(n.ts)}] ${String(n.text).trim()}${(n.tags || []).length ? `  #${n.tags.join(' #')}` : ''}`).join('\n') +
              '\n',
          )
          return { toast: `已导出 ${notes.length} 条 → ${file}`.slice(0, 40) }
        } catch (error) {
          return { toast: `导出失败：${String(error?.message || error).slice(0, 40)}` }
        }
      },
    },
  }
}
