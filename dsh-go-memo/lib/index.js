// 记忆本（dsh-memo）—— 一个包，四件事：
//   ① 工具：memo_remember / search / forget / list / topic / get / neighbors / link
//   ② 注入：每轮回答前按词面捞记忆，命中才塞，一轮一次，有字数上限（≥3 条时给摘要）
//   ③ 索引：notes.jsonl 是唯一真源，node:sqlite 建的主题/图谱缓存随时可删可重建
//   ④ 界面：App 内的「记忆本」面板（列表 / 详情 / 设置三态），设置只在这一处
//
// 扩展点：ctx.on('session/event')、ctx.on('system-prompt/assemble')、
//         ctx.tools.register、ctx.inject(['dshGo'])（面板）。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { searchNotes, renderHits, memoRoot, memoFile, rebuildIndex, recordHits, recordInject, writeLastInject, readNotes, setEventSources } from './store.js'
import { recallSemantic, routePool, withDeadline, warmSemantic } from './semantic.mjs'
import { cardIndex } from './cards.mjs'
import { maybeExtract } from './extractor.mjs'

/** 取 schemastery（软链安装下裸导入会失败，逐级回落）。 */
async function loadSchema() {
  try {
    return (await import('@deepseek-ai/schemastery')).default
  } catch {}
  for (const anchor of [process.argv[1], '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'].filter(Boolean)) {
    try {
      const p = createRequire(anchor).resolve('@deepseek-ai/schemastery')
      return (await import(pathToFileURL(p).href)).default
    } catch {}
  }
  return undefined
}
const z = await loadSchema()

import { registerTools } from './tools.js'
import { loadConfig, DEFAULTS } from './config.js'
import { catalog } from './db.js'
import { installPanel } from './panel.js'

export const name = 'dsh-memo'
export const inject = ['tools']

// 设置只有一处：「插件详情页 → 设置」这张表单（面板只管浏览与整理）。
//
// 表单里每一项的默认值取「当前实际生效的配置」，不是硬编码的出厂值。
// 为什么改（2026-11-29 手机实测）：表单原来画 schema 默认值，在面板里把自动提取
// 设成「宿主模型」之后，详情页仍显示 off、提取间隔仍显示 3 —— 看着改了其实没生效，
// 用户没法从界面上判断真假。现在显示的就是 loadConfig() 合并后的真实值。
// 注意：schema 只在插件加载时求值一次，所以改完配置要重新载入插件才刷新显示。
const CUR = (() => {
  try {
    return loadConfig({})
  } catch {
    return { ...DEFAULTS }
  }
})()

/**
 * 插件详情页（左侧栏 → 插件 → 本插件 → 设置）里那张表单就是照这个 schema 画的。
 * 面板只管浏览与整理，配置只在这一处，不重复。
 */
export const Config = z?.object({
  enabled: z.boolean().default(CUR.enabled !== false).description('总开关：关掉后既不自动注入，也不再记录'),
  autoInject: z.boolean().default(CUR.autoInject !== false).description('自动注入：回答前自动把命中的记忆递给我'),
  recallLimit: z.number().min(1).max(10).step(1).default(CUR.recallLimit).description('每轮最多注入几条'),
  injectBudget: z.number().min(120).max(2000).step(20).default(CUR.injectBudget).description('注入文本的字符上限'),
  minScore: z.number().min(0).max(20).step(1).default(CUR.minScore).description('命中门槛：低于它的记忆不注入'),
  minQueryChars: z.number().min(1).max(50).step(1).default(CUR.minQueryChars).description('问题短于这个字数就不翻记忆'),
  expireDays: z.number().min(0).max(3650).step(10).default(CUR.expireDays).description('自动淡忘天数：0 = 不淡忘'),
  archiveEvery: z.number().min(0).max(100).step(1).default(CUR.archiveEvery).description('每多少轮提醒一次归档，0 = 关'),

  // ── 下面这几项以前只存在于 config.json，插件详情页看不到，得手改文件。
  // 用户提过「左侧栏那个设置只用来开关，没利用好」——现在都放进来。
  // API Key 不在这里：那是凭据，放面板里（有脱敏 + 测试连接），不放这种全是明文表单的地方。
  semantic: z
    .string()
    .default(CUR.semantic)
    .description('语义检索：auto = 装了本地模型就用；off = 只用词面检索（省 37MB 内存）'),
  extract: z
    .string()
    .default(CUR.extract)
    .description('自动提取：off = 只手动记；host = 靠宿主模型判断（零成本）；api = 调外部接口（要在面板里填 Key）'),
  extractEvery: z.number().min(1).max(50).step(1).default(CUR.extractEvery).description('至少隔几轮才提取一次（省 token）'),
  extractMinChars: z.number().min(4).max(500).step(1).default(CUR.extractMinChars).description('用户这句话短于多少字就不提取'),
})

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

