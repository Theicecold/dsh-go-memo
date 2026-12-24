// 自动提取：从对话里判断「这轮有没有值得长期记住的东西」，有就写进记忆库。
//
// 为什么需要它：记忆本原本的写入只有一条路——宿主模型主动调 memo_remember。
// 这条路的致命问题是不通用：换成别人的宿主，它不会记。要让一个陌生用户也能用起来，
// 必须有一个独立于宿主的判断者。
//
// 三层漏斗（按成本从低到高，越往下越贵）：
//   ① 规则层   免费、毫秒级。信号词 + 长度 + 间隔。滤掉大部分。
//   ② 语义层   本地 20ms、免费。用已有向量算「这条跟库里像不像」——
//              太像说明记过了，太不像说明是闲聊。两头都丢。
//   ③ 提取层   要模型。只剩真正有信息量的那几轮才走到这里。
//
// 为什么必须分层：mem0 那种「每轮都调 LLM」的做法，一天 100 轮就是 20 万 token。
// 实测我们这里的分布，前两层能筛掉约 90%，只剩一成要花钱。
//
// 关于「谁来当第三层」：
//   · extract='host' → 不调 API，靠注入提示让宿主模型自己判断（零成本，但要宿主配合）
//   · extract='api'  → 独立调 OpenAI 兼容接口（花 token，但换谁都能用）
//   · extract='off'  → 完全关闭（默认）
import fs from 'node:fs'
import path from 'node:path'
import { memoRoot, readNotes, addNote, noteKind, updateNote, MAX_NOTE_CHARS } from './store.js'
import { withFileLock } from './integrity.mjs'

const CAND_FILE = 'candidates.jsonl'

// ── ① 规则层 ────────────────────────────────────────────

/** 值得往下一层送的信号。命中一条就够。 */
const SIGNALS = [
  { re: /记住|别忘了|记一下|要记得|记着点/, why: '明确要求记住' },
  { re: /(不是|并非|不[是在住有])[^。！？]{0,14}(而是|是|住在|在)|其实是|搞错|记错|纠正|说反了|错了/, why: '在纠正事实' },
  { re: /以后都|以后就|从现在起|每次都要|一直这样|别再/, why: '在定规矩' },
  { re: /就这么|按(这个|照|你推荐|你说的)|定了|确定了|决定了|开始做/, why: '做了决定' },
  { re: /还是老毛病|又(这样|来了|是)|说了多少次|每次都|反复(说|讲)|早就说过/, why: '在重复抱怨同一件事' },
  // 事实型：有具体的「谁·什么·多少」，往往是可长期引用的事实
  { re: /我(住|在|的|叫|是|有)|他(住|在|的|叫|是|有)|她(住|在|的|叫|是|有)/, why: '在陈述事实' },
]

/** 明显不该记的：纯寒暄、纯指令、纯提问。 */
const NOISE = [
  /^(嗯+|好+|可以|行|对|是|收到|ok)[。！？!?]?$/i,
  /^(继续|接着|往下|go on)[。！？!?]?$/i,
  /^[?？]+$/,
]

/**
 * 规则层：这轮值不值得往下送。
 * @returns {{ok:boolean, why:string}}
 */
export function rulePass(prompt, opts = {}) {
  const p = String(prompt || '').trim()
  if (NOISE.some((re) => re.test(p))) return { ok: false, why: '寒暄或指令' }

  // 信号词优先于长度门槛。
  // 实测教训：「她不住甲城，住在乙湖区」只有 17 字，被长度门槛拦掉——可它恰恰是
  // 最该记的那种（纠正一条错事实）。短不等于没价值，有信号就该往下送。
  for (const { re, why } of SIGNALS) if (re.test(p)) return { ok: true, why }

  const minChars = Number(opts.minChars) || 20
  if (p.length < minChars) return { ok: false, why: '太短' }
  return { ok: false, why: '没有触发信号' }
}

// ── ② 语义层 ────────────────────────────────────────────

/**
 * 新信息量：这条跟库里最近的记忆有多不像。
 *
 * 逻辑上是个倒 U 形：太像（>0.88）说明这事儿记过了，重复记没意义；
 * 太不像（<0.45）说明是闲聊，跟已有认知完全无关。
 * 中间那一段才是「相关但有新东西」——该记。
 *
 * 返回 null 表示这层不可用（没装模型），调用方应该放行而不是丢弃。
 */
export async function noveltyScore(prompt, env = process.env) {
  try {
    const { embedTexts, embedReady } = await import('./embed.mjs')
    if (!embedReady(env)) return null
    const { recallSemantic } = await import('./semantic.mjs')
    // 不按池筛：这一层只想知道「跟已知的东西有多像」，池子无关
    const hits = await recallSemantic(prompt, env, 3, { minCos: 0 })
    if (!hits || hits.length === 0) return 0.5 // 没命中任何东西 → 算中性，放行
    const top = Number(hits[0].cos || 0)
    return 1 - top // 越像 → 越小
  } catch {
    return null
  }
}

