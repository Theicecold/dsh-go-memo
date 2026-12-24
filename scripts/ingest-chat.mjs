// 把「导出的聊天记录」变成本地候选记忆。
//
// 输入：PC 微信导出工具产出的 TXT / CSV（或任何「一行一条消息」的文本）
// 输出：候选句子清单（按句型分类 + 与现有记忆查重），由人判读后入库
//
// 用法：
//   node scripts/ingest-chat.mjs /sdcard/Download/wechat/某某.txt
//   node scripts/ingest-chat.mjs --dir /sdcard/Download/wechat --out /tmp/cand.json
//
// 隐私：只在本机读写，不上传；输出里的原话建议判读后即删。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const store = await import(path.join(root, 'dsh-go-memo', 'lib', 'store.js'))

const SIGNALS = [
  ['约定', /下次|以后|明天|周末|周[一二三四五六日]|点[一二三四五六七八九十]|见面|约|记得/],
  ['事实', /地址|电话|账号|密码|快递|单号|身份证|车牌|门牌|小区|公司|学校/],
  ['偏好', /我喜欢|我不吃|我习惯|我想要|别买|不要|爱吃|讨厌/],
  ['待办', /帮我|记得|提醒|别忘|要买|要交|交一下|发我/],
  ['决策', /定了|就这个|选|改成|决定/],
]
const PRIORITY = { 约定: 4, 事实: 4, 待办: 3, 决策: 2, 偏好: 2 }

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const files = []
const single = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : ''
const dir = arg('dir', '')
if (single) files.push(single)
if (dir) {
  for (const f of fs.readdirSync(dir)) {
    if (/\.(txt|csv|tsv|log)$/i.test(f)) files.push(path.join(dir, f))
  }
}
if (files.length === 0) {
  console.error('用法：node scripts/ingest-chat.mjs <文件> [--out /tmp/cand.json] 或 --dir <目录>')
  process.exit(1)
}

function sentences(text) {
  return text
    .replace(/https?:\/\/\S+/g, ' ')
    .split(/(?<=[。！？!?])|\n+/)
    .map((x) => x.replace(/^[-*\d.、\s]+/, '').trim())
    .filter((x) => x.length >= 8 && x.length <= 120)
}

const jaccard = (a, b) => {
  const A = new Set(a)
  const B = new Set(b)
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / Math.max(1, Math.min(A.size, B.size))
}

const existing = store.readNotes(process.env).filter((n) => !n.deleted)
const seen = []
const out = []
let lines = 0

for (const file of files) {
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    console.warn(`读不了：${file}`)
    continue
  }
  for (const line of raw.split('\n')) {
    lines += 1
    // 常见格式：「2026-01-02 12:03:04 某人: 内容」或「[12:03] 某人：内容」——只取冒号后的正文
    const body = line.replace(/^\[?[\d\-/: ]{6,25}\]?\s*/, '').replace(/^[^:：]{1,20}[:：]\s*/, '').trim()
    if (body.length < 6) continue
    for (const s of sentences(body)) {
      const kinds = SIGNALS.filter(([, re]) => re.test(s)).map(([k]) => k)
      if (kinds.length === 0) continue
      if (seen.some((x) => jaccard(x, s) > 0.6)) continue
      const st = store.tokens(s)
      let dup = null
      for (const n of existing) {
        const ov = jaccard([...st], [...store.tokens(`${n.text} ${(n.aliases || []).join(' ')}`)])
        if (ov >= 0.62) dup = { id: n.id, text: n.text.slice(0, 40), overlap: Number(ov.toFixed(2)) }
      }
      seen.push(s)
      out.push({ file: path.basename(file), kinds, text: s, duplicateOf: dup || undefined, weight: Math.max(...kinds.map((k) => PRIORITY[k] || 1)) })
    }
  }
}

out.sort((a, b) => b.weight - a.weight)
const report = { files: files.length, lines, candidates: out.length, items: out.slice(0, 60) }
const outPath = arg('out', '')
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(report, null, 1) + '\n')
  console.log(`写入 ${outPath}`)
}
console.log(`${files.length} 个文件 / ${lines} 行 → 候选 ${report.candidates} 条（前列 60 已输出）`)
for (const c of report.items.slice(0, 20)) {
  console.log(`[${c.kinds.join('/')}] ${c.text.slice(0, 70)}${c.duplicateOf ? ' ⚠已有' : ''}`)
}
