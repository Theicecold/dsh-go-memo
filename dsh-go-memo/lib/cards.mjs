// 事件卡：把「一件事被拆成几条流水」重新合成一张卡。
//
// 为什么要有这一层：
//   生活记忆是流水式写入的，同一件事往往占 3~5 条（同一天发生的几条流水，
//   其实是在讲同一件事）。检索时这几条互相竞争注入名额，
//   谁进来都只讲半件事。合成一张卡之后，命中一条就能看到整件事的脉络。
//
// 四个刻意的设计：
//   ① **不生成任何新内容**。标题、要点全部从原文抽取，不做摘要、不调模型。
//      这样零幻觉、零外部依赖，删了就能重建。
//   ② **卡片不参与检索排序**。检索仍在原文向量上做，精度不受影响；
//      卡片只在「命中一条之后」用来补上下文。
//   ③ **时间轴用正文里的日期，不用写入时间**。实测 374 条生活记忆的 ts 全是批量导入
//      那天（11-27/11-28），拿它聚类会把 374 条全塞进一张卡。
//   ④ **判别词闸门（anchor gate）**。见下面两段注释，这是 0.11 版降串味的核心。
//
// ── 串味到底从哪来：把 194 对逐对标注一遍就知道了 ─────────────────────────
// 0.10 版用「余弦 ≥0.72 直接并 / 0.60~0.72 且共享 ≥2 个实词才并」。实测 291 条有日期的
// 记忆聚成 181 张卡，50 张多成员卡里有 194 个配对；逐对人工标注：
//   同一件事 74 对（38.1%），同一个人但不同事 120 对（61.9%）。
// 典型病例：c_93 把同一个人不同日期的几件无关小事，用一条共同词串成一张跨周卡。
//
// 把 194 对按「相隔几天」切开，串味的位置一眼可见：
//   相隔 0 天：33 对，33 对都是同一件事（100%）
//   相隔 1 天：33 对，48%
//   相隔 2 天：17 对，41%
//   相隔 3~4 天：47 对，23%
//   相隔 5~7 天：44 对，9%
// 余弦本身也有同样的梯度（≥0.80 时 79%，0.75~0.80 时 65%，<0.70 时 16~23%）。
//
// 结论：**同一天几乎必然是同一件事，跨天几乎必然是不同事**。
// 24M 模型分不清「同一件事」和「同一个人但不同事」，但它给的余弦 + 正文日期足够分。
// 所以判据改成「天级为主、余弦为辅」：
//   · 同一天：余弦 ≥cosSameDay 就并（同一天本来就是强先验）
//   · 隔 1~2 天：必须余弦 ≥cosNear，**并且**共享判别词（续写而不是同人不同事）
//   · 隔 3 天以上：不并。0.10 版允许跨 7 天，那 44 对里 40 对是串味，收益抵不上损失。
//
// 判别词（anchor）= 在这一池里 df 很小的词（名字、地名、物件、非年份数字「2200」）。
// 它不单独当主判据 —— 实测 74 对真同事件里 41 对根本不含共享判别词（流水是改写过的），
// 拿它当主判据会把召回砍掉一半。它只用来给「跨天续写」这档加保险。
import fs from 'node:fs'
import path from 'node:path'
import { memoRoot, readNotes, noteKind, tokens, eventSources } from './store.js'

const DAY = 86400000

/** 默认参数。全部在 291 条真实记忆上做过 A/B（见 test/cards-eval.mjs）。 */
export const CARD_OPTS = {
  maxSize: 4, // 一张卡最多几条：限制串味的传播范围
  dayGap: 2, // 同一件事最多跨这么多天（3 天以上实测 91% 是串味）
  floorCos: 0.58, // 与卡内任何一条都低于这个值就不许并进来（防链式漂移）
  cosSameDay: 0.72, // 同一天：余弦到这就能并（同一天是强先验）
  cosSameLow: 0.6, // 同一天但余弦一般：必须落在同一个判别词上
  cosNear: 0.74, // 隔 1~2 天：余弦要明显更高，还得有判别词
  anchorDfMax: 6, // df ≤ 这个数的词算「判别词」
  anchorNeed: 1, // 跨天续写 / 同日低相似，至少要共享 1 个判别词
  // evidence 不参与判别词统计。它是导入时补的原话，里面有「原话」「那天」这类模板词，
  // 实测会造出跨词边界的假判别词，把两条无关的话硬拉到一起。
  // 打开只能多聚 1 条，代价是假合并，不划算。
  useEvidence: false,
  write: true, // 评测时关掉，别碰 cards.jsonl
}

