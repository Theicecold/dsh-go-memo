// 四个工具：记、查、忘、看目录。
// 每一个都返回 { summary }，summary 是一句人话，模型和界面都直接能读。
import { addNote, readNotes, searchNotes, setDeleted, rebuildIndex, memoRoot, memoFile, recordHits, renderHits } from './store.js'
import { catalog, topicPack, neighbors, link, RELS, searchFts } from './db.js'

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
    name: 'memo_topic',
    description:
      '按主题看记忆（渐进式披露第二层）。不给 topic 就返回主题目录（每个主题几条、最后更新时间）；给了 topic 就返回该主题按分组整理的摘要，每条带 id。比 memo_search 更适合「这个领域都记了什么」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        topic: { type: 'string', description: '主题 id，如 tavern / plugin / model / env / pref；省略则只列目录' },
        budget: { type: 'number', description: '摘要字数上限，默认 700' },
      },
    },
    output: OUT,
    async execute(args) {
      if (!args?.topic) {
        const rows = catalog(env)
        if (rows.length === 0) return { summary: '还没有任何主题分组的记忆。' }
        return {
          summary: `主题目录（共 ${rows.reduce((a, b) => a + b.count, 0)} 条）：\n${rows
            .map((r) => `- ${r.id} ${r.title}：${r.count} 条，最近 ${r.last}`)
            .join('\n')}\n展开某一类：memo_topic(topic='酒馆对应的 id')`,
        }
      }
      const id = String(args.topic).trim()
      const pack = topicPack(id, env, Math.min(2000, Number(args.budget) || 700))
      if (!pack) return { summary: `没有 id 为「${id}」的主题，或该主题下没有记忆。先调 memo_topic 看目录。` }
      return { summary: `${id} 共 ${pack.total} 条：\n${pack.text}` }
    },
  })

  reg({
    name: 'memo_get',
    description: '按 id 取一条记忆的原文（第三层），附带标签、别名和它的关系邻居。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: '记忆 id' } },
      required: ['id'],
    },
    output: OUT,
    async execute(args) {
      const note = readNotes(env).find((n) => n.id === args?.id)
      if (!note) return { summary: `没有 id 为 ${args?.id} 的记忆。` }
      const rel = neighbors(note.id, env)
      const relText = rel.length
        ? `\n关系：${rel.map((e) => `${e.src === note.id ? `→${e.rel}→ ${e.dst}` : `←${e.rel}← ${e.src}`}`).join('；')}`
        : ''
      return {
        summary: `${note.text}\n\n标签：${(note.tags || []).join('/') || '无'} · 别名：${(note.aliases || []).join('/') || '无'} · 状态：${note.deleted ? '已作废' : '正常'}${relText}`,
      }
    },
  })

  reg({
    name: 'memo_neighbors',
    description: '看某条记忆的关系邻居（1 跳）。用来回答「这条跟哪些有关」「改了它会影响什么」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: '记忆 id' } },
      required: ['id'],
    },
    output: OUT,
    async execute(args) {
      const rel = neighbors(String(args?.id || ''), env)
      if (rel.length === 0) return { summary: '这条记忆还没有任何关系边。' }
      const notes = readNotes(env)
      const line = (e) => {
        const other = e.src === args.id ? e.dst : e.src
        const n = notes.find((x) => x.id === other)
        return `- ${e.rel} ${other.slice(0, 12)} ${n ? `「${String(n.text).slice(0, 30)}」` : ''}`
      }
      return { summary: `共 ${rel.length} 条关系：\n${rel.map(line).join('\n')}` }
    },
  })

  reg({
    name: 'memo_link',
    description:
      '给两条记忆建一条关系边（只有确认过才建）。rel 只能是 depends / conflicts / refines / synonym / same-topic。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        src: { type: 'string', description: '起点记忆 id' },
        dst: { type: 'string', description: '终点记忆 id' },
        rel: { type: 'string', enum: RELS, description: '关系类型' },
        note: { type: 'string', description: '可选：为什么这么连' },
      },
      required: ['src', 'dst', 'rel'],
    },
    output: OUT,
    async execute(args) {
      const notes = readNotes(env)
      const has = (id) => notes.some((n) => n.id === id)
      if (!has(args?.src) || !has(args?.dst)) return { ok: false, summary: 'src 或 dst 不存在，先确认 id。' }
      const hit = link(args.src, args.dst, args.rel, args.note, env)
      if (!hit) return { ok: false, summary: `rel 必须是 ${RELS.join(' / ')} 之一。` }
      rebuildIndex(env)
      return { ok: true, summary: `已连接：${hit.src.slice(0, 12)} --${hit.rel}--> ${hit.dst.slice(0, 12)}` }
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