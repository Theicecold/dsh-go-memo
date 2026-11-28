// 事件卡质量对比：拿同一池真实记忆，比较不同参数的聚类结果。
//
// 用法：
//   DSH_HOME=/tmp/xxx node test/cards-eval.mjs                 # 跑默认 vs 0.10 版参数
//   DSH_HOME=/tmp/xxx node test/cards-eval.mjs --labels l.json # 额外报精确率/召回
//   DSH_HOME=/tmp/xxx node test/cards-eval.mjs --dump out.txt  # 把多成员卡导出来人工看
//
// 标注文件格式：{"m_aaa|m_bbb": 1, ...}，键是两个 note id 排序后拼接，1=同一件事。
// 只读：所有重建都关掉了写盘，不会碰 cards.jsonl。

import fs from 'node:fs'
import { readNotes } from '../lib/store.js'
import { rebuildCards as newCards } from '../lib/cards.mjs'
// 改前实现：0.10 版原样拷贝，只用来跑对照组
import { rebuildCards as oldCards } from './fixtures/cards-0.10.mjs'

const args = process.argv.slice(2)
const flag = (name, def = '') => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}

const env = process.env
const notes = readNotes(env)
const byId = new Map(notes.map((n) => [n.id, n]))

const labels = (() => {
  const f = flag('labels')
  if (!f) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return null
  }
})()

const runners = {
  old: (e) => ({ ...oldCards(e), stats: {} }),
  new: (e) => newCards(e, { write: false }),
}

const key = (a, b) => [a, b].sort().join('|')

function pairsOf(cards) {
  const out = []
  for (const c of cards) {
    for (let i = 0; i < c.members.length; i += 1) {
      for (let j = i + 1; j < c.members.length; j += 1) out.push([c.members[i], c.members[j]])
    }
  }
  return out
}

const rows = {}
for (const [name, run] of Object.entries(runners)) {
  const r = run(env)
  const multi = r.cards.filter((c) => c.members.length > 1)
  const clustered = multi.reduce((s, c) => s + c.members.length, 0)
  const pairs = pairsOf(r.cards)
  let hit = 0
  let judged = 0
  let unknown = 0
  const truePositives = new Set()
  for (const [a, b] of pairs) {
    const lab = labels?.[key(a, b)]
    if (lab === undefined) {
      unknown += 1
      continue
    }
    judged += 1
    if (lab === 1) {
      hit += 1
      truePositives.add(key(a, b))
    }
  }
  // 卡级纯度：一张卡里所有配对都判为「同一件事」才算干净
  let pure = 0
  for (const c of multi) {
    const ps = []
    for (let i = 0; i < c.members.length; i += 1) {
      for (let j = i + 1; j < c.members.length; j += 1) ps.push(key(c.members[i], c.members[j]))
    }
    const all1 = ps.every((k) => labels?.[k] === 1)
    if (all1) pure += 1
  }
  rows[name] = {
    cards: r.cards.length,
    multi: multi.length,
    clustered,
    pairs: pairs.length,
    judged,
    unknown,
    hit,
    precision: judged ? hit / judged : null,
    pure,
    pureRate: multi.length ? pure / multi.length : null,
    covers: truePositives,
    stats: r.stats,
    r,
  }
}

const pct = (x) => (x === null ? '  -  ' : `${(x * 100).toFixed(1)}%`)
console.log(`池子：${notes.filter((n) => !n.deleted).length} 条记忆，有日期 ${rows.new.r.dated} 条`)
console.log('')
console.log('配置    卡片  多成员卡  入卡条数  卡内配对  判过  命中   配对精确率  纯卡  卡纯度')
for (const [name, r] of Object.entries(rows)) {
  console.log(
    `${name.padEnd(7)} ${String(r.cards).padStart(4)} ${String(r.multi).padStart(7)} ${String(
      r.clustered,
    ).padStart(8)} ${String(r.pairs).padStart(8)} ${String(r.judged).padStart(5)} ${String(r.hit).padStart(5)} ${pct(
      r.precision,
    ).padStart(10)} ${String(r.pure).padStart(5)} ${pct(r.pureRate).padStart(7)}`,
  )
  if (r.unknown) console.log(`        （其中 ${r.unknown} 对还没有标注，未计入精确率）`)
}

if (rows.old?.covers && rows.new?.covers) {
  const base = rows.old.covers
  const keep = [...base].filter((k) => rows.new.covers.has(k)).length
  console.log('')
  console.log(`改前抓对的同事件配对 ${base.size} 对；改后仍抓到一起 ${keep} 对（保留率 ${pct(keep / base.size)}）`)
  const added = [...rows.new.covers].filter((k) => !base.has(k)).length
  console.log(`改后新抓到的同事件配对 ${added} 对（改前漏掉的）`)
}

const dump = flag('dump')
if (dump) {
  const lines = []
  for (const c of rows.new.r.cards.filter((x) => x.members.length > 1)) {
    lines.push(`## ${c.title} [${c.members.length}] anchors=${(c.anchors || []).join(',')}`)
    for (const id of c.members) lines.push(`  - ${byId.get(id)?.text || id}`)
  }
  fs.writeFileSync(dump, lines.join('\n') + '\n')
  console.log(`\n已导出 ${rows.new.multi} 张多成员卡 → ${dump}`)
}