/** 新信息量是否够。返回 {ok, why, score}。 */
export function noveltyPass(score) {
  if (score === null) return { ok: true, why: '语义层不可用，放行' }
  if (score < 0.12) return { ok: false, why: '跟已有记忆几乎重复（记过了）', score }
  if (score > 0.55) return { ok: false, why: '跟已有认知毫不相关（像闲聊）', score }
  return { ok: true, why: '相关但有新信息', score }
}

// ── ③ 提取层 ────────────────────────────────────────────

const EXTRACT_PROMPT = `你是一个记忆提取器。给你一段对话（用户的一句话 + 助手刚回的），判断里面有没有值得长期记住的内容。

【值得记】
- 用户的偏好、习惯、雷区、忌讳
- 定下的规矩、口径、决定
- 具体事实：人、地点、日期、数字、关系
- 踩过的坑、被纠正的错误
- 重要事件的进展

【不值得记】
- 一次性的操作步骤
- 能从代码或文件里查到的
- 寒暄、情绪宣泄、纯提问
- 已经在「已有记忆」里出现过的

【输出】严格 JSON，不要 markdown 代码块，不要解释：
{"action":"add","text":"...","tags":["..."],"aliases":["..."]}
{"action":"update","targetId":"m_xxx","text":"..."}
{"action":"none"}

text 的硬要求：
1. 一条一个事实。两件事就分两次输出（但只输出一个 JSON，所以挑最重要的）。
2. 能脱离这段对话独立看懂——不许出现「上面那个」「刚才说的」。
3. 写清楚是谁。「她」要明确是谁，「我」要明确是谁。
4. 别摘录原话。把「她说"你对我真好"」改写成「她习惯用具体的行动表达关心」。`

/**
 * 调外部模型做提取。OpenAI 兼容接口（/chat/completions）。
 * 任何失败都返回 null，绝不抛。
 */
async function extractByApi(prompt, reply, nearby, cfg) {
  const api = cfg.extractApi || {}
  if (!api.apiKey || !api.baseURL || !api.model) return { action: 'none', reason: '没配 API' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const nearbyText = (nearby || [])
      .map((n) => `- ${n.id} ${String(n.text).slice(0, 60)}`)
      .join('\n')
    const body = {
      model: api.model,
      temperature: 0,
      messages: [
        { role: 'system', content: EXTRACT_PROMPT },
        {
          role: 'user',
          content:
            (nearbyText ? `已有记忆（供判断是否重复或需要更新）：\n${nearbyText}\n\n` : '') +
            `对话：\n用户：${String(prompt).slice(0, 1200)}\n助手：${String(reply || '').slice(0, 800)}`,
        },
      ],
    }
    const res = await fetch(`${api.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) return { action: 'none', reason: `HTTP ${res.status}` }
    const json = await res.json()
    const text = String(json?.choices?.[0]?.message?.content || '').trim()
    // 模型有时会包 ```json 围栏，剥掉
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
    const parsed = JSON.parse(cleaned)
    if (!parsed || typeof parsed !== 'object') return { action: 'none', reason: '返回不是对象' }
    const action = String(parsed.action || 'none')
    if (action !== 'add' && action !== 'update') return { action: 'none' }
    const out = { action, text: String(parsed.text || '').trim().slice(0, 600) }
    if (!out.text) return { action: 'none', reason: 'text 为空' }
    if (Array.isArray(parsed.tags)) out.tags = parsed.tags.slice(0, 5).map(String)
    if (Array.isArray(parsed.aliases)) out.aliases = parsed.aliases.slice(0, 5).map(String)
    if (action === 'update' && parsed.targetId) out.targetId = String(parsed.targetId)
    return out
  } catch (e) {
    return { action: 'none', reason: String(e?.message || e) }
  } finally {
    clearTimeout(timer)
  }
}

// ── 候选队列 ────────────────────────────────────────────

function candFile(env) {
  return path.join(memoRoot(env), CAND_FILE)
}

export function readCandidates(env = process.env) {
  // 逐行解析：一行坏掉不该让整份候选列表消失。
  // 原来整段 .map(JSON.parse) 包在一个 try 里，坏一个字就返回 []——
  // 面板看起来像「候选全没了」，而实际上只有那一行坏了。
  try {
    const out = []
    for (const line of fs.readFileSync(candFile(env), 'utf8').split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        out.push(JSON.parse(s))
      } catch {
        /* 坏行跳过，其余照常 */
      }
    }
    return out
  } catch {
    return []
  }
}

