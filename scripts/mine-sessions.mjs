// 从历史会话里挖记忆素材。
//
// 输入：$DSH_HOME/sessions/**/session.v4.jsonl.zstd（Node 24 内置 zstd，不用装 zstd 命令）
// 输出：data/mined.json（每条用户消息 + 规则分类），供人工/模型逐条判定
//
// 用法：node scripts/mine-sessions.mjs
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const home = process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh')
const root = path.join(home, 'sessions')
const outPath = fileURLToPath(new URL('../data/mined.json', import.meta.url))

const RULES = [
  ['偏好', /以后|每次|下次|别再|不要再|我习惯|我喜欢|我希望|我要你|你以后|我更想/],
  ['口径', /口径|规矩|标准|统一|一律|都按|按这个|照这个/],
  ['纠正', /不是这样|不对|错了|我说的是|你搞错|重新|重做|更正/],
  ['事实', /我用|我的|我是|我叫|装的是|版本是|这台|手机上|引擎/],
  ['踩坑', /不行|跑不起|崩|失败|报错|装不上|别装|坑|限制|卡/],
]

function readUserMessages(file) {
  let raw = ''
  try {
    raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.type !== 'user/message') continue
    if (ev.data?.source?.kind !== 'user') continue // 只要真人输入
    const parts = ev.data?.content
    const text = Array.isArray(parts)
      ? parts.filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
      : typeof parts === 'string'
        ? parts
        : ''
    const t = text.trim()
    if (t.length >= 2) out.push({ at: ev.at || ev.ts || null, text: t })
  }
  return out
}

const sessions = []
for (const dir of fs.readdirSync(root)) {
  const wsPath = path.join(root, dir)
  if (!fs.statSync(wsPath).isDirectory()) continue
  for (const name of fs.readdirSync(wsPath)) {
    const file = path.join(wsPath, name, 'session.v4.jsonl.zstd')
    if (fs.existsSync(file)) sessions.push({ file, workspace: dir, session: name })
  }
}

const messages = []
for (const s of sessions) {
  for (const m of readUserMessages(s.file)) {
    messages.push({ ...m, workspace: s.workspace, session: s.session })
  }
}

const candidates = messages.map((m) => {
  const cats = RULES.filter(([, re]) => re.test(m.text)).map(([n]) => n)
  return { ...m, cats }
})

const picked = candidates.filter((c) => c.cats.length > 0)
const report = {
  generatedAt: new Date().toISOString(),
  sessions: sessions.length,
  messages: messages.length,
  candidates: picked.length,
  chars: messages.reduce((a, b) => a + b.text.length, 0),
  byCategory: RULES.reduce((acc, [name]) => {
    acc[name] = picked.filter((p) => p.cats.includes(name)).length
    return acc
  }, {}),
  items: picked,
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(report, null, 1) + '\n')

console.log(`会话 ${report.sessions} 个 · 用户消息 ${report.messages} 条 · 候选 ${report.candidates} 条 (${Math.round((report.candidates / report.messages) * 100)}%)`)
console.log(`分类：${Object.entries(report.byCategory).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
console.log(`输出：${outPath}`)
console.log('注意：候选只是「可能值得记」，真正入库前要逐条判定（一次性任务细节不算记忆）。')