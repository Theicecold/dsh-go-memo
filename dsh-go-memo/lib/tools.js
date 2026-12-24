import fs from 'node:fs'
import path from 'node:path'
// 四个工具：记、查、忘、看目录。
// 每一个都返回 { summary }，summary 是一句人话，模型和界面都直接能读。
import { addNote, readNotes, searchNotes, setDeleted, mergeNotes, rebuildIndex, memoRoot, memoFile, recordHits, noteKind, updateNote, backupNotes, backupStatus, verifyNotes, notesLockStatus, exportDir } from './store.js'
import { catalog, topicPack, neighbors, link, RELS, searchFts } from './db.js'
import { semanticStatus, findSimilarPairs, recallSemantic } from './semantic.mjs'
import { loadCards, rebuildCards, eventDate } from './cards.mjs'
import { findContradictions } from './contradictions.mjs'
import { readCandidates, setCandidateState, acceptCandidate } from './extractor.mjs'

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

const REMEMBER_VIEW_KEY = 'dsh-go/view'
const REMEMBER_CARD_MAX_BYTES = 4 * 1024

/**
 * memo_remember 的可见工具卡。纯展示：异常、超预算一律退化成「没有卡」，
 * 绝不因为画卡失败让一次记住操作整体报错。原有 render/summary 保持不动。
 */
export function rememberPresentationMeta(args, value) {
  try {
    if (!value || typeof value !== 'object' || value.ok === false) return {}
    const duplicate = value.duplicate === true
    const raw = value.text ?? value.note?.text ?? args?.text ?? ''
    const clean = String(raw ?? '').replace(/\s+/g, ' ').trim()
    const fallback = duplicate ? '已经在记忆本里了' : '已写入记忆本'
    const body = clean || fallback
    const text = body.length > 80 ? `${body.slice(0, 79)}…` : body
    const view = {
      type: 'stack',
      title: duplicate ? '已经在记忆本里' : '已记到记忆本',
      children: [
        { type: 'text', text },
        {
          type: 'callout',
          text: duplicate ? '这条已经记着了，没有重复写入。' : '已写入记忆本，之后的对话里可能被想起来。',
          tone: duplicate ? 'info' : 'good',
        },
      ],
    }
    if (Buffer.byteLength(JSON.stringify(view), 'utf8') > REMEMBER_CARD_MAX_BYTES) return {}
    return { [REMEMBER_VIEW_KEY]: view }
  } catch {
    return {}
  }
}

const REMEMBER_OUT = { ...OUT, presentationMeta: rememberPresentationMeta }

