// 导入「微信会话导出 JSON」（session + messages[]）→ 候选记忆。
// 只取有语义的文本类消息，媒体只有占位符，不进候选。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const store = await import(path.join(root, 'dsh-go-memo', 'lib', 'store.js'))

const file = process.argv[2]
if (!file) { console.error('用法：node scripts/ingest-wechat-json.mjs <导出的.json> [--out x.json]'); process.exit(1) }
const outArg = process.argv.indexOf('--out') > 0 ? process.argv[process.argv.indexOf('--out') + 1] : ''
const j = JSON.parse(fs.readFileSync(file, 'utf8'))
const msgs = j.messages || []

const KEEP = new Set(['文本消息', '引用消息', '文件消息', '图文消息', '卡片式链接'])
const NOISE = /^\[(图片|语音|视频|动画表情|表情|红包|转账|拍一拍|通话消息|位置|名片)\]?/

const SIGNALS = [
  ['约定', /下次|以后|明天|后天|周末|周[一二三四五六日]|点[一二三四五六七八九十]|见面|约好|记得/],
  ['事实', /地址|电话|手机号|账号|密码|单号|身份证|车牌|门牌|小区|公司|学校|医院|预算|多少钱|价格/],
  ['偏好', /我喜欢|我不吃|我习惯|我想要|别买|不要买|讨厌|爱吃|过敏/],
  ['待办', /帮我|提醒|别忘|要买|要交|记得|发我|带一下/],
  ['决策', /决定了|就这个|定下来|改成|选这个|不去了|改天/],
]
const PRIORITY = { 约定: 4, 事实: 4, 待办: 3, 决策: 2, 偏好: 2 }

const clipped = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const sentences = (t) => t.split(/(?<=[。！？!?])|\n+/).map((x) => x.trim()).filter((x) => x.length >= 6 && x.length <= 120)

const raw = []
let used = 0
for (const m of msgs) {
  if (!KEEP.has(m.type)) continue
  let text = clipped(m.content)
  if (!text || NOISE.test(text)) continue
  if (/当前版本不支持展示/.test(text)) continue
  used += 1
  for (const s of sentences(text)) {
    const kinds = SIGNALS.filter(([, re]) => re.test(s)).map(([k]) => k)
    if (kinds.length === 0) continue
    raw.push({ at: m.formattedTime, from: m.isSend ? '我' : '她', kinds, text: s, weight: Math.max(...kinds.map((k) => PRIORITY[k] || 1)) })
  }
}

const jac = (a, b) => { const A = new Set(a); const B = new Set(b); let n = 0; for (const x of A) if (B.has(x)) n += 1; return n / Math.max(1, Math.min(A.size, B.size)) }
const cands = []
for (const r of raw.sort((a, b) => b.weight - a.weight)) {
  if (cands.some((c) => jac(c.text, r.text) > 0.6)) continue
  cands.push(r)
}

const existing = store.readNotes(process.env).filter((n) => !n.deleted)
for (const c of cands) {
  const ct = [...store.tokens(c.text)]
  let best = null
  for (const n of existing) {
    const ov = jac(ct, [...store.tokens(`${n.text} ${(n.aliases || []).join(' ')}`)])
    if (!best || ov > best.ov) best = { ov, n }
  }
  if (best && best.ov >= 0.62) c.duplicateOf = best.n.text.slice(0, 40)
}

const report = { session: j.session?.displayName, total: msgs.length, textUsed: used, candidates: cands.length, items: cands.slice(0, 80) }
if (outArg) fs.writeFileSync(outArg, JSON.stringify(report, null, 1) + '\n')
console.log(`会话「${report.session}」共 ${report.total} 条；可用文本 ${used} 条；候选 ${report.candidates} 条`)
for (const c of report.items.slice(0, 20)) console.log(`[${c.kinds.join('/')}] ${c.at} ${c.from}: ${c.text.slice(0, 60)}${c.duplicateOf ? ' ⚠已有' : ''}`)
