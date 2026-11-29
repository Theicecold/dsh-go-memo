// 语义召回层：把本地 embedding 服务包成「和 searchNotes 同形」的异步检索。
//
// 分工：
//   · embed.mjs    管进程和协议（懒启动、超时、重启），只回答「给我向量」
//   · semantic.mjs 管缓存和排序（本文件），只回答「给我最相关的几条记忆」
//   · store.js     管写入与词面检索；模型不可用时它是唯一的退路
//
// 为什么必须有缓存：415 条全量编码要 ~10 秒。每轮注入都重算等于每句话卡十秒，
// 这个层就废了。所以按「id + 内容指纹」缓存向量，只有新写或改过的记忆需要补算
// ——正常一轮只编查询那一条，20ms 上下。
//
// 缓存格式（都在 $DSH_HOME/memo/ 下）：
//   embeddings.bin   Float32 连续拼接，512 维一条
//   embeddings.json  { dim, model, entries: { [noteId]: { h: 指纹, off: 偏移 } } }
// 用二进制而不是 JSON：415 条 850KB，塞进 JSON 要 base64 膨胀 33%。
import fs from 'node:fs'
import path from 'node:path'
import { memoRoot, readNotes, noteIndexText, noteKind, noteTime } from './store.js'
import { eventDate } from './cards.mjs'
import { embedReady, embedTexts, cosineTopK } from './embed.mjs'

const DIM = 512
const MODEL_TAG = 'bge-small-zh-v1.5-q8'
// 余弦门槛：bge 对真正相关的短句通常给 0.5~0.79，无关的落在 0.35~0.48。
// 0.50 是分界，宁可少给几条也不塞无关的——这层是用来消噪的，不是用来凑数的。
const DEFAULT_MIN_COS = 0.5

function cachePaths(env) {
  const dir = memoRoot(env)
  return { dir, bin: path.join(dir, 'embeddings.bin'), meta: path.join(dir, 'embeddings.json') }
}

/** 32 位 FNV-1a：只要内容变了指纹就变，用来判断缓存是否还有效。 */
function fingerprint(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

// 内存缓存：向量文件按「mtime + 大小」做键，文件没变就直接复用上次解析的结果。
//
// 为什么必须加：原实现每次查询都把整个 embeddings.bin 读一遍、逐条 slice 建 Map。
// 415 条时 1.8ms 无所谓，但实测 1 万条要 70.9ms、3 万条 166ms —— 这个固定开销
// 会盖过所有别的优化。文件不变就没有重新解析的理由。
let memoCache = { key: '', data: null }

function loadCache(env) {
  const { bin, meta } = cachePaths(env)
  try {
    const st = fs.statSync(bin)
    const key = `${st.mtimeMs}:${st.size}:${path.dirname(bin)}`
    if (memoCache.key === key && memoCache.data) return memoCache.data
  } catch {
    return { entries: {}, vecs: new Map() }
  }
  try {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'))
    if (!m || m.dim !== DIM || m.model !== MODEL_TAG) return { entries: {}, vecs: new Map() }
    const buf = fs.readFileSync(bin)
    const vecs = new Map()
    for (const [id, e] of Object.entries(m.entries || {})) {
      const off = Number(e.off)
      if (!Number.isFinite(off) || off + DIM * 4 > buf.length) continue
      vecs.set(id, new Float32Array(buf.buffer, buf.byteOffset + off, DIM).slice())
    }
    const result = { entries: m.entries || {}, vecs }
    try {
      const st = fs.statSync(bin)
      memoCache = { key: `${st.mtimeMs}:${st.size}:${path.dirname(bin)}`, data: result }
    } catch {
      /* 拿不到 mtime 就不缓存，下次重读 */
    }
    return result
  } catch {
    return { entries: {}, vecs: new Map() }
  }
}

function saveCache(env, items) {
  // items: [{ id, h, vec }]。全量重写——850KB 落盘比维护增量偏移可靠得多。
  const { dir, bin, meta } = cachePaths(env)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const entries = {}
    const buf = Buffer.alloc(items.length * DIM * 4)
    items.forEach((it, i) => {
      Buffer.from(it.vec.buffer, it.vec.byteOffset, DIM * 4).copy(buf, i * DIM * 4)
      entries[it.id] = { h: it.h, off: i * DIM * 4 }
    })
    const tmpBin = `${bin}.tmp`
    const tmpMeta = `${meta}.tmp`
    fs.writeFileSync(tmpBin, buf)
    fs.writeFileSync(tmpMeta, JSON.stringify({ dim: DIM, model: MODEL_TAG, entries }) + '\n')
    fs.renameSync(tmpBin, bin)
    fs.renameSync(tmpMeta, meta)
    memoCache = { key: '', data: null } // 文件变了，内存缓存作废
    return true
  } catch {
    return false // 缓存写不进去不算错，下次重算就是了
  }
}