function writeCandidates(list, env) {
  const file = candFile(env)
  const tmp = `${file}.tmp.${process.pid}`
  try {
    fs.mkdirSync(memoRoot(env), { recursive: true })
    fs.writeFileSync(tmp, list.map((c) => JSON.stringify(c)).join('\n') + '\n')
    fs.renameSync(tmp, file)
    return true
  } catch {
    try { fs.unlinkSync(tmp) } catch {}
    return false
  }
}

function candidateLock(env) {
  return path.join(memoRoot(env), `${CAND_FILE}.lock`)
}

/** 存一条待确认候选。只留最近 200 条。 */
export function pushCandidate(cand, env = process.env) {
  try {
    return withFileLock(candidateLock(env), () => {
      const list = readCandidates(env)
      const item = {
        id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        ts: Date.now(),
        state: 'pending',
        ...cand,
      }
      list.push(item)
      return writeCandidates(list.slice(-200), env) ? item : null
    })
  } catch {
    return null
  }
}

/** 候选状态更新（accepted / rejected）。 */
export function setCandidateState(id, state, env = process.env) {
  try {
    return withFileLock(candidateLock(env), () => {
      const list = readCandidates(env)
      const at = list.findIndex((c) => c.id === id)
      if (at < 0) return null
      const next = { ...list[at], state, decidedAt: Date.now() }
      // 处理完的候选不再需要保留用户原话（可能含隐私）；只留候选事实和判定理由。
      delete next.prompt
      list[at] = next
      return writeCandidates(list, env) ? list[at] : null
    })
  } catch {
    return null
  }
}

// ── 主入口 ──────────────────────────────────────────────

/**
 * 一轮结束后跑一次。异步、不阻塞对话。
 *
 * @returns {Promise<null | {stage:string, why:string, candidate?:object}>}
 *   null 表示这轮被筛掉了（或者提取关了）。
 */
export async function maybeExtract({ prompt, reply, turn, env = process.env, cfg, logger } = {}) {
  if (!cfg || cfg.extract === 'off') return null
  const log = (m) => {
    try {
      logger?.(m)
    } catch {
      /* 忽略 */
    }
  }

  // ① 规则层
  const r1 = rulePass(prompt, { minChars: cfg.extractMinChars })
  if (!r1.ok) return null

  // 间隔闸门：至少隔 extractEvery 轮才提取一次，省 token
  const every = Math.max(1, Number(cfg.extractEvery) || 3)
  if (turn && turn % every !== 0) return null

  // ② 语义层
  const score = await noveltyScore(prompt, env)
  const r2 = noveltyPass(score)
  if (!r2.ok) {
    log(`提取：规则通过（${r1.why}）但语义层拦下（${r2.why}）`)
    return null
  }

  // ③ 提取层
  if (cfg.extract === 'host') {
    // 不调 API：返回一个「该记了」的信号，让注入提示去提醒宿主模型自己判断
    return { stage: 'host', why: `${r1.why} / ${r2.why}` }
  }

  // 找几条相近的旧记忆，供模型判断 add 还是 update
  let nearby = []
  try {
    const { recallSemantic } = await import('./semantic.mjs')
    nearby = (await recallSemantic(prompt, env, 3, { minCos: 0.45 })) || []
  } catch {
    nearby = []
  }

  const result = await extractByApi(prompt, reply, nearby.map((h) => h.note), cfg)
  if (!result || result.action === 'none') {
    log(`提取：模型判断不值得记（${result?.reason || 'none'}）`)
    return null
  }

  // 存成候选，不直接写库——写库是第二个决定，等用户或宿主确认
  const cand = pushCandidate(
    {
      turn: turn || 0,
      source: 'api',
      why: `${r1.why} / ${r2.why}`,
      prompt: String(prompt).slice(0, 300),
      candidate: result,
    },
    env,
  )
  if (!cand) return null
  log(`提取：产出候选 ${cand.id}（${result.action}）`)
  return { stage: 'api', why: `${r1.why} / ${r2.why}`, candidate: cand }
}

/**
 * 把候选落成真正的记忆（用户确认后调）。
 *
 * override 允许用户在收下前顺手改一改：{ text?, tags?, aliases? }。
 * 只覆盖显式给出的字段（undefined 不算），trim/上限与 addNote 一致；
 * 正文为空时直接报 ok:false，候选保持 pending 不被消费。
 */