export function registerTools(tools, deps) {
  const { env, warn } = deps
  const DISABLED_SUMMARY = '记忆本总开关已关闭，请到记忆本面板 → 整理 → 全部设置开启。'
  const reg = (definition) => {
    const execute = definition.execute
    try {
      // 总开关在每次执行前现查，而不是注册时决定：关掉后工具仍然存在，
      // 但任何读写/检索都不执行，只回一句明确提示。这样面板一开就立刻恢复，
      // 也不用重启引擎重新注册。
      tools.register({
        ...definition,
        async execute(...args) {
          if (deps.config?.()?.enabled === false) {
            return { ok: false, disabled: true, summary: DISABLED_SUMMARY }
          }
          return execute.apply(definition, args)
        },
      })
    } catch (error) {
      warn(`工具 ${definition.name} 注册失败：${error?.message || error}`)
    }
  }

  reg({
    name: 'memo_remember',
    description:
      '把一条值得长期记住的事写进记忆本。适合：用户偏好、定下的口径/规矩、项目背景、踩过的坑、用户明确说「记住」。不适合：一次性任务细节、能从代码/文件里查到的内容。\n\n' +
      '写之前先问自己「以后什么情况下会需要翻出这条」——答案说不出来就别写。\n\n' +
      '质量三原则（直接决定以后能不能被搜到）：\n' +
      '1. 一条一个事实。两件事就写两条，别挤在一句里。\n' +
      '2. 别摘录原话。把「她说"你对我真好"」改写成「她习惯用具体的行动表达关心」。' +
      '前者搜不出来，后者能。\n' +
      '3. 主体写清楚。写「她」还是「用户」还是「某个插件」，看的人（未来的你）得能立刻对上号。别用「上面那个」「刚才说的」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: {
          type: 'string',
          description: '要记住的一句话。标准：把它单独拎出来、脱离这次对话也能看懂，并且能回答「以后什么情况下会需要它」',
        },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签，如 插件 / 酒馆 / 偏好' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：同一件事的其它说法（3–5 个），比如「清理/精简/剔除插件」。用户换个词问也能查到',
        },
        evidence: {
          type: 'string',
          description:
            '可选但强烈建议：这条事实是怎么来的（「用户亲口确认」「2026-02-20 的位置共享截图」「从聊天记录自动提取」）。' +
            '这一栏决定以后信不信它——实测过两次内容错误（住址写成学校、见面日期差两个月），都是自动提取来的。' +
            '标注「自动提取」的条目，引用前应该先跟用户确认。',
        },
        kind: {
          type: 'string',
          enum: ['fact', 'event'],
          description:
            '可选：分池。fact=长期有效的口径/偏好/工程结论；event=带来源标签的生活流水/对话事件。' +
            '不写就按 tags 里的来源标签推断，推断结果会落盘。',
        },
      },
      required: ['text'],
    },
    output: REMEMBER_OUT,
    async execute(args) {
      const note = addNote(
        {
          text: args?.text,
          tags: args?.tags || [],
          aliases: args?.aliases || [],
          session: deps.session(),
          evidence: String(args?.evidence || '').trim().slice(0, 200),
          kind: args?.kind === 'fact' || args?.kind === 'event' ? args.kind : '',
        },
        env,
      )
      if (!note) return { ok: false, summary: '这条内容是空的，没有写入。' }
      if (note.duplicate) {
        return {
          id: note.id,
          ok: true,
          duplicate: true,
          text: note.text,
          summary: `记忆本里已经有这条了（${note.id}），没有重复写入：${oneLine(note)}`,
        }
      }
      return {
        id: note.id,
        ok: true,
        text: note.text,
        summary: `已记住（${note.id}）：${oneLine(note)}\n目录已更新：${memoFile('INDEX.md', env)}`,
      }
    },
  })

  reg({
    name: 'memo_search',
    description:
      '在记忆本里检索。默认按词面（关键词）检索；传 semantic:true 时走语义检索（按意思找，模型不可用时自动退回词面）。' +
      '想知道「以前定过什么口径」「用户说过什么偏好」时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '要查的内容，用几个关键词就够' },
        limit: { type: 'number', description: '最多返回几条，默认 5' },
        semantic: {
          type: 'boolean',
          description:
            'true=按语义找（同义改写也能命中，每条带余弦百分比）；默认 false 只用词面检索。语义没有足够相近的条目时可用 semantic:false 再试词面搜。',
        },
        kind: {
          type: 'string',
          enum: ['fact', 'event'],
          description: '可选：只在 fact（长期口径）或 event（生活流水）某一个池里找',
        },
      },
      required: ['query'],
    },
    output: OUT,
    async execute(args) {
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 5))
      const query = args?.query
      const cfg = deps.config?.() || {}
      const expireDays = cfg.expireDays
      const kind = args?.kind === 'fact' || args?.kind === 'event' ? args.kind : ''
      // 词面检索（也是语义不可用时的退路）。note 是可选的前置说明，会拼在 summary 最前面。
      const lexical = (note = '') => {
        const hits = searchNotes(query, env, limit, { expireDays, ...(kind ? { kind } : {}) })
        const prefix = note ? `${note}\n` : ''
        if (hits.length === 0) {
          return { hits: 0, via: 'lexical', summary: `${prefix}记忆本里没有和「${query}」相关的内容。` }
        }
        recordHits(hits.map((h) => h.note.id), env)
        const lines = hits.map((h, i) => `${i + 1}. ${h.note.id} ${oneLine(h.note)}`)
        return { hits: hits.length, via: 'lexical', summary: `${prefix}命中 ${hits.length} 条：\n${lines.join('\n')}` }
      }
      // 默认行为保持不变：只做词面检索
      if (args?.semantic !== true) return lexical()
      // 设置里把语义检索关了：尊重设置，直接走词面并说明
      if (cfg.semantic === 'off') return lexical('语义检索已在设置中关闭，已退回词面搜索')
      const semanticMinScore = Math.min(0.95, Math.max(0.3, Number(cfg.semanticMinScore) || 0.5))
      let semanticHits = null
      try {
        semanticHits = await recallSemantic(query, env, limit, {
          minCos: semanticMinScore,
          expireDays,
          ...(kind ? { kind } : {}),
        })
      } catch {
        semanticHits = null
      }
      // null = 模型不可用（没装/加载失败/超时）：退回词面，并明确告诉调用方
      if (semanticHits === null) return lexical('语义模型不可用，已退回词面搜索')
      // [] = 模型说没有足够相近的：这是有效结论，别硬塞词面结果
      if (semanticHits.length === 0) {
        return {
          hits: 0,
          via: 'semantic',
          summary: '没有足够相近的记忆，可用 semantic:false 再试词面搜',
        }
      }
      recordHits(semanticHits.map((h) => h.note.id), env)
      const lines = semanticHits.map(
        (h, i) => `${i + 1}. ${(Number(h.cos || 0) * 100).toFixed(1)}% ${h.note.id} ${oneLine(h.note)}`,
      )
      return {
        hits: semanticHits.length,
        via: 'semantic',
        summary: `语义命中 ${semanticHits.length} 条（余弦门槛 ${semanticMinScore}）：\n${lines.join('\n')}`,
      }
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
      const status = note.deleted ? '已作废' : note.supersededBy ? '已被新版本取代' : '正常'
      return {
        summary: `${note.text}\n\n标签：${(note.tags || []).join('/') || '无'} · 别名：${(note.aliases || []).join('/') || '无'} · 状态：${status}${relText}`,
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
    name: 'memo_update',
    description:
      '纠正一条记错的记忆。写入新版本，旧版本标记为「已被取代」（保留在库里但不参与检索）。\n\n' +
      '什么时候用：事实变了或当初记错了——「她学校记成了 A，其实是 B」「房租从 1800 涨到 2200」。\n' +
      '不要用来追加新信息，那是 memo_remember 的事。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要纠正的那条记忆 id' },
        text: { type: 'string', description: '新版本正文（不给就保留原文，只改标签）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：新标签' },
        aliases: { type: 'array', items: { type: 'string' }, description: '可选：新别名' },
        eTs: { type: 'number', description: '可选：新的事件时间' },
        dryRun: { type: 'boolean', description: 'true=只预览改动，不动数据' },
      },
      required: ['id'],
    },
    output: OUT,
    async execute(args) {
      const id = String(args?.id || '')
      if (!id) return { summary: 'id 不能空' }
      if (args?.dryRun === true) {
        const old = readNotes(env).find((n) => n.id === id)
        if (!old) return { summary: `找不到 ${id}` }
        return {
          dryRun: true,
          summary:
            `【预览，未改动】\n  现在：${old.text.slice(0, 80)}\n  改成：${String(args?.text || old.text).slice(0, 80)}\n\n` +
            `旧版本会标记为「已被取代」（不删，历史查得到）。确认后去掉 dryRun 再跑。`,
        }
      }
      backupNotes(env, 'update')
      const r = updateNote(
        id,
        { text: args?.text, tags: args?.tags, aliases: args?.aliases, eTs: args?.eTs },
        env,
      )
      if (!r) return { summary: `找不到 ${id}` }
      return {
        id: r.note.id,
        replaced: r.replaced,
        summary: `已更新：新版本 ${r.note.id}，旧版本 ${r.replaced} 标记为「已被取代」（还在库里，但不参与检索）`,
      }
    },
  })

  reg({
    name: 'memo_batch',
    description:
      '取一批待整理的记忆（配合 memo_merge 用）。这是「数据清洗」的入口：\n' +
      '记忆越攒越多之后，流水式写入的低密度条目会拖垮检索——把它们合并成可独立理解的事实，' +
      '实测能把检索准确率从 87% 拉到 100%。\n\n' +
      '典型流程：memo_batch 取 20 条 → 你自己改写合并 → memo_merge 写回 → 再取下一批。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        filter: {
          type: 'string',
          enum: ['persona', 'event', 'all'],
          description:
            'persona=生活池（event）里没有事件时间的常驻人设/关系事实（工程口径 fact 不在此列）；' +
            'event=带事件时间 eTs 的条目；all=全部',
        },
        limit: { type: 'number', description: '这批取几条，默认 20，最多 50' },
        offset: { type: 'number', description: '从第几条开始（分页用），默认 0' },
      },
    },
    output: OUT,
    async execute(args) {
      const filter = String(args?.filter || 'persona')
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20))
      const offset = Math.max(0, Number(args?.offset) || 0)
      const all = readNotes(env).filter((n) => !n.deleted && !n.supersededBy)
      // persona 要排除 fact 池：工程口径（「插件清理口径」这类）本来就没有事件日期，
      // 按「无 eTs」筛会把它们当成待清洗的人设混进来（实测 65 条里混了 33 条工程记忆）。
      // 人设 = 生活池里没有事件时间的那些。
      const pool =
        filter === 'persona'
          ? all.filter((n) => !n.eTs && noteKind(n) === 'event')
          : filter === 'event'
            ? all.filter((n) => n.eTs).sort((a, b) => a.eTs - b.eTs)
            : all
      const slice = pool.slice(offset, offset + limit)
      const lines = slice.map((n) => `${n.id} | ${(n.tags || []).join('/')} | ${n.text}`)
      return {
        count: slice.length,
        total: pool.length,
        remaining: Math.max(0, pool.length - offset - slice.length),
        summary:
          `共 ${pool.length} 条待整理（filter=${filter}），这批 ${slice.length} 条，还剩 ${Math.max(0, pool.length - offset - slice.length)} 条。\n` +
          `每行格式：id | 标签 | 正文\n\n` +
          (lines.join('\n') || '（这一批空了）') +
          `\n\n整理完用 memo_merge 写回：把同一件事的几条合并成一条，text 要能脱离对话独立看懂。`,
      }
    },
  })

  reg({
    name: 'memo_merge',
    description:
      '把若干条旧记忆合并成一条新记忆，旧条目移入回收站（可恢复）。\n\n' +
      '这是清洗数据的写回动作：先写新的、校验通过、才作废旧的不丢数据。\n' +
      'text 必须满足：一条一个事实、能脱离对话独立看懂、写清楚是谁。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '合并后的新事实' },
        ids: { type: 'array', items: { type: 'string' }, description: '被合并的旧记忆 id' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
        aliases: { type: 'array', items: { type: 'string' }, description: '可选：其它说法' },
        eTs: {
          type: 'number',
          description: '可选：事情发生时间（毫秒时间戳）；不给就取旧条目里最早的事件时间，再没有就从正文日期解析',
        },
        keep: { type: 'boolean', description: 'true=只写新条目不删旧的（默认删）' },
        dryRun: { type: 'boolean', description: 'true=只预览会写什么、会删什么，不动数据（批量操作前先跑这个）' },
      },
      required: ['text', 'ids'],
    },
    output: OUT,
    async execute(args) {
      const text = String(args?.text || '').trim()
      if (!text) return { summary: 'text 不能空' }
      const ids = Array.isArray(args?.ids) ? args.ids.map(String) : []
      if (!ids.length) return { summary: 'ids 不能空（要合并哪几条）' }

      const all = readNotes(env).filter((n) => !n.deleted && !n.supersededBy)
      const targets = ids.map((id) => all.find((n) => n.id === id)).filter(Boolean)
      if (targets.length !== ids.length) {
        const missing = ids.filter((id) => !all.some((n) => n.id === id))
        return { summary: `有 ${missing.length} 个 id 找不到：${missing.join(', ')}` }
      }

      // 没给 eTs 就从旧条目/正文里找最早的事件时间
      let eTs = Number(args?.eTs) || 0
      if (!eTs) {
        const fromOld = targets.map((n) => Number(n.eTs) || 0).filter(Boolean)
        eTs = fromOld.length ? Math.min(...fromOld) : 0
      }
      if (!eTs) eTs = eventDate(text) || 0

      if (args?.dryRun === true) {
        const lines = targets.map((n) => `  - ${n.id} ${n.text.slice(0, 40)}`)
        return {
          dryRun: true,
          summary:
            `【预览，未改动】将写入一条新记忆（${text.length} 字）：\n  ${text.slice(0, 80)}\n` +
            `将被移入回收站 ${targets.length} 条：\n${lines.join('\n')}\n\n确认无误后去掉 dryRun 再跑一次。`,
        }
      }

      // 写之前自动快照。出事了好回滚——今天三次事故都是手动 cp 才救回来的。
      backupNotes(env, 'merge')

      const r = mergeNotes(
        {
          text,
          ids,
          tags: args?.tags || targets.flatMap((n) => n.tags || []).slice(0, 6),
          aliases: args?.aliases || [],
          kind: targets.some((n) => noteKind(n) === 'event') ? 'event' : 'fact',
          eTs,
          keep: args?.keep === true,
        },
        env,
      )
      if (r?.error === 'duplicate') {
        return {
          ok: false,
          duplicate: true,
          id: r.note?.id,
          summary:
            `已有一条有效记忆内容相同（${r.note?.id}）：${String(r.note?.text || '').slice(0, 60)}\n` +
            `没有写入新条目，旧记忆也没有被改动。`,
        }
      }
      if (!r || r.error || !r.note) return { summary: '写入失败（旧记忆没有被改动）' }
      const created = r.note
      const retired = r.retired
      return {
        id: created.id,
        retired,
        summary: `已写入新记忆 ${created.id}（${text.length} 字）${retired ? `，${retired} 条旧记忆移入回收站` : ''}`,
      }
    },
  })

  reg({
    name: 'memo_conflicts',
    description:
      '找几乎在说同一件事的记忆对——用来发现重复和矛盾。只报高置信度（余弦 ≥0.90），\n' +
      '因为阈值放低会出来两千多对「同话题的两件真事」，噪音比信号多两个数量级。\n\n' +
      '发现之后：重复的用 memo_merge 合并，矛盾的用 memo_update 纠正。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        minCos: { type: 'number', description: '相似度门槛，默认 0.90，最低 0.8' },
        limit: { type: 'number', description: '最多返回几对，默认 10' },
      },
    },
    output: OUT,
    async execute(args) {
      const pairs = await findSimilarPairs(env, {
        minCos: Math.max(0.8, Math.min(0.99, Number(args?.minCos) || 0.9)),
      })
      if (pairs === null) return { summary: '向量缓存还没建好，先跑一次任何检索再试' }
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 10))
      const list = pairs.slice(0, limit)

      // 第二类检测：同主语 + 同属性 + 不同值，纯规则、不用模型。
      // 这补的是向量抓不到的那类——「房租 2200」vs「房租 1800」余弦可能只有 0.7，
      // 落在噪音区里出不来，但它们确实是同一个属性的两个值。
      let contra = null
      try {
        contra = findContradictions(env)
      } catch {
        contra = null
      }

      const lines = list.map(
        (p, i) =>
          `${i + 1}. ${(p.cos * 100).toFixed(1)}%\n   A ${p.a.id} ${p.a.text.slice(0, 60)}\n   B ${p.b.id} ${p.b.text.slice(0, 60)}`,
      )
      const parts = []
      if (list.length) {
        parts.push(`【近重复 · 相似度 ≥${Math.max(0.8, Number(args?.minCos) || 0.9)}】共 ${pairs.length} 对：\n${lines.join('\n')}`)
      }
      if (contra && contra.pairs?.length) {
        // 返回结构：{ key, gapDays, recent: 'update'|'conflict', subject, attr, kind, a:{id,text,value}, b:{...} }
        const cl = contra.pairs.slice(0, 8).map((c, i) => {
          const kind = c.recent === 'update' ? '时间隔得远，多半是后来变了' : '同期不同值，像真矛盾'
          return (
            `${i + 1}. ${c.subject}·${c.attr}：${c.a.value} ≠ ${c.b.value}（${kind}，相隔 ${c.gapDays} 天）\n` +
            `   ${c.a.id} ${c.a.text.slice(0, 45)}\n   ${c.b.id} ${c.b.text.slice(0, 45)}`
          )
        })
        parts.push(`【同属性不同值 · 纯规则检测】共 ${contra.pairs.length} 对（扫描 ${contra.scanned} 条、${contra.slots} 个槽位）：\n${cl.join('\n')}`)
      }
      if (!parts.length) return { pairs: 0, summary: '没发现重复，也没发现同属性的不同值。' }
      return {
        pairs: pairs.length,
        contradictions: contra?.pairs?.length || 0,
        summary:
          parts.join('\n\n') +
          `\n\n近重复：重复的用 memo_merge 合并、说法矛盾的用 memo_update 纠正。` +
          `\n同属性不同值：先看是不是「后来变了」（相隔久的多半是），确实变了就用 memo_update 更新旧那条。`,
      }
    },
  })

  reg({
    name: 'memo_doctor',
    description:
      '体检：条数、向量对齐、卡片、备份、报错、磁盘，一次看全。\n' +
      '什么时候用：怀疑记忆乱了、重启引擎后、或者批量操作前后。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      const all = readNotes(env)
      const live = all.filter((n) => !n.deleted && !n.supersededBy)
      const sup = all.filter((n) => n.supersededBy)
      const dead = all.filter((n) => n.deleted)
      const sem = semanticStatus(env)
      const bk = backupStatus(env)

      let cards = null
      try {
        cards = loadCards(env)
      } catch {
        cards = null
      }

      const issues = []

      // ⓪ 源数据体检。这是最该查的一项——向量、卡片坏了都能重建，源数据坏了不可恢复。
      const src = verifyNotes(env)
      if (src.error) issues.push(`源数据读不出来：${src.error}`)
      if (src.bad?.length) issues.push(`源数据有 ${src.bad.length} 行坏行（原文已隔离到 notes.jsonl.bad）`)
      if (src.dupIds?.length) issues.push(`id 重复 ${src.dupIds.length} 个：${src.dupIds.slice(0, 3).join(', ')}`)
      if (src.missingFields?.length) issues.push(`字段有问题 ${src.missingFields.length} 行`)
      const lock = notesLockStatus(env)
      if (lock?.locked && !lock.stale) issues.push(`写锁正被 PID ${lock.pid} 持有（可能有进程卡住）`)

      const cfgEarly = deps.config?.() || {}
      // ① 向量是否对齐（语义被关掉时不检查这个——关掉本来就不需要向量）
      if (cfgEarly.semantic !== 'off' && sem.ready && sem.cached !== live.length) {
        issues.push(`向量没对齐：已建 ${sem.cached} 条 / 有效 ${live.length} 条`)
      }
      // ② 备份新鲜度（超过 7 天算警告）
      if (!bk.latest) issues.push('还没有任何备份')
      else if (Date.now() - bk.latest.t > 7 * 86400000) issues.push('最近一次备份超过 7 天')

      // ③ 报错日志
      let errLine = '无'
      try {
        const log = fs.readFileSync(path.join(memoRoot(env), 'panel-error.log'), 'utf8')
        const lines = log.trim().split('\n').filter(Boolean)
        if (lines.length) {
          errLine = `${lines.length} 条（最后一条：${lines[lines.length - 1].slice(0, 60)}）`
          issues.push(`有 ${lines.length} 条面板报错`)
        }
      } catch {
        errLine = '无'
      }

      // ④ 磁盘
      let disk = '?'
      try {
        const dir = memoRoot(env)
        let total = 0
        for (const f of fs.readdirSync(dir)) {
          const p = path.join(dir, f)
          const st = fs.statSync(p)
          if (st.isFile()) total += st.size
        }
        disk = `${(total / 1048576).toFixed(1)} MB`
      } catch {
        disk = '?'
      }

      // ⑤ 历史遗留文件：改名/重构留下的，代码已经不再引用它们。
      // 只报告不删——数据目录里放的是用户的东西，删不删该由人决定。
      // 不进 issues：功能完全正常，扫出个 ⚠️ 只会让人以为记忆本坏了。
      let legacyLine = ''
      try {
        const dir = memoRoot(env)
        const LEGACY = [
          [/^graph\.png$/, '图谱 PNG'],
          [/^events-.+\.jsonl$/, '旧事件导出'],
          [/^STATE\.md$/, '旧状态文件'],
          [/^notes\.jsonl\.bak/, '手工备份'],
          [/^config\.json\.bak/, '旧配置副本'],
        ]
        let bytes = 0
        let count = 0
        for (const f of fs.readdirSync(dir)) {
          if (!LEGACY.some(([re]) => re.test(f))) continue
          try {
            const st = fs.statSync(path.join(dir, f))
            if (!st.isFile()) continue
            bytes += st.size
            count += 1
          } catch {
            /* 刚被删掉 */
          }
        }
        if (count) legacyLine = `\n  历史遗留 ${count} 个文件 · ${Math.max(1, Math.round(bytes / 1024))} KB（可手动删，不影响功能）`
      } catch {
        /* 扫不了就算了，这一项不影响体检结论 */
      }

      // 语义检索可以是「被用户关掉」而不是「没装」，这两种状态要说清楚——
      // 前者是省资源的选择，后者是功能没装好。
      const cfg = deps.config?.() || {}
      const semOff = cfg.semantic === 'off'

      const ok = issues.length === 0
      return {
        healthy: ok,
        live: live.length,
        summary:
          `【记忆本体检 · ${ok ? '✅ 正常' : `⚠️ ${issues.length} 个问题`}】\n` +
          `  有效 ${live.length} 条（被取代 ${sup.length} · 回收站 ${dead.length}）\n` +
          `  源数据 ${src.total ? `${src.ok}/${src.total} 行正常` : '读不出来'}${src.quarantined ? ` · 隔离区 ${src.quarantined} 行` : ''}\n` +
          `  向量 ${
            semOff
              ? '已关闭（config.semantic = off，只用词面检索）'
              : sem.ready
                ? `${sem.cached} 条 · ${sem.model}`
                : '未装模型（走词面检索）'
          }\n` +
          `  事件卡 ${cards ? `${cards.length} 张` : '未生成'}\n` +
          `  备份 ${bk.count} 份${bk.latest ? `，最近 ${new Date(bk.latest.t).toISOString().slice(0, 16).replace('T', ' ')}` : ''}\n` +
          `  报错 ${errLine}\n` +
          `  数据目录 ${disk}${legacyLine}\n` +
          (issues.length ? `\n需要处理：\n${issues.map((x) => `  · ${x}`).join('\n')}` : '\n没有发现问题。'),
      }
    },
  })

  reg({
    name: 'memo_candidates',
    description:
      '查看/处理「自动提取」产出的待归档候选。\n' +
      '开了 extract=api 之后，系统会把判断为「值得记」的内容先存成候选，等你确认才写进库——\n' +
      '这是刻意的：自动提取一定会出错，让人过一眼比事后清理便宜。\n\n' +
      '不带参数=列出待确认的；带 id + action=处理某一条（accept / reject）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '候选 id（不填就列出全部待确认的）' },
        action: { type: 'string', enum: ['accept', 'reject'], description: '对这条候选做什么' },
        limit: { type: 'number', description: '列出几条，默认 10' },
      },
    },
    output: OUT,
    async execute(args) {
      const id = String(args?.id || '')

      if (id && args?.action) {
        if (args.action === 'reject') {
          const r = setCandidateState(id, 'rejected', env)
          return { ok: Boolean(r), summary: r ? `已丢弃候选 ${id}` : `找不到候选 ${id}` }
        }
        const r = acceptCandidate(id, env)
        if (!r) return { ok: false, summary: `接受失败：候选不存在或已处理过` }
        if (r.ok === false) return { ok: false, summary: `接受失败：${r.error || '写入失败'}` }
        // update 分支返回 {note, replaced}，add 分支直接返回 note
        const note = r.note || r
        return {
          ok: true,
          summary: `已写进记忆库：${note.id}（${String(note.text || '').slice(0, 40)}）`,
        }
      }

      const all = readCandidates(env)
      const pending = all.filter((c) => c.state === 'pending')
      if (!pending.length) {
        return {
          pending: 0,
          summary:
            all.length === 0
              ? '还没有候选。自动提取要 config.extract 设成 host 或 api 才会工作（默认 off）。'
              : `没有待确认的候选（历史 ${all.length} 条：已接受 ${all.filter((c) => c.state === 'accepted').length} / 已丢弃 ${all.filter((c) => c.state === 'rejected').length}）`,
        }
      }
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 10))
      const lines = pending.slice(-limit).reverse().map((c, i) => {
        const cd = c.candidate || {}
        return `${i + 1}. ${c.id} [${cd.action}] ${String(cd.text || '').slice(0, 60)}\n   为什么：${c.why}${cd.targetId ? ` · 要更新 ${cd.targetId}` : ''}`
      })
      return {
        pending: pending.length,
        summary:
          `待确认 ${pending.length} 条（显示最近 ${Math.min(limit, pending.length)} 条）：\n${lines.join('\n')}\n\n` +
          `确认要记：memo_candidates id=<id> action=accept\n不要：memo_candidates id=<id> action=reject`,
      }
    },
  })

  reg({
    name: 'memo_export',
    description:
      '把记忆导出成一个可导入的备份文件（JSON，带校验）。\n' +
      '只包含 notes（全部记忆，含回收站/历史版本）与 edges（关系边）；config 仅作参考写入（已去掉 API Key），' +
      '恢复时不会覆盖本机配置。\n' +
      '和面板里的「导出成文本」不同：那个是给人读的，导不回来；这个能导回另一台机器恢复 notes/edges。\n' +
      '换设备、存档、或者改坏了之前留一手，都用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '可选：存到哪。不填就存到 Download/DSH-Go（可用 DSH_MEMO_EXPORT_DIR 改）' },
      },
    },
    output: OUT,
    async execute(args) {
      try {
        // 从包内的 scripts/ 加载，不能写 ../../scripts/：
        // 仓库布局下它指向仓库根，npm 安装下会解析到 node_modules/scripts/（不存在），
        // 于是「从 npm 装」的用户一点导出就失败。这里是唯一必须跟着包走的地方。
        const { exportBackup } = await import('../scripts/backup-export.mjs')
        const out =
          String(args?.path || '').trim() ||
          path.join(exportDir(env), `memo-backup-${new Date().toISOString().slice(0, 10)}.json`)
        const r = exportBackup(out, env)
        return {
          path: r.path,
          summary:
            `已导出 ${r.counts.notes} 条记忆 / ${r.counts.edges} 条关系（${(r.bytes / 1024).toFixed(0)} KB）\n` +
            `→ ${r.path}\n恢复用包内的 scripts/backup-import.mjs（仓库里也可用根目录 scripts/ 的同名壳）`,
        }
      } catch (e) {
        return { error: String(e?.message || e), summary: `导出失败：${e?.message || e}` }
      }
    },
  })

  reg({
    name: 'memo_list',
    description: '看记忆本的目录（条数 + 最近的一批），不需要关键词时用它。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      const total = rebuildIndex(env)
      const all = readNotes(env).filter((n) => !n.deleted && !n.supersededBy)
      const recent = all.slice(-12).reverse().map((n) => `- ${n.id} ${n.text.slice(0, 60)}`)
      const c = deps.config?.() || {}
      // 语义检索状态：用户最常问的就是「模型到底有没有在跑」，直接报出来。
      const sem = semanticStatus(env)
      const semLine = !sem.ready
        ? '语义检索：未装模型（走词面检索，功能不降级）'
        : `语义检索：${sem.model} ${sem.dim} 维 · 已建库 ${sem.cached} 条${sem.cached < total ? '（有新记忆待补）' : ''}`
      return {
        total,
        summary: `记忆本共 ${total} 条，存在 ${memoRoot(env)}\n自动注入：${c.autoInject ? '开' : '关'} · 每轮 ${c.recallLimit} 条 / ${c.injectBudget} 字 · 淡忘 ${c.expireDays || '不'}（设置：记忆本面板 → 整理 → 全部设置）\n${semLine}\n${recent.join('\n') || '（还空着）'}`,
      }
    },
  })
}
