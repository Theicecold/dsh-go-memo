// 存储 + 检索：全部是纯文本，没有数据库、没有向量、没有依赖。
//  ├─ notes.jsonl  一行一条记忆（唯一的真源，手改也认）
//  └─ INDEX.md     自动生成的目录，给人看也给模型看
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  withFileLock,
  parseNoteLines,
  appendQuarantine,
  verifyNotesFile,
  lockStatus,
} from './integrity.mjs'

/** 记忆本放哪：默认 $DSH_HOME/memo，跟其它插件数据同级，卸载插件也不会丢。 */
/**
 * 导出目录：手机上用 Download/DSH-Go，别的机器用 ~/Downloads/DSH-Go。
 * 想换地方设环境变量 DSH_MEMO_EXPORT_DIR（别人的手机存储路径不一定叫 /sdcard）。
 */
export function exportDir(env = process.env) {
  const custom = String(env?.DSH_MEMO_EXPORT_DIR || '').trim()
  if (custom) return custom
  try {
    if (fs.existsSync('/sdcard/Download')) return '/sdcard/Download/DSH-Go'
  } catch {
    /* 非 Android 环境：走下面的兜底 */
  }
  return path.join(os.homedir(), 'Downloads', 'DSH-Go')
}

export function memoRoot(env = process.env) {
  const home = env.DSH_HOME || path.join(env.HOME || '/root', '.dsh')
  return path.join(home, 'memo')
}

export function memoFile(name, env) {
  return path.join(memoRoot(env), name)
}

/** 一条记忆是否还在“有效”状态：未作废、未被新版本取代。 */
export function isLiveNote(note) {
  return Boolean(note && !note.deleted && !note.supersededBy)
}

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

/** 小文件原子写：写同目录临时文件再 rename，避免读方看到半截内容。 */
function writeTextAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  fs.writeFileSync(tmp, body)
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

/** 写锁文件跟 notes.jsonl 同目录：换数据目录不会串锁，删目录也不会留下一把无主的锁。 */
function lockFile(env) {
  return memoFile('notes.jsonl.lock', env)
}

/** 坏行隔离区。名字挂在源文件后面，一眼能看出它属于谁。 */
function badFile(env) {
  return memoFile('notes.jsonl.bad', env)
}

/** 告警一律进 stderr：不能打断主流程，但也不能让写失败悄无声息。 */
function warn(msg) {
  try {
    process.stderr.write(`${msg}\n`)
  } catch {
    /* stderr 都写不了就算了 */
  }
}

/**
 * 目录 fsync：rename 只保证「文件名换过去」的顺序，掉电时目录项本身也可能丢。
 * 手机上这条路径不是每次都能成功（proot 下目录 fsync 可能返回 EISDIR），
 * 所以做成尽力而为 —— 拿不到就退回原来的可靠性，至少不会因为这一步把写入搞失败。
 */