/**
 * 语义召回。
 * @param {string} query
 * @param {object} env
 * @param {number} limit
 * @param {{kind?:'fact'|'event', minCos?:number, expireDays?:number}} options
 * @returns {Promise<Array<{note:object, score:number, cos:number}>|null>}
 *   返回 null 表示「这层不可用」，调用方应退回词面检索；
 *   返回 [] 表示「模型说没有相关的」，这是有效结论，不要当失败处理。
 */
export async function recallSemantic(query, env = process.env, limit = 4, options = {}) {
  if (!query || String(query).trim().length === 0) return []
  if (!embedReady(env)) return null

  const wantKind = options.kind === 'fact' || options.kind === 'event' ? options.kind : ''
  const expireDays = Number(options.expireDays) || 0
  const cutoff = expireDays > 0 ? Date.now() - expireDays * 86400000 : 0

  // 只给候选池编码：question 是工程问题时没必要把 374 条流水也向量化。
  // 这一步同时把「分池」带进了语义层，等于零成本的降噪。
  const notes = readNotes(env).filter(
    (n) =>
      !n.deleted &&
      !n.supersededBy &&
      (!cutoff || noteTime(n) >= cutoff) &&
      (!wantKind || noteKind(n) === wantKind),
  )
  if (notes.length === 0) return []

  const { entries, vecs } = loadCache(env)
  const items = []
  const missing = []
  for (const n of notes) {
    const h = fingerprint(noteIndexText(n))
    const cached = vecs.get(n.id)
    if (cached && entries[n.id]?.h === h) {
      items.push({ id: n.id, h, vec: cached })
    } else {
      missing.push({ id: n.id, h, text: noteIndexText(n) })
    }
  }

  if (missing.length > 0) {
    // 必须分批。sidecar 单次请求默认 5 秒超时，而 374 条流水一次编完要 9 秒左右
    // —— 实测就是在这里整层降级，event 池永远拿不到结果。
    //
    // 批次从 64 降到 32：实测 64 条在手机上要 2.4~4 秒（CPU 降频时会到 5 秒），
    // 太贴超时线。32 条约 1.2 秒，留了四倍余量，多几次往返而已。
    const BATCH = 32
    for (let i = 0; i < missing.length; i += BATCH) {
      const chunk = missing.slice(i, i + BATCH)
      const fresh = await embedTexts(chunk.map((m) => m.text), 'doc', env)
      if (!fresh || fresh.length !== chunk.length) return null // 编码失败：整层降级，别用残缺向量凑
      chunk.forEach((m, j) => items.push({ id: m.id, h: m.h, vec: fresh[j] }))
    }
    // 保存时要把**旧缓存一起带上**。只存本次池子的向量会互相覆盖：
    // fact 池写完 41 条、event 池再写 374 条，回头 fact 池就找不到自己了（实测命中过一次）。
    // 只保留仍然有效的记忆的向量。回收站里的条目不清掉的话，缓存会一直长胖
    // （实测蒸馏一次就从 415 涨到 468，多出来的全是已作废条目）。
    let liveIds = null
    try {
      liveIds = new Set(readNotes(env).filter((n) => !n.deleted && !n.supersededBy).map((n) => n.id))
    } catch {
      liveIds = null // 拿不到就不剪，宁可胖一点也别误删
    }
    const merged = new Map()
    for (const [id, e] of Object.entries(entries)) {
      if (liveIds && !liveIds.has(id)) continue
      const v = vecs.get(id)
      if (v) merged.set(id, { id, h: e.h, vec: v })
    }
    for (const it of items) merged.set(it.id, it)
    saveCache(env, [...merged.values()])
  }

  const [qv] = (await embedTexts([query], 'query', env)) || []
  if (!qv) return null

  const byId = new Map(notes.map((n) => [n.id, n]))
  const order = items.filter((it) => byId.has(it.id))
  const top = await cosineTopK(qv, order.map((it) => it.vec), limit + 6)
  const minCos = typeof options.minCos === 'number' ? options.minCos : DEFAULT_MIN_COS

  // 元数据重排。
  //
  // 为什么需要：向量只编码了「正文 + 标签 + 别名」拼成的文本，时间和使用痕迹
  // 根本没有进去（2025 年和 2026 年的事向量一模一样）。纯靠余弦会丢掉这些信号。
  // 这里做的是「向量管语义、元数据管排序」——不是把元数据塞进向量（那会污染语义），
  // 而是在召回之后用它做微调。
  //
  // 权重都取得很小，只在分数咬得很近时才起作用，不会推翻明显的语义判断。
  const q = String(query)
  const now = Date.now()
  const ranked = top.map((t) => {
    const note = byId.get(order[t.index].id)
    let bonus = 0
    const why = []
    // 别名命中是最强信号：别名本来就是为「换说法也能找到」准备的
    for (const a of note.aliases || []) {
      if (a && a.length >= 2 && q.includes(a)) {
        bonus += 0.05
        why.push(`别名:${a}`)
        break
      }
    }
    // 标签字面出现在提问里，说明这轮确实在谈这一类
    for (const tag of note.tags || []) {
      if (tag && tag.length >= 2 && q.includes(tag)) {
        bonus += 0.03
        why.push(`标签:${tag}`)
        break
      }
    }
    // 时间：一年以上的旧事轻微降权（0.95），只影响并列时的先后
    const days = (now - Number(note.ts || now)) / 86400000
    const ageFactor = days > 365 ? 0.95 : 1
    return { note, cos: t.score, score: (t.score + bonus) * ageFactor, why }
  })

  // 时间感知：问「上次/最近/最后一次」的时候，相关度接近的几条要按事件时间倒序。
  // 实测问题：问「我们上次见面是哪天」，四条都是见面的事，但「第一次见面 4-10」
  // 语义上跟「见面」最像，排第一；真正该答的「2026-10-01 见面那次」排在最后。
  // 语义模型不懂「上次」这个词的时间含义，这只能靠规则补。
  const TIME_CUE = /上次|最近|最后一次|上回|那一次|那次|昨天|前天|这几天|多久没/
  const wantsRecent = TIME_CUE.test(q)
  const tsOf = (note) => {
    const d = eventDate(note.text)
    return d || Number(note.ts || 0)
  }
  const kept = ranked.filter((r) => r.cos >= minCos)
  if (wantsRecent && kept.length > 1) {
    // 相关度差在 0.05 以内时，用时间做决胜；差得远就还是相关度优先
    kept.sort((a, b) => {
      if (Math.abs(a.cos - b.cos) < 0.05) return tsOf(b.note) - tsOf(a.note)
      return b.cos - a.cos
    })
  } else {
    kept.sort((a, b) => b.score - a.score)
  }
  return kept.slice(0, limit)
}

