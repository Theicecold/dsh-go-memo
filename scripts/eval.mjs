// 检索评测：用「真实问法 → 应该命中哪条记忆」衡量当前排序质量。
//
// 为什么需要它：没有评测，「改了阈值/加了别名有没有变好」只能靠感觉。
// 查询集在 data/eval-queries.json（不提交，可能是私人内容）。
//
// 用法：node scripts/eval.mjs [--limit 3] [--verbose]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { searchNotes, readNotes } from '../dsh-go-memo/lib/store.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = path.join(root, 'data', 'eval-queries.json')
if (!fs.existsSync(file)) {
  console.error(`没有评测集：${file}`)
  console.error('格式：[{ "query": "用户会怎么问", "expect": "记忆 id 的后 6 位或关键词" }]')
  process.exit(1)
}

const cases = JSON.parse(fs.readFileSync(file, 'utf8'))
const verbose = process.argv.includes('--verbose')
const notes = readNotes(process.env)

let r1 = 0
let r3 = 0
let mrr = 0
const misses = []

for (const c of cases) {
  const hits = searchNotes(c.query, process.env, 5)
  const idx = hits.findIndex((h) => h.note.id.endsWith(c.expect) || h.note.id === c.expect || h.note.text.includes(c.expect))
  if (idx === 0) r1 += 1
  if (idx >= 0 && idx < 3) r3 += 1
  if (idx >= 0) mrr += 1 / (idx + 1)
  if (idx < 0 || idx >= 3) {
    misses.push({ query: c.query, expect: c.expect, got: hits.slice(0, 2).map((h) => h.note.text.slice(0, 24)) })
  }
  if (verbose) console.log(`${idx === 0 ? '✓' : idx >= 0 ? '~' : '✗'} ${c.query}  →  ${hits[0]?.note.text.slice(0, 30) || '未命中'}`)
}

const n = cases.length
console.log(`\n用例 ${n} 条｜记忆库 ${notes.filter((x) => !x.deleted).length} 条`)
console.log(`Recall@1 ${(r1 / n * 100).toFixed(0)}% ｜ Recall@3 ${(r3 / n * 100).toFixed(0)}% ｜ MRR ${(mrr / n).toFixed(2)}`)
if (misses.length) {
  console.log(`\n未进前三 ${misses.length} 条：`)
  for (const m of misses.slice(0, 8)) console.log(`  ✗ ${m.query}  ⇒ 期望「${m.expect}」，实际「${m.got[0] || '无'}」`)
}