// 卡片格式版本。判据一变，旧 cards.jsonl 的「成员集合能对上」就不代表它还是对的，
// 必须强制重建，否则改完参数用户看到的还是旧卡。
const CARD_VERSION = 2

function cardsFile(env) {
  return path.join(memoRoot(env), 'cards.jsonl')
}

/** 校验并构造 UTC 日期。非法月/日（含 2 月 30 日）返回 0，不让 Date.UTC 自动滚到下个月。 */
function utcDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return 0
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return 0
  const ts = Date.UTC(year, month - 1, day)
  const d = new Date(ts)
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return 0
  return ts
}

// 简写日期后面跟这些量词时是数量/时长/折扣，不是“月-日”
const QUANTITY_AFTER = /\s*(?:小时|分钟|秒钟|秒|天|周|个月|星期|岁|折|个|次|人|份|页|公斤|斤|克|米|公里|千米|元|块|万|千|百|升|毫升|%|％|℃|度|分|倍|层|楼|件|杯|碗|瓶|盒|包|本|张|只|条|双|套|台|辆|间|平|平方米|㎡)/

/** 从正文里抠事件日期。抠不到或日期非法返回 0（这类不进事件卡）。 */
export function eventDate(text) {
  const s = String(text || '')
  const year = new Date().getFullYear()
  // 2026-08-16 / 2026-7-6
  let m = s.match(/(20\d{2})-(\d{1,2})-(\d{1,2})/)
  if (m) return utcDate(Number(m[1]), Number(m[2]), Number(m[3]))
  // 2026 年 2 月 13 日 / 2026 年 2 月
  m = s.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?/)
  if (m) return utcDate(Number(m[1]), Number(m[2]), Number(m[3] || 1))
  // 3 月 5 日 / 3月5号（年份取今年）
  m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
  if (m) return utcDate(year, Number(m[1]), Number(m[2]))
  // 只有年月：2026-11 / 2026 年 11 月 → 当作当月 1 号。
  m = s.match(/(20\d{2})[-年]\s*(\d{1,2})(?![-\d])/)
  if (m) return utcDate(Number(m[1]), Number(m[2]), 1)
  // 2-20 这种简写（避免误吃 2026-02 里的 26-02，也避开 6-8 小时/折/个这类量词）
  m = s.match(
    new RegExp(`(?<![\\d-])(\\d{1,2})-(\\d{1,2})(?![\\d-])(?!${QUANTITY_AFTER.source})`),
  )
  if (m) return utcDate(year, Number(m[1]), Number(m[2]))
  return 0
}

/** 事件时间：优先用条目自带的 eTs（有限正数），缺失再解析正文日期。 */
export function noteEventDate(note) {
  const eTs = Number(note?.eTs)
  if (Number.isFinite(eTs) && eTs > 0) return eTs
  return eventDate(note?.text)
}

function readVecCache(env) {
  const dir = memoRoot(env)
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'embeddings.json'), 'utf8'))
    const buf = fs.readFileSync(path.join(dir, 'embeddings.bin'))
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
    return null
  }
}

const YEAR = /^(19|20)\d{2}$/

/**
 * 关键词集合：正文（可选 evidence）里的 2-gram，加上**非年份的数字串**。
 *
 * 数字为什么必须留：0.10 版把纯数字全排掉了，理由是「2026」「08」几乎每条都有。
 * 但被一起排掉的是「2200」「12000」「1850」「40」——「房租 2200」和「工资 12000」
 * 正是同一件事的铁证。正确做法是按 df 排，不是按「是不是数字」排。
 */