/** 清掉缓存（模型换了或要重建索引时用）。 */
export function dropSemanticCache(env = process.env) {
  memoCache = { key: '', data: null }
  const { bin, meta } = cachePaths(env)
  for (const f of [bin, meta]) {
    try {
      fs.unlinkSync(f)
    } catch {
      /* 不存在就算了 */
    }
  }
}

/** 缓存状态：给面板显示「语义检索：已就绪 / 待建库 / 不可用」。 */
export function semanticStatus(env = process.env) {
  const ready = embedReady(env)
  let cached = 0
  try {
    const m = JSON.parse(fs.readFileSync(cachePaths(env).meta, 'utf8'))
    cached = Object.keys(m.entries || {}).length
  } catch {
    cached = 0
  }
  return { ready, cached, dim: DIM, model: MODEL_TAG }
}
/**
 * 给异步召回加个截止时间。
 * 为什么需要：两池首次建库要 9 秒（374 条流水），不能真让一句对话等九秒。
 * 超时返回 null 交给词面退路，但那次计算**不会取消**——它跑完照样写缓存，
 * 所以下一轮就热了。用「第一次慢、之后 20ms」换「每轮都可能卡」。
 */
export async function withDeadline(promise, ms) {
  if (!(ms > 0)) return promise
  promise.catch(() => {}) // 就算超时也别抛未捕获拒绝
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 预热：把两个池子的向量一次建好。
 * 插件挂载后延迟调用，趁用户还没问问题时把 9 秒的建库摊掉。
 */
export async function warmSemantic(env = process.env) {
  if (!embedReady(env)) return { ok: false, reason: 'no-model' }
  const t = Date.now()
  for (const kind of ['fact', 'event']) {
    const r = await recallSemantic('预热：把这一池的向量先建好', env, 1, { kind, minCos: 0 })
    if (r === null) return { ok: false, reason: 'embed-failed', ms: Date.now() - t }
  }
  return { ok: true, ms: Date.now() - t, ...semanticStatus(env) }
}

/**
 * 池路由：这一轮问的是工程还是生活？
 *
 * 做法：算两个池的「向量中心」（池内所有向量求平均再归一化），看问题离谁近。
 * 实测 16 道明确问题全对；而模糊问题（「这个怎么办」「为什么会这样」）两个中心的
 * 余弦几乎相等——**分差小这件事本身就是答案**：这问题不属于任何一类，
 * 此时不该硬塞记忆，交给词面退路或干脆不注入。
 *
 * 比正则强在哪：正则要靠人穷举「她/老婆/生日」这些词，新说法就漏；池中心是
 * 从数据本身算出来的，不用维护词表，也不怕说反话（「她还记得我生日吗」照样归 event）。
 *
 * 成本：向量都在缓存里，只多编一次查询（~20ms），零额外存储。
 */
export async function routePool(query, env = process.env, options = {}) {
  if (!query || !embedReady(env)) return null
  const { entries, vecs } = loadCache(env)
  if (vecs.size === 0) return null

  const notes = readNotes(env).filter((n) => !n.deleted)
  const groups = { fact: [], event: [] }
  for (const n of notes) {
    const v = vecs.get(n.id)
    if (v) groups[noteKind(n)].push(v)
  }
  if (groups.fact.length < 3 || groups.event.length < 3) return null

  const centroid = (list) => {
    const c = new Float32Array(DIM)
    for (const v of list) for (let i = 0; i < DIM; i += 1) c[i] += v[i]
    let norm = 0
    for (let i = 0; i < DIM; i += 1) {
      c[i] /= list.length
      norm += c[i] * c[i]
    }
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < DIM; i += 1) c[i] /= norm
    return c
  }
  const dot = (a, b) => {
    let s = 0
    for (let i = 0; i < DIM; i += 1) s += a[i] * b[i]
    return s
  }

  const cf = centroid(groups.fact)
  const ce = centroid(groups.event)
  const [qv] = (await embedTexts([query], 'query', env)) || []
  if (!qv) return null

  const factCos = dot(qv, cf)
  const eventCos = dot(qv, ce)
  const margin = Math.abs(factCos - eventCos)
  // 0.04 是从实测取的：16 道明确问题最小分差 0.101，模糊问题最大 0.060。
  const confident = margin >= (options.minMargin ?? 0.04)
  return {
    pool: factCos >= eventCos ? 'fact' : 'event',
    confident,
    margin,
    factCos,
    eventCos,
  }
}

