// 索引层：把 notes.jsonl 装进 SQLite（Node 24 内置 node:sqlite，零依赖）。
//
// 设计原则：
//   · notes.jsonl / edges.jsonl 是**真源**，本文件里的库只是可重建的缓存（删了 35ms 重建）
//   · 中文检索不用 FTS5 自带分词（它按整段切，中文全废），而是先把正文切成 2-gram 再入库，
//     查询也切 2-gram 并用 OR 连起来（FTS5 默认 AND，会漏"插件清理"这种换序）
//   · 主题与分组来自 topics.json（可手改），不进代码
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { memoRoot, memoFile, readNotes, tokens } from './store.js'

const TOPIC_DEFAULTS = {
  version: 1,
  topics: [
    {
      id: 'tavern',
      title: '酒馆',
      tags: ['酒馆'],
      groups: {
        数据: '私有目录|备份|恢复|路径|manifest|目录',
        渲染: '渲染|崩溃|气泡|HTML|开场白|视觉小说|卡崩',
        筛选: '筛选|保留|删除|重复|角色卡',
        工具: '工具|汉化|网关|chub|润色|翻译',
      },
    },
    {
      id: 'plugin',
      title: '插件与界面',
      tags: ['插件', '界面', '限制'],
      groups: {
        清理: '清理|卸载|删除|备份|bundle',
        汉化: '汉化|中文|名称|描述',
        入口: '入口|设置|界面|面板',
      },
    },
    {
      id: 'model',
      title: '模型与破甲',
      tags: ['模型', '破甲'],
      groups: {
        选型: '模型|版本|清单|旗舰|快照',
        思考: '思考|推理|off|PI_AI|中断',
        破甲: '破甲|purge|注入|世界书',
      },
    },
    {
      id: 'env',
      title: '环境与网络',
      tags: ['环境', '网络', '存储', '伙伴'],
      groups: {
        网络: '梯子|DNS|代理|VPN|断连|报错',
        设备: 'arm64|proot|内存|锁屏|省电|Node',
        存储: '存储|路径|私有目录|sessions',
      },
    },
    {
      id: 'pref',
      title: '偏好与口径',
      tags: ['偏好', '口径', '风险', '安全'],
      groups: {
        工作方式: '实测|验证|备份|确认|回收站',
        内容规范: '命名|中文|风格|敏感|网关',
      },
    },
  ],
}

/** 主题定义：优先用数据目录里那份（可手改），没有就落一份默认的。 */
export function ensureTopics(env) {
  const file = memoFile('topics.json', env)
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(parsed?.topics) && parsed.topics.length > 0) return parsed
    } catch {
      /* 坏文件回落默认 */
    }
  }
  fs.mkdirSync(memoRoot(env), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(TOPIC_DEFAULTS, null, 2) + '\n')
  return TOPIC_DEFAULTS
}

const dbPath = (env) => memoFile('index.sqlite', env)
const edgesPath = (env) => memoFile('edges.jsonl', env)
const SCHEMA_VERSION = '2'

function openDb(env) {
  fs.mkdirSync(memoRoot(env), { recursive: true })
  const db = new DatabaseSync(dbPath(env))
  db.exec(`
    create table if not exists notes(id text primary key, ts integer, text text, tags text, aliases text, deleted integer, superseded integer default 0);
    create table if not exists note_topic(note_id text, topic text, grp text);
    create table if not exists edges(src text, dst text, rel text, note text);
    create table if not exists meta(k text primary key, v text);
    create virtual table if not exists fts using fts5(id unindexed, tok, tokenize='unicode61');
  `)
  // 老库升级：index.sqlite 是可重建缓存，缺列就补上，不必删库。
  const cols = db.prepare('pragma table_info(notes)').all().map((c) => c.name)
  if (!cols.includes('superseded')) db.exec('alter table notes add column superseded integer default 0')
  return db
}

function stamp(env) {
  // 两个真源文件的大小 + mtime：任一变了就重建。stamp0 定义在下面（函数声明会提升）。
  return `${stamp0(memoFile('notes.jsonl', env))}|${stamp0(edgesPath(env))}`
}
function stamp0(p) {
  try {
    const s = fs.statSync(p)
    return `${s.size}:${Math.floor(s.mtimeMs)}`
  } catch {
    return '0:0'
  }
}

function groupOf(text, groups) {
  for (const [grp, pattern] of Object.entries(groups || {})) {
    if (new RegExp(pattern).test(text)) return grp
  }
  return '其他'
}

function topicOf(note, topics) {
  const tags = note.tags || []
  for (const t of topics) {
    if ((t.tags || []).some((tag) => tags.includes(tag))) return t
  }
  return undefined
}