function termSet(text) {
  const out = new Set()
  for (const t of tokens(text)) {
    if (t.length < 2) continue
    if (/^\d+$/.test(t)) {
      // 只留 3 位以上的数字。年份和「02」「10」这类日期碎片必须排掉：
      // 同一天的两条记忆必然共享日期数字，留着它们等于「同一天自动共享 2 个词」，
      // 判别词闸门会被日期本身短路（实测：串味的 13 对里 11 对只共享日期数字）。
      if (!YEAR.test(t) && t.length >= 3) out.add(t)
      continue
    }
    if (/^[._-]+$/.test(t)) continue
    out.add(t)
  }
  return out
}

/** 这一池的 document frequency。anchor 与 idf 都从这里来，所以参数跟着数据走。 */
export function corpusStats(dated) {
  const df = new Map()
  for (const n of dated) {
    for (const t of n.terms) df.set(t, (df.get(t) || 0) + 1)
  }
  return df
}

function anchorsOf(terms, df, dfMax) {
  const out = new Set()
  for (const t of terms) {
    if ((df.get(t) || 0) <= dfMax) out.add(t)
  }
  return out
}

const dot = (a, b) => {
  let s = 0
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]
  return s
}

/** 卡片标题：主标签 + 日期区间。没有标签就用当天日期。 */
function titleOf(members) {
  const tagCount = new Map()
  for (const m of members) for (const t of m.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1)
  // 来源标签不当标题（那是出处，不是话题）
  const skip = new Set(eventSources())
  const main = [...tagCount.entries()]
    .filter(([t]) => !skip.has(t))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([t]) => t)
  const d0 = new Date(members[0].eTs)
  const d1 = new Date(members[members.length - 1].eTs)
  const f = (d) => `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`
  const span = f(d0) === f(d1) ? f(d0) : `${f(d0)}~${f(d1)}`
  return main.length ? `${span} · ${main.join(' / ')}` : span
}

/**
 * 重建事件卡。返回 { cards, dated, undated, stats }。
 * 卡片是纯派生数据，每次重建都全量覆盖，不存在"迁移"问题。
 *
 * @param {object} env
 * @param {object} [override] 覆盖 CARD_OPTS 的任意字段（评测/调参用）
 */
