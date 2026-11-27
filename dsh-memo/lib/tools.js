// 四个工具：记、查、忘、看目录。
// 每一个都返回 { summary }，summary 是一句人话，模型和界面都直接能读。
import { addNote, readNotes, searchNotes, setDeleted, rebuildIndex, memoRoot, memoFile, recordHits } from './store.js'

const textOut = (body) => [{ type: 'text', text: String(body ?? '') }]

/** 一条记忆压成一行：日期 + 标签 + 正文（截断），工具输出里用。 */
function oneLine(note) {
  const d = new Date(note.ts)
  const p = (x) => String(x).padStart(2, '0')
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  const tags = (note.tags || []).length ? `[${note.tags.join('/')}] ` : ''
  const text = String(note.text || '').replace(/\s+/g, ' ').trim()
  return `${date} ${tags}${text.length > 120 ? `${text.slice(0, 119)}…` : text}`
}

const OUT = {
  schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' } } },
  render: (_args, value) => textOut(value?.summary ?? '（无输出）'),
}

export function registerTools(tools, deps) {
  const { env, warn } = deps
  const reg = (definition) => {
    try {
      tools.register(definition)
    } catch (error) {
      warn(`工具 ${definition.name} 注册失败：${error?.message || error}`)
    }
  }

  reg({
    name: 'memo_remember',
    description:
      '把一条值得长期记住的事写进记忆本。适合：用户偏好、定下的口径/规矩、项目背景、踩过的坑、用户明确说「记住」。不适合：一次性任务细节、能从代码/文件里查到的内容。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '要记住的一句话，写成以后能独立看懂的样子（不要写「上面说的那个」）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签，如 插件 / 酒馆 / 偏好' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：同一件事的其它说法（3–5 个），比如「清理/精简/剔除插件」。用户换个词问也能查到',
        },
      },
      required: ['text'],
    },
    output: OUT,
    async execute(args) {
      const note = addNote(
        { text: args?.text, tags: args?.tags || [], aliases: args?.aliases || [], session: deps.session() },
        env,
      )
      if (!note) return { ok: false, summary: '这条内容是空的，没有写入。' }
      if (note.duplicate) return { id: note.id, ok: true, summary: `记忆本里已经有这条了（${note.id}），没有重复写入：${oneLine(note)}` }
      return { id: note.id, ok: true, summary: `已记住（${note.id}）：${oneLine(note)}\n目录已更新：${memoFile('INDEX.md', env)}` }
    },
  })

  reg({
    name: 'memo_search',
    description: '在记忆本里按词面检索。想知道「以前定过什么口径」「用户说过什么偏好」时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '要查的内容，用几个关键词就够' },
        limit: { type: 'number', description: '最多返回几条，默认 5' },
      },
      required: ['query'],
    },
    output: OUT,
    async execute(args) {
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 5))
      const hits = searchNotes(args?.query, env, limit, { expireDays: deps.config?.().expireDays })
      if (hits.length === 0) return { hits: 0, summary: `记忆本里没有和「${args?.query}」相关的内容。` }
      recordHits(hits.map((h) => h.note.id), env)
      const lines = hits.map((h, i) => `${i + 1}. ${h.note.id} ${oneLine(h.note)}`)
      return { hits: hits.length, summary: `命中 ${hits.length} 条：\n${lines.join('\n')}` }
    },
  })

  reg({
    name: 'memo_forget',
    description: '把某条记忆标记为作废（不真删，原文还在，可 restore=true 恢复）。只在用户明确要求「忘掉这个」时用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '记忆 id，memo_search 会返回' },
        restore: { type: 'boolean', description: 'true = 恢复这条作废的记忆' },
      },
      required: ['id'],
    },
    output: OUT,
    async execute(args) {
      const hit = setDeleted(args?.id, !args?.restore, env)
      if (!hit) return { ok: false, summary: `没有 id 为 ${args?.id} 的记忆。` }
      return { ok: true, summary: `${args?.restore ? '已恢复' : '已作废'}：${hit.text.slice(0, 80)}` }
    },
  })

  reg({
    name: 'memo_list',
    description: '看记忆本的目录（条数 + 最近的一批），不需要关键词时用它。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      const total = rebuildIndex(env)
      const all = readNotes(env).filter((n) => !n.deleted)
      const recent = all.slice(-12).reverse().map((n) => `- ${n.id} ${n.text.slice(0, 60)}`)
      const c = deps.config?.() || {}
      return {
        total,
        summary: `记忆本共 ${total} 条，存在 ${memoRoot(env)}\n自动注入：${c.autoInject ? '开' : '关'} · 每轮 ${c.recallLimit} 条 / ${c.injectBudget} 字 · 淡忘 ${c.expireDays || '不'}（设置：App 侧栏 → 插件 → 记忆本内核）\n${recent.join('\n') || '（还空着）'}`,
      }
    },
  })
}