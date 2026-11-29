// 记忆本的原生面板（dsh-go App 内）—— 四个顶层视图：看 / 找 / 回 / 理。
// 由 lib/index.js 的 apply() 调用 installPanel(ctx)。
//
// 信息架构（2026-11 重构，对应 docs/UX-AUDIT.md 的第二版）：
//   看  默认视图：一行统计 + 「说句话就能找」+ 来源筛选器 + 最近 10 条
//   找  搜索 + 时间/分类/来源筛选 + 结果列表（原来藏在「浏览记忆 → 搜索」里）
//   回  回顾（第四层视图，2026-11 补）：按月时间轴 / 随机重温 / 这一年
//   理  分类管理 / 查重 / 回收站 / 导出 / 这次用到的记忆，低频操作全收在这里
//
// 「回顾」为什么必须单独有一层：搜索解决的是「我知道我要找什么」，而真实需求里
// 一大半是「我们上个月聊过什么」「她最近提过哪些不舒服」——这类问题没有关键词，
// 只有范围。三个视图（最近 10 条 / 搜索 / 整理）里没有任何一个能翻得动 345 条，
// 所以时间轴是补这个洞的，随机重温是补「连问题都想不起来」的那个洞。
// 这一层纯读：不删、不改、不写，列表项全都点得开（能点进去看全文）。
//
// 详情页多一层「改这条」（2026-11）：用户发现记忆记错了，自己也改得了，
// 不用绕回对话里让 AI 调工具。改走 store.updateNote——写新版、旧版留档标
// supersededBy，所以详情页必须把「旧版去哪了」写明白，否则没人敢改第二次。
//
// 三条规矩：
//   ① 顶层只有 4 个视图；任何一条记忆最多三次点按就到（视图 → 时间轴月份 → 条目 → 详情）
//   ② 覆盖率 > 50% 的标签是「来源」（阿青 / 微信这类），只当筛选器，不进分类列表
//   ③ 主操作（记一条 / 换视图）排在视图最后，落在大拇指够得到的那半屏
import fs from 'node:fs'
import path from 'node:path'
import { semanticStatus, dropSemanticCache } from './semantic.mjs'
import { loadCards } from './cards.mjs'
import { readCandidates, setCandidateState, acceptCandidate, readApiTest, runApiTest } from './extractor.mjs'
// 改正文必须走 store.updateNote：它是「写新版 + 给旧版打 supersededBy」这一整套，
// 面板自己手写一份就成了第二套真相，以后两边规则迟早分叉。
// 搜索历史同理：记与读都走 store，面板只管把它画出来——
// 搜索词不是记忆，不进 notes.jsonl、不进检索、也不该由面板另存一份。
import { addNote, setDeleted, purgeNote, addTags, updateNote, recordSearch, readSearchHistory, clearSearchHistory, exportDir } from './store.js'
import { loadConfig, saveConfigFile } from './config.js'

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
const RECENT = 10 // 「记忆」页里最多列几条
// 一页 12 条：列表短一点，底部那条「记一条 / 换视图」就不用翻太远
const PAGE = 12
// 「记一条」的最短长度。面板和工具层各有一处门槛，挪成常量免得以后改一处漏一处。
const MIN_NOTE_CHARS = 4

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
const ui = { tab: 'see', sub: '', src: 'all', query: '', range: 'all', cat: '', openId: '', confirm: '', page: 0, edit: '', notice: null, dupPair: null, month: '', seed: 1, ro: false, trashGroup: '', bulk: null, candId: '' }

/** 判「有没有改」用：忽略空白差异，避免只多打一个空格就生成一条历史版本。 */
const sameText = (a, b) => String(a || '').replace(/\s+/g, '') === String(b || '').replace(/\s+/g, '')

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
function saveNewNote(text) {
  return addNote({ text }, process.env)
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
 * 人设类（「她信八字」「我不喝酒」）本来就不发生在某一天，混进时间线会把真正的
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
 *   sources —— 覆盖率 > 50%（阿青 / 微信），它们是「从哪来的」，只做顶部筛选器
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
  return !days || Number(n.ts || 0) >= Date.now() - days * 86400000
}
const passQuery = (n) => !ui.query || String(n.text).toLowerCase().includes(ui.query.toLowerCase())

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
 * 为什么改：actions 在手机上每个按钮占满一整行——「全部来源 / 阿青 298 / 微信 282」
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
 * 底部导航。只有 3 个「切到别的页」的按钮——当前页不出现（点了也没用）。
 *
 * 「记一条」只在「记忆」页出现：手机上 actions 每个按钮占一整行（实测确认，App 的固定行为），
 * 5 个按钮就是 5 行，一屏全被导航吃掉。写记忆放它自然的位置——记忆页，其余页面省这一行。
 */