function fsyncDir(dir) {
  let fd = -1
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch {
    /* 尽力而为 */
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/** 追加一行并 fsync。断电前落盘才算「记住了」—— 记忆丢了比写慢一点严重。 */
function appendLine(file, line) {
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, line)
    try {
      fs.fsyncSync(fd)
    } catch {
      /* 某些文件系统不支持 fsync，退回普通写 */
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 读全部记忆，并顺带处理坏行。
 *
 * 跟改造前的区别只有一点：坏行不再「静默跳过」。
 * 原来 try/catch 一吞，用户永远不知道文件里坏了几行 —— 今天 memo_doctor 发现
 * 「向量 346 / 有效 344」这种不一致就是这么来的：源数据少了，派生数据却按旧的算。
 * 现在坏行会被复制进 notes.jsonl.bad（去重、封顶），读取返回好行，坏行留给 verifyNotes 报。
 *
 * 返回值：
 *   notes      能用的记忆（text 是字符串）——就是原来 readNotes 的结果
 *   bad        本次读到的坏行 [{ line, raw, reason }]
 *   missing    字段可疑的行（能读，但不进隔离区）
 *   quarantined 隔离区里目前累计多少条（不是本次新增）
 *   error      读文件本身的错误（ENOENT 不算）
 */
export function readNotesDetailed(env) {
  const file = memoFile('notes.jsonl', env)
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    // 文件还不存在是正常的（第一次用），别当错误
    return { notes: [], bad: [], missing: [], quarantined: 0, error: e.code === 'ENOENT' ? null : e.message }
  }
  const parsed = parseNoteLines(raw)
  if (parsed.bad.length) appendQuarantine(badFile(env), parsed.bad)
  let quarantined = 0
  try {
    quarantined = fs
      .readFileSync(badFile(env), 'utf8')
      .split('\n')
      .filter((x) => x.trim()).length
  } catch {
    quarantined = 0
  }
  return { notes: parsed.notes, bad: parsed.bad, missing: parsed.missing, quarantined, error: null }
}

/** 读全部记忆。坏行不再静默丢弃，而是进隔离区（见 readNotesDetailed）。 */
export function readNotes(env) {
  return readNotesDetailed(env).notes
}

/**
 * 源数据体检：只读，不隔离、不修任何东西。
 *
 * 为什么必须存在：memo_doctor 原来只能发现「派生数据（向量）和有效条数不一致」，
 * 它靠的是 readNotes 之后数出来的条数 —— 源文件本身坏了几行、id 重了几条，
 * 读的时候就被滤掉了，报告里根本看不见。向量对齐检查因此会把「源数据坏了」
 * 误报成「向量没建好」，修错方向。
 *
 * 最坏情况（文件读不了、代码抛了）返回空结果 + error，绝不打断体检主流程。
 */
export function verifyNotes(env = process.env) {
  try {
    return verifyNotesFile({ file: memoFile('notes.jsonl', env), badFile: badFile(env) })
  } catch (e) {
    return {
      total: 0,
      ok: 0,
      bad: [],
      dupIds: [],
      dupIdDetail: [],
      missingFields: [],
      quarantined: 0,
      error: String(e?.message || e),
    }
  }
}

/** 当前有没有进程正在写（锁的状态）。给体检用，只读。 */
export function notesLockStatus(env = process.env) {
  try {
    return lockStatus(lockFile(env))
  } catch (e) {
    return { locked: false, stale: false, holder: '', at: 0, pid: 0, error: String(e?.message || e) }
  }
}

/**
 * 追加一条。返回落盘后的记录。
 *
 * 两道护栏：
 *   · 同一条内容（忽略空白与大小写）已经在库里且没作废 → 不重复写，返回已有那条并标 duplicate，
 *     免得「记住这个」被说两次就在库里堆两条一样的。
 *   · 单条正文上限 2000 字，超出截断（记忆本该是短句集合，不是文档仓库）。
 *
 * 并发：判重（读）+ 追加（写）是典型的 read-modify-write。两个进程同时 addNote，
 * 都读到「库里没有」→ 都追加 → 重复。所以整段进锁。
 * 抢不到锁时的降级：追加本身是 O_APPEND 单次 write，不会互相覆盖（丢的只是判重的严格性），
 * 所以降级成无锁追加而不是报错 —— 抢锁失败不该变成「用户说的话没记住」。
 */
export function addNote({ text, tags = [], aliases = [], session = '', evidence = '', kind = '', force = false, eTs = 0 }, env) {
  const dir = memoRoot(env)
  ensure(dir)
  const body = String(text || '').trim().slice(0, MAX_NOTE_CHARS)
  if (!body) return null

  const write = () => {
    const key = normalize(body)
    // force：跳过判重。蒸馏/批量导入时必须用它——旧条目还没删掉，
    // 判重会把新写入的挡回去（返回 duplicate:true），调用方若按「返回非空=成功」
    // 判断就会以为写进去了，接着旧条目被移入回收站，这条就彻底丢了。实测踩过。
    const existing = force ? null : readNotes(env).find((n) => !n.deleted && normalize(n.text) === key)
    if (existing) return { ...existing, duplicate: true }

    const now = Date.now()
    const cleanTags = (Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
    // 分池结果直接落盘：显式 kind 优先，否则按来源标签推断。
    // 不再看 evidence——它只是出处标注，带 evidence 的工程条目不是对话流水。
    const finalKind = kind === 'fact' || kind === 'event' ? kind : noteKind({ tags: cleanTags })
    const note = {
      id: `m_${now}_${Math.random().toString(36).slice(2, 7)}`,
      ts: now,
      text: body,
      ...(evidence ? { evidence: String(evidence).slice(0, 200) } : {}),
      kind: finalKind,
      // eTs：事情实际发生的时间（毫秒）。和 ts（写入时间）分开存——
      // 蒸馏之后 ts 全是「今天」，时间线就废了；eTs 从正文日期抽出来才排得对。
      ...(Number(eTs) > 0 ? { eTs: Number(eTs) } : {}),
      tags: cleanTags,
      // aliases：同一件事的其它说法（「清理/精简/剔除」）。写记忆时顺手补，检索时一起匹配。
      aliases: (Array.isArray(aliases) ? aliases : [])
        .map((a) => String(a).trim().slice(0, 60))
        .filter(Boolean)
        .slice(0, 8),
      session: session || '',
      deleted: false,
    }
    appendLine(memoFile('notes.jsonl', env), JSON.stringify(note) + '\n')
    // 追加写入也刷新备份：以前只有整文件重写才备份，纯追加的库会让体检报
    // 「最近一次备份超过 7 天」。backupNotes 自带分钟级去重，不会每条都写一份。
    backupNotes(env, 'append')
    rebuildIndex(env)
    return note
  }

  try {
    return withFileLock(lockFile(env), write)
  } catch (e) {
    // 锁文件都建不出来（权限/磁盘/超时）时，追加本身仍可能成功：先试，别丢记忆
    warn(`[memo] addNote 拿不到写锁（${e?.message || e}），降级为无锁追加`)
    return write()
  }
}

/** 单条记忆的正文上限。 */
export const MAX_NOTE_CHARS = 2000

/** 判重用的归一化：去掉所有空白、统一大小写、去掉句末标点差异。 */
export function normalize(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[。！？!?.,，、；;：:]+$/g, '')
    .toLowerCase()
}

/**
 * 软删除（保留原文，只打标记），可 restore。
 *
 * 并发：readNotes → 改一条 → writeAll 会整文件重写。不拿锁的话，另一个进程这期间
 * 追加的新记忆会被这次重写直接覆盖掉（丢更新）。所以「读—改—写」整段进锁：
 * 锁必须在读之前拿，不能只锁 writeAll —— 那时已经读到了旧快照，锁了也救不回覆盖。
 */
export function setDeleted(id, deleted, env) {
  const apply = () => {
    const all = readNotes(env)
    let hit = null
    for (const n of all) {
      if (n.id === id) {
        n.deleted = !!deleted
        hit = n
      }
    }
    if (!hit) return null
    if (!writeAll(all, env)) return null // 锁超时/写失败：返回 null，别假装成功
    rebuildIndex(env)
    return hit
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] setDeleted 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 常驻（置顶）一条记忆：每轮都会带给模型，不用等检索命中。
 *
 * 只允许作用于有效记忆（未作废、未被取代）——回收站和历史版本钉了也不会被注入，
 * 与其留下一个让人困惑的标记，不如直接拒绝。
 * 和 updateNote 的区别：这是分类/展示上的状态，不是事实变更，所以原地改字段，
 * 不写新版本，也不碰 uid/evidence/session/kind 等任何其它字段。
 */
export function pinNote(id, pinned, env) {
  const apply = () => {
    const all = readNotes(env)
    const note = all.find((n) => n.id === id)
    if (!isLiveNote(note)) return null
    const next = Boolean(pinned)
    if (note.pinned === next) return note
    note.pinned = next
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return note
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] pinNote 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 自动备份：把 notes.jsonl 存一份带时间戳的快照。
 *
 * 为什么需要：今天出过三次事故，每次都是手动 `cp` 了一份才敢回滚。
 * 那次运气好，下次不一定。自动备份是「事故」和「灾难」之间的那道闸。
 *
 * 策略：保留最近 10 份，超出的删最旧的。notes.jsonl 现在 176KB，
 * 10 份也就 1.8MB，手机上完全可以接受。
 *
 * 同一分钟内重复调用只做一次——批量操作时每条都备份会写一堆一样的文件。
 */
export function backupNotes(env = process.env, reason = 'auto', unique = false) {
  const dir = memoRoot(env)
  const src = memoFile('notes.jsonl', env)
  if (!fs.existsSync(src)) return null
  const bdir = path.join(dir, 'backups')
  try {
    fs.mkdirSync(bdir, { recursive: true })
    const now = new Date()
    const p = (x) => String(x).padStart(2, '0')
    const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
    const suffix = unique ? `-${String(Date.now()).slice(-6)}-${Math.random().toString(36).slice(2, 6)}` : ''
    const dest = path.join(bdir, `notes-${stamp}-${String(reason).slice(0, 12)}${suffix}.jsonl`)
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest // 这一分钟已经备过
    fs.copyFileSync(src, dest)

    // 轮换要区分普通快照和安全快照：
    //   · 普通日常快照保留最近 10 份；
    //   · purge（彻底删除前）和 preimport（导入覆盖前）是「后悔药」，
    //     绝不能跟着普通轮换被误删，单独保留最近 20 份。
    const files = fs
      .readdirSync(bdir)
      .filter((f) => f.startsWith('notes-') && f.endsWith('.jsonl'))
      .map((f) => ({ f, t: fs.statSync(path.join(bdir, f)).mtimeMs }))
    const isSafety = (f) => /-purge(?:-|\.)/.test(f) || /-preimport(?:-|\.)/.test(f)
    const regular = files.filter((x) => !isSafety(x.f)).sort((a, b) => b.t - a.t)
    const safety = files.filter((x) => isSafety(x.f)).sort((a, b) => b.t - a.t)
    for (const old of [...regular.slice(10), ...safety.slice(20)]) {
      try {
        fs.unlinkSync(path.join(bdir, old.f))
      } catch {
        /* 删不掉就算了，不阻断主流程 */
      }
    }
    return dest
  } catch {
    return null // 备份失败绝不阻断写入
  }
}

/**
 * 搜索历史：记下用户问过什么。
 *
 * 为什么需要：记忆库的价值一半在「回顾」。用户想「上次我是不是问过这个」，
 * 现在没有任何痕迹，只能重新想措辞。存最近 30 条，超过就丢最旧的。
 *
 * 存成独立小文件（search-history.json），不混进 notes.jsonl——
 * 搜索词不是记忆，不该占用检索、不该进向量、不该被导出成「事实」。
 */
export function recordSearch(query, env = process.env) {
  const q = String(query || '').trim().slice(0, 80)
  if (q.length < 2) return
  const file = path.join(memoRoot(env), 'search-history.json')
  let list = []
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8')) || []
    if (!Array.isArray(list)) list = []
  } catch {
    list = []
  }
  // 去重（同一个词只留最近一次）+ 只留最近 30 个
  const next = [{ q, t: Date.now() }, ...list.filter((x) => x && x.q !== q)].slice(0, 30)
  try {
    writeTextAtomic(file, JSON.stringify(next) + '\n')
  } catch {
    /* 写不进去不影响搜索本身 */
  }
}

/** 清空搜索历史。面板那个「清空历史」按钮该调这个，而不是自己去写文件。 */
export function clearSearchHistory(env = process.env) {
  try {
    writeTextAtomic(path.join(memoRoot(env), 'search-history.json'), '[]\n')
    return true
  } catch {
    return false
  }
}

/** 最近 N 个搜索词（字符串数组，最近的在前）。 */
export function readSearchHistory(env = process.env, limit = 5) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(memoRoot(env), 'search-history.json'), 'utf8'))
    if (!Array.isArray(list)) return []
    return list
      .filter((x) => x && typeof x.q === 'string')
      .slice(0, Math.max(1, Number(limit) || 5))
      .map((x) => x.q)
  } catch {
    return []
  }
}