/** 索引过期就重建（判定依据：两个真源文件的大小+mtime）。 */
export function rebuild(env, { force = false } = {}) {
  const topics = ensureTopics(env)
  const db = openDb(env)
  try {
    const want = stamp(env)
    const got = db.prepare('select v from meta where k = ?').get('stamp')?.v
    const schema = db.prepare('select v from meta where k = ?').get('schema')?.v
    if (!force && got === want && schema === SCHEMA_VERSION) return { rebuilt: false }

    db.exec('delete from notes; delete from note_topic; delete from edges; delete from fts;')
    const insNote = db.prepare('insert into notes(id, ts, text, tags, aliases, deleted, superseded) values (?, ?, ?, ?, ?, ?, ?)')
    const insFts = db.prepare('insert into fts(id, tok) values (?, ?)')
    const insTopic = db.prepare('insert into note_topic(note_id, topic, grp) values (?, ?, ?)')

    let count = 0
    db.exec('begin')
    for (const note of readNotes(env)) {
      insNote.run(note.id, Number(note.ts) || 0, note.text || '', (note.tags || []).join(','), (note.aliases || []).join(' '), note.deleted ? 1 : 0, note.supersededBy ? 1 : 0)
      insFts.run(note.id, [...tokens(`${note.text} ${(note.tags || []).join(' ')} ${(note.aliases || []).join(' ')}`)].join(' '))
      const t = topicOf(note, topics.topics)
      if (t) insTopic.run(note.id, t.id, groupOf(note.text || '', t.groups))
      count += 1
    }

    let edgeCount = 0
    if (fs.existsSync(edgesPath(env))) {
      const insEdge = db.prepare('insert into edges(src, dst, rel, note) values (?, ?, ?, ?)')
      for (const line of fs.readFileSync(edgesPath(env), 'utf8').split('\n')) {
        const s = line.trim()
        if (!s) continue
        try {
          const e = JSON.parse(s)
          if (!e.src || !e.dst || !e.rel) continue
          insEdge.run(e.src, e.dst, e.rel, e.note || '')
          edgeCount += 1
        } catch {
          /* 坏行跳过 */
        }
      }
    }
    db.exec('commit')
    db.prepare('insert or replace into meta(k, v) values (?, ?)').run('stamp', want)
    db.prepare('insert or replace into meta(k, v) values (?, ?)').run('schema', SCHEMA_VERSION)
    return { rebuilt: true, notes: count, edges: edgeCount }
  } finally {
    db.close()
  }
}

/** 主题目录（L0）：每个主题多少条、最后一笔什么时候。 */
export function catalog(env) {
  rebuild(env)
  const topics = ensureTopics(env)
  const db = openDb(env)
  try {
    const rows = db.prepare(`
      select t.topic as id, count(*) as n, max(o.ts) as last
      from note_topic t join notes o on o.id = t.note_id
      where o.deleted = 0 and o.superseded = 0 group by t.topic order by n desc
    `).all()
    const byId = new Map(topics.topics.map((t) => [t.id, t]))
    return rows.map((r) => ({
      id: r.id,
      title: byId.get(r.id)?.title || r.id,
      count: r.n,
      last: r.last ? new Date(r.last).toISOString().slice(0, 10) : '',
    }))
  } finally {
    db.close()
  }
}

/** 主题摘要（L1）：按分组给条目，每条一行。 */
export function topicPack(topicId, env, budget = 700) {
  rebuild(env)
  const db = openDb(env)
  try {
    const rows = db.prepare(`
      select o.id, o.ts, o.text, o.tags, t.grp
      from note_topic t join notes o on o.id = t.note_id
      where t.topic = ? and o.deleted = 0 and o.superseded = 0
      order by t.grp, o.ts desc
    `).all(topicId)
    if (rows.length === 0) return null
    const groups = new Map()
    for (const r of rows) {
      if (!groups.has(r.grp)) groups.set(r.grp, [])
      groups.get(r.grp).push(r)
    }
    let used = 0
    const out = []
    for (const [grp, items] of groups) {
      const lines = []
      for (const it of items) {
        const line = `- ${clip(it.text, 60)} (${it.id.slice(-6)})`
        if (used + line.length > budget) break
        used += line.length
        lines.push(line)
      }
      if (lines.length) out.push(`【${grp}】\n${lines.join('\n')}`)
    }
    return { topic: topicId, total: rows.length, text: out.join('\n') }
  } finally {
    db.close()
  }
}

/** 全文检索（FTS5 + 2-gram 预分词，OR 语义）。 */
export function searchFts(query, env, limit = 5) {
  rebuild(env)
  const toks = [...tokens(query)]
  if (toks.length === 0) return []
  const match = toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
  const db = openDb(env)
  try {
    return db.prepare(`
      select o.id, o.ts, o.text, bm25(fts) as score
      from fts join notes o on o.id = fts.id
      where fts match ? and o.deleted = 0 and o.superseded = 0
      order by score limit ?
    `).all(match, limit)
  } catch {
    return []
  } finally {
    db.close()
  }
}

/** 1 跳邻居：两个方向都算。 */
export function neighbors(noteId, env) {
  rebuild(env)
  const db = openDb(env)
  try {
    return db.prepare(`
      select src, dst, rel, note from edges where src = ? or dst = ?
    `).all(noteId, noteId)
  } finally {
    db.close()
  }
}

/** 建一条边（只允许几种关系，避免长成垃圾图）。 */
export const RELS = ['depends', 'conflicts', 'refines', 'synonym', 'same-topic']

export function link(src, dst, rel, note, env) {
  if (!src || !dst || !RELS.includes(rel)) return null
  // 同一条边重复建没有意义（v0.10.0 首次铺边时踩到过：同一对记忆出现两条 depends）
  if (fs.existsSync(edgesPath(env))) {
    for (const line of fs.readFileSync(edgesPath(env), 'utf8').split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        const e = JSON.parse(s)
        if (e.src === src && e.dst === dst && e.rel === rel) return { ...e, duplicate: true }
      } catch {
        /* 坏行忽略 */
      }
    }
  }
  fs.mkdirSync(memoRoot(env), { recursive: true })
  const line = JSON.stringify({ src, dst, rel, note: clip(note || '', 120), ts: Date.now() })
  fs.appendFileSync(edgesPath(env), line + '\n')
  return { src, dst, rel }
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