/**
 * 找「几乎在说同一件事」的记忆对——用来发现重复和矛盾。
 *
 * 只报高置信度那档（余弦 ≥ 0.90）。实测把阈值放到 0.72 会出 2000+ 对，
 * 绝大多数是「同一话题的两件真事」（「天冷了让她多穿」vs「她说冷我催她寄衣服」），
 * 噪音比信号多两个数量级。0.90 以上实测只有 3 对，而且其中一对是真矛盾：
 * 「第一次见面是 2026-04-10」vs「2026-07-04 第一次见面那天」。
 *
 * 判断不了「语义冲突」（比如「她学校在青山」vs「在白鹭」余弦只有 0.7 左右），
 * 那类只能靠人扫。这个函数的价值是「确定的重复」和「措辞几乎一样的矛盾」。
 */
export async function findSimilarPairs(env = process.env, options = {}) {
  const minCos = Number(options.minCos) || 0.9
  const cache = loadCache(env)
  if (cache.vecs.size === 0) return null

  const notes = readNotes(env).filter((n) => !n.deleted && !n.supersededBy)
  const items = []
  for (const n of notes) {
    const v = cache.vecs.get(n.id)
    if (v) items.push({ note: n, v })
  }
  const pairs = []
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      let s = 0
      const a = items[i].v
      const b = items[j].v
      for (let k = 0; k < DIM; k += 1) s += a[k] * b[k]
      if (s < minCos) continue
      // 时间闸门：相隔超过 3 天且不是几乎逐字相同，就不算「重复」。
      // 实测误报：10-01「又见了一次」vs 07-04「那次见面，她出来接我」余弦 91%，
      // 但那是相隔 89 天的两次见面——语义像不等于同一件事。
      const tsOf = (n) => Number(n.eTs) || Number(n.ts) || 0
      const gap = Math.abs(tsOf(items[i].note) - tsOf(items[j].note)) / 86400000
      if (gap > 3 && s < 0.95) continue
      pairs.push({ cos: s, a: items[i].note, b: items[j].note })
    }
  }
  pairs.sort((x, y) => y.cos - x.cos)
  return pairs
}