/** 最近一次备份的时间和份数，给 memo_doctor 用。 */
export function backupStatus(env = process.env) {
  const bdir = path.join(memoRoot(env), 'backups')
  try {
    const files = fs
      .readdirSync(bdir)
      .filter((f) => f.startsWith('notes-') && f.endsWith('.jsonl'))
      .map((f) => ({ f, t: fs.statSync(path.join(bdir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    return { count: files.length, latest: files[0] || null }
  } catch {
    return { count: 0, latest: null }
  }
}

/**
 * 更新一条记忆：写一条新的，把旧的标记为「已被取代」（supersededBy）。
 *
 * 为什么需要它：原来只有「加」和「删」两个动作。要纠正一条错记忆（比如学校记错了），
 * 只能再加一条新的——旧的还在库里，检索时两条都会出来，用户永远不知道哪个是真的。
 * 记忆系统真正的难点不是「记住」，是「改主意」。
 *
 * 和「删」的区别：
 *   · 删（setDeleted）→ 进回收站，是人主动作废
 *   · 取代（supersededBy）→ 留在库里但检索不返回，是事实演进了
 * 历史版本留着，是为了「她以前在哪个学校」这种问题还查得到。
 */
export function updateNote(id, patch = {}, env) {
  const apply = () => {
    const all = readNotes(env)
    let old = all.find((n) => n.id === id)
    if (!old || old.deleted) return null
    // 传进来的可能是历史版本 id：沿着取代链走到当前版本再改，别让两个版本同时有效。
    const seen = new Set()
    while (old?.supersededBy) {
      if (seen.has(old.id)) return null
      seen.add(old.id)
      const next = all.find((n) => n.id === old.supersededBy)
      if (!next || next.deleted) return null
      old = next
    }
    const body = String(patch.text ?? old.text ?? '').trim().slice(0, MAX_NOTE_CHARS)
    if (!body) return null
    const now = Date.now()
    // 写新版 + 给旧版打 supersededBy 放在同一次原子重写里：
    // 中途失败不会留下“两条都有效”的分叉；evidence/session 等出处字段原样保留。
    const created = {
      ...old,
      id: `m_${now}_${Math.random().toString(36).slice(2, 7)}`,
      ts: now,
      text: body,
      tags: (Array.isArray(patch.tags) ? patch.tags : old.tags || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8),
      aliases: (Array.isArray(patch.aliases) ? patch.aliases : old.aliases || []).map((a) => String(a).trim().slice(0, 60)).filter(Boolean).slice(0, 8),
      ...(patch.evidence !== undefined ? { evidence: String(patch.evidence || '').slice(0, 200) } : {}),
      ...(patch.session !== undefined ? { session: String(patch.session || '') } : {}),
      ...(patch.kind === 'fact' || patch.kind === 'event' ? { kind: patch.kind } : {}),
      ...(Number(patch.eTs ?? old.eTs) > 0 ? { eTs: Number(patch.eTs ?? old.eTs) } : {}),
      deleted: false,
    }
    delete created.supersededBy
    delete created.supersededAt
    old.supersededBy = created.id
    old.supersededAt = now
    all.push(created)
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { note: created, replaced: old.id }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] updateNote 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 合并若干条记忆成一条新记录，旧条目在**同一次**原子重写里移入回收站。
 * 之前工具层先 addNote 再逐条 setDeleted：任意一步拿不到锁/写失败就留下
 * “新条目已生效、旧条目还没退休”的半成品，返回值里的 retired 甚至没检查 setDeleted 的结果。
 */
export function mergeNotes({ text, ids, tags = [], aliases = [], kind = '', eTs = 0, keep = false }, env) {
  const wanted = Array.isArray(ids) ? [...new Set(ids.map(String))] : []
  if (!wanted.length) return null
  const body = String(text || '').trim().slice(0, MAX_NOTE_CHARS)
  if (!body) return null
  const apply = () => {
    const all = readNotes(env)
    const targets = wanted.map((id) => all.find((n) => n.id === id && !n.deleted && !n.supersededBy))
    if (targets.some((n) => !n)) return { error: 'missing', note: null, retired: 0 }
    // 新文本如果和已有有效条目同名（忽略空白/大小写/句末标点），不要制造两条 live。
    // 与 addNote 的判重语义一致：命中任何一条 live 就返回 duplicate，不写也不动旧条目。
    const key = normalize(body)
    const duplicate = all.find((n) => isLiveNote(n) && normalize(n.text) === key)
    if (duplicate) return { error: 'duplicate', duplicate: true, note: duplicate, retired: 0 }
    const now = Date.now()
    const cleanTags = (Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
    // 出处不能因为合并就丢：多条来源去重后用全角分号拼起来。
    const uniqJoin = (field) =>
      [...new Set(targets.map((n) => String(n[field] || '').trim()).filter(Boolean))].join('；')
    const evidence = uniqJoin('evidence')
    const session = uniqJoin('session')
    // 显式 kind 优先；否则沿用目标条目的池（任一 event 即 event），再按标签兜底。
    const finalKind =
      kind === 'fact' || kind === 'event'
        ? kind
        : targets.some((n) => noteKind(n) === 'event') || noteKind({ tags: cleanTags }) === 'event'
          ? 'event'
          : 'fact'
    const created = {
      id: `m_${now}_${Math.random().toString(36).slice(2, 7)}`,
      ts: now,
      text: body,
      kind: finalKind,
      ...(evidence ? { evidence } : {}),
      ...(session ? { session } : {}),
      ...(Number(eTs) > 0 ? { eTs: Number(eTs) } : {}),
      tags: cleanTags,
      aliases: (Array.isArray(aliases) ? aliases : []).map((a) => String(a).trim().slice(0, 60)).filter(Boolean).slice(0, 8),
      // 合并时只要有一条来源是常驻，新条目就继承常驻——否则「合并后每轮还记得」会悄悄失效。
      ...(targets.some((n) => n.pinned === true) ? { pinned: true } : {}),
      deleted: false,
    }
    all.push(created)
    let retired = 0
    if (!keep) {
      for (const old of targets) {
        if (old.id === created.id) continue
        old.deleted = true
        retired += 1
      }
    }
    if (!writeAll(all, env)) return { error: 'write', note: null, retired: 0 }
    rebuildIndex(env)
    return { note: created, retired }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] mergeNotes 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 彻底删除一条，不可恢复。面板的「永久删除」必须走这里。
 *
 * 为什么不能让面板自己 writeFileSync：这是全库唯一回滚不了的动作，
 * 而 writeAll 会先备份、拿锁、写 tmp→fsync→rename。面板绕过它，
 * 就等于「最危险的操作走最脆弱的路」——写一半断电，整个 notes.jsonl 都会被截断。
 */
export function purgeNote(id, env) {
  const apply = () => {
    // 先单独留一份 'purge' 快照：writeAll 内部那份是分钟级去重的，
    // 同一分钟里刚有别的写入时它不会重新备份，快照可能停在几十秒前。
    // 对不可恢复的动作，宁可多写一个文件，也要保证「删之前的那一版」在盘上。
    backupNotes(env, 'purge', true)
    const all = readNotes(env)
    const at = all.findIndex((n) => n.id === id)
    if (at < 0) return null
    const [removed] = all.splice(at, 1)
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return removed
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] purgeNote 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 给若干条记忆打同一个标签（面板「加分类」/「批量加标签」）。
 *
 * 原地改 tags，不写新版本：分类不是事实变更，走 updateNote 会凭空多出一条历史版本，
 * 用户下次看到「已被取代」会以为内容改了。返回值里的 count 是「实际命中的条数」，
 * 已经带这个标签的也算 —— 确认页上说 N 条，回来就必须是 N 条。
 */
export function addTags(ids, tag, env) {
  const want = String(tag || '').trim().slice(0, 12)
  if (!want) return null
  const set = new Set(Array.isArray(ids) ? ids.map(String) : [])
  if (set.size === 0) return null
  const apply = () => {
    const all = readNotes(env)
    let count = 0
    for (const note of all) {
      if (!set.has(note.id)) continue
      const merged = [...new Set([...(note.tags || []), want])]
      // 标签上限 8：满了就把最后一个挤掉，保证新加的这个词一定进得去
      note.tags = merged.length > 8 ? [...merged.slice(0, 7), want] : merged
      count += 1
    }
    if (count === 0) return { count: 0 }
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { count }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] addTags 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/** 去掉某条记忆上的一个分类/来源标签（原地改，不产生历史版本）。 */
export function removeTag(id, tag, env) {
  const want = String(tag || '').trim().slice(0, 12)
  if (!want) return null
  const apply = () => {
    const all = readNotes(env)
    const note = all.find((n) => n.id === id)
    if (!note) return null
    const tags = Array.isArray(note.tags) ? note.tags : []
    if (!tags.includes(want)) return { count: 0 }
    note.tags = tags.filter((t) => t !== want)
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { count: 1 }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] removeTag 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 标签治理：把全库（含回收站与已被取代的历史版本）里的标签 from 改名成 to。
 *
 * 为什么连回收站/旧版本也一起改：恢复一条旧记忆时，如果它的标签还是旧名，
 * 刚合并掉的标签就会「复活」。历史版本虽然不参与检索，但恢复/回溯时仍会被看到，
 * 标签口径必须全库一致。
 *
 * 原地改 tags，不写新版本（分类不是事实变更）。结果里：
 *   changed = 实际被改动的条目数（0 表示没动）
 *   notes   = 被改动的条目 id 列表
 *   count   = changed 的兼容别名（跟 addTags/removeTag 的返回字段对齐）
 */
export function mergeTags(from, to, env) {
  const src = String(from || '').trim().slice(0, 12)
  const dst = String(to || '').trim().slice(0, 12)
  if (!src || !dst) return null // 空值拒绝
  if (src === dst) return { changed: 0, notes: [], count: 0 } // 相同：无操作
  const apply = () => {
    const all = readNotes(env)
    const touched = []
    for (const note of all) {
      const tags = Array.isArray(note.tags) ? note.tags : []
      if (!tags.includes(src)) continue
      // 替换后去重：一条里同时有 from 和 to 时只留一个 to，顺序按首次出现保留。
      const next = [...new Set(tags.map((t) => (t === src ? dst : t)))]
      note.tags = next.length > 8 ? next.slice(0, 8) : next
      touched.push(note.id)
    }
    if (touched.length === 0) return { changed: 0, notes: [], count: 0 }
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { changed: touched.length, notes: touched, count: touched.length }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] mergeTags 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 标签治理：把某个标签从全库所有条目（含回收站/已被取代的历史版本）上彻底去掉。
 * 返回值同 mergeTags：{ changed, notes, count }。
 */
export function deleteTag(tag, env) {
  const want = String(tag || '').trim().slice(0, 12)
  if (!want) return null
  const apply = () => {
    const all = readNotes(env)
    const touched = []
    for (const note of all) {
      const tags = Array.isArray(note.tags) ? note.tags : []
      if (!tags.includes(want)) continue
      note.tags = tags.filter((t) => t !== want)
      touched.push(note.id)
    }
    if (touched.length === 0) return { changed: 0, notes: [], count: 0 }
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { changed: touched.length, notes: touched, count: touched.length }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] deleteTag 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/** 只改分类池（fact/event），不动正文、不产生历史版本。 */
export function setKind(id, kind, env) {
  if (kind !== 'fact' && kind !== 'event') return null
  const apply = () => {
    const all = readNotes(env)
    const note = all.find((n) => n.id === id)
    if (!note) return null
    note.kind = kind
    if (!writeAll(all, env)) return null
    rebuildIndex(env)
    return { count: 1 }
  }
  try {
    return withFileLock(lockFile(env), apply)
  } catch (e) {
    warn(`[memo] setKind 拿不到写锁：${e?.message || e}`)
    return null
  }
}

/**
 * 整文件重写（回收站/取代/合并都走这里）。
 *
 * 为什么必须带锁：这是唯一会**覆盖**整个 notes.jsonl 的路径。两个进程同时
 * read-modify-write，后写的那个会把先写的新记忆抹掉 —— 这就是风险 2 里那种丢更新。
 *
 * 写盘顺序：写临时文件 → fsync → rename。rename 在同一文件系统内是原子的，
 * 所以任何时刻的 notes.jsonl 要么是旧的完整版本、要么是新的完整版本，
 * 不会出现「写了一半」的半截文件（断电也不会，半截的只是 .tmp）。
 *
 * 临时文件名带 pid：两个进程共用 notes.jsonl.tmp 的话，A 刚写完 tmp、B 又写同一个
 * tmp，A 的 rename 就会把 B 的半成品搬上去。锁理论上已经排除了这种并发，
 * 但锁失效/降级时 pid 后缀是最后一道保险 —— 不花钱。
 */
function writeAll(list, env) {
  // 备份下沉到这里：任何整文件重写之前都先留一份快照。
  //
  // 原来只挂在 memo_merge / memo_update 两个工具上，结果我后来用脚本直接调
  // updateNote 时一次都没备份（实测：10 小时 20 多次改写，备份还停在 13:43）。
  // 工具层会漏，存储层不会——写入口只有一个，就该在这一层兜住。
  backupNotes(env, 'writeAll')
  const dir = memoRoot(env)
  ensure(dir)
  try {
    return withFileLock(lockFile(env), () => writeAllUnlocked(list, env))
  } catch (e) {
    warn(`[memo] notes.jsonl 重写失败：${e?.message || e}`)
    return false
  }
}

function writeAllUnlocked(list, env) {
  const target = memoFile('notes.jsonl', env)
  const tmp = `${target}.tmp.${process.pid}`
  const body = list.map((n) => JSON.stringify(n)).join('\n') + (list.length ? '\n' : '')
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, body)
    try {
      fs.fsyncSync(fd) // 先让内容和目录项落盘，rename 才是「真的换过去了」
    } catch {
      /* 不支持 fsync 的文件系统上退回普通写 */
    }
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, target)
  } catch (e) {
    // 换不过去就把半成品清掉：崩一次留一个 .tmp 攒半年就是几十 MB 垃圾
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
  fsyncDir(path.dirname(target))
  return true
}

/**
 * 分词：中文按 2-gram（「插件」→ 插件），英文/数字按整词（至少 2 字符）。
 * 为什么要 2-gram：中文没有空格，按字会「车」撞进「车站」，按词又要词典。
 * 不用分词库，是为了这个插件能一直保持 0 依赖。
 */
export function tokens(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w)
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ')
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue
    if (seg.length === 1) out.add(seg)
    for (let i = 0; i + 2 <= seg.length; i += 1) out.add(seg.slice(i, i + 2))
  }
  return out
}

/**
 * 记忆分池。
 *
 * 为什么要分：库里其实躺着两种完全不同的东西。
 *   · fact  ——口径、偏好、踩坑、架构决定。长期有效，条数少（几十条），每轮都值得看。
 *   · event ——关系里的对话流水。量最大，只有被问到具体人/事/时间时才该出现。
 * 混在一个索引里的后果实测过：用户问「插件怎么不好用」，2-gram 检索把「她生日 1-2」
 * 顶到了第一 —— 因为「她/说/我/家」这类字在 374 条流水里遍地都是，把工程结论挤掉了。
 *
 * 判据用「来源标签」而不是猜语义：带来源标签的必然是对话流水，其余是工程口径。
 * 现有数据按这个切出来正好 374 / 41，没有模糊带。以后写记忆时可以直接显式写 kind。
 *
 * 名单本身可配置（config.json 的 eventSources）：代码里只留平台名做默认，
 * 各人自己的来源（某个人的昵称、某个群名）写进本机配置，不进仓库。
 */
let EVENT_SOURCES = new Set(['微信'])

/** 设置来源标签名单（来自配置 eventSources；给空就回落默认的「微信」）。 */
export function setEventSources(list) {
  const arr = (Array.isArray(list) ? list : [])
    .map((x) => String(x || '').trim())
    .filter(Boolean)
  EVENT_SOURCES = new Set(arr.length ? arr : ['微信'])
}

/** 当前生效的来源标签（面板、体检里显示用）。 */
export function eventSources() {
  return [...EVENT_SOURCES]
}

/**
 * 这条记忆属于哪个池：'fact' 还是 'event'。
 * 显式写过 kind 就听它的；否则只看来源标签——evidence 只是出处标注，不参与分池
 * （实测 22 条带 evidence 的工程条目因此被错分到 event）。
 */
export function noteKind(note) {
  const k = note?.kind
  if (k === 'fact' || k === 'event') return k
  const tags = note?.tags || []
  if (tags.some((t) => EVENT_SOURCES.has(t))) return 'event'
  return 'fact'
}

/**
 * 检索：BM25 的简化版（按词频取对数权重，稀有的词更值钱）。
 * 只在「词面命中」时返回——没有命中就是空，绝不硬塞不相关的记忆。
 */
const SYNONYMS = {
  文件: ['目录', '路径', '文件夹'], 目录: ['文件夹', '路径', '文件'],
  装: ['安装', '添加'], 安装: ['装', '添加'],
  开: ['启动', '打开'], 启动: ['开', '打开'],
  卡: ['角色卡', '卡片'], 角色卡: ['卡', '卡片'],
  图: ['图片', '图像'], 删: ['删除', '清掉'],
  报错: ['出错', '失败', '崩'], 崩: ['报错', '崩溃', '失败'],
  模型: ['model', '大模型'], 版本: ['version', '发版'],
}

export function searchNotes(query, env, limit = 4, options = {}) {
  const q = tokens(query)
  for (const t of [...q]) for (const alt of SYNONYMS[t] || []) q.add(alt)
  if (q.size === 0) return []
  const expireDays = Number(options.expireDays) || 0
  const cutoff = expireDays > 0 ? Date.now() - expireDays * 86400000 : 0
  const wantKind = options.kind === 'fact' || options.kind === 'event' ? options.kind : ''
  // 被取代的旧版本不参与检索——但留在库里，history 还查得到
  const notes = readNotes(env).filter(
    (n) =>
      !n.deleted &&
      !n.supersededBy &&
      (!cutoff || noteTime(n) >= cutoff) &&
      (!wantKind || noteKind(n) === wantKind),
  )
  const docs = notes.map((n) => ({ n, t: tokens(noteIndexText(n)) }))
  const df = new Map()
  for (const d of docs) for (const t of d.t) df.set(t, (df.get(t) || 0) + 1)
  const N = Math.max(1, docs.length)
  const stats = readHits(env)
  const now = Date.now()
  const scored = []
  for (const d of docs) {
    let score = 0
    const shared = []
    for (const t of q) {
      if (!d.t.has(t)) continue
      shared.push(t)
      score += Math.log(1 + N / (df.get(t) || 1)) // 越稀有的词越值钱
    }
    if (shared.length === 0) continue
    // 命中门槛：两个以上共同词直接收；只有一个时必须是有意义的词（≥2 字）且 idf 足够，
    // 这样「清理扩展有什么规矩」这类换说法也能进来，同时不会让「插件」两个字命中一切。
    const meaningful = shared.some((t) => t.length >= 2)
    const strong = shared.length >= 2 || (meaningful && score >= 1.0)
    if (!strong) continue

    // 用过的记忆更容易再被想起（温和加权，不压制新记忆）
    // 用过的记忆更容易再被想起，但**必须带衰减**。
    // 原来的实现是 1 + 0.12*log1p(累计次数)，单调递增 —— 结果实测出马太效应：
    // 有一条「本机环境」被注入了 22 次，累计 295 次注入里前 10 条吃掉 163 次，
    // 新记忆永远按不出头。现在按最后使用时间做 30 天半衰，老资格不再垄断。
    const used = stats[d.n.id]
    const lastUsed = Number(used?.it || used?.t || 0)
    const usedAgeDays = lastUsed ? Math.max(0, (now - lastUsed) / 86400000) : Infinity
    const recentUse = (used?.c || 0) * (Number.isFinite(usedAgeDays) ? Math.exp(-usedAgeDays / 30) : 0)
    const usage = 1 + 0.12 * Math.log1p(recentUse)
    // 刚注入过的先让位：24 小时内进过上下文的降到 35% 权重（不是排除，
    // 真正高度相关时它仍然能排上来；只是不再每轮霸屏）。
    const injectedRecently = used?.it && now - Number(used.it) < 86400000
    const cooldown = injectedRecently ? 0.35 : 1
    const days = Math.max(0, (now - Number(d.n.ts || now)) / 86400000)
    const freshness = 1 / (1 + days / 365)
    scored.push({ note: d.n, score: score * usage * freshness * cooldown, hits: shared.length, shared })
  }
  scored.sort((a, b) => b.score - a.score || b.note.ts - a.note.ts)
  return scored.slice(0, Math.max(1, limit))
}

/**
 * 判断「新旧」用的时间：事件发生时间（eTs）优先，没有才用写入时间（ts）。
 *
 * 为什么不能用 ts：蒸馏之后所有条目的 ts 都是重写那一天，于是「去年发生的事」
 * 在淡忘逻辑里永远算新的（expireDays 对它永不生效），而刚导入的一条旧事立刻被淡忘——
 * 语义正好反了。事件时间是正文里抽出来的，才是「这事什么时候发生」。
 */
export function noteTime(note) {
  return Number(note?.eTs) || Number(note?.ts) || 0
}

/** 参与检索的文本：正文 + 标签 + 别名。 */
export function noteIndexText(note) {
  return `${note.text || ''} ${(note.tags || []).join(' ')} ${(note.aliases || []).join(' ')}`
}

/** 命中统计：哪条记忆被真的用到过。存在 hits.json，坏文件当空处理。 */
export function readHits(env) {
  try {
    return JSON.parse(fs.readFileSync(memoFile('hits.json', env), 'utf8')) || {}
  } catch {
    return {}
  }
}

/** 注入/检索成功后记一笔，用于下次排序。 */
export function recordHits(ids, env) {
  bumpHits(ids, env, false)
}

/**
 * 只记「真的注入了上下文」这一笔。
 * 跟 recordHits 分开，是因为检索（memo_search）和每轮注入的语义不一样：
 * 前者是用户主动找，后者是系统自己塞。冷却期只该看后者，不然手查一次就被自己压掉。
 */
export function recordInject(ids, env) {
  bumpHits(ids, env, true)
}

function bumpHits(ids, env, isInject) {
  if (!Array.isArray(ids) || ids.length === 0) return
  const stats = readHits(env)
  const now = Date.now()
  for (const id of ids) {
    const cur = stats[id] || { c: 0, t: 0 }
    stats[id] = {
      ...cur,
      c: (cur.c || 0) + 1,
      t: now,
      ...(isInject ? { i: (cur.i || 0) + 1, it: now } : {}),
    }
  }
  try {
    writeTextAtomic(memoFile('hits.json', env), JSON.stringify(stats, null, 2) + '\n')
  } catch {
    /* 统计失败不影响记忆本身 */
  }
}

function day(ts) {
  const d = new Date(ts)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function clip(s, n) {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** 重写 INDEX.md：给人看的目录。条数控制在一屏能扫完的量。 */
export function rebuildIndex(env) {
  const all = readNotes(env).filter(isLiveNote)
  const lines = [
    '# 记忆本目录',
    '',
    `共 ${all.length} 条。原文在 notes.jsonl，一行一条，可手改。`,
    '',
  ]
  for (const n of all.slice(-80).reverse()) {
    const tags = (n.tags || []).length ? ` [${n.tags.join('/')}]` : ''
    lines.push(`- ${day(Number(n.eTs) || Number(n.ts))}${tags} ${clip(n.text, 70)}`)
  }
  if (all.length === 0) lines.push('（还空着。让我「记住」点什么，就会出现在这里。）')
  writeTextAtomic(memoFile('INDEX.md', env), lines.join('\n') + '\n')
  return all.length
}

/** 把命中的几条渲染成给模型看的一小段（硬上限，防止把上下文塞满）。 */
export function renderHits(hits, budget = 520) {
  let total = 0
  const out = []
  for (const { note } of hits) {
    const tags = (note.tags || []).length ? `[${note.tags.join('/')}] ` : ''
    const line = `- ${day(note.ts)} ${tags}${clip(note.text, 140)}`
    if (total + line.length > budget) break
    total += line.length
    out.push(line)
  }
  if (out.length === 0) return ''
  return `【记忆本 · 命中 ${out.length} 条】\n${out.join('\n')}`
}

/** 记录本轮真正注入的条目（面板「这次用到」用）。 */
export function writeLastInject(snapshot, env) {
  try {
    const dir = memoRoot(env)
    fs.mkdirSync(dir, { recursive: true })
    const targets = [path.join(dir, 'last-inject.json')]
    const sid = String(snapshot?.sessionId || '')
    if (sid) {
      const hash = createHash('sha1').update(sid).digest('hex').slice(0, 16)
      targets.push(path.join(dir, `last-inject.${hash}.json`))
    }
    for (const target of targets) {
      const tmp = `${target}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 1) + '\n')
      fs.renameSync(tmp, target)
    }
  } catch {}
}

export function readLastInject(env, sessionId = '') {
  try {
    const dir = memoRoot(env)
    if (sessionId) {
      const hash = createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16)
      const per = path.join(dir, `last-inject.${hash}.json`)
      if (fs.existsSync(per)) return JSON.parse(fs.readFileSync(per, 'utf8'))
    }
    return JSON.parse(fs.readFileSync(path.join(dir, 'last-inject.json'), 'utf8'))
  } catch {
    return null
  }
}
