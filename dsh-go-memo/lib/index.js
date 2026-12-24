// 记忆本（dsh-memo）—— 一个包，四件事：
//   ① 工具：memo_remember / search / forget / list / topic / get / neighbors / link
//   ② 注入：每轮回答前按词面捞记忆，命中才塞，一轮一次，有字数上限（≥3 条时给摘要）
//   ③ 索引：notes.jsonl 是唯一真源，node:sqlite 建的主题/图谱缓存随时可删可重建
//   ④ 界面：App 内的「记忆本」面板（列表 / 详情 / 设置三态），设置只在这一处
//
// 扩展点：ctx.on('session/event')、ctx.on('system-prompt/assemble')、
//         ctx.tools.register、ctx.inject(['dshGo'])（面板）。
import { searchNotes, memoRoot, memoFile, rebuildIndex, recordInject, writeLastInject, readNotes, setEventSources, isLiveNote } from './store.js'
import { recallSemantic, routePool, withDeadline, warmSemantic } from './semantic.mjs'
import { cardIndex } from './cards.mjs'
import { maybeExtract } from './extractor.mjs'

import { registerTools } from './tools.js'
import { loadConfig, DEFAULTS } from './config.js'
import { installPanel } from './panel.js'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const name = 'dsh-memo'
export const inject = ['tools']

// 设置全部收在原生面板「整理 → 全部设置」里。以前把同一批字段同时画在
// App 的插件详情页（Cordis Config）和面板 config.json 两处，结果两处互相覆盖、
// 详情页在部分 App 版本里还不显示设置。现在只有一个界面入口，config.json 是唯一真源。

export { DEFAULTS }

/** 从事件里抠出纯文本：content 可能是字符串，也可能是 [{type:'text',text}] 数组。 */
function extractText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
      .map((p) => String(p.text || ''))
      .join('\n')
      .trim()
  }
  if (typeof content.text === 'string') return content.text.trim()
  return ''
}

/** 会话 id：宿主不同版本字段不一样，挨个试，取到就用，取不到留空（不影响检索）。 */
function sessionIdOf(session) {
  if (!session) return ''
  const candidates = [
    session.id,
    session.sessionId,
    session.key,
    session.header?.id,
    session.header?.sessionId,
    session.meta?.id,
  ]
  for (const c of candidates) if (typeof c === 'string' && c) return c
  return ''
}

/**
 * 生活线索词：出现这些字，这一轮多半在聊关系/日常，该翻 event 池。
 * 不出现就默认是工程/操作类问题，只翻 fact 池。
 * 这是纯规则，不引模型——向量通道接上后它会退化成降级路径。
 */
/**
 * 归档信号：什么样的用户消息意味着「这轮可能有值得记的东西」。
 *
 * 为什么不靠定时提醒：原来是「每 12 轮提醒一次」。实测代价（2026-11-28）：
 * 六小时里做了九个重要决策（分池架构、语义检索、三层注入、事件卡、数据蒸馏、
 * 记忆可改、带出处注入、自动备份、体检工具），一个都没入库。
 * 定时提醒要么太稀（漏），要么太密（吵）。
 *
 * 改成信号触发：只在用户说了「像要记下来」的话时才提醒。规则都是实测里捡的，
 * 不追求全覆盖——漏掉的那些，用户说「记住」还能补。
 */
const REMEMBER_SIGNALS = [
  { re: /记住|别忘了|记一下|要记得|记着点/, why: '明确要求记住' },
  // 纠正的写法很多：「不是 X 是 Y」「不住 A 区住 B 区」「你说错了」「其实是」。
  // 只写「不是…是」会漏掉一半（实测 8 条里漏 3 条）。
  { re: /(不是|并非|不[是在住有])[^。！？]{0,14}(而是|是|住在|在)|其实是|搞错|记错|纠正|说反了|错了/, why: '在纠正事实' },
  { re: /以后都|以后就|从现在起|每次都要|一直这样|别再/, why: '在定规矩' },
  { re: /就这么|按(这个|照|你推荐|你说的)|定了|确定了|决定了|开始做/, why: '做了决定' },
  // 重复抱怨 = 上次没解决 = 最该记下来的一类。
  // 2026-11-28 用户说「我觉得还是老毛病……这么重要的 bug 都没记住」，
  // 这句话本身就没被这条规则捕获——因为当时表里只有「记住/纠正/定规矩/决定」四类。
  // 「还是」「又」「说了多少次」是极强的信号：它说明同一个坑已经踩过至少两次了。
  { re: /还是老毛病|又(这样|来了|是)|说了多少次|每次都|反复(说|讲)|早就说过/, why: '在重复抱怨同一件事' },
]

/** 这条消息命中哪个信号？没命中返回 null。 */
function rememberSignal(text) {
  const t = String(text || '')
  for (const { re, why } of REMEMBER_SIGNALS) if (re.test(t)) return why
  return null
}