function bottomBar(allowWrite = true) {
  const others = TABS.filter(([k]) => k !== ui.tab)
  const showWrite = allowWrite && ui.tab === 'see'
  return {
    type: 'actions',
    items: [
      ...(showWrite ? [{ label: '记一条', action: 'open-write', icon: 'write' }] : []),
      ...others.map(([k, label, icon]) => ({ label, action: `open-${k}`, icon })),
    ],
  }
}

/** 回顾页顶部那三个子页按钮。当前那个打勾，免得人不知道自己站在哪一页。 */
function subNav(current) {
  return {
    type: 'actions',
    items: AGAIN.map(([sub, label, icon]) => ({
      label: sub === current ? `✓ ${label}` : label,
      action: `again-${sub || 'timeline'}`,
      icon,
    })),
  }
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
    (n) => !n.deleted && n.id !== note.id && (n.tags || []).some((t) => mine.includes(t)),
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
  // 时间线只收「有事件时间」的记忆；人设卡在下面的说明里单独提，不占最近列表
  const recent = recentNotes().filter(passSrc).slice(0, RECENT)
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'text',
        text: `${all.length} 条 · ${cats.length} 类${dead ? ` · 回收站 ${dead}` : ''}`,
        tone: 'muted',
      },
      { type: 'text', text: '全部记忆，新的在最上面。想找以前某件事，直接在下面搜。', tone: 'muted' },
      // 搜索框和来源合并成一个表单：手机上每个控件占一整行，
      // 分成两个表单就是两行 + 两个按钮，合并后一行 + 一个按钮。
      {
        type: 'form',
        submit: 'search',
        submitLabel: '搜索',
        children: [
          {
            type: 'textField',
            label: '用一句话找记忆',
            bind: 'data.query',
            placeholder: '比如 梯子 / 猫 / 插件',
          },
          ...sourceSelect(all),
        ],
      },
      ...(recent.length
        ? [{ type: 'text', text: `最近 ${recent.length} 条${ui.src === 'all' ? '' : `（${ui.src}）`}`, tone: 'muted' }]
        : []),
      recent.length
        ? { type: 'list', items: recent.map((n) => noteItem(n)) }
        : {
            type: 'emptyState',
            title: '还没有记忆',
            message: '说「记住…」，或长按我的回复选「记到记忆本」',
            icon: 'note',
          },
      (() => {
        // 人设类记忆（没有事件日期的）不进时间线，但得让人知道它们在库里
        const persona = all.filter((n) => !n.eTs).length
        return persona
          ? { type: 'text', text: `另有 ${persona} 条人设/常驻事实（不发生在某一天，去「搜索」里看）`, tone: 'muted' }
          : null
      })(),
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
    ...cats.slice(0, 22).map((c) => ({ label: `${c.tag} ${c.n}`, value: c.tag })),
  ]

  const cond = condText()
  // 「筛过了」的判定：四个条件里至少有一个人主动调过。没有它，「这一批」就是整库。
  const narrowed = Boolean(ui.query || ui.cat || ui.src !== 'all' || ui.range !== 'all')

  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: '换种说法也能搜到。', tone: 'muted' },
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
      // 搜索历史紧贴在搜索框下面：用户点进来多半就是想「再搜一次上次那个词」，
      // 位置越靠近输入框，越不用在页面上找。
      ...historyBlock(historyWords()),
      { type: 'text', text: `${list.length} 条 · ${cond}`, tone: 'muted' },
      shown.length
        ? { type: 'list', items: shown.map((n) => noteItem(n)) }
        : {
            type: 'emptyState',
            title: '没找到',
            message: ui.query || ui.cat || ui.src !== 'all' ? '换个词，或者把筛选放宽一点' : '还没有记忆',
            action: { label: '清空条件', action: 'clear-filter' },
          },
      ...(list.length > PAGE
        ? [
            {
              type: 'actions',
              items: [
                ...(ui.page > 0 ? [{ label: '上一页', action: 'page-prev' }] : []),
                ...(ui.page * PAGE + PAGE < list.length
                  ? [{ label: `下一页 ${ui.page + 1}/${pages}`, action: 'page-next' }]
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
  // 事件卡：把「一件事被拆成几条流水」合起来看。只在整理页露一行统计，
  // 因为它是个派生视图，不是用户需要天天操作的东西。
  let cfgNow = {}
  try {
    cfgNow = loadConfig()
  } catch {
    cfgNow = {}
  }
  const extractOn = cfgNow.extract && cfgNow.extract !== 'off' ? cfgNow.extract : ''
  let candCount = 0
  try {
    candCount = readCandidates().filter((c) => c.state === 'pending').length
  } catch {
    candCount = 0
  }
  let cardInfo = null
  try {
    const cards = loadCards()
    cardInfo = { total: cards.length, multi: cards.filter((c) => c.members.length > 1).length }
  } catch {
    cardInfo = null
  }
  const { cats, sources } = splitTags(all)
  const dead = readNotes().filter((n) => n.deleted).length
  const edges = readEdges().length
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: '归类和收拾用的：改分类、查重复、清回收站、导出、看检索状态。平时不用来这儿。', tone: 'muted' },
      {
        type: 'keyValue',
        items: [
          ['记忆', `${all.length} 条`],
          ['分类', `${cats.length} 类`],
          ['关系', `${edges} 条`],
          ['回收站', `${dead} 条`],
          ['语义索引', sem.ready ? `${sem.cached} / ${all.length} 条` : '未装模型'],
          ['事件卡', cardInfo ? `${cardInfo.total} 张（${cardInfo.multi} 张是几件事合起来的）` : '未生成'],
        ],
      },
      {
        type: 'list',
        items: [
          { title: '分类管理', subtitle: `${cats.length} 类，按条数排`, icon: 'folder', action: 'open-cats' },
          { title: '语义索引', subtitle: sem.ready ? `${sem.model} · ${sem.dim} 维 · 已建 ${sem.cached} 条` : '未装本地模型，现在走词面检索', icon: 'search', action: 'open-sem' },
          { title: '找出重复', subtitle: '两条太像，就把新的那条收起来', icon: 'copy', action: 'open-dup' },
          {
            title: '自动提取',
            subtitle: extractOn ? `已开（${extractOn === 'api' ? '外部 API' : '宿主模型'}）` : '关 · 现在只靠手动记',
            icon: 'sparkle',
            action: 'open-extract-set',
          },
          {
            title: '待归档',
            subtitle: candCount ? `${candCount} 条自动提取的候选等你确认` : '自动提取的候选（当前没有）',
            icon: 'inbox',
            action: 'open-cands',
          },
          { title: '回收站', subtitle: `${dead} 条，按删除原因分了组`, icon: 'delete', action: 'open-trash' },
          { title: '这次用到的记忆', subtitle: '上一条消息里参考了哪几条', icon: 'info', action: 'open-inject' },
          { title: '导出成文本', subtitle: '存到 Download/DSH-Go/', icon: 'download', action: 'export' },
        ],
      },
      {
        type: 'text',
        text: sources.length
          ? `${sources.map((s) => s.tag).join(' / ')} 是来源：只在「记忆」「搜索」的筛选器里出现，不当分类。`
          : '标签都在分类里按条数排。',
        tone: 'muted',
      },
      bottomBar(),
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
  const back = { type: 'actions', items: [{ label: '返回整理', action: 'page-back' }] }
  if (!st.ready) {
    return {
      v: 2,
      type: 'stack',
      children: [
        { type: 'callout', text: '没装本地模型。现在检索走词面匹配：同义词能中，换说法容易漏。', tone: 'warn' },
        {
          type: 'text',
          text: '装模型：在终端跑 node scripts/fetch-model.mjs（约 23MB，走国内镜像），然后 pip install onnxruntime tokenizers，再重启引擎。装完这里会显示建库进度。',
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
          { label: pending ? '补齐缺的向量' : '重建全部向量', action: 'sem-rebuild', icon: 'retry' },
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
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: '点一个分类，就去「找」里按它筛。', tone: 'muted' },
      items.length
        ? { type: 'list', items: items.slice(0, 50) }
        : { type: 'emptyState', title: '还没有分类', message: '在一条记忆的详情里加分类', icon: 'folder' },
      {
        type: 'actions',
        items: [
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
    snap = JSON.parse(fs.readFileSync(path.join(memoDir(), 'last-inject.json'), 'utf8'))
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
  return {
    v: 2,
    type: 'stack',
    children: [
      {
        type: 'text',
        text: `${new Date(snap.ts).toLocaleString('zh-CN')}${isInject ? '' : '（旧记录：只记了检索）'}\n问的是：「${String(snap.query).slice(0, 40)}」${isInject ? `\n注入 ${list.length} 条 · 门槛 ${snap.threshold ?? '-'} · 门槛外 ${snap.below ?? 0} 条` : ''}`,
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
              subtitle: `匹配：${strength(Number(h.score))}${h.id ? ' · 点开看全文' : ''}`,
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
 * 那玩意儿把「她住青山，学校在白鹭」和「她在青山上学」判成 0% 相似（措辞完全不同），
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
    // 0.78 那一档里「奶奶算年龄差」和「天冷了让她多穿」都会进来，全是噪音。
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
        // 实测误报：10-01「又见了一次，她到青山站接我」和 07-04「那次见面，我 1 点半到青山站」
        // 余弦 91%，但那是相隔 89 天的两次见面——都在说"见面/接我/青山站"而已。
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
        text: '外部 API 会把对话内容发出去。key 只存在本机 config.json，界面上只显示后四位。',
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
      { type: 'text', text: `${pending.length} 条待确认。点开看完整内容，再决定收不收。`, tone: 'muted' },
      {
        type: 'list',
        items: pending.slice(0, 12).map((c) => {
          const cd = c.candidate || {}
          return {
            title: String(cd.text || '').slice(0, 30),
            subtitle: `${cd.action === 'update' ? '更新' : '新增'} · ${String(c.why || '').slice(0, 26)}`,
            action: { id: 'open-cand', args: { id: c.id } },
          }
        }),
      },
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
  return {
    v: 2,
    type: 'stack',
    children: [
      ...(settled
        ? [{ type: 'callout', text: cand.state === 'accepted' ? '这条已经收进记忆库了。' : '这条已经丢弃了。', tone: cand.state === 'accepted' ? 'good' : 'info' }]
        : []),
      { type: 'text', text: String(cd.text || '') },
      {
        type: 'keyValue',
        items: [
          ['动作', isUpdate ? `更新 ${cd.targetId || ''}` : '新增一条'],
          ['来源', cand.source === 'api' ? '外部模型提取' : '宿主模型'],
          ['为什么', String(cand.why || '—')],
        ],
      },
      ...(cd.tags?.length ? [{ type: 'text', text: `标签：${cd.tags.join(' / ')}`, tone: 'muted' }] : []),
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
                { label: isUpdate ? '收下并替换' : '收下这条', action: 'cand-accept', icon: 'check' },
                { label: '丢弃', action: 'cand-reject', icon: 'delete' },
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
        text: '恢复要逐条来：点开看全文，再按两下确认。',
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
  const shown = dead.slice(0, 50) // list 上限 50 条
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
      { type: 'text', text: `${TRASH_LABEL[key] || '回收站'} · ${dead.length} 条`, tone: 'muted' },
      {
        type: 'list',
        items: shown.map((n) => ({
          title: String(n.text).slice(0, 26),
          subtitle: dayStr(n.ts),
          action: { id: 'open-note', args: { id: n.id, ro: 1 } },
        })),
      },
      ...(dead.length > shown.length
        ? [{ type: 'text', text: `只列前 50 条，这组还有 ${dead.length - shown.length} 条更早的。`, tone: 'muted' }]
        : []),
      {
        type: 'text',
        text: '点一条看全文；要恢复就在那一页按「恢复这条」，再按一次确认。',
        tone: 'muted',
      },
      back,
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
            maxLength: 2000,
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
          ['状态', note.deleted ? `已作废（${TRASH_LABEL[trashReason(note)]}）` : note.supersededBy ? '已被新版本取代' : '正常'],
        ],
      },
      // 回收站里的条目：先把「它在哪、为什么在、恢复怎么做」讲明白，
      // 否则用户看到「已作废」会以为是哪次操作把这条吞了。
      ...(note.deleted
        ? [
            {
              type: 'callout',
              text: `这条在回收站里，归在「${TRASH_LABEL[trashReason(note)]}」这一组。恢复只放回这一条，得按两下确认。`,
              tone: 'info',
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
      ...(canEdit && !ro
        ? [{ type: 'actions', items: [{ label: '改这条', action: 'open-edit', icon: 'edit' }] }]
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
              submit: 'add-tag',
              submitLabel: '加分类',
              children: [
                { type: 'textField', label: '给这条加个分类', bind: 'data.tag', placeholder: '家人 / 工作 / 健康' },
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
                {
                  label: armed('restore') ? '再点一次，恢复这条' : '恢复这条',
                  action: 'restore',
                  icon: 'retry',
                },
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
    const text = String(scope?.message?.text || scope?.text || '').trim()
    if (text.length < MIN_NOTE_CHARS) return { toast: '这条太短了，没记' }
    const saved = saveNewNote(text)
    if (!saved) return { toast: '写入失败，稍后再试' }
    return { toast: saved.duplicate ? '这条已经在记忆本里了' : '已记到记忆本' }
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
    const text = String(scope?.text || scope?.message?.text || '').trim()
    if (text.length < MIN_NOTE_CHARS) return { toast: '这条太短了，没记' }
    const saved = saveNewNote(text)
    if (!saved) return { toast: '写入失败，稍后再试' }
    return { toast: saved.duplicate ? '这条已经在记忆本里了' : '已记到记忆本' }
  }

  // 换视图 / 打开页面时统一重置「只对上一页有意义」的状态，避免半截的二次确认、
      // 编辑态、一次性提示跟着用户跑到下一页。
      // 顺序很重要：先清再套 patch。open-edit 这类动作要「带着 edit 进下一页」，
      // 反过来写会把它自己刚设的状态抹掉。
      // bulk 一起清：待确认的批量操作只能活一页，离开这一页就作废——
      // 免得用户在别的页面待了半天，回来一按「确认」改的还是一小时前那批。
      const go = (patch) => {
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
        return { refresh: true }
      }
  const setDupPair = (pair) => {
    ui.dupPair = pair
    return { refresh: true }
  }

  return {
    view: () => {
      try {
        return route()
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
      'open-see': () => go({ tab: 'see', sub: '', openId: '', page: 0, month: '' }),
      'open-find': () => go({ tab: 'find', sub: '', openId: '', page: 0, month: '' }),
      // 回顾不记 month：它自己就是时间轴，从哪儿进来都从月份总览开始
      'open-again': () => go({ tab: 'again', sub: '', openId: '', page: 0, month: '' }),
      'open-tidy': () => go({ tab: 'tidy', sub: '', openId: '', month: '' }),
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
      'open-cats': () => go({ sub: 'cats', openId: '' }),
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
        return { toast: mode === 'api' ? '已开启，记得填 API Key' : `已切到${mode === 'off' ? '关闭' : '宿主模型'}`, refresh: true }
      },
      'save-extract-api': (scope, event) => {
        const v = event?.value || {}
        try {
          // 换了服务商且用户没手动改地址/模型 → 用预设
          const preset = PROVIDERS.find((p) => p.id === String(v.provider || ''))
          const patch = { extractApi: {} }
          const baseURL = String(v.baseURL || '').trim()
          const model = String(v.model || '').trim()
          if (baseURL) patch.extractApi.baseURL = baseURL
          else if (preset && preset.baseURL) patch.extractApi.baseURL = preset.baseURL
          if (model) patch.extractApi.model = model
          else if (preset && preset.model) patch.extractApi.model = preset.model
          if (String(v.apiKey || '').trim()) patch.extractApi.apiKey = String(v.apiKey).trim()
          // 填了 key 但模式还是 off → 顺手切成 api，省一步
          if (patch.extractApi.apiKey) patch.extract = 'api'
          saveConfigFile(patch, process.env)
        } catch (e) {
          return { toast: '保存失败：' + String(e?.message || e).slice(0, 30) }
        }
        return { toast: '已保存', refresh: true }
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
        return { toast: 'Key 已清空，自动提取已关闭', refresh: true }
      },
      'open-cands': () => go({ sub: 'cands', candId: '' }),
      'open-cand': (scope, event) => {
        ui.candId = String(event?.value?.id || '')
        ui.sub = 'cand'
        return { refresh: true }
      },
      'cand-accept': () => {
        const r = acceptCandidate(ui.candId)
        if (!r) return { toast: '这条已经处理过了' }
        ui.candId = ''
        ui.sub = 'cands'
        return { toast: '已收进记忆库', refresh: true }
      },
      'cand-reject': () => {
        setCandidateState(ui.candId, 'rejected')
        ui.candId = ''
        ui.sub = 'cands'
        return { toast: '已丢弃', refresh: true }
      },
      'open-trash': () => go({ sub: 'trash', openId: '', trashGroup: '' }),
      // 进某一组：只带组名过去，不动数据。trashGroup 跟 sub 一起设，
      // 这样从条目详情返回时 page-back 只清 openId，还能回到这一组。
      'open-trash-group': (scope, event) => go({ sub: 'trash-group', openId: '', trashGroup: String(event?.value?.g || '') }),
      // 组内返回总览：显式清掉组名，否则下次点「回收站」还会落回上一组
      'trash-groups': () => go({ sub: 'trash', openId: '', trashGroup: '' }),
      'open-inject': () => go({ sub: 'inject', openId: '' }),
      'open-sem': () => go({ sub: 'sem', openId: '' }),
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
        return { patch: { editText: String(note.text) }, refresh: true }
      },
      'save-edit': (scope, event) => {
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
        return { toast: '已改好，旧版留档', patch: { editText: '' }, refresh: true }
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
        const text = String(event?.value?.text ?? event?.value?.value ?? '').trim()
        if (text.length < MIN_NOTE_CHARS) return { toast: '写长一点，至少 4 个字' }
        const saved = saveNewNote(text)
        if (!saved) return { toast: '写入失败，稍后再试' }
        Object.assign(ui, { tab: 'see', sub: '', openId: '', confirm: '' })
        return { toast: saved.duplicate ? '这条已经在记忆本里了' : '已写入', refresh: true }
      },
      'add-tag': (scope, event) => {
        const tag = String(event?.value?.tag ?? event?.value?.value ?? '').trim().slice(0, 12)
        if (!tag) return { toast: '先写分类名' }
        if (!ui.openId) return { toast: '这条找不到了' }
        const r = addTags([ui.openId], tag, process.env)
        if (!r) return { toast: '写入失败，稍后再试' }
        if (!r.count) return { toast: '这条找不到了' }
        return { toast: `已归入「${tag}」`, refresh: true }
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
        return { toast: `${n} 条已打上「${tag}」`, ...go({ sub: '' }), patch: { tag: '' } }
      },
      'bulk-cancel': () => go({ sub: '' }),

      // —— 作废、恢复、删除 ——
      // 三个动作都走「同一行按钮点第二下才算数」，确认状态按动作分开存（forget:/restore:/purge:）。
      // 恢复也必须逐条确认：回收站里混着手滑删的和测试数据，
      // 「恢复这一组」那种一键批量上一轮已经明确不要了。
      forget: () => {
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
        const p = ui.dupPair
        if (!p) return { toast: '先选一组' }
        if (!setDeleted(p.b, true, process.env)) return { toast: '作废失败，稍后再试' }
        ui.dupPair = null
        ui.sub = 'dup'
        return { toast: '已作废 B，可在回收站恢复', refresh: true }
      },
      // 留 B 作废 A（A 更旧、内容更少时选这个）
      'dup-drop-a': () => {
        const p = ui.dupPair
        if (!p) return { toast: '先选一组' }
        if (!setDeleted(p.a, true, process.env)) return { toast: '作废失败，稍后再试' }
        ui.dupPair = null
        ui.sub = 'dup'
        return { toast: '已作废 A，可在回收站恢复', refresh: true }
      },
      export: () => {
        const notes = readNotes().filter((n) => !n.deleted)
        const dir = exportDir()
        const day = new Date().toISOString().slice(0, 10)
        try {
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(
            path.join(dir, `memory-${day}.md`),
            `# 记忆本导出 ${day}\n\n` +
              notes.map((n) => `- [${dayStr(n.ts)}] ${String(n.text).trim()}${(n.tags || []).length ? `  #${n.tags.join(' #')}` : ''}`).join('\n') +
              '\n',
          )
          return { toast: `已导出 ${notes.length} 条 → Download/DSH-Go/memory-${day}.md` }
        } catch (error) {
          return { toast: `导出失败：${String(error?.message || error).slice(0, 40)}` }
        }
      },
    },
  }
}