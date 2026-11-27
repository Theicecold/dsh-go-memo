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
import { searchNotes, renderHits, memoRoot, memoFile, rebuildIndex } from './store.js'
import { registerTools } from './tools.js'
import { loadConfig, DEFAULTS } from './config.js'

export const name = 'dsh-memo'
export const inject = ['tools']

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

export function apply(ctx, yamlConfig = {}) {
  const env = process.env
  const warn = (msg) => {
    try {
      ctx.logger?.warn?.(`dsh-memo: ${msg}`)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  // 配置：yaml + 设置界面写的 config.json，改完立刻生效（不再读文件，直接用内存里的）
  // 配置每次现读：原生面板（local-memo）保存后，下一轮就按新值走，不需要重启引擎。
  // config.json 不到 300 字节，读它的代价远小于「改了不生效」的困惑。
  const getConfig = () => loadConfig(yamlConfig, env)

  // 本轮状态：用户说了什么、这一轮注入过没有。
  // 「一轮只注入一次」而不是每个 assemble step 都推 —— 宿主每步都会重新组装，
  // 每步都推会把同一段记忆在上下文里叠好几份，token 白翻倍。
  let state = { sid: '', prompt: '', injected: true }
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
      state = { sid: sessionIdOf(session) || state.sid, prompt: text, injected: false }
    } catch (error) {
      warn(`读取用户消息失败（不影响本轮对话）：${error?.message || error}`)
    }
  })

  // ② 回答前：命中才注入，一轮一次。
  ctx.on('system-prompt/assemble', async (assembly, host, next) => {
    try {
      const cfg = getConfig()
      if (cfg.enabled === false || cfg.autoInject === false) return next()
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
      const body = renderHits(hits, cfg.injectBudget)
      if (!body) return next()
      assembly.contexts.push({ name: 'dsh-memo', text: body })
      ctx.logger?.info?.(`dsh-memo: 注入 ${hits.length} 条`)
    } catch (error) {
      warn(`注入失败（已跳过）：${error?.message || error}`) // 记忆坏了也绝不阻断对话
    }
    return next()
  })

  // ③ 设置界面在原生插件 local-memo（App 内的「记忆本设置」面板）里，
  //    它和这里共用 ~/.dsh/memo/config.json；Cordis 侧只管工具和自动注入。

  try {
    const total = rebuildIndex(env)
    ctx.logger?.info?.(
      `dsh-memo: 就绪，${total} 条记忆 · 自动注入 ${getConfig().autoInject ? '开' : '关'} · 目录 ${memoFile('INDEX.md', env)}`,
    )
  } catch (error) {
    warn(`初始化目录失败：${error?.message || error}`)
  }
}