export function acceptCandidate(id, env = process.env, override = {}) {
  try {
    return withFileLock(candidateLock(env), () => {
      const list = readCandidates(env)
      const cand = list.find((c) => c.id === id)
      if (!cand || cand.state !== 'pending') return null
      const c = cand.candidate || {}
      const ov = override && typeof override === 'object' ? override : {}
      const asList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、\n]/) : [])
      const cleanTags = (v) =>
        asList(v)
          .map((t) => String(t).trim())
          .filter(Boolean)
          .slice(0, 8)
      const cleanAliases = (v) =>
        asList(v)
          .map((a) => String(a).trim().slice(0, 60))
          .filter(Boolean)
          .slice(0, 8)
      // 覆盖字段只在显式给出时生效；没给就沿用候选里的字段（没改过）
      const text = String((ov.text !== undefined ? ov.text : c.text) ?? '')
        .trim()
        .slice(0, MAX_NOTE_CHARS)
      if (!text) return { ok: false, error: '文本为空' }
      const tags =
        ov.tags !== undefined ? cleanTags(ov.tags) : c.tags !== undefined ? cleanTags(c.tags) : undefined
      const aliases =
        ov.aliases !== undefined
          ? cleanAliases(ov.aliases)
          : c.aliases !== undefined
            ? cleanAliases(c.aliases)
            : undefined
      let result
      if (c.action === 'update' && c.targetId) {
        const r = updateNote(c.targetId, { text, tags, aliases }, env)
        if (!r?.note) return { ok: false, error: '目标记忆不存在或写入失败' }
        result = r
      } else {
        // 分池必须看 tags：原来只传 { text }，noteKind 永远返回 fact，
        // 于是带来源标签（微信 / 某人的昵称）的生活流水被提取进来后，会当成工程口径每轮参与注入。
        // 注意不要把 evidence 传进 noteKind——noteKind 里 evidence 是「算 event」的判据，
        // 而这里的 evidence 只是出处标注，传进去会让所有候选都变 event。
        const useTags = tags || []
        const n = addNote(
          {
            text,
            tags: useTags,
            aliases: aliases || [],
            kind: noteKind({ text, tags: useTags }),
            evidence: '自动提取',
          },
          env,
        )
        if (!n) return { ok: false, error: '写入失败' }
        result = n
      }
      const marked = setCandidateState(id, 'accepted', env)
      if (!marked) return { ok: false, error: '记忆已写入，但候选状态保存失败，请手动核对' }
      return result
    })
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}
// ── 连接测试 ────────────────────────────────────────────
//
// 面板渲染是同步的，而测连接要发 HTTP 请求（异步），塞不进渲染流程。
// 所以做成两步：点按钮 → 后台跑 → 结果写 api-test.json → 下次打开设置页读它。
// 这样既不卡界面，用户也能在回来看结果。

function testFile(env) {
  return path.join(memoRoot(env), 'api-test.json')
}

export function readApiTest(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(testFile(env), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 发一个最小请求验证「地址 + key + 模型」这套组合能不能用。
 * 不做真实提取（省 token），只让模型回一个字。
 */
export async function runApiTest(env = process.env, cfg) {
  const c = cfg || (await import('./config.js')).loadConfig({}, env)
  const api = c.extractApi || {}
  const started = Date.now()
  let result
  if (!api.apiKey) {
    result = { ok: false, reason: '还没填 API Key' }
  } else if (!api.baseURL || !api.model) {
    result = { ok: false, reason: 'API 地址或模型没填' }
  } else {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12000)
    try {
      const res = await fetch(`${api.baseURL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${api.apiKey}` },
        body: JSON.stringify({
          model: api.model,
          max_tokens: 4,
          messages: [{ role: 'user', content: '回复一个字：好' }],
        }),
        signal: controller.signal,
      })
      if (!res.ok) {
        let detail = ''
        try {
          const j = await res.json()
          detail = String(j?.error?.message || j?.message || '').slice(0, 120)
        } catch {
          /* 没有 json body */
        }
        result = { ok: false, reason: `HTTP ${res.status}${detail ? ' · ' + detail : ''}` }
      } else {
        const j = await res.json()
        const text = String(j?.choices?.[0]?.message?.content || '').trim()
        result = { ok: true, reply: text.slice(0, 20) }
      }
    } catch (e) {
      const msg = String(e?.name === 'AbortError' ? '超时（12 秒没响应）' : e?.message || e)
      result = { ok: false, reason: msg.slice(0, 120) }
    } finally {
      clearTimeout(timer)
    }
  }
  // 不把 baseURL 写进结果文件：地址里可能带查询串/凭据，面板显示也用不到它。
  const payload = { ts: Date.now(), ms: Date.now() - started, model: api.model || '', ...result }
  try {
    fs.mkdirSync(memoRoot(env), { recursive: true })
    fs.writeFileSync(testFile(env), JSON.stringify(payload, null, 2) + '\n')
  } catch {
    /* 写不进去不影响结果 */
  }
  return payload
}