/** 命中多条时的一屏摘要：主题分布 + 前两条一行 + 展开提示（硬上限 ~260 字）。 */
function digestOf(hits, env, budget = 260) {
  let cats = ''
  try {
    cats = catalog(env)
      .slice(0, 4)
      .map((c) => `${c.title} ${c.count}`)
      .join(' · ')
  } catch {
    /* 索引坏了就不带主题 */
  }
  const top = hits
    .slice(0, 2)
    .map((h) => `- ${String(h.note.text || '').replace(/\s+/g, ' ').slice(0, 56)}`)
    .join('\n')
  const head = cats ? `【记忆本 · 命中 ${hits.length} 条｜主题：${cats}】` : `【记忆本 · 命中 ${hits.length} 条】`
  // 摘要也要服从 injectBudget：这里以前写死 ~260 字，用户调「每轮注入字数」
  // 只在命中 ≤2 条时生效，命中多反而绕过上限。
  const body = `${head}\n${top}\n（要看全：memo_topic；要原文：memo_get）`
  const cap = Math.max(120, Number(budget) || 260)
  return body.length > cap ? body.slice(0, cap) : body
}

/**
 * 按相关性分层的注入文本。
 *
 * 两档的意义：
 *   · 直接相关 → 给原文。这是我该当场知道的事，写进上下文才有用。
 *   · 可能相关 → 只给「标题 + id」。它可能用得上，但直接铺原文会挤掉真正的重点，
 *     所以只留一个索引；需要细节我自己 memo_get（这就是渐进式披露）。
 * 一句话都够不上的（cos < 0.5）在 semantic.mjs 里就被滤掉了，走不到这里。
 */