/**
 * 语义召回的截止时间。两池首次建库要 9 秒（374 条流水），不能让一句对话干等；
 * 超时就先给词面结果，那次计算照旧跑完写缓存，下一轮就热了。
 */
const SEMANTIC_DEADLINE_MS = 1200

/**
 * 池路由的截止时间。
 *
 * 原来给 600ms，比召回那档（1200ms）还紧，但它俩冷启动时要等同一个 sidecar
 * （首次加载模型 + 编码 query）。实测就出现了「路由超时先失败、召回成功」的组合——
 * 于是兜底到关键词正则，正好是这套路由想替代的那个最不可靠的东西。
 * 现在和召回同档；热起来之后实测 38ms，正常根本碰不到。
 */
const ROUTE_DEADLINE_MS = 1200

/** 直接相关 vs 可能相关的分界。低于 0.5 的 semantic.mjs 已经过滤掉了。 */
const DIRECT_COS = 0.62

const EVENT_CUES = /她|老婆|宝宝|家里|家人|妈妈|爸爸|生日|见面|吵架|吃饭|学校|数学|睡|梦|哭|礼物|纪念日|回我|想我/

const flatText = (t) => String(t || '').replace(/\s+/g, ' ').trim()
const monthOf = (note) => {
  const t = Number(note.eTs) || Number(note.ts) || Date.now()
  const d = new Date(t)
  return `${String(d.getFullYear()).slice(2)}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
const stampOf = (note) => `〔${note.id}｜${note.eTs ? '事件' : '记录'} ${monthOf(note)}〕`

/** 往预算里整行追加；加不进去就返回 false，绝不把一行从中间截断（id 不能丢）。 */
function appendLine(lines, line, budget) {
  const body = lines.length ? `${lines.join('\n')}\n${line}` : line
  if (body.length > budget) return false
  lines.push(line)
  return true
}

/** 常驻记忆：每轮都带的关键事实。最多 3 条，文本预算单独一小块（默认 220 字）。 */
export const PINNED_MAX = 3
export const PINNED_TEXT_BUDGET = 220

/**
 * 注入了记忆时附在正文末尾的一句短指令：让模型在有帮助时自然提到记得的事，
 * 不逐条复述、不编造。改措辞只改这里（控制在 100 字内）。
 */
export const MEMORY_NATURAL_HINT =
  '（这些是你记得的事；若对回答有帮助，可以自然地用“我记得你说过…”提到相关的一两条；没有帮助就不提，不要逐条复述，也不要编造。）'

/** 追问特征：这些短句离开上文就不知道在问什么，需要拼上一条用户消息一起检索。 */
const FOLLOW_UP_START = /^(那|那她|那他|那它|后来|然后|还有|这个|那个|她呢|他呢|它呢|继续|接着|所以)/
/** 客套短句：即使含指代词也不拼上文，免得「谢谢」也去检索旧记忆。 */
const COURTESY_SHORT = /^(谢谢|谢了|好的|好|嗯|哦|行|可以|不用了?|没事|知道了|明白了?|收到|ok|okay|thanks?|thx|thank you)[啦了呀吧啊呢。！!，,~～\s]*$/i

/** 这条短消息是不是在追问上文？（纯函数，方便测试） */
export function isFollowUpPrompt(text) {
  const p = String(text || '').trim()
  if (!p || COURTESY_SHORT.test(p)) return false
  if (FOLLOW_UP_START.test(p)) return true
  const bare = p.replace(/[\s，。！？!?、,.…~～]/g, '')
  return bare.length > 0 && bare.length <= 8 && /[她他它这那其]/.test(bare)
}

/** 挑出有效且标记了 pinned 的记忆，最多 PINNED_MAX 条。 */
export function pickPinnedNotes(notes, limit = PINNED_MAX) {
  const n = Number(limit)
  const max = Number.isFinite(n) ? Math.max(0, Math.min(PINNED_MAX, Math.floor(n))) : PINNED_MAX
  return (Array.isArray(notes) ? notes : []).filter((note) => isLiveNote(note) && note.pinned === true).slice(0, max)
}

/**
 * 渲染常驻块。独立标题、每条一行带 id/日期，受 budget 限制。
 * 返回 { text, entries }：entries 只含真正写进文本的条目。
 */
export function renderPinnedBlock(notes, budget = PINNED_TEXT_BUDGET) {
  const picked = pickPinnedNotes(notes)
  const cap = Math.max(0, Number(budget) || 0)
  const title = '【记忆本 · 常驻】'
  if (!picked.length || cap <= title.length) return { text: '', entries: [] }
  const items = picked.map((note) => ({
    note,
    full: flatText(note.text),
    stamp: stampOf(note),
  }))
  // 先按「每条都能露至少几个字」均分预算，避免第一条长记忆吃掉全部额度。
  const overheads = items.map((it) => 1 + 3 + it.stamp.length) // 换行 + "- " + 空格 + 出处
  const spare = cap - title.length - overheads.reduce((a, b) => a + b, 0)
  let per = Math.floor(spare / items.length)
  const lines = []
  const entries = []
  const pushLine = (it, maxText) => {
    if (maxText < 2 || !it.full) return
    const body = it.full.length > maxText ? `${it.full.slice(0, maxText - 1)}…` : it.full
    const line = `- ${body} ${it.stamp}`
    lines.push(line)
    entries.push({
      id: it.note.id,
      text: it.full.slice(0, 48),
      score: '0',
      cos: 0,
      level: '常驻',
      pinned: true,
    })
  }
  if (per >= 2) {
    per = Math.min(120, per)
    for (const it of items) pushLine(it, per)
  } else {
    // 预算紧到不够均分：退化成逐条贪心，能放几条放几条。
    let used = title.length
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]
      const room = cap - used - overheads[i]
      if (room < 2) break
      pushLine(it, Math.min(120, room))
      used += overheads[i] + Math.min(120, room)
    }
  }
  if (!entries.length) return { text: '', entries: [] }
  return { text: `${title}\n${lines.join('\n')}`, entries }
}

/**
 * 语义路径的分层渲染。
 * 返回 { text, entries }：entries 只包含**真正写进文本**的条目，注入记录与冷却都按它来。
 * 标题不再写“命中 N 条”：预算可能只放得下其中几条，写总数会与正文对不上。
 */
function renderLayered(hits, env, budget, excludeIds = null) {
  const excluded = (h) => Boolean(excludeIds && excludeIds.has(h?.note?.id))
  const strong = hits.filter((h) => !excluded(h) && Number(h.cos || 0) >= DIRECT_COS)
  const weak = hits.filter((h) => !excluded(h) && Number(h.cos || 0) < DIRECT_COS)
  let byCard = new Map()
  let noteById = new Map()
  if (strong.length) {
    try {
      byCard = cardIndex(env).byId
      // 同卡兄弟也必须是当前活着的记忆：旧版本/回收站里的不能借事件卡混进上下文。
      noteById = new Map(readNotes(env).filter((n) => !n.deleted && !n.supersededBy).map((n) => [n.id, n]))
    } catch {
      /* 卡片坏了就当没有，不影响注入 */
    }
  }

  const lines = []
  const entries = []
  const addEntry = (note, meta) => {
    entries.push({
      id: note.id,
      text: flatText(note.text).slice(0, 48),
      score: String(meta.score ?? '0'),
      cos: Number(meta.cos || 0),
      level: meta.level,
    })
  }

  if (strong.length) {
    if (!appendLine(lines, '【记忆本 · 直接相关】', budget)) return { text: '', entries: [] }
    appendLine(lines, '（每条后面是出处 id 和事件时间。内容跟实际不符就直接 memo_update 改，别顺着编）', budget)
    let shown = 0
    for (const h of strong.slice(0, 2)) {
      const line = `- ${flatText(h.note.text).slice(0, 110)} ${stampOf(h.note)}`
      if (!appendLine(lines, line, budget)) break
      addEntry(h.note, { score: h.score, cos: h.cos, level: '直接相关' })
      shown += 1
      const card = byCard.get(h.note.id)
      if (!card) continue
      const sibs = card.members
        .filter((id) => id !== h.note.id && !(excludeIds && excludeIds.has(id)))
        .map((id) => noteById.get(id))
        .filter(Boolean)
        .slice(0, 2)
      for (const sib of sibs) {
        if (!appendLine(lines, `  · ${flatText(sib.text).slice(0, 42)}`, budget)) break
        addEntry(sib, { score: h.score, cos: h.cos, level: '同卡上下文' })
      }
    }
    if (shown === 0) return { text: '', entries: [] }
  } else if (weak.length) {
    if (!appendLine(lines, '【记忆本 · 可能有相关条目，都不太确定】', budget)) return { text: '', entries: [] }
    appendLine(lines, '（要更准的话，你自己换个具体说法再 memo_search 一次：你的措辞比用户原话更适合检索）', budget)
  }

  if (weak.length) {
    if (strong.length) appendLine(lines, '可能相关（要原文：memo_get 跟 id）：', budget)
    for (const h of weak.slice(0, strong.length ? 2 : 3)) {
      const line = `- ${flatText(h.note.text).slice(0, 22)}…〔${h.note.id}｜${monthOf(h.note)}〕`
      if (!appendLine(lines, line, budget)) break
      addEntry(h.note, { score: h.score, cos: h.cos, level: '可能相关' })
    }
  }
  return { text: entries.length ? lines.join('\n') : '', entries }
}

/** 词面路径：同样只返回真正写进上下文的条目，并给每条带上出处 id。 */
function renderLexical(hits, env, budget, minScore = 1, excludeIds = null) {
  if (excludeIds) hits = hits.filter((h) => !excludeIds.has(h?.note?.id))
  const lines = []
  const entries = []
  if (!hits.length) return { text: '', entries }
  if (!appendLine(lines, '【记忆本 · 词面相关】', budget)) return { text: '', entries }
  const multi = hits.length >= 3
  const chosen = hits.slice(0, 2)
  for (const h of chosen) {
    const line = `- ${flatText(h.note.text).slice(0, multi ? 70 : 140)} ${stampOf(h.note)}`
    if (!appendLine(lines, line, budget)) break
    const score = Number(h.score || 0)
    const level = score >= Math.max(1, minScore) * 2 ? '强' : score >= Math.max(1, minScore) * 1.3 ? '中' : '弱'
    entries.push({
      id: h.note.id,
      text: flatText(h.note.text).slice(0, 48),
      score: score.toFixed(2),
      level,
    })
  }
  if (multi && entries.length) appendLine(lines, '（还有更多命中：memo_search；原文：memo_get）', budget)
  return { text: entries.length ? lines.join('\n') : '', entries }
}

export function apply(ctx, liveConfig = {}) {
  const env = process.env
  const warn = (msg) => {
    try {
      ctx.logger?.warn?.(`dsh-memo: ${msg}`)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  // 配置：DEFAULTS → Cordis apply 的 config（兼容旧 profile patch）→ config.json（原生面板唯一真源）。
  // 每次现读 config.json：面板保存后下一轮就按新值走，不需要重启。
  // config.json 不到 300 字节，读它的代价远小于「改了不生效」的困惑。
  const getConfig = () => {
    const cfg = loadConfig(liveConfig, env)
    // 来源标签名单随配置走：面板里改完下一轮就生效，不用重启。
    try {
      setEventSources(cfg.eventSources)
    } catch {
      /* 名单有问题不影响主流程，store 会回落默认值 */
    }
    return cfg
  }

  // 每轮回答后给 App 的「回合尾注」：真正把记忆塞进上下文时才显示，让用户看见记忆在起作用。
  // 数据按会话保存（sessionId 不明文，文件名取 hash），App 订阅时先给历史，之后每次注入再推。
  const turnNoteSubs = new Map()
  const TURN_NOTE_MAX = 64
  const turnNoteFile = (sid) => {
    const hash = createHash('sha1').update(String(sid)).digest('hex').slice(0, 16)
    return path.join(memoRoot(env), `turn-notes-${hash}.json`)
  }
  const readTurnNotes = (sid) => {
    try {
      const data = JSON.parse(fs.readFileSync(turnNoteFile(sid), 'utf8'))
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    } catch {
      return {}
    }
  }
  const emitTurnNotes = (sid) => {
    const subs = turnNoteSubs.get(sid)
    if (!subs?.size) return
    const notes = readTurnNotes(sid)
    for (const emit of [...subs]) {
      try {
        emit(notes)
      } catch {
        /* 某个订阅断了不影响其它订阅 */
      }
    }
  }
  const setTurnNote = (sid, turn, text) => {
    if (!sid || !Number.isFinite(Number(turn)) || Number(turn) <= 0 || !text) return
    try {
      const notes = readTurnNotes(sid)
      notes[String(Math.floor(Number(turn)))] = { text: [...String(text)].slice(0, 16).join(''), tone: 'info' }
      const keys = Object.keys(notes).sort((a, b) => Number(a) - Number(b))
      for (const key of keys.slice(0, Math.max(0, keys.length - TURN_NOTE_MAX))) delete notes[key]
      const file = turnNoteFile(sid)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(notes) + '\n')
      fs.renameSync(tmp, file)
      emitTurnNotes(sid)
    } catch {
      /* 尾注写不进去不影响回答 */
    }
  }

  // 本轮状态：用户说了什么、这一轮注入过没有。
  // 「一轮只注入一次」而不是每个 assemble step 都推 —— 宿主每步都会重新组装，
  // 每步都推会把同一段记忆在上下文里叠好几份，token 白翻倍。
  // 每个会话一份状态：多开对话时 A 的 prompt 不能被 B 拿去检索。
  // 原来这里是单个 state 对象，两个会话并行就互相覆盖——B 回答前注入的是 A 的问题命中的记忆，
  // 轮数也是混着数的（archiveEvery 因此永远对不准）。
  const states = new Map()
  const MAX_SESSIONS = 8
  let lastSid = ''
  const stateOf = (sid) => {
    const key = sid || '__default'
    let s = states.get(key)
    if (!s) {
      s = { sid: key, prompt: '', prevPrompt: '', reply: '', injected: true, turns: 0, turnNo: 0, nudgedAt: 0, extractHints: [] }
      states.set(key, s)
      // 手机长跑会攒下几十个会话；状态对象很小，但没有理由让它无限长
      if (states.size > MAX_SESSIONS) states.delete(states.keys().next().value)
    }
    return s
  }
  const currentSession = () => lastSid

  // 工具始终注册：总开关关掉后由 tools.js 在执行前统一拦截并返回明确提示。
  // 这样用户在面板里重新打开开关就能立刻恢复，不需要重启引擎重新注册。
  try {
    registerTools(ctx.tools, { env, warn, session: currentSession, config: getConfig })
  } catch (error) {
    warn(`工具注册失败：${error?.message || error}`)
  }

  // 后台预热向量库。两池首次建库约 9 秒（374 条流水），趁用户还没问问题先摊掉，
  // 免得第一个生活类问题卡在那儿等建库。unref 是为了不拖住宿主退出。
  if (typeof setTimeout === 'function') {
    const timer = setTimeout(() => {
      const cfg = getConfig()
      if (cfg.enabled === false || cfg.semantic === 'off') return
      warmSemantic(env)
        .then((r) => r?.ok && ctx.logger?.info?.(`dsh-memo: 向量库预热完成 ${r.ms}ms / ${r.cached} 条`))
        .catch(() => {})
    }, 8000)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  // ① 记下「这一轮用户说了什么 / 上一轮助手回了什么」，并重开注入闸门。
  ctx.on('session/event', (session, event) => {
    try {
      if (!event) return
      // 真实轮次编号以宿主的 turn/start 为准；引擎重启后 st.turns 会从 0 重来，
      // 但 App 的 trace.turn 是跨重启连续的，尾注必须用同一个编号。
      if (event.type === 'turn/start') {
        const sidT = sessionIdOf(session) || lastSid || '__default'
        lastSid = sidT
        const n = Number(event.data?.turn)
        if (Number.isFinite(n) && n > 0) stateOf(sidT).turnNo = Math.floor(n)
        return
      }
      // 助手回复事件：留住最后一段文本，下一轮用户开口时交给自动提取。
      if (event.type === 'assistant/message') {
        const sidA = sessionIdOf(session) || lastSid || '__default'
        lastSid = sidA
        const reply = extractText(event.data?.message?.content ?? event.data?.content)
        if (reply) stateOf(sidA).reply = reply.slice(0, 4000)
        return
      }
      if (event.type !== 'user/message') return
      if (event.data?.source?.kind !== 'user') return // 只认真人输入，插件注入的不碰
      const text = extractText(event.data?.content)
      if (!text) return

      // 自动提取的触发点：对**上一条**用户消息跑。
      //
      // 为什么不挂在「助手回复完成」上：dsh 的事件里没有那个类型（只有 user/message）。
      // 而提取只需要「用户说了什么」，不需要回复内容——所以推迟到下一轮用户开口时补跑，
      // 语义完全够用，而且天然带了一轮的间隔（避免每轮都调模型）。
      //
      // fire-and-forget：绝不 await。提取慢（要调模型）也不能拖慢对话。
      // 会话 id：优先用事件里的，拿不到就沿用上一次的（宿主各版本字段不一）。
      const sid = sessionIdOf(session) || lastSid || '__default'
      lastSid = sid
      const st = stateOf(sid)

      const prev = String(st.prompt || '')
      const prevReply = String(st.reply || '')
      // 短追问（「那她呢」「后来呢」）要拼上一条用户消息一起检索；先记下来。
      st.prevPrompt = prev
      const cfg = getConfig()
      // 总开关关掉后连自动提取也不跑：不调外部 API、不写候选。
      if (cfg.enabled !== false && prev && prev !== text && cfg.extract !== 'off') {
        maybeExtract({ prompt: prev, reply: prevReply, turn: st.turns, env, cfg, logger: (m) => ctx.logger?.info?.(`dsh-memo: ${m}`) })
          .then((r) => {
            // extract='host' 不调任何模型：extractor 只回一句「这一轮值得看一眼」的信号，
            // 判断权交回给宿主模型。以前这里把返回值直接扔掉，于是面板上写着
            // 「宿主模型（零成本）已开启」，实际一个字节都不会发生。
            // 现在把信号存在该会话自己的状态里，下一轮组装上下文时提一句。
            if (r?.stage === 'host') {
              if (!Array.isArray(st.extractHints)) st.extractHints = []
              st.extractHints.push({ why: r.why, prompt: String(prev).slice(0, 80), at: Date.now() })
              if (st.extractHints.length > 4) st.extractHints.shift()
            }
          })
          .catch(() => {})
      }

      st.prompt = text
      st.reply = ''
      st.injected = false
      st.turns += 1
    } catch (error) {
      warn(`读取用户消息失败（不影响本轮对话）：${error?.message || error}`)
    }
  })

  // ② 回答前：命中才注入，一轮一次。
  ctx.on('system-prompt/assemble', async (assembly, host, next) => {
    try {
      const cfg = getConfig()
      if (cfg.enabled === false) return next()

      // 找这一轮对应的会话状态：宿主给的 id 优先，拿不到才回落到「最近一次开口的会话」。
      // 关键是不能在这里新建空桶——宿主各版本 session 字段不一致时，
      // 新桶的 injected 初值是 true，会导致这一轮永远不注入。
      const hostSid = sessionIdOf(host?.agent?.session) || ''
      const st = states.get(hostSid) || stateOf(lastSid || hostSid || '__default')
      if (hostSid) lastSid = hostSid

      // 归档提醒：每 N 轮用户消息提醒一次「该归档了吗」。
      // 为什么需要它：写入只有我主动调 memo_remember 这一条路，
      // 长对话里最容易被漏掉的恰恰是「环境事实」「口径」这类不显眼的内容。
      // 归档提醒有两条触发路径：
      //   ① 信号触发（主力）：用户这轮说了「记住/改成/以后都/就这么」这类话
      //   ② 定时兜底：每 archiveEvery 轮提醒一次，防漏
      const signalWhy = rememberSignal(st.prompt)
      const dueNudge =
        cfg.archiveEvery > 0 &&
        st.turns > 0 &&
        st.turns % cfg.archiveEvery === 0 &&
        st.nudgedAt !== st.turns
      if ((signalWhy || dueNudge) && Array.isArray(assembly?.contexts) && st.nudgedAt !== st.turns) {
        const head = signalWhy ? `这轮看起来${signalWhy}` : '该检查一下归档了'
        assembly.contexts.push({
          name: 'dsh-memo:nudge',
          text:
            `（记忆本：${head}。如果确实有值得长期记住的事实、口径或踩坑，用 memo_remember 记一条；` +
            `已经记过的不重复记。要求：一条一个事实、别摘录原话、写清楚是谁。没有就忽略这句。）`,
        })
        st.nudgedAt = st.turns
        ctx.logger?.info?.(`dsh-memo: 第 ${st.turns} 轮，发归档提醒（${signalWhy || '定时'}）`)
      }

      // 自动提取（host 模式）攒下的信号：上一轮的规则层 + 语义层都判过「值得看一眼」，
      // 但没有模型替我拍板。这里把判断权交回来 —— 零 API 成本，也不占注入字数上限。
      // 消费一次就清掉：不常驻、不重复提醒。
      if (Array.isArray(st.extractHints) && st.extractHints.length && Array.isArray(assembly?.contexts)) {
        const hint = st.extractHints.shift()
        assembly.contexts.push({
          name: 'dsh-memo:extract-host',
          text:
            `（记忆本：${hint.prompt ? `「${hint.prompt.slice(0, 40)}」` : '刚才那句'}可能值得长期记住（${hint.why}）。` +
            `如果里面确实有能长期引用的事实、口径或踩坑，用 memo_remember 记一条；` +
            `只是闲聊、一次性操作或已经记过，就忽略这句。）`,
        })
      }

      if (cfg.autoInject === false) {
        st.injected = true
        writeLastInject({ ts: Date.now(), sessionId: hostSid || '', query: String(st.prompt || '').slice(0, 100), threshold: cfg.minScore, via: 'off', injected: [], below: 0 }, env)
        return next()
      }
      if (st.injected) return next()
      const prompt = String(st.prompt || '')
      // 宿主版本不同，assembly 的形状也可能不同：拿不到 contexts 就安静放弃，别把整轮对话搞挂
      if (!Array.isArray(assembly?.contexts)) {
        warn('assembly.contexts 不可用，本轮跳过注入')
        st.injected = true
        return next()
      }

      // 常驻记忆先渲染：即使这轮因为问题太短跳过检索，也要把常驻块带上。
      // 预算：常驻（最多 3 条 / 220 字）+ 常规检索 + 末尾短指令，合计不超过 injectBudget。
      const injectBudget = Math.max(0, Number(cfg.injectBudget) || 0)
      const hintReserve = MEMORY_NATURAL_HINT.length + 1 // 换行 + 短指令
      const contentBudget = Math.max(0, injectBudget - hintReserve)
      const pinnedRendered = renderPinnedBlock(readNotes(env), Math.min(PINNED_TEXT_BUDGET, contentBudget))
      const pinnedIds = new Set(pinnedRendered.entries.map((e) => e.id))
      const pinnedFlag = pinnedRendered.entries.length ? { pinned: pinnedRendered.entries.length } : {}

      const pushInject = (text, entries, snapshot, log = '') => {
        if (!text || !entries.length) {
          writeLastInject({ ...snapshot, injected: [] }, env)
          return false
        }
        assembly.contexts.push({ name: 'dsh-memo', text: `${text}\n${MEMORY_NATURAL_HINT}` })
        writeLastInject({ ...snapshot, injected: entries, ...pinnedFlag }, env)
        recordInject(entries.map((e) => e.id), env) // 注入过就记一笔，24h 内降权让位
        const noteSid = hostSid || (st.sid !== '__default' ? st.sid : '')
        const noteTurn = Number(st.turnNo) > 0 ? Number(st.turnNo) : st.turns
        if (noteSid) {
          // 尾注只有 16 字：除了条数，尽量带一个能认出是哪条记忆的短标签。
          // 优先别名（如「爱发电认证」），其次非来源标签，最后退回正文开头。
          let shortLabel = ''
          try {
            const firstId = entries[0]?.id
            if (firstId) {
              const firstNote = readNotes(env).find((n) => n.id === firstId)
              if (firstNote) {
                const sources = new Set(cfg.eventSources || [])
                shortLabel =
                  (firstNote.aliases || []).find((a) => a && String(a).length >= 2) ||
                  (firstNote.tags || []).find((t) => t && !sources.has(t)) ||
                  String(firstNote.text || '')
              }
            }
          } catch {
            /* 标签拿不到就只显示条数 */
          }
          const digitCount = String(entries.length).length
          const labelMax = Math.max(2, 16 - 8 - digitCount)
          const label = [...String(shortLabel || '')].slice(0, labelMax).join('')
          setTurnNote(
            noteSid,
            noteTurn,
            label ? `记忆本：用了${entries.length}条·${label}` : `记忆本：用了${entries.length}条`,
          )
        }
        ctx.logger?.info?.(`dsh-memo: 注入 ${entries.length} 条${log}`)
        return true
      }

      // 短消息：客套话维持 skip；追问（「那她呢」「后来呢」）拼上一条用户消息作为检索 query。
      let query = prompt
      let contextQuery = ''
      if (prompt.length < cfg.minQueryChars) {
        const prevPrompt = String(st.prevPrompt || '').trim()
        if (prevPrompt && isFollowUpPrompt(prompt)) {
          query = `${prevPrompt} ${prompt}`.trim()
          contextQuery = query
        } else {
          st.injected = true
          const skipSnapshot = {
            ts: Date.now(),
            sessionId: hostSid || '',
            query: prompt.slice(0, 100),
            threshold: cfg.minScore,
            via: 'skip',
            injected: [],
            below: 0,
          }
          if (pinnedRendered.text && pinnedRendered.entries.length) {
            pushInject(pinnedRendered.text, pinnedRendered.entries, skipSnapshot, '（常驻）')
          } else {
            writeLastInject({ ...skipSnapshot, injected: [] }, env)
          }
          return next()
        }
      }
      // 第一步：判断这一轮问的是工程还是生活。
      //
      // 用「向量池中心」而不是关键词正则：正则要靠人穷举「她/老婆/生日」，
      // 换个说法就漏；池中心是从数据里算出来的，还有额外好处——
      // 两个中心余弦的分差小（<0.04）说明这问题根本不属于任何一类
      // （实测「这个怎么办」「为什么会这样」分差 0.00–0.06），这时宁可不注入。
      // 路由失败（模型没装）才退回原来的线索词正则。
      // 语义检索可以整体关掉（config.semantic = 'off'）：只用词面检索，
      // 省下 20ms 查询和 37MB 常驻内存。关掉之后下面的代码全走降级路径，不用分支。
      const semanticOn = cfg.semantic !== 'off'
      const route = semanticOn ? await withDeadline(routePool(query, env), ROUTE_DEADLINE_MS) : null
      const wantsEvent = route ? route.pool === 'event' : EVENT_CUES.test(query)
      const mainKind = wantsEvent ? 'event' : 'fact'
      const minScore = Number(cfg.minScore || 0)
      const semanticMinScore = Math.min(0.95, Math.max(0.3, Number(cfg.semanticMinScore) || 0.5))
      const poolOpts = { expireDays: cfg.expireDays }
      // 路由本身没把握（两池分差过小）时，把语义门槛抬高 0.06：
      // 这类问题多半是「这个怎么办」这种指着上文说的，塞几条旧记忆只会干扰。
      const fuzzy = route ? route.confident === false : false

      // 一档：本地向量召回。bge-small-zh-v1.5 量化版 22.9MB，全本地、不连任何 API；
      // 走缓存时一次查询 20ms 上下。模型没装 / 超时 / 进程崩了都返回 null，
      // 落到下面的词面路由——功能不降级，只降精度。
      // 多取几条再按语义门槛自己过滤：这样「门槛外」的条数才有真实来源，
      // minScore/semanticMinScore 也才真正能区分“差一点”的候选。
      let hits = []
      let below = 0
      let via = 'lexical'
      let threshold = minScore
      const semanticCandidates = semanticOn
        ? await withDeadline(
            recallSemantic(query, env, cfg.recallLimit + 12, {
              ...poolOpts,
              kind: mainKind,
              minCos: 0,
            }),
            SEMANTIC_DEADLINE_MS,
          )
        : null
      if (Array.isArray(semanticCandidates)) {
        // 已经作为常驻注入的条目不再算常规命中，避免同一轮重复塞给模型。
        const candidates = semanticCandidates.filter((h) => !pinnedIds.has(h?.note?.id))
        threshold = Math.min(0.95, Math.round((semanticMinScore + (fuzzy ? 0.06 : 0)) * 100) / 100)
        hits = candidates.filter((h) => Number(h.cos || 0) >= threshold).slice(0, cfg.recallLimit)
        below = candidates.filter((h) => Number(h.cos || 0) < threshold).length
        via = 'semantic'
      } else {
        // 二档：词面路由（BM25 简化版）。
        // 为什么不直接合并两池排序：词面分按池内 N 算 idf，两池分数不可比
        // （实测同一条查询 fact top1=8.84 / event top1=7.75，后者明显无关），
        // 直接比大小会把手写流水挤进工程问题的上下文。
        const mainCandidates = searchNotes(query, env, 50, { ...poolOpts, kind: mainKind }).filter(
          (h) => !pinnedIds.has(h?.note?.id),
        )
        const mainHits = mainCandidates.filter((h) => Number(h.score || 0) >= minScore)
        const sideCandidates = searchNotes(query, env, 20, { ...poolOpts, kind: wantsEvent ? 'fact' : 'event' }).filter(
          (h) => !pinnedIds.has(h?.note?.id),
        )
        const sideHits = sideCandidates.filter((h) => Number(h.score || 0) >= minScore * 2.2)
        hits = [...mainHits, ...sideHits].slice(0, cfg.recallLimit)
        below =
          mainCandidates.filter((h) => Number(h.score || 0) < minScore).length +
          sideCandidates.filter((h) => Number(h.score || 0) < minScore * 2.2).length
      }
      st.injected = true
      const baseSnapshot = {
        ts: Date.now(),
        sessionId: hostSid || '',
        query: prompt.slice(0, 100),
        ...(contextQuery ? { contextQuery: contextQuery.slice(0, 200) } : {}),
        threshold,
        via,
        pool: mainKind,
        fuzzy,
        routeMargin: route ? Number(route.margin.toFixed(3)) : null,
        below,
      }
      // 第三步：按相关性分层披露，而不是按命中条数。
      // 渲染函数返回 { text, entries }，entries 只包含真正写进文本的 id：
      // 面板的“这次用到”和注入冷却都按它记账，不能把没进上下文的候选也算上。
      const regularBudget = Math.max(0, contentBudget - pinnedRendered.text.length - (pinnedRendered.text ? 1 : 0))
      let rendered = { text: '', entries: [] }
      if (hits.length > 0 && regularBudget >= 20) {
        rendered =
          via === 'semantic'
            ? renderLayered(hits, env, regularBudget, pinnedIds)
            : renderLexical(hits, env, regularBudget, minScore, pinnedIds)
      }
      const combined = [pinnedRendered.text, rendered.text].filter(Boolean).join('\n')
      const entries = [...pinnedRendered.entries, ...rendered.entries]
      pushInject(
        combined,
        entries,
        baseSnapshot,
        pinnedRendered.entries.length ? `（含常驻 ${pinnedRendered.entries.length}）` : '',
      )
    } catch (error) {
      warn(`注入失败（已跳过）：${error?.message || error}`) // 记忆坏了也绝不阻断对话
    }
    return next()
  })

  // ③ 原生界面（设置面板 + 记忆列表/详情）也在这个包里，由 panel.js 提供。
  try {
    // Cordis 的 ctx 是受控代理：没 inject(['dshGo']) 就读 ctx.dshGo 会抛
    // "cannot get property dshGo without inject"（日志里抓到过 50 次）。
    if (typeof ctx.inject === 'function') {
      ctx.inject(['dshGo'], (scoped) => {
        const stop = installPanel(scoped)
        try {
          const turnNote = scoped.dshGo?.turnNote
          if (typeof turnNote === 'function') {
            turnNote('used', (scope, emit) => {
              const sid = String(scope?.sessionId || '')
              if (!sid) return () => {}
              let subs = turnNoteSubs.get(sid)
              if (!subs) {
                subs = new Set()
                turnNoteSubs.set(sid, subs)
              }
              subs.add(emit)
              try {
                emit(readTurnNotes(sid))
              } catch {
                /* 初始推送失败时下轮还可以推 */
              }
              return () => {
                subs.delete(emit)
                if (!subs.size) turnNoteSubs.delete(sid)
              }
            })
          }
        } catch (error) {
          warn(`回合尾注注册失败（不影响注入）：${error?.message || error}`)
        }
        // 面板的保活定时器必须跟着这个 fiber 走。不挂 dispose 的话，
        // 插件每次重载都会多留一个 5 秒空转的 timer（旧的那个还在检查已经死掉的句柄）。
        try {
          scoped.on?.('dispose', () => {
            try {
              stop?.()
            } catch {
              /* 清理失败不影响别的东西 */
            }
          })
        } catch {
          /* 老版本 ctx 没有 on：定时器 unref 过，至少不阻碍退出 */
        }
      })
    }
  } catch (error) {
    warn(`原生面板安装失败（不影响工具与注入）：${error?.message || error}`)
  }

  try {
    const total = rebuildIndex(env)
    ctx.logger?.info?.(
      `dsh-memo: 就绪，${total} 条记忆 · 自动注入 ${getConfig().autoInject ? '开' : '关'} · 目录 ${memoFile('INDEX.md', env)}`,
    )
  } catch (error) {
    warn(`初始化目录失败：${error?.message || error}`)
  }
}
