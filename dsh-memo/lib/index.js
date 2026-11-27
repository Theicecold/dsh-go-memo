// 记忆本（dsh-memo）
//
// 一台手机上的长期记忆，刻意做小：纯文本、零依赖、不调模型、不需要密钥。
//   ① 记什么，由模型显式调用 memo_remember（用户说「记住」时）
//   ② 每轮回答前，按「这句话里的词」去本子里捞，命中才注入，一轮一次，有硬上限
//   ③ 设置界面由本插件自己发一个网页（/dsh-memo），改完立刻生效，不用重启
//
// 用到的官方扩展点都是公开的：
//   ctx.on('session/event')           记下本轮用户说了什么
//   ctx.on('system-prompt/assemble')  组装提示词时注入命中的记忆
//   ctx.tools.register                四个工具
//   webServer.register                设置页与接口
import { searchNotes, renderHits, memoRoot, memoFile, rebuildIndex, recordHits } from './store.js'


import { registerTools } from './tools.js'
import { loadConfig, DEFAULTS } from './config.js'
import { catalog } from './db.js'
import { installPanel } from './panel.js'

export const name = 'dsh-memo'
export const inject = ['tools']

// 设置只有一处：App 内「记忆本」面板 → 设置。
// 这里不再导出 schemastery Config —— 那是「插件详情页也出现一张表单」的原因，
// 两处都能改最容易互相覆盖。配置值由 loadConfig() 从 config.json 与默认值合并。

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

/** 命中多条时的一屏摘要：主题分布 + 前两条一行 + 展开提示（硬上限 ~260 字）。 */
function digestOf(hits, env) {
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
  return `${head}\n${top}\n（要看全：memo_topic；要原文：memo_get）`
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
  const getConfig = () => loadConfig(liveConfig, env)

  // 本轮状态：用户说了什么、这一轮注入过没有。
  // 「一轮只注入一次」而不是每个 assemble step 都推 —— 宿主每步都会重新组装，
  // 每步都推会把同一段记忆在上下文里叠好几份，token 白翻倍。
  let state = { sid: '', prompt: '', injected: true, turns: 0, nudgedAt: 0 }
  const currentSession = () => state.sid

  if (getConfig().enabled !== false) {
    try {
      registerTools(ctx.tools, { env, warn, session: currentSession, config: getConfig })
    } catch (error) {
      warn(`工具注册失败：${error?.message || error}`)
    }
  }

  // ① 记下「这一轮用户说了什么」，并重开注入闸门。
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'user/message') return
      if (event.data?.source?.kind !== 'user') return // 只认真人输入，插件注入的不碰
      const text = extractText(event.data?.content)
      if (!text) return
      state = { ...state, sid: sessionIdOf(session) || state.sid, prompt: text, injected: false, turns: state.turns + 1 }
    } catch (error) {
      warn(`读取用户消息失败（不影响本轮对话）：${error?.message || error}`)
    }
  })

  // ② 回答前：命中才注入，一轮一次。
  ctx.on('system-prompt/assemble', async (assembly, host, next) => {
    try {
      const cfg = getConfig()
      if (cfg.enabled === false) return next()

      // 归档提醒：每 N 轮用户消息提醒一次「该归档了吗」。
      // 为什么需要它：写入只有我主动调 memo_remember 这一条路，
      // 长对话里最容易被漏掉的恰恰是「环境事实」「口径」这类不显眼的内容。
      const dueNudge =
        cfg.archiveEvery > 0 &&
        state.turns > 0 &&
        state.turns % cfg.archiveEvery === 0 &&
        state.nudgedAt !== state.turns
      if (dueNudge && Array.isArray(assembly?.contexts)) {
        assembly.contexts.push({
          name: 'dsh-memo:nudge',
          text: '（记忆本：本轮如果出现了新的事实、口径或踩坑，用 memo_remember 归档一条；没有就忽略这句。）',
        })
        state.nudgedAt = state.turns
        ctx.logger?.info?.(`dsh-memo: 第 ${state.turns} 轮，发归档提醒`)
      }

      if (cfg.autoInject === false) return next()
      if (state.injected) return next()
      if (!state.sid) state.sid = sessionIdOf(host?.agent?.session) || state.sid
      const prompt = String(state.prompt || '')
      if (prompt.length < cfg.minQueryChars) {
        state.injected = true
        return next()
      }
      const hits = searchNotes(prompt, env, cfg.recallLimit, { expireDays: cfg.expireDays })
      state.injected = true
      if (hits.length === 0) return next()
      // 渐进式披露：命中的少就直接给原文；命中的多就先给「主题目录 + 前两条」，
      // 让我按需展开（memo_topic / memo_get），避免每轮塞满同主题的重复条目。
      const body = hits.length >= 3 ? digestOf(hits, env) : renderHits(hits, cfg.injectBudget)
      if (!body) return next()
      // 宿主版本不同，assembly 的形状也可能不同：拿不到 contexts 就安静放弃，别把整轮对话搞挂
      if (!Array.isArray(assembly?.contexts)) {
        warn('assembly.contexts 不可用，本轮跳过注入')
        return next()
      }
      assembly.contexts.push({ name: 'dsh-memo', text: body })
      recordHits(hits.map((h) => h.note.id), env) // 用过就记一笔，下次排序靠它
      ctx.logger?.info?.(`dsh-memo: 注入 ${hits.length} 条`)
    } catch (error) {
      warn(`注入失败（已跳过）：${error?.message || error}`) // 记忆坏了也绝不阻断对话
    }
    return next()
  })

  // ③ 原生界面（设置面板 + 记忆列表/详情）也在这个包里，由 panel.js 提供。
  try {
    installPanel(ctx)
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