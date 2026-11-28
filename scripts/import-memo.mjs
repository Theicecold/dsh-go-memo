// 从导出的 markdown 往回导入（按正文去重）。
// 用法：node scripts/import-memo.mjs ~/手机存储/Download/DSH-Go/memory-2026-11-28.md
import fs from 'node:fs'
const file = process.argv[2]
if (!file) { console.error('用法：node scripts/import-memo.mjs <导出文件.md>'); process.exit(1) }
const { readNotes, addNote } = await import('../dsh-go-memo/lib/store.js')
const lines = fs.readFileSync(file, 'utf8').split('\n')
const existing = new Set(readNotes(process.env).map((n) => String(n.text).trim()))
let added = 0; let skipped = 0
for (const line of lines) {
  const m = line.match(/^-\s*\[[^\]]*\]\s*(.+?)(?:\s+#.*)?$/)
  if (!m) continue
  const text = m[1].trim()
  if (existing.has(text)) { skipped += 1; continue }
  addNote({ text }); existing.add(text); added += 1
}
console.log(`导入 ${added} 条，跳过重复 ${skipped} 条`)
