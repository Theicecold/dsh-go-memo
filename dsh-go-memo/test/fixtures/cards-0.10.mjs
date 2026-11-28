// 0.10 版事件卡实现 —— **只给 A/B 对照用**，生产代码不要引用这个文件。
//
// 为什么留一份死代码在这里：改聚类参数时最怕「凭感觉说变好了」。这份是改造前的原样
// 拷贝（逐字，只把 store.js 的 import 路径改成 ../lib/store.js），
// test/cards-eval.mjs 用它跑「改前」，用 ../lib/cards.mjs 跑「改后」，
// 两边吃同一份 notes.jsonl 和同一份向量缓存，指标才有可比性。
//
// 它和现行版本的行为差异就是本次改造的全部内容：
//   · 合并判据只有「余弦」+「共享 2-gram 数（且排除数字）」
//   · 日期用卡尾（c.to）比，不用卡内最近那天
//   · 没有判别词（IDF）闸门，也没有桥接闸门
import fs from 'node:fs'
import path from 'node:path'
import { memoRoot, readNotes, noteKind, tokens, eventSources } from '../../lib/store.js'

const DAY = 86400000
const DAY_GAP = 7
const COS_STRONG = 0.72
const COS_WEAK = 0.6
const SHARE_MIN = 2
const FLOOR_COS = 0.55
const MAX_SIZE = 4

function cardsFile(env) {
  return path.join(memoRoot(env), 'cards.jsonl')
}

export function eventDate(text) {
  const s = String(text || '')
  let m = s.match(/(20\d{2})-(\d{1,2})-(\d{1,2})/)
  if (m) {
    const [, y, mo, d] = m
    return Date.UTC(Number(y), Number(mo) - 1, Number(d))
  }
  m = s.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?/)
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3] || 1))
  m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
  if (m) return Date.UTC(new Date().getFullYear(), Number(m[1]) - 1, Number(m[2]))
  m = s.match(/(20\d{2})[-年]\s*(\d{1,2})(?![-\d])/)
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)
  m = s.match(/(?<![\d-])(\d{1,2})-(\d{1,2})(?![\d-])/)
  if (m) return Date.UTC(new Date().getFullYear(), Number(m[1]) - 1, Number(m[2]))
  return 0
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

function shareTerms(a, b) {
  const A = tokens(a)
  const B = tokens(b)
  const out = []
  for (const t of A) {
    if (t.length < 2) continue
    if (/^[0-9._-]+$/.test(t)) continue
    if (B.has(t)) out.push(t)
  }
  return out
}

const dot = (a, b) => {
  let s = 0
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]
  return s
}

function titleOf(members) {
  const tagCount = new Map()
  for (const m of members) for (const t of m.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1)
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

export function rebuildCards(env = process.env) {
  const notes = readNotes(env).filter((n) => !n.deleted && noteKind(n) === 'event')
  const vecs = readVecCache(env)
  const dated = []
  let undated = 0
  for (const n of notes) {
    const eTs = eventDate(n.text)
    if (!eTs) {
      undated += 1
      continue
    }
    const v = vecs?.get(n.id) || null
    dated.push({ ...n, eTs, v })
  }
  dated.sort((a, b) => a.eTs - b.eTs)

  const cards = []
  for (const n of dated) {
    let best = null
    let bestCos = -1
    for (const c of cards) {
      if (c.members.length >= MAX_SIZE) continue
      if (Math.abs(n.eTs - c.to) / DAY > DAY_GAP) continue
      const sims = c.members.map((x) => (n.v && x.v ? dot(n.v, x.v) : 0))
      const minSim = Math.min(...sims)
      const maxSim = Math.max(...sims)
      if (minSim < FLOOR_COS) continue
      let matched = maxSim >= COS_STRONG
      if (!matched && maxSim >= COS_WEAK) {
        matched = c.members.some((x) => shareTerms(n.text, x.text).length >= SHARE_MIN)
      }
      if (matched && maxSim > bestCos) {
        best = c
        bestCos = maxSim
      }
    }
    if (best) {
      best.members.push(n)
      best.to = n.eTs
    } else {
      cards.push({ from: n.eTs, to: n.eTs, members: [n] })
    }
  }

  const out = cards.map((c, i) => ({
    id: `c_${i + 1}`,
    title: titleOf(c.members),
    from: c.from,
    to: c.to,
    members: c.members.map((m) => m.id),
    tags: [...new Set(c.members.flatMap((m) => m.tags || []))].filter((t) => !eventSources().includes(t)).slice(0, 5),
  }))

  try {
    fs.mkdirSync(memoRoot(env), { recursive: true })
    const file = cardsFile(env)
    const tmp = `${file}.tmp`
    fs.writeFileSync(
      tmp,
      out.map((c) => JSON.stringify(c)).join('\n') + '\n',
    )
    fs.renameSync(tmp, file)
  } catch {
    /* 写不进去不影响返回值 */
  }
  return { cards: out, dated: dated.length, undated }
}