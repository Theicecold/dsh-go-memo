// 存储 + 检索：全部是纯文本，没有数据库、没有向量、没有依赖。
//  ├─ notes.jsonl  一行一条记忆（唯一的真源，手改也认）
//  └─ INDEX.md     自动生成的目录，给人看也给模型看
import fs from 'node:fs'
import path from 'node:path'

/** 记忆本放哪：默认 $DSH_HOME/memo，跟其它插件数据同级，卸载插件也不会丢。 */
export function memoRoot(env = process.env) {
  const home = env.DSH_HOME || path.join(env.HOME || '/root', '.dsh')
  return path.join(home, 'memo')
}

export function memoFile(name, env) {
  return path.join(memoRoot(env), name)
}

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

/** 读全部记忆。坏行跳过（手改出错也不至于整个插件崩）。 */
export function readNotes(env) {
  const f = memoFile('notes.jsonl', env)
  let raw = ''
  try {
    raw = fs.readFileSync(f, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const n = JSON.parse(s)
      if (n && typeof n === 'object' && typeof n.text === 'string') out.push(n)
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

/**
 * 追加一条。返回落盘后的记录。
 *
 * 两道护栏：
 *   · 同一条内容（忽略空白与大小写）已经在库里且没作废 → 不重复写，返回已有那条并标 duplicate，
 *     免得「记住这个」被说两次就在库里堆两条一样的。
 *   · 单条正文上限 2000 字，超出截断（记忆本该是短句集合，不是文档仓库）。
 */
export function addNote({ text, tags = [], session = '' }, env) {
  const dir = memoRoot(env)
  ensure(dir)
  const body = String(text || '').trim().slice(0, MAX_NOTE_CHARS)
  if (!body) return null

  const key = normalize(body)
  const existing = readNotes(env).find((n) => !n.deleted && normalize(n.text) === key)
  if (existing) return { ...existing, duplicate: true }

  const now = Date.now()
  const note = {
    id: `m_${now}_${Math.random().toString(36).slice(2, 7)}`,
    ts: now,
    text: body,
    tags: (Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8),
    session: session || '',
    deleted: false,
  }
  fs.appendFileSync(memoFile('notes.jsonl', env), JSON.stringify(note) + '\n')
  rebuildIndex(env)
  return note
}

/** 单条记忆的正文上限。 */
export const MAX_NOTE_CHARS = 2000

/** 判重用的归一化：去掉所有空白、统一大小写、去掉句末标点差异。 */
export function normalize(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[。！？!?.,，、；;：:]+$/g, '')
    .toLowerCase()
}

/** 软删除（保留原文，只打标记），可 restore。 */
export function setDeleted(id, deleted, env) {
  const all = readNotes(env)
  let hit = null
  for (const n of all) {
    if (n.id === id) {
      n.deleted = !!deleted
      hit = n
    }
  }
  if (!hit) return null
  writeAll(all, env)
  rebuildIndex(env)
  return hit
}

function writeAll(list, env) {
  const dir = memoRoot(env)
  ensure(dir)
  const tmp = memoFile('notes.jsonl.tmp', env)
  fs.writeFileSync(tmp, list.map((n) => JSON.stringify(n)).join('\n') + '\n')
  fs.renameSync(tmp, memoFile('notes.jsonl', env))
}

/**
 * 分词：中文按 2-gram（「插件」→ 插件），英文/数字按整词（至少 2 字符）。
 * 为什么要 2-gram：中文没有空格，按字会「车」撞进「车站」，按词又要词典。
 * 不用分词库，是为了这个插件能一直保持 0 依赖。
 */
export function tokens(text) {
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

/**
 * 检索：BM25 的简化版（按词频取对数权重，稀有的词更值钱）。
 * 只在「词面命中」时返回——没有命中就是空，绝不硬塞不相关的记忆。
 */
export function searchNotes(query, env, limit = 4, options = {}) {
  const q = tokens(query)
  if (q.size === 0) return []
  const expireDays = Number(options.expireDays) || 0
  const cutoff = expireDays > 0 ? Date.now() - expireDays * 86400000 : 0
  const notes = readNotes(env).filter((n) => !n.deleted && (!cutoff || Number(n.ts || 0) >= cutoff))
  const docs = notes.map((n) => ({ n, t: tokens(`${n.text} ${(n.tags || []).join(' ')}`) }))
  const df = new Map()
  for (const d of docs) for (const t of d.t) df.set(t, (df.get(t) || 0) + 1)
  const N = Math.max(1, docs.length)
  const scored = []
  for (const d of docs) {
    let score = 0
    let hits = 0
    for (const t of q) {
      if (!d.t.has(t)) continue
      hits += 1
      score += Math.log(1 + N / (df.get(t) || 1))
    }
    // 至少命中 2 个词才收（单字/单词误命中太多），除非查询本身就短
    if (hits > 0 && (hits >= 2 || q.size <= 2)) scored.push({ note: d.n, score, hits })
  }
  scored.sort((a, b) => b.score - a.score || b.note.ts - a.note.ts)
  return scored.slice(0, Math.max(1, limit))
}

function day(ts) {
  const d = new Date(ts)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function clip(s, n) {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** 重写 INDEX.md：给人看的目录。条数控制在一屏能扫完的量。 */
export function rebuildIndex(env) {
  const all = readNotes(env).filter((n) => !n.deleted)
  const lines = [
    '# 记忆本目录',
    '',
    `共 ${all.length} 条。原文在 notes.jsonl，一行一条，可手改。`,
    '',
  ]
  for (const n of all.slice(-80).reverse()) {
    const tags = (n.tags || []).length ? ` [${n.tags.join('/')}]` : ''
    lines.push(`- ${day(n.ts)}${tags} ${clip(n.text, 70)}`)
  }
  if (all.length === 0) lines.push('（还空着。让我「记住」点什么，就会出现在这里。）')
  const dir = memoRoot(env)
  ensure(dir)
  fs.writeFileSync(memoFile('INDEX.md', env), lines.join('\n') + '\n')
  return all.length
}

/** 把命中的几条渲染成给模型看的一小段（硬上限，防止把上下文塞满）。 */
export function renderHits(hits, budget = 520) {
  let total = 0
  const out = []
  for (const { note } of hits) {
    const tags = (note.tags || []).length ? `[${note.tags.join('/')}] ` : ''
    const line = `- ${day(note.ts)} ${tags}${clip(note.text, 140)}`
    if (total + line.length > budget) break
    total += line.length
    out.push(line)
  }
  if (out.length === 0) return ''
  return `【记忆本 · 命中 ${out.length} 条】\n${out.join('\n')}`
}