export function rebuildCards(env = process.env, override = {}) {
  const opts = { ...CARD_OPTS, ...(override || {}) }
  const notes = readNotes(env).filter((n) => !n.deleted && !n.supersededBy && noteKind(n) === 'event')
  const vecs = readVecCache(env)
  const dated = []
  let undated = 0
  for (const n of notes) {
    const eTs = noteEventDate(n)
    if (!eTs) {
      undated += 1
      continue
    }
    const v = vecs?.get(n.id) || null
    const src = opts.useEvidence && n.evidence ? `${n.text}\n${n.evidence}` : n.text
    dated.push({ ...n, eTs, v, terms: termSet(src) })
  }
  dated.sort((a, b) => a.eTs - b.eTs)

  // 判别词阈值跟着池子大小走：语料很小的时候 df ≤6 会把所有词都算成判别词，
  // 闸门就失效了；太大又只剩专有名词。取池子的 2%，夹在 [2, 8]。
  const df = corpusStats(dated)
  const dfMax = Math.max(2, Math.min(opts.anchorDfMax, Math.round(dated.length * 0.02)))
  for (const n of dated) n.anchor = anchorsOf(n.terms, df, dfMax)

  const cards = []
  const stats = { merges: 0, blockedByAnchor: 0, blockedByFloor: 0 }
  for (const n of dated) {
    let best = null
    let bestCos = -1
    for (const c of cards) {
      if (c.members.length >= opts.maxSize) continue
      // 用「离卡内最近那天」算时差：卡本身是有跨度的，拿卡尾比会误杀长事件的续写
      const gapDays = Math.min(...c.members.map((m) => Math.abs(n.eTs - m.eTs) / DAY))
      if (gapDays > opts.dayGap) continue
      // 防漂移：必须跟卡内**每一条**都够像，不能只跟其中一条像。
      const sims = c.members.map((x) => (n.v && x.v ? dot(n.v, x.v) : 0))
      const minSim = Math.min(...sims)
      const maxSim = Math.max(...sims)
      if (minSim < opts.floorCos) {
        stats.blockedByFloor += 1
        continue
      }
      const bi = sims.indexOf(maxSim)
      const shared = [...n.anchor].filter((t) => c.members[bi].anchor.has(t))

      let matched = false
      if (gapDays === 0) {
        // 同一天：日期本身就是最硬的判据。余弦够高直接并；
        // 余弦一般时必须落在同一个判别词上 —— 同一天也可能是「工资谈妥了」
        // 和「她让我每天汇报学习」这种两条不相干的事（实测踩过）。
        matched =
          maxSim >= opts.cosSameDay ||
          (maxSim >= opts.cosSameLow && shared.length >= opts.anchorNeed)
      } else {
        // 跨天续写：余弦要明显更高，而且必须落在同一个判别词上。
        // 这一步挡的就是无关条目靠共同高频词蹭进另一张事件卡。
        matched = maxSim >= opts.cosNear && shared.length >= opts.anchorNeed
        // 桥接闸门：跨天时还得跟卡内**另一条**也共享判别词。
        // 不加这条会出这种事（实测）：一张卡靠一个词吸进无关条目，再靠另一个词继续扩散，
        // 每一步都只跟一条有关，卡就越滚越远。
        if (matched && c.members.length > 1) {
          const others = c.members.filter((_, i) => i !== bi)
          matched = others.some((m) => [...n.anchor].some((t) => m.anchor.has(t)))
        }
        if (!matched) stats.blockedByAnchor += 1
      }
      if (matched && maxSim > bestCos) {
        best = c
        bestCos = maxSim
      }
    }
    if (best) {
      best.members.push(n)
      best.to = Math.max(best.to, n.eTs)
      stats.merges += 1
    } else {
      cards.push({ from: n.eTs, to: n.eTs, members: [n] })
    }
  }

  const out = cards.map((c, i) => ({
    v: CARD_VERSION,
    id: `c_${i + 1}`,
    title: titleOf(c.members),
    from: c.from,
    to: c.to,
    members: c.members.map((m) => m.id),
    // 卡级判别词：卡内 ≥2 条共享的词。给人看「这张卡到底靠什么聚起来的」，
    // 也是 memo_doctor / 面板排查串味时的抓手。
    anchors: [...new Set(
      c.members
        .flatMap((m) => [...(m.anchor || [])])
        .filter((t) => c.members.filter((m) => m.anchor?.has(t)).length >= 2),
    )].slice(0, 6),
    tags: [...new Set(c.members.flatMap((m) => m.tags || []))].filter((t) => !eventSources().includes(t)).slice(0, 5),
  }))

  if (opts.write) {
    try {
      fs.mkdirSync(memoRoot(env), { recursive: true })
      const file = cardsFile(env)
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, out.map((c) => JSON.stringify(c)).join('\n') + '\n')
      fs.renameSync(tmp, file)
    } catch {
      /* 写不进去不影响返回值 */
    }
  }
  return { cards: out, dated: dated.length, undated, stats: { ...stats, dfMax } }
}

/** 读卡片。文件不在或过期（成员对不上）时重算。 */
export function loadCards(env = process.env) {
  const file = cardsFile(env)
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const cards = raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    if (cards.some((c) => c.v !== CARD_VERSION)) return rebuildCards(env).cards
    const known = new Set(cards.flatMap((c) => c.members))
    const live = new Set(
      readNotes(env)
        .filter((n) => !n.deleted && !n.supersededBy && noteKind(n) === 'event')
        .map((n) => n.id),
    )
    // 成员集合必须跟当前记忆对得上，否则就是从旧状态派生的脏卡片
    const same = live.size === known.size && [...live].every((id) => known.has(id))
    if (same) return cards
  } catch {
    /* 落到重建 */
  }
  return rebuildCards(env).cards
}

/** 建一张 noteId → card 的索引，注入时用来查「这条属于哪件事」。 */
export function cardIndex(env = process.env) {
  const cards = loadCards(env)
  const map = new Map()
  for (const c of cards) for (const id of c.members) map.set(id, c)
  return { cards, byId: map }
}
