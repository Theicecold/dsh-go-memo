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
    const isUser = ev.type === 'user/message' && ev.data?.source?.kind === 'user'
    const isAssistant = ev.type === 'assistant/message'
    if (!isUser && !isAssistant) continue
    const parts = (isUser ? ev.data?.content : ev.data?.message?.content) ?? ev.data?.content
    const text = Array.isArray(parts)
      ? parts.filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
      : typeof parts === 'string'
        ? parts
        : ''
    const t = text.trim()
    if (t.length < 2) continue
    if (/^<system-reminder>|<\|im_start\|>/.test(t)) continue // 系统注入不算对话内容
    out.push({ at: ev.at || ev.ts || null, role: isUser ? 'user' : 'assistant', text: t })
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

// 第二来源：灵枢旧记忆库（md_cg）—— 里面是历史沉淀，不在 sessions 里
const lingshuDir = path.join(home, '.dsh-memory', 'data', 'mdcg')
const legacy = []
if (fs.existsSync(lingshuDir)) {
  for (const layer of fs.readdirSync(lingshuDir)) {
    const layerDir = path.join(lingshuDir, layer)
    if (!fs.statSync(layerDir).isDirectory() || layer.startsWith('_')) continue
    for (const file of fs.readdirSync(layerDir)) {
      if (!file.endsWith('.md')) continue
      const raw = fs.readFileSync(path.join(layerDir, file), 'utf8')
      const body = raw.split(/^---$/m).slice(2).join('---').trim()
      if (body.length < 4) continue
      legacy.push({ at: null, role: 'legacy', text: body.replace(/\s+/g, ' ').slice(0, 600), layer })
    }
  }
}

// 第三来源：配置事实（provider、端口、路径）—— 这类事实往往只存在于配置里
const facts = []
const patchFile = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
if (fs.existsSync(patchFile)) {
  const yml = fs.readFileSync(patchFile, 'utf8')
  const re = /(\w[\w-]*):\s*\n\s{4,}displayName:\s*(.+?)\n\s{4,}api:[^\n]*\n\s{4,}baseURL:\s*(\S+)/g
  let m
  while ((m = re.exec(yml))) facts.push({ at: null, role: 'config', text: `模型服务 ${m[1]}「${m[2].trim()}」 baseURL ${m[3]}`, layer: 'config' })
}

const candidates = [...messages, ...legacy, ...facts].map((m) => {
  const cats = RULES.filter(([, re]) => re.test(m.text)).map(([n]) => n)
  return { ...m, cats: m.role === 'config' ? ['配置事实'] : cats }
})

const picked = candidates.filter((c) => c.cats.length > 0)
const report = {
  generatedAt: new Date().toISOString(),
  sessions: sessions.length,
  messages: messages.length,
  legacy: legacy.length,
  facts: facts.length,
  candidates: picked.length,
  chars: [...messages, ...legacy].reduce((a, b) => a + b.text.length, 0),
  byCategory: RULES.reduce((acc, [name]) => {
    acc[name] = picked.filter((p) => p.cats.includes(name)).length
    return acc
  }, {}),
  items: picked,
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(report, null, 1) + '\n')

console.log(`会话 ${report.sessions} 个 · 对话消息 ${report.messages} 条 · 灵枢旧库 ${report.legacy} 条 · 配置事实 ${report.facts} 条`)
console.log(`候选 ${report.candidates} 条`)
console.log(`分类：${Object.entries(report.byCategory).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
console.log(`输出：${outPath}`)
console.log('注意：候选只是「可能值得记」，真正入库前要逐条判定（一次性任务细节不算记忆）。')