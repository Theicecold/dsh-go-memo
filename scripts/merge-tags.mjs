// 把散落的分类归并成「大类/子类」两级（只改标签，不动正文）。
// 用法：node scripts/merge-tags.mjs --dry   （先看会怎么改）
//       node scripts/merge-tags.mjs         （真改，写入 notes.jsonl）
const RULES = [
  [/酒馆|角色卡|世界书|开场白|素材|汉化|渠道/, '酒馆'],
  [/梯子|代理|v2ray|网络|断连|锁屏/, '环境'],
  [/模型|破甲|思考|推理|千问|kimi|deepseek/i, '模型'],
  [/插件|记忆|部署|仓库|版本|测试|发版/, '工程'],
  [/偏好|口径|风格|习惯/, '偏好'],
]
// 只留大类（6 个），原子类不再出现在标签里，避免 20 个分类平铺
const map = (tag) => {
  const base = tag.split('/').pop()
  for (const [re, big] of RULES) if (re.test(base)) return big
  return '其他'
}
const dry = process.argv.includes('--dry')
import fs from 'node:fs'
const { readNotes, memoFile } = await import('../dsh-go-memo/lib/store.js')
const list = readNotes(process.env)
const before = new Set(); const after = new Set()
for (const n of list) {
  const src = n.tags || []
  src.forEach((t) => before.add(t))
  n.tags = [...new Set(src.map(map))].slice(0, 8)
  n.tags.forEach((t) => after.add(t))
}
console.log(`分类 ${before.size} → ${after.size} 个：${[...after].join(' / ')}`)
console.log('映射示例：')
let i = 0
for (const t of [...before].sort()) { console.log(`  ${t} → ${map(t)}`); if (++i >= 8) break }
if (!dry) {
  const file = memoFile('notes.jsonl', process.env)
  fs.writeFileSync(file, list.map((n) => JSON.stringify(n)).join('\n') + '\n')
  console.log('已写入 notes.jsonl')
} else console.log('（dry run，未写入）')