function renderLayered(hits, budget) {
  const flat = (t) => String(t || '').replace(/\s+/g, ' ').trim()
  const strong = hits.filter((h) => Number(h.cos || 0) >= DIRECT_COS)
  const weak = hits.filter((h) => Number(h.cos || 0) < DIRECT_COS)

  // 事件卡：命中的是一条流水，但它属于一整件事。
  // 只列同卡里最相关的 2 条兄弟（不重复命中项），让「这件事」能被看懂。
  // 卡片本身不参与排序——检索精度仍然由原文向量保证，这里只是补上下文。
  let byCard = new Map()
  let noteById = new Map()
  if (strong.length) {
    try {
      byCard = cardIndex(env).byId
      noteById = new Map(readNotes(env).filter((n) => !n.deleted).map((n) => [n.id, n]))
    } catch {
      /* 卡片坏了就当没有，不影响注入 */
    }
  }

  // 出处标注：每条后面跟「id + 记录月份」。
  //
  // 为什么必须加：用户今天抓到一条错记忆——把「她住 A 区」记成了「她在 A 区上学」。
  // 那条记忆本身看起来完全合理，我和用户都无法从内容上判断真假；
  // 能判断的只有「这条从哪来的、什么时候记的」。
  // 带上出处之后，用户看到就说「这条错了」，而不是等我自信地讲完一大段再纠正。
  //
  // 用 ts（记录时间）不用 eTs（事件时间）：判断可信度看的是「什么时候记的」，
  // 越早记的越可能过时。
  // 有事件时间就显示「事件 26-03」，没有才显示「记录 26-11」。
  // 为什么：蒸馏之后所有条目的 ts 都是重写那天，全显示「26-11记」等于没标——
  // 用户需要知道的是「这条讲的是哪时候的事」，那才是过时与否的判断依据。
  // 月份单独算一次：弱相关那行要用同一份「26-11」，
  // 原来的写法是 stampOf(...).slice(-6, -3) —— 从「〔id｜事件 26-11〕」尾部反着切，
  // 切出来是「26-」，月份永远显示不全。
  const monthOf = (note) => {
    const t = Number(note.eTs) || Number(note.ts) || Date.now()
    const d = new Date(t)
    return `${String(d.getFullYear()).slice(2)}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }
  const stampOf = (note) => `〔${note.id}｜${note.eTs ? '事件' : '记录'} ${monthOf(note)}〕`

  const lines = []
  if (strong.length) {
    const firstCard = byCard.get(strong[0].note.id)
    const cardNote =
      firstCard && firstCard.members.length > 1 ? ` · 这件事共 ${firstCard.members.length} 条` : ''
    lines.push(`【记忆本 · ${strong.length} 条直接相关${weak.length ? `｜另有 ${weak.length} 条可能相关` : ''}${cardNote}】`)
    // 这句是给「我」的操作说明：记忆可能错，而且错的方式很隐蔽（把住址写成学校那种）。
    // 看到不对劲就直接改，不要顺着错误往下编。
    lines.push('（每条后面是出处 id 和事件时间。内容跟实际不符就直接 memo_update 改，别顺着编）')
    for (const h of strong.slice(0, 2)) {
      lines.push(`- ${flat(h.note.text).slice(0, 110)} ${stampOf(h.note)}`)
      const card = byCard.get(h.note.id)
      if (!card) continue
      const sibs = card.members
        .filter((id) => id !== h.note.id)
        .map((id) => noteById.get(id))
        .filter(Boolean)
        .slice(0, 2)
      for (const sib of sibs) lines.push(`  · ${flat(sib.text).slice(0, 42)}`)
    }
  } else if (weak.length) {
    lines.push(`【记忆本 · 可能有 ${weak.length} 条相关，都不太确定】`)
    // 给「我」的提示，不是给用户的。
    // 实测：拿用户原话直接检索，换说法场景 Top1 只有 75%；把口语改写成检索语能到 92%。
    // 而本地规则抽词改写反而是负收益（75% → 50%，抽词把语义关系抽碎了）。
    // 所以改写这一步只能由一个懂语义的来干 —— 而链路里本来就有我在。
    lines.push('（要更准的话，你自己换个具体说法再 memo_search 一次：你的措辞比用户原话更适合检索）')
  }
  if (weak.length) {
    lines.push('可能相关（要原文：memo_get 跟 id）：')
    for (const h of weak.slice(0, strong.length ? 2 : 3)) {
      lines.push(`- ${flat(h.note.text).slice(0, 22)}…〔${h.note.id}｜${monthOf(h.note)}〕`)
    }
  }
  return lines.join('\n').slice(0, budget)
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

  // 配置：yaml + 设置界面写的 config.json，改完立刻生效（不再读文件，直接用内存里的）
  // 配置来源有两处，合并顺序：DEFAULTS → 插件详情页表单（apply 的 config）→ config.json（原生面板）。
  // 每次现读 config.json：原生面板保存后下一轮就按新值走，不需要重启。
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
      s = { sid: key, prompt: '', injected: true, turns: 0, nudgedAt: 0, extractHint: null }
      states.set(key, s)
      // 手机长跑会攒下几十个会话；状态对象很小，但没有理由让它无限长
      if (states.size > MAX_SESSIONS) states.delete(states.keys().next().value)
    }
    return s
  }
  const currentSession = () => lastSid

  if (getConfig().enabled !== false) {
    try {
      registerTools(ctx.tools, { env, warn, session: currentSession, config: getConfig })
    } catch (error) {
      warn(`工具注册失败：${error?.message || error}`)
    }
  }

  // 后台预热向量库。两池首次建库约 9 秒（374 条流水），趁用户还没问问题先摊掉，
  // 免得第一个生活类问题卡在那儿等建库。unref 是为了不拖住宿主退出。
  if (typeof setTimeout === 'function') {
    const timer = setTimeout(() => {
      if (getConfig().semantic === 'off') return
      warmSemantic(env)
        .then((r) => r?.ok && ctx.logger?.info?.(`dsh-memo: 向量库预热完成 ${r.ms}ms / ${r.cached} 条`))
        .catch(() => {})
    }, 8000)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  // ① 记下「这一轮用户说了什么」，并重开注入闸门。
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'user/message') return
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
      const cfg = getConfig()
      if (prev && prev !== text && cfg.extract !== 'off') {
        maybeExtract({ prompt: prev, turn: st.turns, env, cfg, logger: (m) => ctx.logger?.info?.(`dsh-memo: ${m}`) })
          .then((r) => {
            // extract='host' 不调任何模型：extractor 只回一句「这一轮值得看一眼」的信号，
            // 判断权交回给宿主模型。以前这里把返回值直接扔掉，于是面板上写着
            // 「宿主模型（零成本）已开启」，实际一个字节都不会发生。
            // 现在把信号存在该会话自己的状态里，下一轮组装上下文时提一句。
            if (r?.stage === 'host') st.extractHint = { why: r.why, at: Date.now() }
          })
          .catch(() => {})
      }

      st.prompt = text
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
      if (st.extractHint && Array.isArray(assembly?.contexts)) {
        const hint = st.extractHint
        st.extractHint = null
        assembly.contexts.push({
          name: 'dsh-memo:extract-host',
          text:
            `（记忆本：上一轮那句可能值得长期记住（${hint.why}）。` +
            `如果里面确实有能长期引用的事实、口径或踩坑，用 memo_remember 记一条；` +
            `只是闲聊、一次性操作或已经记过，就忽略这句。）`,
        })
      }

      if (cfg.autoInject === false) return next()
      if (st.injected) return next()
      const prompt = String(st.prompt || '')
      if (prompt.length < cfg.minQueryChars) {
        st.injected = true
        return next()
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
      const route = semanticOn ? await withDeadline(routePool(prompt, env), ROUTE_DEADLINE_MS) : null
      const wantsEvent = route ? route.pool === 'event' : EVENT_CUES.test(prompt)
      const mainKind = wantsEvent ? 'event' : 'fact'
      const minScore = Number(cfg.minScore || 0)
      const poolOpts = { expireDays: cfg.expireDays }
      // 路由本身没把握（两池分差过小）时，把语义门槛抬高 0.06：
      // 这类问题多半是「这个怎么办」这种指着上文说的，塞几条旧记忆只会干扰。
      const fuzzy = route ? route.confident === false : false

      // 一档：本地向量召回。bge-small-zh-v1.5 量化版 22.9MB，全本地、不连任何 API；
      // 走缓存时一次查询 20ms 上下。模型没装 / 超时 / 进程崩了都返回 null，
      // 落到下面的词面路由——功能不降级，只降精度。
      let hits = []
      let via = 'lexical'
      const semanticHits = semanticOn
        ? await withDeadline(
            recallSemantic(prompt, env, cfg.recallLimit, {
              ...poolOpts,
              kind: mainKind,
              minCos: fuzzy ? 0.56 : undefined,
            }),
            SEMANTIC_DEADLINE_MS,
          )
        : null
      if (Array.isArray(semanticHits)) {
        hits = semanticHits
        via = 'semantic'
      } else {
        // 二档：词面路由（BM25 简化版）。
        // 为什么不直接合并两池排序：词面分按池内 N 算 idf，两池分数不可比
        // （实测同一条查询 fact top1=8.84 / event top1=7.75，后者明显无关），
        // 直接比大小会把手写流水挤进工程问题的上下文。
        const mainHits = searchNotes(prompt, env, cfg.recallLimit + 3, { ...poolOpts, kind: mainKind })
          .filter((h) => Number(h.score || 0) >= minScore)
        const sideHits = searchNotes(prompt, env, 3, { ...poolOpts, kind: wantsEvent ? 'fact' : 'event' })
          .filter((h) => Number(h.score || 0) >= minScore * 2.2)
        hits = [...mainHits, ...sideHits].slice(0, cfg.recallLimit)
      }
      const all = hits
      st.injected = true
      if (hits.length === 0) return next()
      // 渐进式披露：命中的少就直接给原文；命中的多就先给「主题目录 + 前两条」，
      // 让我按需展开（memo_topic / memo_get），避免每轮塞满同主题的重复条目。
      writeLastInject({ ts: Date.now(), query: prompt.slice(0, 100), threshold: cfg.minScore || 0,
        via, pool: mainKind, fuzzy, routeMargin: route ? Number(route.margin.toFixed(3)) : null,
        injected: hits.map((h) => ({ id: h.note.id, text: String(h.note.text).slice(0, 48), score: Number(h.score || 0).toFixed(2) })),
        below: Math.max(0, all.length - hits.length) }, env)
      // 第三步：按**相关性**分层披露，而不是按命中条数。
      // 原来的规则是「≥3 条给摘要、≤2 条给原文」——条数多不等于更相关，
      // 结果是把一堆弱相关的塞进来，真正该展开的反而被压成摘要。
      // 现在分三档：direct（直接给原文）→ maybe（只给标题 + id，要细节自己 memo_get）→ 不注入。
      const body =
        via === 'semantic'
          ? renderLayered(hits, cfg.injectBudget)
          : hits.length >= 3
            ? digestOf(hits, env, cfg.injectBudget)
            : renderHits(hits, cfg.injectBudget)
      if (!body) return next()
      // 宿主版本不同，assembly 的形状也可能不同：拿不到 contexts 就安静放弃，别把整轮对话搞挂
      if (!Array.isArray(assembly?.contexts)) {
        warn('assembly.contexts 不可用，本轮跳过注入')
        return next()
      }
      assembly.contexts.push({ name: 'dsh-memo', text: body })
      recordInject(hits.map((h) => h.note.id), env) // 注入过就记一笔，24h 内降权让位
      ctx.logger?.info?.(`dsh-memo: 注入 ${hits.length} 条`)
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