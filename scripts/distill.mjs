// 蒸馏：把「最近 N 条消息」压成候选记忆，供人工/模型判读后入库。
//
// 为什么要它：零散信息散在几十轮里，逐条抓会变成聊天记录副本（灵枢的教训）。
// 这个脚本只做**挑候选 + 查重**，写不写由判读者决定。
//
// 用法：
//   npm run distill                 # 最近一个会话，最后 40 条消息
//   npm run distill -- --last 80
//   npm run distill -- --session session-xxxx --out /tmp/cand.json
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const home = process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh')
const sessionsRoot = path.join(home, 'sessions')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const last = Number(arg('last', 40))
const wantSession = arg('session', '')
const outPath = arg('out', '')

/** 找最近被写过的会话文件（本机引擎按工作区分目录）。 */
function latestSessionFile() {
  let best = null
  for (const dir of fs.readdirSync(sessionsRoot)) {
    const ws = path.join(sessionsRoot, dir)
    if (!fs.statSync(ws).isDirectory()) continue
    for (const name of fs.readdirSync(ws)) {
      const file = path.join(ws, name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      if (wantSession && !name.includes(wantSession)) continue
      const mtime = fs.statSync(file).mtimeMs
      if (!best || mtime > best.mtime) best = { file, mtime, session: name, workspace: dir }
    }
  }
  return best
}

function readEvents(file) {
  let raw = ''
  try {
    raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

function textOf(parts) {
  if (typeof parts === 'string') return parts
  if (Array.isArray(parts)) return parts.filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
  return ''
}

// 值得长期记的信号：口径 / 环境事实 / 踩坑 / 决策 / 偏好
const SIGNALS = [
  ['口径', /以后|每次|下次|别再|不要再|统一|一律|都按|按这个|口径|规矩/],
  ['环境', /路径|目录|版本|账号|端口|装在|配置|凭据|token|仓库/],
  ['踩坑', /报错|失败|崩|不行|断连|超时|拦|坑|不生效/],
  ['决策', /决定|就按|改成|采用|定为|最后选/],
  ['偏好', /我喜欢|我希望|我要|更想|更倾向/],
]

const target = latestSessionFile()
if (!target) {
  console.error('找不到会话文件；先确认 $DSH_HOME/sessions 下有 session.v4.jsonl.zstd')
  process.exit(1)
}

const events = readEvents(target.file)
const messages = []
for (const ev of events) {
  const isUser = ev.type === 'user/message' && ev.data?.source?.kind === 'user'
  const isAssistant = ev.type === 'assistant/message'
  if (!isUser && !isAssistant) continue
  const text = textOf(isUser ? ev.data?.content : ev.data?.message?.content).trim()
  if (text.length < 4) continue
  if (/^<system-reminder>|^\|im_start\|>/.test(text)) continue
  messages.push({ role: isUser ? 'user' : 'assistant', text, at: ev.at || ev.ts || null })
}

const window = messages.slice(-last)

// 把长回复切成句子：整段回答都是"总结"，句子才是「零散事实」的真实粒度
function sentences(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')      // 代码块不算事实
    .replace(/\|[^\n]*\|/g, ' ')          // 表格行不算
    .split(/(?<=[。！？!?])|\n+/)
    .map((x) => x.replace(/^[-*\d.、\s]+/, '').trim())
    .filter((x) => x.length >= 10 && x.length <= 120)
}

const PRIORITY = { 决策: 4, 口径: 3, 踩坑: 2, 环境: 2, 偏好: 1 }
const raw = []
for (const m of window) {
  for (const sentence of sentences(m.text)) {
    const kinds = SIGNALS.filter(([, re]) => re.test(sentence)).map(([k]) => k)
    if (kinds.length === 0) continue
    // 用户亲口说的更可信：助手的长回答大多是复述，不能当事实来源
    const roleBoost = m.role === 'user' ? 2 : 0
    raw.push({ role: m.role, at: m.at, kinds, text: sentence, weight: Math.max(...kinds.map((k) => PRIORITY[k] || 0)) + roleBoost })
  }
}

// 候选之间先去重（同一句话的近似版本只留一条）
const jaccard = (a, b) => {
  const A = new Set(a)
  const B = new Set(b)
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / Math.max(1, Math.min(A.size, B.size))
}
const candidates = []
for (const r of raw.sort((x, y) => y.weight - x.weight)) {
  if (candidates.some((c) => jaccard(c.text, r.text) > 0.55)) continue
  candidates.push(r)
}

// 查重提示：这条候选和新库里哪条最像（让人一眼看出"已经有了"）
let store = null
try {
  store = await import(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-go-memo', 'lib', 'store.js'))
} catch {
  store = null
}
if (store) {
  const existing = store.readNotes(process.env).filter((n) => !n.deleted)
  for (const c of candidates) {
    const ct = store.tokens(c.text)
    let best = null
    for (const note of existing) {
      const overlap = jaccard([...ct], [...store.tokens(`${note.text} ${(note.aliases || []).join(' ')}`)])
      if (!best || overlap > best.overlap) best = { overlap, note }
    }
    // 只有当候选的大部分词都已经在库里某条里，才算「已经有了」
    if (best && best.overlap >= 0.62) {
      c.duplicateOf = { id: best.note.id, text: best.note.text.slice(0, 60), overlap: Number(best.overlap.toFixed(2)) }
    }
  }
}

const report = {
  session: target.session,
  workspace: target.workspace,
  windowMessages: window.length,
  candidates: candidates.length,
  fresh: candidates.filter((c) => !c.duplicateOf).length,
  items: candidates.slice(0, 30),
}

if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(report, null, 1) + '\n')
  console.log(`写入 ${outPath}`)
}
console.log(`会话 ${report.session}｜窗口 ${report.windowMessages} 条消息｜句子候选 ${report.candidates} 条（疑似已有 ${report.candidates - report.fresh} 条）`)
for (const c of candidates.slice(0, 30)) {
  const dup = c.duplicateOf ? ` ⚠已像「${c.duplicateOf.text}」` : ''
  console.log(`[${c.kinds.join('/')}] ${c.text.slice(0, 70)}${dup}`)
}
